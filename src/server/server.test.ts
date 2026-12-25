import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MODE_PRESS_SPACING_MS } from '../domain/modePress';
import { PRESS_SPACING_MS, PressOutcomeError } from '../domain/pressSession';
import { SWITCHBOT_TIMEOUT_MS } from '../devices/switchbot';
import { hashAppKey, type ServerEnv } from './env';
import { editScheduleEvent, executeSharedPress, runSchedulerTick, SERVER_WALL_CLOCK_MS, serverDeadline } from './engine';
import {
  APP_KEY_HEADER,
  handleCredentials,
  handleDevices,
  handleHistory,
  handleImportMeter,
  handleMcpRequest,
  handleMeter,
  handlePress,
  handlePrune,
  handleRecalibrate,
  handleRecalibrateMode,
  handleSession,
  handleSetMode,
  handleState,
  handleTick,
} from './http';
import { handleMcp } from './mcp';
import { createRestDb } from './restDb';
import { defaultEvents } from '../domain/schedule';
import { advanceMode, type KnownMode } from '../domain/systemMode';
import { createSqlDb, type SetpointDb } from './sqlDb';

const migration = [
  'supabase/migrations/20261111120000_setpoint.sql',
  'supabase/migrations/20261112120000_meter_import.sql',
  'supabase/migrations/20261112180000_setpoint_change_pages.sql',
  'supabase/migrations/20261113090000_history_windows.sql',
  'supabase/migrations/20261118120000_system_mode.sql',
  'supabase/migrations/20261125120000_schedule_event_mode.sql',
  'supabase/migrations/20261205120000_mode_change_history.sql',
  'supabase/migrations/20261207120000_change_entry_mode.sql',
  'supabase/migrations/20261215120000_change_step.sql',
]
  .map((file) => readFileSync(path.join(process.cwd(), file), 'utf8'))
  .join('\n');

const bot = (id: string) => ({
  id,
  name: id,
  deviceType: 'Bot',
  enableCloudService: true,
  hubDeviceId: 'hub',
});

const settings = { step: 1, delayMs: 0, minF: 50, maxF: 85, pressCap: 15, wakeFirst: false, modeStep: 2 as const };
const wednesdayMorning = new Date('2026-11-11T15:00:00.000Z');

const gaps: number[] = [];
const noModePress = async () => {
  throw new Error('mode press was not expected');
};

const fast = {
  sleep: async (ms: number, isCancelled: () => boolean) => {
    gaps.push(ms);
    return isCancelled();
  },
};

describe('shared server', () => {
  const pg = new PGlite();
  let db: SetpointDb;
  let appKey = '';
  let appKeyHash: Uint8Array<ArrayBufferLike> = new Uint8Array();

  beforeAll(async () => {
    appKey = `k-${crypto.randomUUID()}`;
    appKeyHash = await hashAppKey(appKey);
    await pg.exec(migration);
    db = createSqlDb(async <T>(sql: string, params: unknown[] = []) => {
      const result = await pg.query<T>(sql, params);
      return result.rows;
    });
  });

  function appEnv(extra: Partial<ServerEnv> = {}): ServerEnv {
    return {
      appKeyHash,
      cronSecret: 'cron-placeholder',
      mcpKey: 'mcp-placeholder',
      ...extra,
    };
  }

  function appHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return { [APP_KEY_HEADER]: appKey, 'Content-Type': 'application/json', ...extra };
  }

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await pg.exec(`
      update public.press_lease
      set phase = 'idle', owner = null, progress = null, cancel_requested = false, lease_until = null
      where id = 1;
      delete from public.setpoint_changes;
      delete from public.meter_reads;
      delete from private.switchbot_credentials;
    `);
    await db.patchState(null, {
      mode: 'live',
      systemMode: 'heat',
      heatSetpoint: 70,
      coolSetpoint: 70,
      virtualSetpoint: 70,
      hold: null,
      records: [],
      schedulePhase: 'armed',
      catchupNote: null,
      catchupFrom: '2099-01-01T00:00:00.000Z',
      events: defaultEvents(),
      settings,
      deviceMap: { up: bot('up'), down: bot('down'), meter: { ...bot('meter'), deviceType: 'Meter' } },
    });
  });

  it('keeps a single lease and lets an expired lease be taken', async () => {
    expect(await db.acquireLease('one', 60)).toBe(true);
    expect(await db.acquireLease('two', 60)).toBe(false);
    await pg.exec(`update public.press_lease set lease_until = now() - interval '1 second' where id = 1`);
    expect(await db.acquireLease('two', 60)).toBe(true);
    await db.releaseLease('two');
    const lease = await db.readLease();
    expect(lease.phase).toBe('idle');
  });

  it('commits each successful press onto the shared setpoint row', async () => {
    const presses: string[] = [];
    const result = await executeSharedPress(db, {
      target: 72,
      source: { kind: 'set-to' },
      owner: 'test',
      timing: fast,
      press: async (direction) => {
        presses.push(direction);
      },
    });
    expect(result.status).toBe('done');
    expect(presses).toEqual(['up', 'up']);
    const row = await pg.query<{ virtual_setpoint: number }>(`select virtual_setpoint from public.shared_state where id = 1`);
    expect(row.rows[0]?.virtual_setpoint).toBe(72);
    const changes = await pg.query<{ setpoint: number; source: string }>(
      `select setpoint, source from public.setpoint_changes order by id`,
    );
    expect(changes.rows.map((item) => item.setpoint)).toEqual([71, 72]);
    const state = await db.readState();
    expect(state.hold?.kind).toBe('until-event');
  });

  it('does not count an ambiguous press and does not start a hold', async () => {
    const result = await executeSharedPress(db, {
      target: 71,
      source: { kind: 'manual' },
      owner: 'test',
      timing: fast,
      press: async () => {
        throw new PressOutcomeError('The response was lost.', 'ambiguous');
      },
    });
    expect(result.status).toBe('ambiguous');
    expect(result.notifyCheck).toBe(true);
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(70);
    expect(state.hold).toBeNull();
    expect(state.schedulePhase).toBe('armed');
    const changes = await pg.query<{ n: number }>(`select count(*)::int as n from public.setpoint_changes`);
    expect(changes.rows[0]?.n).toBe(0);
  });

  it('does not start a hold when the press fails or the target is already showing', async () => {
    const failed = await executeSharedPress(db, {
      target: 71,
      source: { kind: 'manual' },
      owner: 'test',
      timing: fast,
      press: async () => {
        throw new PressOutcomeError('The up bot did not respond.', 'rejected');
      },
    });
    expect(failed.status).toBe('failed');
    expect((await db.readState()).hold).toBeNull();
    const already = await executeSharedPress(db, {
      target: 70,
      source: { kind: 'preset', label: 'Home' },
      owner: 'test',
      timing: fast,
      press: async () => {
        throw new Error('should not press');
      },
    });
    expect(already.status).toBe('already');
    expect((await db.readState()).hold).toBeNull();
  });

  it('spaces shared presses per direction for set_to, nudge, and the schedule', async () => {
    gaps.length = 0;
    const down = await executeSharedPress(db, {
      target: 65,
      source: { kind: 'set-to' },
      owner: 'test',
      timing: fast,
      press: async () => undefined,
    });
    expect(down.status).toBe('done');
    expect(gaps).toEqual([5000, 5000, 5000, 5000]);

    gaps.length = 0;
    await db.patchState(null, { hold: null });
    const up = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'set_to', arguments: { temperatureF: 68 } },
    }, { armMs: 0, timing: fast, press: async () => undefined });
    expect(textOf(up)).toContain('"status":"done"');
    expect(gaps).toEqual([6000, 6000]);

    gaps.length = 0;
    await db.patchState(null, { hold: null, virtualSetpoint: 68, catchupFrom: '2026-11-11T01:00:00.000Z' });
    const tick = await runSchedulerTick(db, { now: () => wednesdayMorning, timing: fast, press: async () => undefined, pressMode: noModePress });
    expect(tick.apply).not.toBeNull();
    expect(gaps).toEqual([6000]);
  });

  it('stops a long run before the server time limit and keeps the presses it sent', async () => {
    let clock = 0;
    const presses: string[] = [];
    const result = await executeSharedPress(db, {
      target: 79,
      source: { kind: 'set-to' },
      owner: 'test',
      timing: {
        clock: () => clock,
        deadlineAt: 30_000,
        sleep: async (ms) => {
          clock += ms;
          return false;
        },
      },
      press: async (direction) => {
        presses.push(direction);
        clock += 1000;
      },
    });
    expect(presses).toHaveLength(3);
    expect(result.status).toBe('failed');
    expect(result.stoppedAt).toBe(73);
    expect(result.reason).toContain('Out of server time after 3 of 9 presses');
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(73);
    const changes = await pg.query<{ n: number }>(`select count(*)::int as n from public.setpoint_changes`);
    expect(changes.rows[0]?.n).toBe(3);
    expect((await db.readLease()).phase).toBe('idle');
  });

  it('leaves room for a nine-press run up inside the worker limit', () => {
    const budget = serverDeadline(0);
    const typicalPressMs = 2000;
    const lastPressStarts = 8 * (typicalPressMs + PRESS_SPACING_MS.up);
    expect(budget).toBeLessThanOrEqual(SERVER_WALL_CLOCK_MS - 10_000);
    expect(lastPressStarts + SWITCHBOT_TIMEOUT_MS).toBeLessThan(budget);
  });

  it('cancels before the first press is sent', async () => {
    let presses = 0;
    const pending = executeSharedPress(db, {
      target: 73,
      source: { kind: 'manual' },
      owner: 'test',
      timing: fast,
      armMs: 120,
      press: async () => {
        presses += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await db.requestCancel();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(presses).toBe(0);
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(70);
    expect(state.hold).toBeNull();
  });

  it('finishes the in-flight press, skips the rest, and then holds', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let presses = 0;
    const pending = executeSharedPress(db, {
      target: 72,
      source: { kind: 'set-to' },
      owner: 'test',
      timing: fast,
      press: async () => {
        presses += 1;
        if (presses === 1) {
          await gate;
        }
      },
    });
    let entered = false;
    for (let attempt = 0; attempt < 40 && !entered; attempt += 1) {
      entered = presses === 1;
      if (!entered) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(entered).toBe(true);
    await db.requestCancel();
    let finishing = false;
    let lastProgress: unknown = null;
    for (let attempt = 0; attempt < 40 && !finishing; attempt += 1) {
      const lease = await db.readLease();
      lastProgress = lease.progress;
      finishing = lease.progress?.label === 'finishing';
      if (!finishing) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(lastProgress).toMatchObject({ label: 'finishing' });
    release();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(presses).toBe(1);
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(71);
    expect(state.hold).not.toBeNull();
  });

  it('applies only the latest due target and records the miss', async () => {
    await db.patchState(null, {
      virtualSetpoint: 68,
      catchupFrom: '2026-11-11T01:00:00.000Z',
    });
    const presses: string[] = [];
    const outcome = await runSchedulerTick(db, {
      now: () => wednesdayMorning,
      timing: fast,
      pressMode: noModePress,
      press: async (direction) => {
        presses.push(direction);
      },
    });
    expect(outcome.note).toBe('Sleep was missed, applied Wake.');
    expect(presses).toEqual(['up', 'up']);
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(70);
    expect(state.records.some((record) => record.label === 'Sleep' && record.status === 'missed')).toBe(true);
    expect(state.records.some((record) => record.label === 'Wake' && record.status === 'done-late')).toBe(true);
    expect(state.schedulePhase).toBe('armed');
  });

  it('honors a skip, an undo, and a run-now mark', async () => {
    await db.patchState(null, { catchupFrom: '2026-11-11T11:00:00.000Z', virtualSetpoint: 68 });
    const skipped = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'skip_wake', arguments: { eventId: 'default-wake', date: '2026-11-11' } },
    }, { now: () => wednesdayMorning, armMs: 0, timing: fast, press: async () => undefined });
    const skippedText = textOf(skipped);
    expect(skippedText).toContain('default-wake');
    const quiet = await runSchedulerTick(db, { now: () => wednesdayMorning, timing: fast, press: async () => undefined, pressMode: noModePress });
    expect(quiet.apply).toBeNull();
    const state = await db.readState();
    const skip = state.records.find((record) => record.eventId === 'default-wake' && record.status === 'skipped');
    expect(skip).toBeTruthy();
    await handleMcp(db, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'skip_wake', arguments: { undoKey: skip?.key } },
    }, { now: () => wednesdayMorning, armMs: 0 });
    expect((await db.readState()).records.some((record) => record.status === 'skipped')).toBe(false);

    await db.patchState(null, { records: [], virtualSetpoint: 68 });
    await handleMcp(db, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'skip_wake', arguments: { eventId: 'default-wake', date: '2026-11-11' } },
    }, { now: () => wednesdayMorning, armMs: 0 });
    const ran = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'run_schedule_now', arguments: { eventId: 'default-wake' } },
    }, {
      now: () => wednesdayMorning,
      armMs: 0,
      timing: fast,
      press: async () => undefined,
    });
    expect(textOf(ran)).toContain('done-late');
    const after = await db.readState();
    expect(after.virtualSetpoint).toBe(70);
    expect(after.hold).toBeNull();
    const again = await runSchedulerTick(db, {
      now: () => wednesdayMorning,
      timing: fast,
      pressMode: noModePress,
      press: async () => {
        throw new Error('should not press a finished wake');
      },
    });
    expect(again.apply).toBeNull();
  });

  it('resets the catch-up cursor for time edits only', async () => {
    await db.patchState(null, { catchupFrom: '2026-11-01T00:00:00.000Z' });
    const renamed = await editScheduleEvent(db, 'default-wake', { label: 'Morning' }, wednesdayMorning);
    expect(renamed.catchupFrom).toContain('2026-11-01');
    const daysOnly = await editScheduleEvent(db, 'default-wake', { days: [1, 2, 3, 4, 5] }, wednesdayMorning);
    expect(daysOnly.catchupFrom).toContain('2026-11-01');
    expect(daysOnly.events.find((event) => event.id === 'default-wake')?.days).toEqual([1, 2, 3, 4, 5]);
    const moved = await editScheduleEvent(db, 'default-wake', { hour: 8 }, wednesdayMorning);
    expect(Date.parse(moved.catchupFrom ?? '')).toBe(wednesdayMorning.getTime());
    const reordered = await editScheduleEvent(db, 'default-wake', { label: 'Wake' }, wednesdayMorning);
    expect(Date.parse(reordered.catchupFrom ?? '')).toBe(wednesdayMorning.getTime());
  });

  it('lets MCP edit days and create an event without resetting the cursor', async () => {
    await db.patchState(null, { catchupFrom: '2026-11-01T00:00:00.000Z' });
    const days = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'edit_schedule', arguments: { eventId: 'default-sleep', days: [7, 1, 2, 3, 4] } },
    });
    const daysBody = JSON.parse(textOf(days)) as { events: { id: string; days: number[] }[]; catchupFrom: string };
    expect(daysBody.catchupFrom).toContain('2026-11-01');
    expect(daysBody.events.find((event) => event.id === 'default-sleep')?.days).toEqual([1, 2, 3, 4, 7]);
    const created = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'edit_schedule',
        arguments: { eventId: 'sleep-2', label: 'Sleep 2', hour: 0, minute: 0, targetF: 61, days: [6, 7] },
      },
    });
    const createdBody = JSON.parse(textOf(created)) as { events: { id: string; label: string; hour: number }[]; catchupFrom: string };
    expect(createdBody.catchupFrom).toContain('2026-11-01');
    expect(createdBody.events.find((event) => event.id === 'sleep-2')).toMatchObject({
      label: 'Sleep 2',
      hour: 0,
      minute: 0,
      targetF: 61,
      days: [6, 7],
      enabled: true,
    });
  });

  describe('enabled flag', () => {
    const call = (name: string, args: Record<string, unknown>, deps: Record<string, unknown> = {}) =>
      handleMcp(db, { jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name, arguments: args } }, {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: fast,
        ...deps,
      });
    const wakeOf = async () => (await db.readState()).events.find((event) => event.id === 'default-wake');

    it('lists enabled in the edit_schedule schema', async () => {
      const listed = await handleMcp(db, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const tools = (listed.result as { tools: { name: string; inputSchema: { properties: Record<string, { type: string }> } }[] }).tools;
      const edit = tools.find((tool) => tool.name === 'edit_schedule');
      expect(edit?.inputSchema.properties.enabled?.type).toBe('boolean');
    });

    it('disables and re-enables an event without changing anything else or the cursor', async () => {
      await db.patchState(null, { catchupFrom: '2026-11-01T00:00:00.000Z' });
      const before = await wakeOf();
      const off = await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      const offBody = JSON.parse(textOf(off)) as { events: { id: string; enabled: boolean; status: string }[]; catchupFrom: string };
      expect(offBody.events.find((event) => event.id === 'default-wake')).toMatchObject({ enabled: false, status: 'disabled' });
      expect(offBody.events.find((event) => event.id === 'default-sleep')).toMatchObject({ enabled: true, status: 'enabled' });
      expect(offBody.catchupFrom).toContain('2026-11-01');
      expect(await wakeOf()).toEqual({ ...before, enabled: false });
      const on = await call('edit_schedule', { eventId: 'default-wake', enabled: true });
      expect(JSON.parse(textOf(on)).catchupFrom).not.toContain('2026-11-01');
      expect(Date.parse(JSON.parse(textOf(on)).catchupFrom)).toBe(wednesdayMorning.getTime());
      expect(await wakeOf()).toEqual(before);
    });

    it('still rejects an empty days list', async () => {
      const result = await call('edit_schedule', { eventId: 'default-wake', days: [] });
      expect((result.result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain('Days must be');
      expect((await wakeOf())?.days).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it('shows enabled and disabled in show_schedule and status', async () => {
      await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      const shown = JSON.parse(textOf(await call('show_schedule', {}))) as {
        events: { id: string; enabled: boolean; status: string }[];
        summary: string[];
      };
      expect(shown.events.find((event) => event.id === 'default-wake')).toMatchObject({ enabled: false, status: 'disabled' });
      expect(shown.summary.find((line) => line.startsWith('Wake'))).toContain('DISABLED');
      expect(shown.summary.find((line) => line.startsWith('Sleep'))).toContain('ENABLED');
      const status = JSON.parse(textOf(await call('status', {}))) as {
        disabledEvents: string[];
        schedule: { id: string; enabled: boolean }[];
      };
      expect(status.disabledEvents).toEqual(['default-wake']);
      expect(status.schedule.find((event) => event.id === 'default-sleep')?.enabled).toBe(true);
    });

    it('does not press a disabled event from the scheduler, even from an old cursor', async () => {
      await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      await db.patchState(null, { virtualSetpoint: 68, catchupFrom: '2026-11-10T00:00:00.000Z' });
      const presses: string[] = [];
      const outcome = await runSchedulerTick(db, {
        now: () => wednesdayMorning,
        timing: fast,
        pressMode: noModePress,
        press: async (direction) => {
          presses.push(direction);
        },
      });
      expect(outcome.apply).toBe('Sleep');
      expect(presses.filter((direction) => direction === 'up')).toEqual([]);
      const state = await db.readState();
      expect(state.records.some((record) => record.label === 'Wake')).toBe(false);
    });

    it('does not replay occurrences that passed while an event was disabled once it is re-enabled', async () => {
      await db.patchState(null, { virtualSetpoint: 68, catchupFrom: '2026-11-10T00:00:00.000Z' });
      await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      await call('edit_schedule', { eventId: 'default-wake', enabled: true });
      const outcome = await runSchedulerTick(db, {
        now: () => wednesdayMorning,
        timing: fast,
        pressMode: noModePress,
        press: async () => {
          throw new Error('should not press a Wake that passed while disabled');
        },
      });
      expect(outcome.apply).toBeNull();
    });

    it('refuses run_schedule_now for a disabled event and presses nothing', async () => {
      await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      const press = vi.fn(async () => undefined);
      const result = await call('run_schedule_now', { eventId: 'default-wake' }, { press });
      expect((result.result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain('disabled');
      expect(press).not.toHaveBeenCalled();
      const state = await db.readState();
      expect(state.virtualSetpoint).toBe(70);
      expect(state.records).toEqual([]);
    });

    it('explains skip_wake on a disabled event', async () => {
      await call('edit_schedule', { eventId: 'default-wake', enabled: false });
      const result = await call('skip_wake', { eventId: 'default-wake' });
      expect((result.result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain('disabled');
    });

    it('re-points a hold when its event is disabled and does not press after that occurrence time', async () => {
      const sleepAt = new Date('2026-11-12T03:00:00.000Z');
      const beforeSleep = new Date('2026-11-12T02:50:00.000Z');
      const afterSleep = new Date('2026-11-12T03:05:00.000Z');
      await db.patchState(null, {
        systemMode: 'cool',
        heatSetpoint: 68,
        coolSetpoint: 68,
        virtualSetpoint: 68,
        hold: { kind: 'until-event', eventId: 'default-sleep', label: 'Sleep', occurrenceAt: sleepAt.toISOString() },
        catchupFrom: '2026-11-11T16:00:00.000Z',
      });
      const disabled = await handleMcp(db, {
        jsonrpc: '2.0',
        id: 91,
        method: 'tools/call',
        params: { name: 'edit_schedule', arguments: { eventId: 'default-sleep', enabled: false } },
      }, { now: () => beforeSleep, armMs: 0, timing: fast });
      expect(JSON.parse(textOf(disabled)).events.find((event: { id: string }) => event.id === 'default-sleep')).toMatchObject({
        enabled: false,
      });
      const held = await db.readState();
      expect(held.hold).toMatchObject({ kind: 'until-event', eventId: 'default-wake' });
      const presses: string[] = [];
      const outcome = await runSchedulerTick(db, {
        now: () => afterSleep,
        timing: fast,
        pressMode: noModePress,
        press: async (direction) => {
          presses.push(direction);
        },
      });
      expect(presses).toEqual([]);
      expect(outcome.apply).toBeNull();
      const state = await db.readState();
      expect(state.coolSetpoint).toBe(68);
      expect(state.hold).toMatchObject({ kind: 'until-event', eventId: 'default-wake' });
      expect(state.records.some((record) => record.eventId === 'default-sleep')).toBe(false);
    });

    it('re-points a hold when skip_wake skips the occurrence it waits for', async () => {
      const wakeAt = new Date('2026-11-11T12:00:00.000Z');
      await db.patchState(null, {
        virtualSetpoint: 68,
        hold: { kind: 'until-event', eventId: 'default-wake', label: 'Wake', occurrenceAt: wakeAt.toISOString() },
        catchupFrom: '2026-11-11T04:00:00.000Z',
      });
      const skipped = await call('skip_wake', { eventId: 'default-wake', date: '2026-11-11' });
      expect(textOf(skipped)).toContain('default-wake');
      expect((await db.readState()).hold).toMatchObject({ kind: 'until-event', eventId: 'default-sleep' });
    });

    it('still applies an enabled event when its hold expires', async () => {
      const sleepAt = new Date('2026-11-12T03:00:00.000Z');
      const afterSleep = new Date('2026-11-12T03:05:00.000Z');
      await db.patchState(null, {
        systemMode: 'cool',
        heatSetpoint: 68,
        coolSetpoint: 68,
        virtualSetpoint: 68,
        hold: { kind: 'until-event', eventId: 'default-sleep', label: 'Sleep', occurrenceAt: sleepAt.toISOString() },
        catchupFrom: '2026-11-11T16:00:00.000Z',
        events: defaultEvents().map((event) => (event.id === 'default-sleep' ? { ...event, mode: 'cool' as const } : event)),
      });
      const presses: string[] = [];
      const outcome = await runSchedulerTick(db, {
        now: () => afterSleep,
        timing: fast,
        pressMode: noModePress,
        press: async (direction) => {
          presses.push(direction);
        },
      });
      expect(outcome.apply).toBe('Sleep');
      expect(presses).toEqual(['down', 'down']);
      const state = await db.readState();
      expect(state.coolSetpoint).toBe(66);
      expect(state.hold).toBeNull();
    });
  });

  it('recalibrates the shared setpoint without pressing and logs the change', async () => {
    const env = appEnv();
    const before = await db.readState();
    const recalibrate = (body: unknown, headers = appHeaders()) =>
      handleRecalibrate(new Request('http://local/recalibrate', { method: 'POST', headers, body: JSON.stringify(body) }), {
        db,
        env,
        now: () => wednesdayMorning,
      });

    const denied = await handleRecalibrate(new Request('http://local/recalibrate', { method: 'POST', body: '{}' }), { db, env });
    expect(denied.status).toBe(401);

    const fraction = await recalibrate({ temperatureF: 66.5 });
    expect(fraction.status).toBe(400);
    expect((await fraction.json()).error).toBe('Temperatures are whole degrees.');
    const outside = await recalibrate({ temperatureF: 40 });
    expect(outside.status).toBe(400);
    expect((await outside.json()).error).toContain('outside 50-85°');
    expect((await db.readState()).virtualSetpoint).toBe(70);

    const saved = await recalibrate({ temperatureF: 66 });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body.previous).toBe(70);
    expect(body.setpoint).toBe(66);
    const after = await db.readState();
    expect(body.version).toBe(after.version);
    expect(after.virtualSetpoint).toBe(66);
    expect(after.events).toEqual(before.events);
    expect(after.hold).toEqual(before.hold);
    expect(after.catchupFrom).toBe(before.catchupFrom);
    expect(after.records).toEqual(before.records);
    expect((await db.readLease()).phase).toBe('idle');
    const changes = await pg.query<{ setpoint: number; source: string; label: string; changed_at: Date }>(
      `select setpoint, source, label, changed_at from public.setpoint_changes order by id`,
    );
    expect(changes.rows.map(({ setpoint, source, label }) => ({ setpoint, source, label }))).toEqual([
      { setpoint: 66, source: 'recalibrated', label: 'Recalibrated Heat · 66°' },
    ]);
    const modes = await pg.query<{ mode: string | null }>(`select mode from public.setpoint_changes order by id`);
    expect(modes.rows.map((row) => row.mode)).toEqual(['heat']);
    expect(new Date(changes.rows[0]?.changed_at ?? 0).toISOString()).toBe(wednesdayMorning.toISOString());
  });

  it('recalibrates mode and both setpoints in one write and leaves unchanged fields alone', async () => {
    const env = appEnv();
    const before = await db.readState();
    const recalibrate = (body: unknown) =>
      handleRecalibrate(new Request('http://local/recalibrate', { method: 'POST', headers: appHeaders(), body: JSON.stringify(body) }), {
        db,
        env,
        now: () => wednesdayMorning,
      });

    const mixed = await recalibrate({ temperatureF: 66, heatF: 68 });
    expect(mixed.status).toBe(400);
    expect((await mixed.json()).error).toBe('Pass temperatureF or the mode and setpoints, not both.');
    expect((await db.readState()).version).toBe(before.version);

    const fraction = await recalibrate({ mode: 'cool', heatF: 68.5, coolF: 74 });
    expect(fraction.status).toBe(400);
    expect((await fraction.json()).error).toBe('Temperatures are whole degrees.');

    const outside = await recalibrate({ mode: 'off', heatF: 68, coolF: 40 });
    expect(outside.status).toBe(400);
    expect((await outside.json()).error).toContain('outside 50-85°');
    const untouched = await db.readState();
    expect(untouched.systemMode).toBe('heat');
    expect(untouched.heatSetpoint).toBe(70);
    expect(untouched.coolSetpoint).toBe(70);
    expect(untouched.version).toBe(before.version);

    const saved = await recalibrate({ mode: 'cool', heatF: 68, coolF: 74 });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    const after = await db.readState();
    expect(after.version).toBe(before.version + 1);
    expect(body).toMatchObject({
      previous: 70,
      setpoint: 74,
      systemMode: 'cool',
      heatSetpoint: 68,
      coolSetpoint: 74,
      version: after.version,
    });
    expect(after.systemMode).toBe('cool');
    expect(after.heatSetpoint).toBe(68);
    expect(after.coolSetpoint).toBe(74);
    expect(after.virtualSetpoint).toBe(74);
    expect((await db.readLease()).phase).toBe('idle');
    const changes = await pg.query<{
      setpoint: number | null;
      source: string;
      label: string;
      from_mode: string | null;
      to_mode: string | null;
      mode: string | null;
    }>(`select setpoint, source, label, from_mode, to_mode, mode from public.setpoint_changes order by id`);
    expect(changes.rows).toEqual([
      { setpoint: null, source: 'recalibrated', label: 'Heat to Cool', from_mode: 'heat', to_mode: 'cool', mode: null },
      { setpoint: 68, source: 'recalibrated', label: 'Recalibrated Heat · 68°', from_mode: null, to_mode: null, mode: 'cool' },
      { setpoint: 74, source: 'recalibrated', label: 'Recalibrated Cool · 74°', from_mode: null, to_mode: null, mode: 'cool' },
    ]);

    const same = await recalibrate({ mode: 'cool', heatF: 68, coolF: 74 });
    expect(same.status).toBe(200);
    expect((await db.readState()).version).toBe(after.version);
    const still = await pg.query<{ n: number }>(`select count(*)::int as n from public.setpoint_changes`);
    expect(still.rows[0]?.n).toBe(3);

    const heatOnly = await recalibrate({ heatF: 67 });
    expect(heatOnly.status).toBe(200);
    const cooled = await db.readState();
    expect(cooled.systemMode).toBe('cool');
    expect(cooled.heatSetpoint).toBe(67);
    expect(cooled.coolSetpoint).toBe(74);
    expect(cooled.virtualSetpoint).toBe(74);
    expect(cooled.version).toBe(after.version + 1);
    const labels = await pg.query<{ label: string }>(`select label from public.setpoint_changes order by id`);
    expect(labels.rows.map((row) => row.label)).toEqual([
      'Heat to Cool',
      'Recalibrated Heat · 68°',
      'Recalibrated Cool · 74°',
      'Recalibrated Heat · 67°',
    ]);
    const heatMode = await pg.query<{ mode: string | null }>(`select mode from public.setpoint_changes order by id`);
    expect(heatMode.rows.map((row) => row.mode)).toEqual([null, 'cool', 'cool', 'cool']);
  });

  it('refuses a setpoint-only recalibration while the mode is unknown and writes nothing', async () => {
    const env = appEnv();
    await db.patchState(null, { systemMode: 'unknown' });
    const before = await db.readState();
    const refused = await handleRecalibrate(
      new Request('http://local/recalibrate', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ heatF: 68, coolF: 74 }),
      }),
      { db, env },
    );
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('Pick the mode the thermostat display shows: Heat, Off, or Cool.');
    expect((await db.readState()).heatSetpoint).toBe(before.heatSetpoint);
    expect((await db.readState()).systemMode).toBe('unknown');

    const saved = await handleRecalibrate(
      new Request('http://local/recalibrate', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ mode: 'off', heatF: 68, coolF: 74 }),
      }),
      { db, env, now: () => wednesdayMorning },
    );
    expect(saved.status).toBe(200);
    const after = await db.readState();
    expect(after.systemMode).toBe('off');
    expect(after.heatSetpoint).toBe(68);
    expect(after.coolSetpoint).toBe(74);
    expect(after.virtualSetpoint).toBeNull();
    expect((await saved.json()).setpoint).toBeNull();
    const changes = await pg.query<{
      setpoint: number | null;
      source: string;
      label: string;
      from_mode: string | null;
      to_mode: string | null;
      mode: string | null;
    }>(`select setpoint, source, label, from_mode, to_mode, mode from public.setpoint_changes order by id`);
    expect(changes.rows).toEqual([
      { setpoint: null, source: 'recalibrated', label: 'Unknown to Off', from_mode: 'unknown', to_mode: 'off', mode: null },
      { setpoint: 68, source: 'recalibrated', label: 'Recalibrated Heat · 68°', from_mode: null, to_mode: null, mode: 'off' },
      { setpoint: 74, source: 'recalibrated', label: 'Recalibrated Cool · 74°', from_mode: null, to_mode: null, mode: 'off' },
    ]);
  });

  it('recalibrates mode and both setpoints through the MCP tool without pressing', async () => {
    const pressed: string[] = [];
    const result = await handleMcp(
      db,
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'recalibrate', arguments: { mode: 'cool', heatF: 68, coolF: 74 } },
      },
      {
        press: async (direction) => {
          pressed.push(direction);
        },
      },
    );
    expect(JSON.parse(textOf(result))).toEqual({
      previous: 70,
      setpoint: 74,
      systemMode: 'cool',
      heatSetpoint: 68,
      coolSetpoint: 74,
    });
    expect(pressed).toEqual([]);
    const state = await db.readState();
    expect(state.systemMode).toBe('cool');
    expect(state.heatSetpoint).toBe(68);
    expect(state.coolSetpoint).toBe(74);
    expect(state.virtualSetpoint).toBe(74);
    const changes = await pg.query<{ label: string }>(`select label from public.setpoint_changes order by id`);
    expect(changes.rows.map((row) => row.label)).toEqual([
      'Heat to Cool',
      'Recalibrated Heat · 68°',
      'Recalibrated Cool · 74°',
    ]);
  });

  it('refuses to recalibrate while a press is running', async () => {
    const env = appEnv();
    expect(await db.acquireLease('app', 60)).toBe(true);
    const busy = await handleRecalibrate(
      new Request('http://local/recalibrate', { method: 'POST', headers: appHeaders(), body: JSON.stringify({ temperatureF: 64 }) }),
      { db, env },
    );
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toBe('A press is running. Wait for it to finish before recalibrating.');
    expect((await db.readState()).virtualSetpoint).toBe(70);
    const lease = await db.readLease();
    expect(lease.phase).toBe('running');
    expect(lease.owner).toBe('app');
    await db.releaseLease('app');
    const changes = await pg.query<{ n: number }>(`select count(*)::int as n from public.setpoint_changes`);
    expect(changes.rows[0]?.n).toBe(0);
  });

  it('recalibrates through the MCP tool without pressing', async () => {
    const pressed: string[] = [];
    const call = (temperatureF: unknown) =>
      handleMcp(db, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'recalibrate', arguments: { temperatureF } },
      }, {
        press: async (direction) => {
          pressed.push(direction);
        },
      });
    const saved = await call(68);
    expect(JSON.parse(textOf(saved))).toEqual({
      previous: 70,
      setpoint: 68,
      systemMode: 'heat',
      heatSetpoint: 68,
      coolSetpoint: 70,
    });
    expect((await db.readState()).virtualSetpoint).toBe(68);
    const refused = await call(90);
    expect(refused.result).toMatchObject({ isError: true });
    expect(textOf(refused)).toContain('outside 50-85°');
    expect(pressed).toEqual([]);
    const changes = await pg.query<{ source: string }>(`select source from public.setpoint_changes`);
    expect(changes.rows.map((row) => row.source)).toEqual(['recalibrated']);
  });

  it('stores meter reads and rolls raw rows older than 30 days', async () => {
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date().toISOString();
    await db.insertRead({ at: old, temperatureF: 68, humidity: 40, co2Ppm: 800 });
    await db.insertRead({ at: recent, temperatureF: 70, humidity: 42, co2Ppm: 900 });
    const pruned = await db.pruneReads();
    expect(pruned.deleted).toBe(1);
    expect(pruned.rolled).toBe(1);
    const rows = await pg.query<{ granularity: string; n: number }>(
      `select granularity, count(*)::int as n from public.meter_reads group by granularity order by granularity`,
    );
    expect(rows.rows).toEqual([
      { granularity: 'hour', n: 1 },
      { granularity: 'raw', n: 1 },
    ]);
    const listed = await db.listReads(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    expect(listed).toHaveLength(1);
    expect(listed[0]?.co2Ppm).toBe(900);
  });

  it('serves MCP tools through the same press path and rejects a missing key', async () => {
    const listed = await handleMcp(db, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = ((listed.result as { tools: { name: string }[] }).tools).map((tool) => tool.name);
    expect(names).toEqual([
      'set_to',
      'nudge',
      'read_room',
      'room_history',
      'import_meter_csv',
      'show_schedule',
      'edit_schedule',
      'skip_wake',
      'run_schedule_now',
      'set_mode',
      'set_mode_step',
      'recalibrate_mode',
      'recalibrate',
      'status',
    ]);
    const set = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'set_to', arguments: { temperatureF: 72 } },
    }, { armMs: 0, timing: fast, press: async () => undefined });
    expect(textOf(set)).toContain('done');
    const row = await pg.query<{ virtual_setpoint: number }>(`select virtual_setpoint from public.shared_state where id = 1`);
    expect(row.rows[0]?.virtual_setpoint).toBe(72);
    const room = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read_room', arguments: {} },
    }, {
      readMeter: async () => ({ temperatureF: 69, humidity: 41, co2Ppm: 700 }),
    });
    expect(textOf(room)).toContain('700');
    const reads = await pg.query<{ n: number }>(`select count(*)::int as n from public.meter_reads`);
    expect(reads.rows[0]?.n).toBe(1);

    const env = appEnv();
    const denied = await handleMcpRequest(new Request('http://local/mcp', { method: 'POST', body: '{}' }), { db, env });
    expect(denied.status).toBe(401);
    const allowed = await handleMcpRequest(
      new Request('http://local/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer mcp-placeholder', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      }),
      { db, env, pressDevice: async () => undefined, timing: fast },
    );
    expect(allowed.status).toBe(200);
  });

  it('ignores an unversioned setpoint write and accepts a matching version', async () => {
    const env = appEnv();
    const headers = appHeaders();
    const stale = await handleState(
      new Request('http://local/state', { method: 'PUT', headers, body: JSON.stringify({ version: 0, virtualSetpoint: 60 }) }),
      { db, env },
    );
    expect(stale.status).toBe(200);
    expect((await stale.json()).virtualSetpoint).toBe(70);
    const current = await db.readState();
    const saved = await handleState(
      new Request('http://local/state', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ version: current.version, virtualSetpoint: 64, roomLabel: 'Office' }),
      }),
      { db, env },
    );
    const body = await saved.json();
    expect(body.virtualSetpoint).toBe(64);
    expect(body.roomLabel).toBe('Office');
    const conflict = await handleState(
      new Request('http://local/state', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ version: current.version, roomLabel: 'Nope' }),
      }),
      { db, env },
    );
    expect(conflict.status).toBe(409);
  });

  it('stores credentials without echoing them and runs the meter and tick gates', async () => {
    const env = appEnv();
    const headers = appHeaders();
    const saved = await handleCredentials(
      new Request('http://local/credentials', {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: 'placeholder-token', secret: 'placeholder-secret' }),
      }),
      { db, env },
    );
    expect(await saved.text()).toBe('{"ok":true}');
    const stored = await db.readCredentials();
    expect(stored?.token).toBe('placeholder-token');
    expect(stored?.secret).toBe('placeholder-secret');

    const meter = await handleMeter(
      new Request('http://local/meter', { method: 'POST', headers: { 'x-setpoint-cron-secret': 'cron-placeholder' } }),
      {
        db,
        env,
        readMeterDevice: async () => ({ temperatureF: 67, humidity: 39, co2Ppm: 650 }),
      },
    );
    expect((await meter.json()).sample.co2Ppm).toBe(650);

    await db.patchState(null, { virtualSetpoint: 68, catchupFrom: '2026-11-11T01:00:00.000Z' });
    const tick = await handleTick(
      new Request('http://local/tick', { method: 'POST', headers: { 'x-setpoint-cron-secret': 'cron-placeholder' } }),
      { db, env, now: () => wednesdayMorning, pressDevice: async () => undefined, timing: fast },
    );
    const body = await tick.json();
    expect(body.note).toBe('Sleep was missed, applied Wake.');
    const denied = await handleTick(new Request('http://local/tick', { method: 'POST' }), { db, env });
    expect(denied.status).toBe(401);
  });

  it('requires the app key on app functions and keeps cron and mcp on their own secrets', async () => {
    const env = appEnv();
    const missing = await handleState(new Request('http://local/state'), { db, env });
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe('{"error":"Unauthorized."}');
    const wrong = await handlePress(
      new Request('http://local/press', {
        method: 'POST',
        headers: { [APP_KEY_HEADER]: 'not-the-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 71, source: { kind: 'manual' } }),
      }),
      { db, env, pressDevice: async () => undefined, timing: fast },
    );
    expect(wrong.status).toBe(401);

    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((item) => String(item)).join(' '));
      }),
    );
    const state = await handleState(new Request('http://local/state', { headers: appHeaders() }), { db, env });
    expect(state.status).toBe(200);
    const stateText = await state.text();
    expect(stateText.includes(appKey)).toBe(false);
    expect(lines.some((line) => line.includes(appKey))).toBe(false);
    for (const spy of spies) {
      spy.mockRestore();
    }

    const pressed = await handlePress(
      new Request('http://local/press', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ target: 71, source: { kind: 'manual' } }),
      }),
      { db, env, pressDevice: async () => undefined, timing: fast },
    );
    expect(pressed.status).toBe(200);
    const session = await handleSession(new Request('http://local/session', { headers: appHeaders() }), { db, env });
    expect(session.status).toBe(200);
    const history = await handleHistory(new Request('http://local/history', { headers: appHeaders() }), { db, env });
    expect(history.status).toBe(200);
    const devices = await handleDevices(new Request('http://local/devices', { method: 'POST', headers: appHeaders() }), {
      db,
      env,
      listRemoteDevices: async () => [],
    });
    expect(devices.status).toBe(200);

    const meterByApp = await handleMeter(
      new Request('http://local/meter', { method: 'POST', headers: appHeaders() }),
      { db, env, readMeterDevice: async () => ({ temperatureF: 66, humidity: 40, co2Ppm: 610 }) },
    );
    expect(meterByApp.status).toBe(200);
    const meterDenied = await handleMeter(new Request('http://local/meter', { method: 'POST' }), { db, env });
    expect(meterDenied.status).toBe(401);

    const tickWithAppKey = await handleTick(
      new Request('http://local/tick', { method: 'POST', headers: appHeaders() }),
      { db, env },
    );
    expect(tickWithAppKey.status).toBe(401);
    const pruneWithAppKey = await handlePrune(
      new Request('http://local/prune', { method: 'POST', headers: appHeaders() }),
      { db, env },
    );
    expect(pruneWithAppKey.status).toBe(401);
    const mcpWithAppKey = await handleMcpRequest(
      new Request('http://local/mcp', { method: 'POST', headers: appHeaders(), body: '{}' }),
      { db, env },
    );
    expect(mcpWithAppKey.status).toBe(401);
  });

  it('does not emit a wildcard CORS header', async () => {
    const open = await handleState(
      new Request('http://local/state', { headers: { ...appHeaders(), origin: 'https://evil.example' } }),
      { db, env: appEnv() },
    );
    expect(open.headers.get('access-control-allow-origin')).toBeNull();
    const allowed = await handleState(
      new Request('http://local/state', { headers: { ...appHeaders(), origin: 'http://127.0.0.1:43117' } }),
      { db, env: appEnv({ webOrigin: 'http://127.0.0.1:43117' }) },
    );
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:43117');
    const preflight = await handleState(
      new Request('http://local/state', { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:43117' } }),
      { db, env: appEnv({ webOrigin: 'http://127.0.0.1:43117' }) },
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:43117');
    expect(preflight.headers.get('access-control-allow-headers')).toContain(APP_KEY_HEADER);
  });

  it('reads the room through the MCP tool with live SwitchBot credentials', async () => {
    const env = appEnv();
    const call = (id: number) =>
      handleMcpRequest(
        new Request('http://local/mcp', {
          method: 'POST',
          headers: { authorization: 'Bearer mcp-placeholder', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'read_room', arguments: {} } }),
        }),
        { db, env, now: () => wednesdayMorning },
      );

    const noCreds = await (await call(1)).json();
    expect(noCreds.result.isError).toBe(true);
    expect(textOf(noCreds)).toBe('SwitchBot credentials are not on the server.');

    await db.saveCredentials('placeholder-token', 'placeholder-secret');
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({
        statusCode: 100,
        message: 'success',
        body: { temperature: 20, humidity: 51, CO2: 1074, battery: 52 },
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const read = await (await call(2)).json();
      expect(read.result.isError).toBeUndefined();
      expect(JSON.parse(textOf(read))).toEqual({ at: wednesdayMorning.toISOString(), temperatureF: 68, humidity: 51, co2Ppm: 1074 });
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('/devices/meter/status');
      expect(await db.listReads('2026-11-01T00:00:00.000Z')).toHaveLength(1);

      await db.patchState(null, { deviceMap: { up: bot('up'), down: bot('down'), meter: null } });
      const unmapped = await (await call(3)).json();
      expect(unmapped.result.isError).toBe(true);
      expect(textOf(unmapped)).toBe('No meter is mapped. Pick the meter in Settings.');
      expect(urls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('imports a meter CSV once, skips bad rows, and keeps imported history through prune', async () => {
    const overlap = '2026-11-11T23:51:00.000Z';
    await db.insertRead({ at: overlap, temperatureF: 70, humidity: 47, co2Ppm: 740 });
    const lines = [
      'Timestamp,Temperature_Celsius(°C),Relative_Humidity(%),CO2(ppm)',
      '2026-11-11 18:51:00,21.1,47,740',
      'not-a-time,20,40,600',
    ];
    const start = Date.parse('2026-01-01T05:00:00.000Z');
    for (let index = 0; index < 900; index += 1) {
      lines.push(`${new Date(start + index * 60 * 1000).toISOString()},20,40,${600 + (index % 50)}`);
    }
    const csv = lines.join('\n');
    const env = appEnv();
    const first = await handleImportMeter(
      new Request('http://local/import-meter', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ csv }),
      }),
      { db, env },
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ inserted: 900, duplicates: 1, skipped: 1, skipReasons: ['Could not read the timestamp.'] });

    const again = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'import_meter_csv', arguments: { csv } },
    });
    expect(JSON.parse(textOf(again))).toMatchObject({ inserted: 0, duplicates: 901, skipped: 1, skipReasons: ['Could not read the timestamp.'] });

    const emptyTool = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'import_meter_csv', arguments: { csv: ' ' } },
    });
    expect(emptyTool.result).toMatchObject({ isError: true });

    const oldImport = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const oldLive = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000 + 60_000).toISOString();
    await db.importReads([{ at: oldImport, temperatureF: 60, humidity: 30, co2Ppm: 500 }]);
    await db.insertRead({ at: oldLive, temperatureF: 61, humidity: 31, co2Ppm: 501 });
    const pruned = await db.pruneReads();
    // The Nov 11 overlap row is a live reading, and it is now older than the 30-day window too.
    expect(pruned.deleted).toBe(2);
    const kept = await pg.query<{ origin: string; granularity: string }>(
      `select origin, granularity from public.meter_reads where read_at = $1`,
      [oldImport],
    );
    expect(kept.rows[0]).toEqual({ origin: 'import', granularity: 'raw' });
  });

  it('answers day, month, and custom history ranges', async () => {
    const now = new Date('2026-11-12T16:00:00.000Z');
    const points = [
      { at: '2026-11-12T14:00:00.000Z', co2Ppm: 111 },
      { at: '2026-11-09T16:00:00.000Z', co2Ppm: 222 },
      { at: '2026-10-23T16:00:00.000Z', co2Ppm: 333 },
      { at: '2026-10-03T16:00:00.000Z', co2Ppm: 444 },
    ];
    for (const point of points) {
      await db.insertRead({ at: point.at, temperatureF: 70, humidity: 40, co2Ppm: point.co2Ppm });
    }
    const env = appEnv();
    const month = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'room_history', arguments: { span: 'month' } },
    }, { now: () => now });
    expect(JSON.parse(textOf(month)).reads.map((row: { co2Ppm: number }) => row.co2Ppm)).toEqual([333, 222, 111]);

    const custom = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'room_history',
        arguments: { since: '2026-10-01T00:00:00.000Z', until: '2026-10-10T00:00:00.000Z' },
      },
    }, { now: () => now });
    expect(JSON.parse(textOf(custom)).reads.map((row: { co2Ppm: number }) => row.co2Ppm)).toEqual([444]);

    const day = await handleHistory(
      new Request('http://local/history?span=day', { headers: appHeaders() }),
      { db, env, now: () => now },
    );
    expect((await day.json()).samples.map((row: { co2Ppm: number }) => row.co2Ppm)).toEqual([111]);

    const monthHttp = await handleHistory(
      new Request('http://local/history?span=month', { headers: appHeaders() }),
      { db, env, now: () => now },
    );
    expect((await monthHttp.json()).samples.map((row: { co2Ppm: number }) => row.co2Ppm)).toEqual([333, 222, 111]);
  });

  it('answers since and until windows with bounds and daily Eastern Time buckets', async () => {
    const env = appEnv();
    const history = (query: string) =>
      handleHistory(new Request(`http://local/history?${query}`, { headers: appHeaders() }), {
        db,
        env,
        now: () => new Date('2026-11-12T16:00:00.000Z'),
      });
    const empty = await (await history('since=2026-11-12T05:00:00.000Z&until=2026-11-13T04:59:59.999Z')).json();
    expect(empty).toMatchObject({ samples: [], changes: [], bucketSeconds: 300, firstAt: null, lastAt: null });

    const reads = [
      { at: '2025-11-22T14:05:00.000Z', temperatureF: 64 },
      { at: '2026-07-03T03:30:00.000Z', temperatureF: 90 },
      { at: '2026-07-03T04:30:00.000Z', temperatureF: 70 },
      { at: '2026-07-03T22:00:00.000Z', temperatureF: 72 },
      { at: '2026-11-01T05:30:00.000Z', temperatureF: 66 },
      { at: '2026-11-02T04:30:00.000Z', temperatureF: 68 },
      { at: '2026-11-02T05:30:00.000Z', temperatureF: 99 },
    ];
    for (const read of reads) {
      await db.insertRead({ at: read.at, temperatureF: read.temperatureF, humidity: 40, co2Ppm: 700 });
    }
    await db.insertChange({ at: '2026-11-01T12:00:00.000Z', setpoint: 66, source: 'schedule', label: 'Sleep · 66°' });
    await db.insertChange({ at: '2026-11-02T12:00:00.000Z', setpoint: 70, source: 'manual', label: 'Manual · 70°' });

    const fallBack = await history('since=2026-11-01T04:00:00.000Z&until=2026-11-02T04:59:59.999Z');
    expect(fallBack.status).toBe(200);
    const day = await fallBack.json();
    expect(Object.keys(day).sort()).toEqual(['bucketSeconds', 'changes', 'firstAt', 'lastAt', 'samples', 'since', 'until']);
    expect(day).toMatchObject({
      since: '2026-11-01T04:00:00.000Z',
      until: '2026-11-02T04:59:59.999Z',
      bucketSeconds: 300,
    });
    expect(Date.parse(day.firstAt)).toBe(Date.parse('2025-11-22T14:05:00.000Z'));
    expect(Date.parse(day.lastAt)).toBe(Date.parse('2026-11-02T05:30:00.000Z'));
    expect(day.samples.map((row: { temperatureF: number }) => row.temperatureF)).toEqual([66, 68]);
    expect(day.changes.map((row: { label: string }) => row.label)).toEqual(['Sleep · 66°']);

    const year = await (await history('since=2025-11-13T05:00:00.000Z&until=2026-11-13T04:59:59.999Z')).json();
    expect(year.bucketSeconds).toBe(86400);
    expect(
      year.samples.map((row: { at: string; temperatureF: number }) => [new Date(row.at).toISOString(), row.temperatureF]),
    ).toEqual([
      ['2025-11-22T05:00:00.000Z', 64],
      ['2026-07-02T04:00:00.000Z', 90],
      ['2026-07-03T04:00:00.000Z', 71],
      ['2026-11-01T04:00:00.000Z', 67],
      ['2026-11-02T05:00:00.000Z', 99],
    ]);

    const half = await history('since=2026-11-01T04:00:00.000Z');
    expect(half.status).toBe(400);
    expect((await half.json()).error).toContain('since and until');
    const backwards = await history('since=2026-11-02T00:00:00.000Z&until=2026-11-01T00:00:00.000Z');
    expect(backwards.status).toBe(400);
    const legacy = await (await history('span=month')).json();
    expect(Object.keys(legacy).sort()).toEqual(['changes', 'samples']);
    expect(legacy.changes).toHaveLength(2);
  });

  it('pages setpoint changes newest first with a cursor and keeps the span response', async () => {
    const env = appEnv();
    const start = Date.parse('2026-01-05T12:00:00.000Z');
    for (let index = 0; index < 52; index += 1) {
      await db.insertChange({
        at: new Date(start + index * 6 * 60 * 60 * 1000).toISOString(),
        setpoint: 60 + (index % 12),
        source: index % 3 === 0 ? 'schedule' : 'manual',
        label: `Change ${index}`,
      });
    }
    const tie = new Date(start + 51 * 6 * 60 * 60 * 1000).toISOString();
    await db.insertChange({ at: tie, setpoint: 71, source: 'manual', label: 'Change 52' });
    const page = (cursor: string | null, limit = '20') => {
      const params = new URLSearchParams({ view: 'changes', limit });
      if (cursor) {
        params.set('cursor', cursor);
      }
      return handleHistory(new Request(`http://local/history?${params.toString()}`, { headers: appHeaders() }), { db, env });
    };

    const labels: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const response = await page(cursor);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { changes: { label: string; at: string }[]; nextCursor: string | null };
      expect(Object.keys(body).sort()).toEqual(['changes', 'nextCursor']);
      sizes.push(body.changes.length);
      labels.push(...body.changes.map((change) => change.label));
      cursor = body.nextCursor;
      if (!cursor) {
        break;
      }
    }
    expect(sizes).toEqual([20, 20, 13]);
    expect(labels).toHaveLength(53);
    expect(new Set(labels).size).toBe(53);
    expect(labels.slice(0, 3)).toEqual(['Change 52', 'Change 51', 'Change 50']);
    expect(labels[labels.length - 1]).toBe('Change 0');

    const exact = await (await page(null, '53')).json();
    expect(exact.changes).toHaveLength(53);
    expect(exact.nextCursor).toBeNull();
    const clamped = await (await page(null, '5000')).json();
    expect(clamped.changes).toHaveLength(53);
    const tiny = await (await page(null, '0')).json();
    expect(tiny.changes).toHaveLength(1);
    const defaulted = await (await page(null, 'lots')).json();
    expect(defaulted.changes).toHaveLength(20);

    const bad = await page('not-a-cursor');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('cursor');
    const denied = await handleHistory(new Request('http://local/history?view=changes'), { db, env });
    expect(denied.status).toBe(401);

    const legacy = await handleHistory(new Request('http://local/history?span=day', { headers: appHeaders() }), {
      db,
      env,
      now: () => new Date(start + 52 * 6 * 60 * 60 * 1000),
    });
    const legacyBody = await legacy.json();
    expect(Object.keys(legacyBody).sort()).toEqual(['changes', 'samples']);
    expect(legacyBody.changes.map((change: { label: string }) => change.label).sort()).toEqual([
      'Change 48',
      'Change 49',
      'Change 50',
      'Change 51',
      'Change 52',
    ]);
  });

  it('keeps import-meter on the app key', async () => {
    const env = appEnv();
    const csv = 'Timestamp,Temperature(°F),Humidity(%),CO2\n2026-11-11 6:51 PM,70,47,740\n';
    const missing = await handleImportMeter(
      new Request('http://local/import-meter', {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv' },
        body: csv,
      }),
      { db, env },
    );
    expect(missing.status).toBe(401);
    const cron = await handleImportMeter(
      new Request('http://local/import-meter', {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv', 'x-setpoint-cron-secret': 'cron-placeholder' },
        body: csv,
      }),
      { db, env },
    );
    expect(cron.status).toBe(401);
    const imported = await handleImportMeter(
      new Request('http://local/import-meter', {
        method: 'POST',
        headers: { [APP_KEY_HEADER]: appKey, 'Content-Type': 'text/csv' },
        body: csv,
      }),
      { db, env },
    );
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({
      inserted: 1,
      duplicates: 0,
      skipped: 0,
      firstAt: '2026-11-11T23:51:00.000Z',
      lastAt: '2026-11-11T23:51:00.000Z',
    });
  });

  it('keeps separate heat and cool setpoints and refuses work while Off', async () => {
    await db.patchState(null, { systemMode: 'unknown', virtualSetpoint: 71 });
    const migrated = await db.readState();
    expect(migrated.heatSetpoint).toBe(71);
    expect(migrated.coolSetpoint).toBe(71);
    expect(migrated.systemMode).toBe('unknown');
    expect(migrated.virtualSetpoint).toBeNull();

    const named = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'recalibrate_mode', arguments: { mode: 'cool' } },
    });
    expect(textOf(named)).toContain('"systemMode":"cool"');
    expect((await db.readState()).virtualSetpoint).toBe(71);

    await db.patchState(null, { coolSetpoint: 74 });
    const cooled = await db.readState();
    expect(cooled.heatSetpoint).toBe(71);
    expect(cooled.virtualSetpoint).toBe(74);

    const presses: string[] = [];
    const off = await handleMcp(db, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'recalibrate_mode', arguments: { mode: 'off' } },
    });
    expect(textOf(off)).toContain('"setpoint":null');
    const refused = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'set_to', arguments: { temperatureF: 68 } } },
      { press: async () => { presses.push('temp'); } },
    );
    expect(refused.result).toMatchObject({ isError: true });
    expect(textOf(refused)).toMatch(/Off/);
    expect(presses).toEqual([]);
    expect((await db.readState()).coolSetpoint).toBe(74);
  });

  it('presses the mode bot the minimum number of times and shares the lease', async () => {
    await db.patchState(null, {
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      coolSetpoint: 74,
    });
    const presses: string[] = [];
    const moved = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'cool' } } },
      {
        armMs: 0,
        timing: fast,
        pressMode: async () => {
          presses.push('mode');
        },
      },
    );
    expect(presses).toEqual(['mode']);
    expect(textOf(moved)).toContain('"status":"done"');
    const state = await db.readState();
    expect(state.systemMode).toBe('cool');
    expect(state.virtualSetpoint).toBe(74);
    expect(state.heatSetpoint).toBe(70);

    expect(await db.acquireLease('other', 30)).toBe(true);
    const busy = await handleSetMode(
      new Request('http://local/set-mode', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ mode: 'heat' }),
      }),
      { db, env: appEnv(), timing: fast, pressDevice: async () => undefined },
    );
    expect(await busy.json()).toMatchObject({ status: 'busy' });
    await db.releaseLease('other');

    await db.patchState(null, { systemMode: 'unknown' });
    const blocked = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'heat' } } },
      { timing: fast, pressMode: async () => { presses.push('blocked'); } },
    );
    expect(textOf(blocked)).toContain('"status":"refused"');
    expect(presses).toEqual(['mode']);
  });

  it('logs set_mode to Off and the app mode button with no temperature', async () => {
    await db.patchState(null, {
      settings: { ...settings, modeStep: 1 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      systemMode: 'heat',
      heatSetpoint: 65,
      coolSetpoint: 74,
    });
    const moved = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'off' } } },
      {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: fast,
        pressMode: async () => undefined,
      },
    );
    expect(textOf(moved)).toContain('"status":"done"');
    expect((await db.readState()).systemMode).toBe('off');
    expect((await db.readState()).virtualSetpoint).toBeNull();

    await db.patchState(null, { systemMode: 'heat' });
    const app = await handleSetMode(
      new Request('http://local/set-mode', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ mode: 'off' }),
      }),
      {
        db,
        env: appEnv(),
        now: () => wednesdayMorning,
        timing: fast,
        pressDevice: async () => undefined,
      },
    );
    expect(await app.json()).toMatchObject({ status: 'done', systemMode: 'off' });

    const rows = await pg.query<{
      setpoint: number | null;
      source: string;
      label: string;
      from_mode: string | null;
      to_mode: string | null;
    }>(`select setpoint, source, label, from_mode, to_mode from public.setpoint_changes order by id`);
    expect(rows.rows).toEqual([
      { setpoint: null, source: 'mcp', label: 'Heat to Off', from_mode: 'heat', to_mode: 'off' },
      { setpoint: null, source: 'set-mode', label: 'Heat to Off', from_mode: 'heat', to_mode: 'off' },
    ]);
    await expect(
      pg.exec(`insert into public.setpoint_changes (setpoint, source, label) values (null, 'mcp', 'Missing modes')`),
    ).rejects.toThrow(/setpoint_changes_shape_check/);

    const page = await handleHistory(
      new Request('http://local/history?view=changes&limit=10', { headers: appHeaders() }),
      { db, env: appEnv() },
    );
    const body = (await page.json()) as {
      changes: { at: string; label: string; setpoint: number | null; source: string; fromMode: string | null; toMode: string | null }[];
    };
    expect(body.changes[0]).toMatchObject({
      setpoint: null,
      source: 'set-mode',
      label: 'Heat to Off',
      fromMode: 'heat',
      toMode: 'off',
    });
    expect(Date.parse(body.changes[0]?.at ?? '')).toBe(wednesdayMorning.getTime());
    expect(body.changes[1]).toMatchObject({ label: 'Heat to Off', setpoint: null, source: 'mcp', fromMode: 'heat', toMode: 'off' });
    expect(body.changes[0]?.label).not.toContain('°');
  });

  it('logs recalibrate_mode only when the mode changes', async () => {
    const env = appEnv();
    const call = (mode: string) =>
      handleRecalibrateMode(
        new Request('http://local/recalibrate-mode', {
          method: 'POST',
          headers: appHeaders(),
          body: JSON.stringify({ mode }),
        }),
        { db, env, now: () => wednesdayMorning },
      );
    const saved = await call('off');
    expect(saved.status).toBe(200);
    expect((await saved.json()).setpoint).toBeNull();
    const rows = await pg.query<{
      setpoint: number | null;
      source: string;
      label: string;
      from_mode: string | null;
      to_mode: string | null;
      changed_at: Date;
    }>(`select setpoint, source, label, from_mode, to_mode, changed_at from public.setpoint_changes order by id`);
    expect(rows.rows.map(({ setpoint, source, label, from_mode, to_mode }) => ({ setpoint, source, label, from_mode, to_mode }))).toEqual([
      { setpoint: null, source: 'recalibrated', label: 'Heat to Off', from_mode: 'heat', to_mode: 'off' },
    ]);
    expect(new Date(rows.rows[0]?.changed_at ?? 0).toISOString()).toBe(wednesdayMorning.toISOString());

    const same = await call('off');
    expect(same.status).toBe(200);
    const still = await pg.query<{ n: number }>(`select count(*)::int as n from public.setpoint_changes`);
    expect(still.rows[0]?.n).toBe(1);

    const cooled = await call('cool');
    expect(cooled.status).toBe(200);
    const labels = await pg.query<{ label: string; setpoint: number | null }>(
      `select label, setpoint from public.setpoint_changes order by id`,
    );
    expect(labels.rows).toEqual([
      { label: 'Heat to Off', setpoint: null },
      { label: 'Off to Cool', setpoint: null },
    ]);
  });

  it('records the thermostat mode on app presses, mcp nudges, and a temperature that follows a mode change', async () => {
    const env = appEnv();
    const when = (minutes: number) => () => new Date(wednesdayMorning.getTime() + minutes * 60_000);
    const pressed = await handlePress(
      new Request('http://local/press', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ target: 72, source: { kind: 'manual' } }),
      }),
      { db, env, now: when(0), timing: fast, pressDevice: async () => undefined },
    );
    expect((await pressed.json()).status).toBe('done');

    const nudge = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nudge', arguments: { direction: 'up' } } },
      { now: when(1), armMs: 0, timing: fast, press: async () => undefined },
    );
    expect(textOf(nudge)).toContain('"status":"done"');

    await db.patchState(null, {
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
    });
    const mode = await handleSetMode(
      new Request('http://local/set-mode', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ mode: 'cool' }),
      }),
      { db, env, now: when(2), timing: fast, pressDevice: async () => undefined },
    );
    expect(await mode.json()).toMatchObject({ status: 'done', systemMode: 'cool' });
    const follow = await handlePress(
      new Request('http://local/press', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ target: 72, source: { kind: 'manual' } }),
      }),
      { db, env, now: when(3), timing: fast, pressDevice: async () => undefined },
    );
    expect((await follow.json()).status).toBe('done');

    const rows = await pg.query<{ label: string; mode: string | null }>(
      `select label, mode from public.setpoint_changes order by id`,
    );
    expect(rows.rows).toEqual([
      { label: 'Manual · 71°', mode: 'heat' },
      { label: 'Manual · 72°', mode: 'heat' },
      { label: 'Manual · 73°', mode: 'heat' },
      { label: 'Heat to Cool', mode: null },
      { label: 'Manual · 71°', mode: 'cool' },
      { label: 'Manual · 72°', mode: 'cool' },
    ]);

    const page = await handleHistory(
      new Request('http://local/history?view=changes&limit=10', { headers: appHeaders() }),
      { db, env },
    );
    const listed = (await page.json()) as { changes: { label: string; mode: string | null }[] };
    expect(listed.changes[0]).toMatchObject({ label: 'Manual · 72°', mode: 'cool' });
    expect(listed.changes.find((change) => change.label === 'Heat to Cool')?.mode).toBeNull();

    const history = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'room_history', arguments: { span: 'day' } } },
      { now: when(3) },
    );
    const changes = JSON.parse(textOf(history)).changes as { label: string; mode: string | null }[];
    expect(changes.map((change) => change.mode)).toEqual(['heat', 'heat', 'heat', null, 'cool', 'cool']);
  });

  it('reports the step from the previous setpoint in the same mode, including across a page', async () => {
    const env = appEnv();
    const at = (minute: number) => new Date(wednesdayMorning.getTime() + minute * 60_000).toISOString();
    const rows = [
      { minute: 0, setpoint: 50, mode: null, label: 'Manual · 50°' },
      { minute: 1, setpoint: 63, mode: 'heat', label: 'Manual · 63°' },
      { minute: 2, setpoint: 64, mode: 'heat', label: 'Manual · 64°' },
      { minute: 3, setpoint: 65, mode: 'heat', label: 'Manual · 65°' },
      { minute: 5, setpoint: 66, mode: 'heat', label: 'Manual · 66°' },
      { minute: 6, setpoint: 67, mode: 'heat', label: 'Manual · 67°' },
      { minute: 7, setpoint: 67, mode: 'heat', label: 'Manual · 67° again' },
      { minute: 8, setpoint: 66, mode: 'heat', label: 'Manual · 66° down' },
      { minute: 9, setpoint: 65, mode: 'heat', label: 'Manual · 65° down' },
      { minute: 10, setpoint: 70, mode: 'cool', label: 'Manual · 70°' },
      { minute: 11, setpoint: 68, mode: 'cool', label: 'Manual · 68°' },
    ];
    for (const row of rows) {
      await db.insertChange({
        at: at(row.minute),
        setpoint: row.setpoint,
        source: 'manual',
        label: row.label,
        mode: row.mode,
      });
    }
    await db.insertChange({
      at: at(4),
      setpoint: null,
      source: 'set-mode',
      label: 'Heat to Cool',
      fromMode: 'heat',
      toMode: 'cool',
    });

    const page = await handleHistory(
      new Request('http://local/history?view=changes&limit=3', { headers: appHeaders() }),
      { db, env },
    );
    const listed = (await page.json()) as { changes: { label: string; step: number | null }[] };
    expect(listed.changes.map((change) => ({ label: change.label, step: change.step }))).toEqual([
      { label: 'Manual · 68°', step: -2 },
      { label: 'Manual · 70°', step: null },
      { label: 'Manual · 65° down', step: -1 },
    ]);

    const history = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'room_history', arguments: { span: 'day' } } },
      { now: () => new Date(wednesdayMorning.getTime() + 12 * 60_000) },
    );
    const changes = JSON.parse(textOf(history)).changes as { label: string; step: number | null }[];
    expect(changes.map((change) => ({ label: change.label, step: change.step }))).toEqual([
      { label: 'Manual · 50°', step: null },
      { label: 'Manual · 63°', step: null },
      { label: 'Manual · 64°', step: 1 },
      { label: 'Manual · 65°', step: 1 },
      { label: 'Heat to Cool', step: null },
      { label: 'Manual · 66°', step: 1 },
      { label: 'Manual · 67°', step: 1 },
      { label: 'Manual · 67° again', step: 0 },
      { label: 'Manual · 66° down', step: -1 },
      { label: 'Manual · 65° down', step: -1 },
      { label: 'Manual · 70°', step: null },
      { label: 'Manual · 68°', step: -2 },
    ]);
  });

  it('backfills a temperature row from an earlier mode change and leaves the rest empty', async () => {
    await pg.exec(`
      insert into public.setpoint_changes (changed_at, setpoint, source, label) values
        ('2026-11-01T15:00:00Z', 68, 'manual', 'Before');
      insert into public.setpoint_changes (changed_at, setpoint, source, label) values
        ('2026-11-02T15:00:00Z', 69, 'manual', 'Same instant before mode');
      insert into public.setpoint_changes (changed_at, setpoint, source, label, from_mode, to_mode) values
        ('2026-11-02T15:00:00Z', null, 'set-mode', 'Heat to Cool', 'heat', 'cool');
      insert into public.setpoint_changes (changed_at, setpoint, source, label) values
        ('2026-11-02T15:00:00Z', 70, 'manual', 'Same instant after mode'),
        ('2026-11-03T15:00:00Z', 71, 'manual', 'While cool');
      insert into public.setpoint_changes (changed_at, setpoint, source, label, mode) values
        ('2026-11-03T16:00:00Z', 74, 'manual', 'Already set', 'heat');
      insert into public.setpoint_changes (changed_at, setpoint, source, label) values
        ('2026-11-04T15:00:00Z', 72, 'manual', 'Before off');
      insert into public.setpoint_changes (changed_at, setpoint, source, label, from_mode, to_mode) values
        ('2026-11-04T15:00:00Z', null, 'set-mode', 'Cool to Off', 'cool', 'off');
      insert into public.setpoint_changes (changed_at, setpoint, source, label) values
        ('2026-11-05T15:00:00Z', 60, 'manual', 'While off');
    `);
    await pg.exec(`
      update public.setpoint_changes as row
      set mode = picked.to_mode
      from (
        select later.id, (
          select earlier.to_mode
          from public.setpoint_changes as earlier
          where earlier.setpoint is null
            and earlier.to_mode in ('heat', 'off', 'cool')
            and earlier.changed_at <= later.changed_at
          order by earlier.changed_at desc, earlier.id desc
          limit 1
        ) as to_mode
        from public.setpoint_changes as later
        where later.setpoint is not null
          and later.mode is null
      ) as picked
      where row.id = picked.id
        and picked.to_mode is not null;
    `);
    const rows = await pg.query<{ label: string; mode: string | null }>(
      `select label, mode from public.setpoint_changes order by id`,
    );
    expect(rows.rows).toEqual([
      { label: 'Before', mode: null },
      { label: 'Same instant before mode', mode: 'cool' },
      { label: 'Heat to Cool', mode: null },
      { label: 'Same instant after mode', mode: 'cool' },
      { label: 'While cool', mode: 'cool' },
      { label: 'Already set', mode: 'heat' },
      { label: 'Before off', mode: 'off' },
      { label: 'Cool to Off', mode: null },
      { label: 'While off', mode: 'off' },
    ]);
    await expect(
      pg.exec(`insert into public.setpoint_changes (setpoint, source, label, mode) values (70, 'manual', 'Bad', 'unknown')`),
    ).rejects.toThrow(/setpoint_changes_shape_check/);
    await expect(
      pg.exec(`insert into public.setpoint_changes (setpoint, source, label, from_mode, to_mode, mode) values (null, 'set-mode', 'Heat to Off', 'heat', 'off', 'heat')`),
    ).rejects.toThrow(/setpoint_changes_shape_check/);
  });

  it('sets the mode step, keeps the other settings, and reports it from status', async () => {
    const call = (step: unknown) =>
      handleMcp(db, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'set_mode_step', arguments: { step } },
      });
    const stored = async () => {
      const rows = await pg.query<{ settings: unknown }>('select settings from public.shared_state where id = 1');
      const value = rows.rows[0]?.settings;
      return (typeof value === 'string' ? JSON.parse(value) : value) as {
        step: number;
        delayMs: number;
        minF: number;
        maxF: number;
        pressCap: number;
        wakeFirst: boolean;
        modeStep: number;
      };
    };

    const listed = await handleMcp(db, { jsonrpc: '2.0', id: 9, method: 'tools/list' });
    const tools = (listed.result as { tools: { name: string; description: string; inputSchema: { properties: { step?: { enum?: number[] } } } }[] }).tools;
    expect(tools.find((item) => item.name === 'set_mode_step')?.inputSchema.properties.step?.enum).toEqual([1, 2]);
    expect(tools.find((item) => item.name === 'status')?.description).toContain('mode step');

    const one = await call(1);
    expect(JSON.parse(textOf(one))).toEqual({ modeStep: 1 });
    expect(await stored()).toEqual({ ...settings, modeStep: 1 });
    const status = JSON.parse(
      textOf(await handleMcp(db, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'status', arguments: {} } })),
    ) as { modeStep: number };
    expect(status.modeStep).toBe(1);

    const two = await call(2);
    expect(JSON.parse(textOf(two))).toEqual({ modeStep: 2 });
    expect(await stored()).toEqual(settings);

    const bad = await call(3);
    expect(bad.result).toMatchObject({ isError: true });
    expect(textOf(bad)).toContain('1 or 2');
    expect((await stored()).modeStep).toBe(2);
  });

  it('reads bot batteries once and reports a low battery', async () => {
    await db.patchState(null, {
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
    });
    let reads = 0;
    const readBattery = async (id: string) => {
      reads += 1;
      if (id === 'mode') {
        return 18;
      }
      return 80;
    };
    const first = await handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: {} } },
      { readBattery },
    );
    const body = JSON.parse(textOf(first)) as { batteries: { mode: number }; lowBattery: string[]; systemMode: string };
    expect(body.systemMode).toBe('heat');
    expect(body.batteries.mode).toBe(18);
    expect(body.lowBattery).toEqual(['mode']);
    expect(reads).toBe(3);
    await handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'status', arguments: {} } },
      { readBattery, now: () => new Date() },
    );
    expect(reads).toBe(3);

    const saved = await handleRecalibrateMode(
      new Request('http://local/recalibrate-mode', {
        method: 'POST',
        headers: appHeaders(),
        body: JSON.stringify({ mode: 'heat' }),
      }),
      { db, env: appEnv() },
    );
    expect(saved.status).toBe(200);
  });

  it('finishes mode change before running an immediate temp change against the new mode', async () => {
    await db.patchState(null, {
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      systemMode: 'heat',
      heatSetpoint: 66,
      coolSetpoint: 74,
      virtualSetpoint: 66,
    });
    const order: string[] = [];
    let releaseMode: () => void = () => undefined;
    const modePaused = new Promise<void>((resolve) => {
      releaseMode = resolve;
    });
    let modeEntered = false;
    let notifyModeEntered: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      notifyModeEntered = resolve;
    });

    const modeCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'cool' } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        pressMode: async () => {
          order.push('mode');
          modeEntered = true;
          notifyModeEntered();
          await modePaused;
        },
      },
    );
    await entered;
    expect(modeEntered).toBe(true);

    const nudgeCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nudge', arguments: { direction: 'up' } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        press: async (direction) => {
          order.push(direction);
        },
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(order).toEqual(['mode']);
    releaseMode();

    const [modeRes, nudgeRes] = await Promise.all([modeCall, nudgeCall]);
    expect(textOf(modeRes)).toContain('"status":"done"');
    expect(textOf(nudgeRes)).toContain('"status":"done"');
    expect(order).toEqual(['mode', 'up']);
    const after = await db.readState();
    expect(after.systemMode).toBe('cool');
    expect(after.coolSetpoint).toBe(75);
    expect(after.heatSetpoint).toBe(66);
    expect(after.virtualSetpoint).toBe(75);
  });

  it('finishes an in-flight temp change before switching mode', async () => {
    await db.patchState(null, {
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      systemMode: 'heat',
      heatSetpoint: 66,
      coolSetpoint: 74,
      virtualSetpoint: 66,
    });
    const order: string[] = [];
    let releaseTemp: () => void = () => undefined;
    const tempPaused = new Promise<void>((resolve) => {
      releaseTemp = resolve;
    });
    let notifyTempEntered: () => void = () => undefined;
    const tempEntered = new Promise<void>((resolve) => {
      notifyTempEntered = resolve;
    });

    const tempCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_to', arguments: { temperatureF: 68 } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        press: async (direction) => {
          order.push(direction);
          if (order.length === 1) {
            notifyTempEntered();
            await tempPaused;
          }
        },
      },
    );
    await tempEntered;

    const modeCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'cool' } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        pressMode: async () => {
          order.push('mode');
        },
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(order).toEqual(['up']);
    releaseTemp();

    const [tempRes, modeRes] = await Promise.all([tempCall, modeCall]);
    expect(textOf(tempRes)).toContain('"status":"done"');
    expect(textOf(modeRes)).toContain('"status":"done"');
    expect(order).toEqual(['up', 'up', 'mode']);
    const after = await db.readState();
    expect(after.systemMode).toBe('cool');
    expect(after.heatSetpoint).toBe(68);
    expect(after.coolSetpoint).toBe(74);
    expect(after.virtualSetpoint).toBe(74);
  });

  it('completes mode to Off and cleanly refuses a queued temp change', async () => {
    await db.patchState(null, {
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      systemMode: 'heat',
      heatSetpoint: 66,
      coolSetpoint: 74,
      virtualSetpoint: 66,
    });
    const order: string[] = [];
    let releaseMode: () => void = () => undefined;
    const modePaused = new Promise<void>((resolve) => {
      releaseMode = resolve;
    });
    let notifyModeEntered: () => void = () => undefined;
    const modeEntered = new Promise<void>((resolve) => {
      notifyModeEntered = resolve;
    });

    const modeCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_mode', arguments: { mode: 'off' } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        pressMode: async () => {
          order.push('mode');
          if (order.length === 1) {
            notifyModeEntered();
            await modePaused;
          }
        },
      },
    );
    await modeEntered;

    const nudgeCall = handleMcp(
      db,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nudge', arguments: { direction: 'up' } } },
      {
        armMs: 0,
        timing: { sleep: async () => false },
        press: async (direction) => {
          order.push(direction);
        },
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseMode();

    const [modeRes, nudgeRes] = await Promise.all([modeCall, nudgeCall]);
    expect(textOf(modeRes)).toContain('"status":"done"');
    expect(nudgeRes.result).toMatchObject({ isError: true });
    expect(textOf(nudgeRes)).toMatch(/Off/);
    expect(order).toEqual(['mode', 'mode']);
    const after = await db.readState();
    expect(after.systemMode).toBe('off');
    expect(after.heatSetpoint).toBe(66);
    expect(after.virtualSetpoint).toBeNull();
    const modeChanges = await pg.query<{ setpoint: number | null; source: string; label: string }>(
      `select setpoint, source, label from public.setpoint_changes order by id`,
    );
    expect(modeChanges.rows).toEqual([
      { setpoint: null, source: 'mcp', label: 'Heat to Cool' },
      { setpoint: null, source: 'mcp', label: 'Cool to Off' },
    ]);
  });

  it('defers a scheduled tick while a mode change holds the lease', async () => {
    const dueEvent = {
      id: 'wake-due',
      label: 'Wake',
      hour: 10,
      minute: 0,
      targetF: 72,
      days: [3],
      enabled: true,
    };
    await db.patchState(null, {
      mode: 'live',
      settings: { ...settings, modeStep: 2 },
      deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
      systemMode: 'heat',
      heatSetpoint: 66,
      coolSetpoint: 74,
      virtualSetpoint: 66,
      events: [dueEvent],
      catchupFrom: '2026-11-11T14:55:00.000Z',
    });
    expect(await db.acquireLease('app', 30)).toBe(true);
    const presses: string[] = [];
    const outcome = await runSchedulerTick(db, {
      now: () => wednesdayMorning,
      timing: fast,
      pressMode: noModePress,
      press: async (direction) => {
        presses.push(direction);
      },
    });
    expect(outcome).toEqual({ apply: null, note: null, notifyCheck: false });
    expect(presses).toEqual([]);
    await db.releaseLease('app');
    const afterRelease = await runSchedulerTick(db, {
      now: () => wednesdayMorning,
      timing: fast,
      pressMode: noModePress,
      press: async (direction) => {
        presses.push(direction);
      },
    });
    expect(afterRelease.apply).toMatch(/Wake/);
    expect(presses).toHaveLength(6);
  });

  describe('schedule event mode', () => {
    const eightThirty = new Date('2026-11-11T13:30:00.000Z');

    function simulatedDevice(start: { mode: KnownMode; heat: number; cool: number; step: 1 | 2 }) {
      const device = {
        mode: start.mode,
        heat: start.heat,
        cool: start.cool,
        modePresses: 0,
        tempPresses: [] as string[],
      };
      let loseNext = false;
      return {
        device,
        loseNext() {
          loseNext = true;
        },
        async pressMode() {
          if (loseNext) {
            loseNext = false;
            throw new PressOutcomeError('The response was lost.', 'ambiguous');
          }
          device.mode = advanceMode(device.mode, start.step);
          device.modePresses += 1;
        },
        async press(direction: 'up' | 'down') {
          if (device.mode === 'off') {
            throw new Error('temperature press while Off');
          }
          if (loseNext) {
            loseNext = false;
            throw new PressOutcomeError('The response was lost.', 'ambiguous');
          }
          if (device.mode === 'heat') {
            device.heat += direction === 'up' ? 1 : -1;
          } else {
            device.cool += direction === 'up' ? 1 : -1;
          }
          device.tempPresses.push(direction);
        },
      };
    }

    async function storedRow() {
      const rows = await pg.query<{ system_mode: string; heat_setpoint: number | null; cool_setpoint: number | null; events: unknown }>(
        'select system_mode, heat_setpoint, cool_setpoint, events from public.shared_state where id = 1',
      );
      const row = rows.rows[0];
      if (!row) {
        throw new Error('shared_state row missing');
      }
      const events = typeof row.events === 'string' ? JSON.parse(row.events) : row.events;
      return { ...row, events };
    }

    async function arm(
      events: Record<string, unknown>[],
      extra: { systemMode?: KnownMode; modeStep?: 1 | 2; heat?: number; cool?: number } = {},
    ) {
      const systemMode = extra.systemMode ?? 'heat';
      const heat = extra.heat ?? 70;
      const cool = extra.cool ?? 74;
      await db.patchState(null, {
        mode: 'live',
        settings: { ...settings, modeStep: extra.modeStep ?? 2 },
        deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
        systemMode,
        heatSetpoint: heat,
        coolSetpoint: cool,
        events,
        records: [],
        schedulePhase: 'armed',
        catchupFrom: '2026-11-11T11:00:00.000Z',
      });
    }

    it('skips the mode press when the thermostat is already in that mode, then sets the temperature', async () => {
      const sim = simulatedDevice({ mode: 'heat', heat: 70, cool: 74, step: 2 });
      await arm([{ id: 'morning', label: 'Morning', hour: 8, minute: 0, targetF: 72, days: [3], enabled: true, mode: 'heat' }]);
      const gapStart = gaps.length;
      const outcome = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: fast,
        pressMode: sim.pressMode,
        press: sim.press,
      });
      expect(gaps.slice(gapStart)).toEqual([PRESS_SPACING_MS.up]);
      expect(outcome).toMatchObject({ apply: 'Morning', notifyCheck: false });
      expect(sim.device.modePresses).toBe(0);
      expect(sim.device.tempPresses).toEqual(['up', 'up']);
      expect(sim.device).toMatchObject({ mode: 'heat', heat: 72, cool: 74 });
      const row = await storedRow();
      expect(row).toMatchObject({ system_mode: 'heat', heat_setpoint: 72, cool_setpoint: 74 });
      expect(row.events[0].mode).toBe('heat');
      const logged = await pg.query<{ label: string; mode: string | null }>(
        `select label, mode from public.setpoint_changes order by id`,
      );
      expect(logged.rows).toEqual([
        { label: 'Schedule · 71°', mode: 'heat' },
        { label: 'Schedule · 72°', mode: 'heat' },
      ]);
    });

    it('switches mode before setting that mode setpoint', async () => {
      const sim = simulatedDevice({ mode: 'heat', heat: 70, cool: 74, step: 2 });
      await arm([{ id: 'evening', label: 'Evening', hour: 8, minute: 0, targetF: 76, days: [3], enabled: true, mode: 'cool' }]);
      const steps: string[] = [];
      const outcome = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: {
          sleep: async (ms) => {
            steps.push(`sleep ${ms}`);
            return false;
          },
        },
        pressMode: async () => {
          steps.push('mode');
          await sim.pressMode();
        },
        press: async (direction) => {
          steps.push(direction);
          await sim.press(direction);
        },
      });
      expect(steps).toEqual(['mode', `sleep ${MODE_PRESS_SPACING_MS}`, 'up', `sleep ${PRESS_SPACING_MS.up}`, 'up']);
      expect(outcome.notifyCheck).toBe(false);
      expect(sim.device.modePresses).toBe(1);
      expect(sim.device.tempPresses).toEqual(['up', 'up']);
      expect(sim.device).toMatchObject({ mode: 'cool', heat: 70, cool: 76 });
      const row = await storedRow();
      expect(row).toMatchObject({ system_mode: 'cool', heat_setpoint: 70, cool_setpoint: 76 });
      const logged = await pg.query<{ label: string; mode: string | null }>(
        `select label, mode from public.setpoint_changes order by id`,
      );
      expect(logged.rows).toEqual([
        { label: 'Heat to Cool', mode: null },
        { label: 'Schedule · 75°', mode: 'cool' },
        { label: 'Schedule · 76°', mode: 'cool' },
      ]);
    });

    it('switches to Off and presses no temperature buttons', async () => {
      const sim = simulatedDevice({ mode: 'heat', heat: 70, cool: 74, step: 1 });
      await arm(
        [{ id: 'away', label: 'Away', hour: 8, minute: 0, targetF: 80, days: [3], enabled: true, mode: 'off' }],
        { modeStep: 1 },
      );
      const outcome = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: fast,
        pressMode: sim.pressMode,
        press: sim.press,
      });
      expect(outcome).toMatchObject({ apply: 'Away', notifyCheck: false });
      expect(sim.device.modePresses).toBe(1);
      expect(sim.device.tempPresses).toEqual([]);
      expect(sim.device.mode).toBe('off');
      const row = await storedRow();
      expect(row.system_mode).toBe('off');
      expect(row.heat_setpoint).toBe(70);
      expect(row.cool_setpoint).toBe(74);
      const state = await db.readState();
      expect(state.virtualSetpoint).toBeNull();
      expect(state.records.find((record) => record.label === 'Away')?.message).toContain('No temperature presses');
      expect(state.schedulePhase).toBe('armed');
      const changes = await pg.query<{
        setpoint: number | null;
        source: string;
        label: string;
        from_mode: string | null;
        to_mode: string | null;
        changed_at: Date;
      }>(`select setpoint, source, label, from_mode, to_mode, changed_at from public.setpoint_changes order by id`);
      expect(changes.rows.map(({ setpoint, source, label, from_mode, to_mode }) => ({ setpoint, source, label, from_mode, to_mode }))).toEqual([
        { setpoint: null, source: 'schedule', label: 'Heat to Off', from_mode: 'heat', to_mode: 'off' },
      ]);
      expect(new Date(changes.rows[0]?.changed_at ?? 0).toISOString()).toBe(eightThirty.toISOString());
    });

    it('stops on a lost mode press, leaves later schedules armed, and applies only the latest missed change', async () => {
      const sim = simulatedDevice({ mode: 'heat', heat: 70, cool: 74, step: 2 });
      sim.loseNext();
      await arm([
        { id: 'early', label: 'Early', hour: 8, minute: 0, targetF: 76, days: [3], enabled: true, mode: 'cool' },
        { id: 'later', label: 'Later', hour: 9, minute: 0, targetF: 72, days: [3], enabled: true },
      ]);
      const lost = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: fast,
        pressMode: sim.pressMode,
        press: sim.press,
      });
      expect(lost.notifyCheck).toBe(true);
      expect(sim.device.modePresses).toBe(0);
      expect(sim.device.tempPresses).toEqual([]);
      expect(sim.device.mode).toBe('heat');
      const afterLost = await db.readState();
      expect(afterLost.schedulePhase).toBe('armed');
      expect(afterLost.systemMode).toBe('heat');
      expect(afterLost.records.find((record) => record.label === 'Early')).toMatchObject({ status: 'ambiguous' });
      expect(afterLost.records.find((record) => record.label === 'Early')?.message).toContain('Later schedules still run');

      const later = await runSchedulerTick(db, {
        now: () => wednesdayMorning,
        timing: fast,
        pressMode: sim.pressMode,
        press: sim.press,
      });
      expect(later.notifyCheck).toBe(false);
      const afterLater = await db.readState();
      expect(afterLater.records.find((record) => record.label === 'Early')?.status).toBe('ambiguous');
      expect(afterLater.records.find((record) => record.label === 'Later')?.status).toBe('done-late');
      expect(afterLater.schedulePhase).toBe('armed');
      expect(sim.device.modePresses).toBe(0);
      expect(sim.device.tempPresses).toEqual(['up', 'up']);
      expect(sim.device).toMatchObject({ mode: 'heat', heat: 72, cool: 74 });
      expect((await storedRow()).heat_setpoint).toBe(72);

      const both = simulatedDevice({ mode: 'heat', heat: 70, cool: 74, step: 2 });
      await arm([
        { id: 'first', label: 'First', hour: 7, minute: 0, targetF: 60, days: [3], enabled: true, mode: 'off' },
        { id: 'second', label: 'Second', hour: 9, minute: 0, targetF: 74, days: [3], enabled: true, mode: 'cool' },
      ]);
      const latest = await runSchedulerTick(db, {
        now: () => wednesdayMorning,
        timing: fast,
        pressMode: both.pressMode,
        press: both.press,
      });
      expect(latest.note).toBe('First was missed, applied Second.');
      expect(both.device.modePresses).toBe(1);
      expect(both.device.tempPresses).toEqual([]);
      expect(both.device).toMatchObject({ mode: 'cool', heat: 70, cool: 74 });
      const state = await db.readState();
      expect(state.records.find((record) => record.label === 'First')?.status).toBe('missed');
      expect(state.systemMode).toBe('cool');
    });

    it('leaves an Off thermostat alone until an event names a mode', async () => {
      await arm([{ id: 'plain', label: 'Plain', hour: 8, minute: 0, targetF: 72, days: [3], enabled: true }], { systemMode: 'off' });
      const quiet = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: fast,
        pressMode: async () => {
          throw new Error('no mode on this event');
        },
        press: async () => {
          throw new Error('no temperature while Off');
        },
      });
      expect(quiet.apply).toBeNull();
      expect(quiet.note).toContain('Off');
      expect((await db.readState()).records).toEqual([]);

      const sim = simulatedDevice({ mode: 'off', heat: 70, cool: 74, step: 2 });
      await arm(
        [{ id: 'return', label: 'Return', hour: 8, minute: 0, targetF: 72, days: [3], enabled: true, mode: 'heat' }],
        { systemMode: 'off' },
      );
      const outcome = await runSchedulerTick(db, {
        now: () => eightThirty,
        timing: fast,
        pressMode: sim.pressMode,
        press: sim.press,
      });
      expect(outcome.apply).toBe('Return');
      expect(sim.device.modePresses).toBe(1);
      expect(sim.device.tempPresses).toEqual(['up', 'up']);
      expect(sim.device).toMatchObject({ mode: 'heat', heat: 72 });
      expect((await storedRow()).system_mode).toBe('heat');
    });

    it('accepts mode on edit_schedule, returns it from show_schedule, and checks the stored events', async () => {
      const listed = await handleMcp(db, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const tools = (listed.result as { tools: { name: string; inputSchema: { properties: Record<string, { enum?: unknown[] }> } }[] }).tools;
      expect(tools.find((tool) => tool.name === 'edit_schedule')?.inputSchema.properties.mode?.enum).toEqual(['heat', 'cool', 'off', null]);

      await db.patchState(null, { catchupFrom: '2026-11-01T00:00:00.000Z' });
      const call = (id: number, args: Record<string, unknown>) =>
        handleMcp(
          db,
          { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'edit_schedule', arguments: args } },
          { now: () => wednesdayMorning },
        );
      const created = await call(2, {
        eventId: 'evening',
        label: 'Evening',
        hour: 18,
        minute: 30,
        targetF: 68,
        days: [1, 2, 3, 4, 5],
        mode: 'heat',
      });
      const createdBody = JSON.parse(textOf(created)) as { events: { id: string; mode?: string }[]; catchupFrom: string };
      expect(createdBody.catchupFrom).toContain('2026-11-01');
      expect(createdBody.events.find((event) => event.id === 'evening')?.mode).toBe('heat');
      const shown = JSON.parse(textOf(await handleMcp(db, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'show_schedule', arguments: {} },
      }))) as { events: { id: string; mode?: string }[]; summary: string[] };
      expect(shown.events.find((event) => event.id === 'evening')?.mode).toBe('heat');
      expect(shown.summary.find((line) => line.startsWith('Evening'))).toContain('Heat');
      const row = await storedRow();
      expect(row.events.find((event: { id: string }) => event.id === 'evening').mode).toBe('heat');

      const renamed = await call(4, { eventId: 'evening', label: 'Evening heat' });
      const renamedBody = JSON.parse(textOf(renamed)) as { events: { id: string; mode?: string; label: string }[]; catchupFrom: string };
      expect(renamedBody.catchupFrom).toContain('2026-11-01');
      expect(renamedBody.events.find((event) => event.id === 'evening')).toMatchObject({ label: 'Evening heat', mode: 'heat' });

      const cooled = await call(5, { eventId: 'evening', mode: 'cool' });
      expect(Date.parse(JSON.parse(textOf(cooled)).catchupFrom)).toBe(wednesdayMorning.getTime());
      expect(JSON.parse(textOf(cooled)).events.find((event: { id: string }) => event.id === 'evening').mode).toBe('cool');

      await db.patchState(null, { catchupFrom: '2026-11-01T00:00:00.000Z' });
      const cleared = await call(6, { eventId: 'evening', mode: null });
      const clearedEvent = JSON.parse(textOf(cleared)).events.find((event: { id: string }) => event.id === 'evening');
      expect(clearedEvent.mode).toBeUndefined();
      expect(JSON.parse(textOf(cleared)).catchupFrom).not.toContain('2026-11-01');
      expect((await storedRow()).events.find((event: { id: string }) => event.id === 'evening').mode).toBeUndefined();

      const invalid = await call(7, { eventId: 'evening', mode: 'fan' });
      expect((invalid.result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(invalid)).toContain('heat, cool, or off');
    });

    it('runs an event with a mode now, and stops when that mode press is lost or unmapped', async () => {
      await db.patchState(null, {
        settings: { ...settings, modeStep: 2 },
        deviceMap: { up: bot('up'), down: bot('down'), mode: bot('mode'), meter: { ...bot('meter'), deviceType: 'Meter' } },
        systemMode: 'heat',
        heatSetpoint: 70,
        coolSetpoint: 70,
        virtualSetpoint: 70,
      });
      await editScheduleEvent(db, 'default-wake', { mode: 'cool' }, wednesdayMorning);
      const presses: string[] = [];
      const ran = await handleMcp(db, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { eventId: 'default-wake' } },
      }, {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: fast,
        press: async (direction) => {
          presses.push(direction);
        },
        pressMode: async () => {
          presses.push('mode');
        },
      });
      const body = JSON.parse(textOf(ran)) as { status: string; modeNote: { kind: string; mode: string }; step: string };
      expect(body.status).toBe('done');
      expect(body.modeNote).toEqual({ kind: 'switched', mode: 'cool' });
      expect(body.step).toBe('mode');
      expect(presses).toEqual(['mode']);
      expect((await db.readState()).systemMode).toBe('cool');

      await db.patchState(null, { systemMode: 'heat', coolSetpoint: 71, records: [], virtualSetpoint: 70 });
      const steps: string[] = [];
      const changed = await handleMcp(db, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { eventId: 'default-wake' } },
      }, {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: {
          sleep: async (ms) => {
            steps.push(`sleep ${ms}`);
            return false;
          },
        },
        press: async (direction) => {
          steps.push(direction);
        },
        pressMode: async () => {
          steps.push('mode');
        },
      });
      const changedBody = JSON.parse(textOf(changed)) as { status: string; step: string };
      expect(changedBody.status).toBe('done');
      expect(changedBody.step).toBe('temperature');
      expect(steps).toEqual(['mode', `sleep ${MODE_PRESS_SPACING_MS}`, 'down']);

      await db.patchState(null, { systemMode: 'heat', records: [], virtualSetpoint: 70 });
      const lost = await handleMcp(db, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { eventId: 'default-wake' } },
      }, {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: fast,
        press: async () => {
          throw new Error('temperature waits');
        },
        pressMode: async () => {
          throw new PressOutcomeError('The response was lost.', 'ambiguous');
        },
      });
      const lostBody = JSON.parse(textOf(lost)) as { status: string; notifyCheck: boolean };
      expect(lostBody.status).toBe('ambiguous');
      expect(lostBody.notifyCheck).toBe(true);
      expect((await db.readState()).systemMode).toBe('heat');

      const unmapped = await handleMcp(db, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { eventId: 'default-wake' } },
      }, {
        now: () => wednesdayMorning,
        armMs: 0,
        timing: fast,
        press: async () => undefined,
      });
      expect(textOf(unmapped)).toContain('Map the mode bot');
    });

    it('refuses a schedule tick outside live mode and rejects a bad event mode', async () => {
      await db.patchState(null, { mode: 'demo' });
      const quiet = await runSchedulerTick(db, {
        now: () => wednesdayMorning,
        timing: fast,
        press: async () => {
          throw new Error('demo does not press');
        },
        pressMode: async () => {
          throw new Error('demo does not press');
        },
      });
      expect(quiet).toEqual({ apply: null, note: null, notifyCheck: false });
      await expect(editScheduleEvent(db, 'default-wake', { mode: 'fan' as 'heat' })).rejects.toThrow(/heat, cool, or off/);
      await expect(editScheduleEvent(db, 'new-event', { mode: 'heat' })).rejects.toThrow(/label, hour, minute/);
    });

    it('rejects an event mode outside heat, cool, and off', async () => {
      await expect(
        pg.exec(`update public.shared_state set events = '[{"id":"bad","mode":"fan"}]'::jsonb where id = 1`),
      ).rejects.toThrow(/shared_state_events_mode_check/);
      await pg.exec(
        `update public.shared_state set events = '[{"id":"plain"},{"id":"heat","mode":"heat"},{"id":"empty","mode":null}]'::jsonb where id = 1`,
      );
      const row = await storedRow();
      expect(row.events.map((event: { mode?: string | null }) => event.mode ?? null)).toEqual([null, 'heat', null]);
    });
  });
});

describe('rest client', () => {
  it('calls the service-role RPC with the function arguments', async () => {
    const calls: { url: string; body: string; authorization: string }[] = [];
    const db = createRestDb({
      url: 'http://db.local',
      serviceRoleKey: 'service-placeholder',
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          body: String(init?.body ?? ''),
          authorization: headers.get('authorization') ?? '',
        });
        if (String(input).endsWith('/read_shared_state')) {
          return new Response(JSON.stringify({
            version: 1,
            virtualSetpoint: 70,
            catchupFrom: null,
            mode: 'live',
            hold: null,
            settings,
            deviceMap: { up: null, down: null, meter: null },
            presets: [],
            events: [],
            records: [],
            schedulePhase: 'armed',
            catchupNote: null,
            roomLabel: 'Home',
          }));
        }
        if (String(input).endsWith('/import_meter_reads')) {
          return new Response(JSON.stringify({ inserted: 1 }));
        }
        if (String(input).endsWith('/meter_read_bounds')) {
          return new Response(JSON.stringify({ firstAt: '2025-11-22T14:05:00+00:00', lastAt: null }));
        }
        if (
          String(input).endsWith('/list_meter_reads') ||
          String(input).endsWith('/list_setpoint_changes') ||
          String(input).endsWith('/list_setpoint_changes_page')
        ) {
          return new Response('[]');
        }
        return new Response('true');
      },
    });
    const state = await db.readState();
    expect(state.virtualSetpoint).toBe(70);
    expect(calls[0]?.url).toBe('http://db.local/rest/v1/rpc/read_shared_state');
    expect(calls[0]?.authorization).toBe('Bearer service-placeholder');
    await db.acquireLease('scheduler', 180);
    expect(calls[1]?.url).toContain('/acquire_press_lease');
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({ p_owner: 'scheduler', p_ttl_seconds: 180 });
    const inserted = await db.importReads([
      { at: '2026-04-21T17:39:04.000Z', temperatureF: 78.6, humidity: 44, co2Ppm: 677 },
    ]);
    expect(inserted).toBe(1);
    const importCall = calls.find((call) => call.url.endsWith('/import_meter_reads'));
    expect(JSON.parse(importCall?.body ?? '{}').p_rows).toEqual([
      { at: '2026-04-21T17:39:04.000Z', temperatureF: 78.6, humidity: 44, co2Ppm: 677 },
    ]);
    await db.listReads('2026-04-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z', 7200);
    const listCall = calls.find((call) => call.url.endsWith('/list_meter_reads'));
    expect(JSON.parse(listCall?.body ?? '{}')).toEqual({
      p_since: '2026-04-01T00:00:00.000Z',
      p_until: '2026-05-01T00:00:00.000Z',
      p_bucket_seconds: 7200,
    });
    const firstPage = await db.listChangesPage(null, 15);
    expect(firstPage).toEqual({ changes: [], more: false });
    await db.listChangesPage({ at: '2026-04-21T17:39:04+00:00', id: 42 }, 15);
    const pageCalls = calls.filter((call) => call.url.endsWith('/list_setpoint_changes_page'));
    expect(pageCalls.map((call) => JSON.parse(call.body))).toEqual([
      { p_before_at: null, p_before_id: null, p_limit: 16 },
      { p_before_at: '2026-04-21T17:39:04+00:00', p_before_id: 42, p_limit: 16 },
    ]);
    await db.insertChange({
      at: '2026-11-11T15:00:00.000Z',
      setpoint: null,
      source: 'set-mode',
      label: 'Heat to Off',
      fromMode: 'heat',
      toMode: 'off',
    });
    const insertCall = calls.find((call) => call.url.endsWith('/insert_setpoint_change'));
    expect(JSON.parse(insertCall?.body ?? '{}')).toEqual({
      p_at: '2026-11-11T15:00:00.000Z',
      p_setpoint: null,
      p_source: 'set-mode',
      p_label: 'Heat to Off',
      p_from_mode: 'heat',
      p_to_mode: 'off',
      p_mode: null,
    });
    expect(await db.readBounds()).toEqual({ firstAt: '2025-11-22T14:05:00+00:00', lastAt: null });
    expect(JSON.parse(calls.find((call) => call.url.endsWith('/meter_read_bounds'))?.body ?? 'null')).toEqual({});
  });
});

function textOf(message: Record<string, unknown>): string {
  const result = message.result as { content?: { text?: string }[] } | undefined;
  return result?.content?.[0]?.text ?? '';
}
