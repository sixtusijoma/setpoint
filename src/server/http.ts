import { listDevices, pressBot, readBotBattery, readMeter } from '../devices/switchbot';
import type { BatteryReading } from '../domain/batteryFetch';
import { isKnownMode } from '../domain/systemMode';
import {
  changePageQuery,
  encodeChangeCursor,
  historyQuery,
  type ChangePageQuery,
  type HistoryQuery,
} from '../domain/history';
import { PressOutcomeError } from '../domain/pressSession';
import type { CommandSource } from '../domain/pressSession';
import { syncHold, type HoldState, type RunRecord, type ScheduleEvent } from '../domain/schedule';
import {
  deviceIds,
  executeModePress,
  executeSharedPress,
  RecalibrateError,
  recalibrateModeShared,
  recalibrateShared,
  refreshBatteryCache,
  runSchedulerTick,
  type PressTiming,
} from './engine';
import { importMeterCsv, MeterImportError } from './importMeter';
import { appKeyMatches, sameSecret, type ServerEnv } from './env';
import { handleMcp } from './mcp';
import type { SetpointDb } from './sqlDb';
import type { SharedSnapshot } from './types';

export type HandlerOptions = {
  db: SetpointDb;
  env: ServerEnv;
  now?: () => Date;
  timing?: PressTiming;
  pressDevice?: (deviceId: string, signal: AbortSignal) => Promise<void>;
  readMeterDevice?: (deviceId: string) => Promise<{ temperatureF: number; humidity: number; co2Ppm: number }>;
  readBotBattery?: (deviceId: string) => Promise<number | null>;
  listRemoteDevices?: () => Promise<{ deviceId: string; deviceName: string; deviceType: string; enableCloudService: boolean | null; hubDeviceId: string }[]>;
};

export const APP_KEY_HEADER = 'x-setpoint-app-key';

function corsHeaders(request: Request, env: ServerEnv): Record<string, string> {
  const allowed = env.webOrigin?.trim() ?? '';
  const origin = request.headers.get('origin') ?? '';
  if (!allowed || origin !== allowed) {
    return {};
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-setpoint-app-key, x-setpoint-cron-secret',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    Vary: 'Origin',
  };
}

function json(request: Request, env: ServerEnv, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(request, env) },
  });
}

function empty(request: Request, env: ServerEnv): Response {
  return new Response(null, { status: 204, headers: corsHeaders(request, env) });
}

export async function authorizeApp(request: Request, env: ServerEnv): Promise<boolean> {
  const provided = request.headers.get(APP_KEY_HEADER) ?? '';
  return appKeyMatches(provided, env.appKeyHash);
}

export async function requireApp(request: Request, env: ServerEnv): Promise<Response | null> {
  if (request.method === 'OPTIONS') {
    return empty(request, env);
  }
  if (!(await authorizeApp(request, env))) {
    return json(request, env, { error: 'Unauthorized.' }, 401);
  }
  return null;
}

async function requireAppOrCron(request: Request, env: ServerEnv): Promise<Response | null> {
  if (request.method === 'OPTIONS') {
    return empty(request, env);
  }
  if ((await authorizeApp(request, env)) || authorizeCron(request, env)) {
    return null;
  }
  return json(request, env, { error: 'Unauthorized.' }, 401);
}

export function authorizeCron(request: Request, env: ServerEnv): boolean {
  if (!env.cronSecret) {
    return false;
  }
  return sameSecret(request.headers.get('x-setpoint-cron-secret') ?? '', env.cronSecret);
}

export function authorizeMcp(request: Request, env: ServerEnv): boolean {
  if (!env.mcpKey) {
    return false;
  }
  const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  return sameSecret(bearer, env.mcpKey);
}

async function credentials(db: SetpointDb, env: ServerEnv): Promise<{ token: string; secret: string } | null> {
  const stored = await db.readCredentials();
  if (stored?.token && stored?.secret) {
    return stored;
  }
  if (env.switchbotToken && env.switchbotSecret) {
    return { token: env.switchbotToken, secret: env.switchbotSecret };
  }
  return null;
}

function cloudReason(state: SharedSnapshot): string | null {
  const up = state.deviceMap.up;
  const down = state.deviceMap.down;
  if (up?.enableCloudService === false) {
    return `${up.name} has cloud service turned off. Setpoint does not fall back to Bluetooth.`;
  }
  if (down?.enableCloudService === false) {
    return `${down.name} has cloud service turned off. Setpoint does not fall back to Bluetooth.`;
  }
  return null;
}

async function pressWith(options: HandlerOptions, state: SharedSnapshot) {
  const ids = deviceIds(state.deviceMap);
  return async (direction: 'up' | 'down', signal: AbortSignal) => {
    const id = direction === 'up' ? ids.upId : ids.downId;
    if (!id) {
      throw new PressOutcomeError('Map both bots before changing the temperature.', 'rejected');
    }
    if (options.pressDevice) {
      await options.pressDevice(id, signal);
      return;
    }
    const creds = await credentials(options.db, options.env);
    if (!creds) {
      throw new PressOutcomeError('SwitchBot credentials are not on the server.', 'rejected');
    }
    await pressBot(creds, id, fetch, signal);
  };
}

export async function handleState(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method === 'GET') {
    return json(request, options.env, await options.db.readState());
  }
  if (request.method === 'PUT') {
    const body = (await request.json()) as Partial<SharedSnapshot> & { version?: number };
    const version = body.version && body.version > 0 ? body.version : null;
    const patch: Record<string, unknown> = {};
    const keys = [
      'virtualSetpoint',
      'systemMode',
      'heatSetpoint',
      'coolSetpoint',
      'catchupFrom',
      'mode',
      'hold',
      'settings',
      'deviceMap',
      'presets',
      'events',
      'records',
      'schedulePhase',
      'catchupNote',
      'roomLabel',
    ] as const;
    for (const key of keys) {
      if (key in body) {
        patch[key] = body[key];
      }
    }
    const guarded = ['virtualSetpoint', 'heatSetpoint', 'coolSetpoint', 'systemMode'] as const;
    const lease = await options.db.readLease();
    const leaseRunning = lease.phase === 'running' && lease.leaseUntil !== null && Date.parse(lease.leaseUntil) > Date.now();
    if (leaseRunning) {
      for (const key of guarded) {
        delete patch[key];
      }
    }
    if (version === null && guarded.some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
      const current = await options.db.readState();
      for (const key of guarded) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) {
          continue;
        }
        const existing = current[key];
        if (existing !== null && existing !== 'unknown' && existing !== patch[key]) {
          delete patch[key];
        }
      }
    }
    if ('events' in patch || 'records' in patch || 'hold' in patch) {
      const current = await options.db.readState();
      const events = (patch.events as ScheduleEvent[] | undefined) ?? current.events;
      const records = (patch.records as RunRecord[] | undefined) ?? current.records;
      const hold = ('hold' in patch ? patch.hold : current.hold) as HoldState;
      const now = options.now ?? (() => new Date());
      patch.hold = syncHold(hold, events, records, now());
    }
    const saved = await options.db.patchState(version, patch);
    if (!saved) {
      return json(request, options.env, { error: 'Shared state changed. Pull and retry.' }, 409);
    }
    return json(request, options.env, saved);
  }
  return json(request, options.env, { error: 'Method not allowed.' }, 405);
}

export async function handleRecalibrate(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  const body = (await request.json()) as { temperatureF?: unknown; mode?: unknown; heatF?: unknown; coolF?: unknown };
  try {
    const result = await recalibrateShared(options.db, {
      temperatureF: body.temperatureF,
      mode: body.mode,
      heatF: body.heatF,
      coolF: body.coolF,
      now: options.now,
    });
    return json(request, options.env, result);
  } catch (error) {
    if (error instanceof RecalibrateError) {
      return json(request, options.env, { error: error.message }, error.kind === 'busy' ? 409 : 400);
    }
    throw error;
  }
}

export async function handleSetMode(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  const body = (await request.json()) as { mode?: unknown };
  if (!isKnownMode(body.mode)) {
    return json(request, options.env, { error: 'Mode must be heat, off, or cool.' }, 400);
  }
  const state = await options.db.readState();
  const modeBot = state.deviceMap.mode;
  if (modeBot?.enableCloudService === false) {
    return json(request, options.env, {
      status: 'refused',
      systemMode: state.systemMode,
      wanted: body.mode,
      reason: `${modeBot.name} has cloud service turned off. Setpoint does not fall back to Bluetooth.`,
      notifyCheck: false,
    });
  }
  const result = await executeModePress(options.db, {
    target: body.mode,
    source: { kind: 'set-mode' },
    owner: 'app',
    now: options.now,
    timing: options.timing,
    press: await pressModeWith(options, state),
  });
  return json(request, options.env, result);
}

export async function handleRecalibrateMode(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  const body = (await request.json()) as { mode?: unknown };
  try {
    const result = await recalibrateModeShared(options.db, { mode: body.mode, now: options.now });
    return json(request, options.env, result);
  } catch (error) {
    if (error instanceof RecalibrateError) {
      return json(request, options.env, { error: error.message }, error.kind === 'busy' ? 409 : 400);
    }
    throw error;
  }
}

async function pressModeWith(options: HandlerOptions, state: SharedSnapshot) {
  const id = state.deviceMap.mode?.id ?? null;
  return async (signal: AbortSignal) => {
    if (!id) {
      throw new PressOutcomeError('Map the mode bot before changing the thermostat mode.', 'rejected');
    }
    if (options.pressDevice) {
      await options.pressDevice(id, signal);
      return;
    }
    const creds = await credentials(options.db, options.env);
    if (!creds) {
      throw new PressOutcomeError('SwitchBot credentials are not on the server.', 'rejected');
    }
    await pressBot(creds, id, fetch, signal);
  };
}

export async function handlePress(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  const body = (await request.json()) as { target?: number; source?: CommandSource };
  if (typeof body.target !== 'number' || !body.source) {
    return json(request, options.env, { error: 'Say which temperature to reach.' }, 400);
  }
  const state = await options.db.readState();
  const blocked = cloudReason(state);
  if (blocked) {
    return json(request, options.env, {
      status: 'refused',
      stoppedAt: state.virtualSetpoint ?? body.target,
      wanted: body.target,
      reason: blocked,
      notifyCheck: false,
    });
  }
  const result = await executeSharedPress(options.db, {
    target: body.target,
    source: body.source,
    owner: 'app',
    now: options.now,
    armMs: 400,
    timing: options.timing,
    press: await pressWith(options, state),
  });
  return json(request, options.env, result);
}

export async function handleSession(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method === 'POST') {
    await options.db.requestCancel();
    return json(request, options.env, { ok: true });
  }
  const lease = await options.db.readLease();
  return json(request, options.env, { progress: lease.phase === 'running' ? lease.progress : null });
}

export async function handleTick(request: Request, options: HandlerOptions): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return empty(request, options.env);
  }
  if (!authorizeCron(request, options.env)) {
    return json(request, options.env, { error: 'Unauthorized.' }, 401);
  }
  const state = await options.db.readState();
  const result = await runSchedulerTick(options.db, {
    now: options.now,
    timing: options.timing,
    press: await pressWith(options, state),
    pressMode: await pressModeWith(options, state),
  });
  return json(request, options.env, result);
}

export async function handleMeter(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireAppOrCron(request, options.env);
  if (denied) {
    return denied;
  }
  const state = await options.db.readState();
  const meter = state.deviceMap.meter;
  if (state.mode !== 'live' || !meter) {
    return json(request, options.env, { sample: null });
  }
  if (meter.enableCloudService === false) {
    return json(request, options.env, { error: 'The meter has cloud service turned off.' }, 409);
  }
  const now = options.now ?? (() => new Date());
  let reading: { temperatureF: number; humidity: number; co2Ppm: number };
  if (options.readMeterDevice) {
    reading = await options.readMeterDevice(meter.id);
  } else {
    const creds = await credentials(options.db, options.env);
    if (!creds) {
      return json(request, options.env, { error: 'SwitchBot credentials are not on the server.' }, 409);
    }
    const live = await readMeter(creds, meter.id);
    reading = { temperatureF: live.temperatureF, humidity: live.humidity, co2Ppm: live.co2Ppm };
  }
  const sample = { at: now().toISOString(), ...reading };
  await options.db.insertRead(sample);
  const batteries = await batteriesFor(options, now());
  return json(request, options.env, { sample, batteries });
}

async function batteriesFor(options: HandlerOptions, now: Date): Promise<BatteryReading | null> {
  if (options.readBotBattery) {
    return refreshBatteryCache(options.db, { now, readBattery: options.readBotBattery });
  }
  if (options.readMeterDevice) {
    return (await options.db.readState()).batteryCache;
  }
  const creds = await credentials(options.db, options.env);
  if (!creds) {
    return (await options.db.readState()).batteryCache;
  }
  return refreshBatteryCache(options.db, {
    now,
    readBattery: (deviceId) => readBotBattery(creds, deviceId),
  });
}

export async function handleHistory(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  const url = new URL(request.url);
  if (url.searchParams.get('view') === 'changes') {
    let page: ChangePageQuery;
    try {
      page = changePageQuery({ limit: url.searchParams.get('limit'), cursor: url.searchParams.get('cursor') });
    } catch (error) {
      return json(request, options.env, { error: error instanceof Error ? error.message : 'Bad page request.' }, 400);
    }
    const listed = await options.db.listChangesPage(page.before, page.limit);
    const last = listed.changes[listed.changes.length - 1];
    return json(request, options.env, {
      changes: listed.changes.map(({ at, setpoint, source, label, fromMode, toMode, mode, step }) => ({
        at,
        setpoint,
        source,
        label,
        fromMode: fromMode ?? null,
        toMode: toMode ?? null,
        mode: mode ?? null,
        step: step ?? null,
      })),
      nextCursor: listed.more && last ? encodeChangeCursor({ at: last.at, id: last.id }) : null,
    });
  }
  const now = options.now ?? (() => new Date());
  const since = url.searchParams.get('since');
  const until = url.searchParams.get('until');
  if (since === null && until === null) {
    const range = historyQuery({ span: url.searchParams.get('span') }, now());
    const samples = await options.db.listReads(range.since, range.until, range.bucketSeconds);
    const changes = await options.db.listChanges(range.since, range.until);
    return json(request, options.env, { samples, changes });
  }
  let range: HistoryQuery;
  try {
    range = historyQuery({ since: since ?? undefined, until: until ?? undefined }, now());
  } catch (error) {
    return json(request, options.env, { error: error instanceof Error ? error.message : 'Bad history range.' }, 400);
  }
  const [samples, changes, bounds] = await Promise.all([
    options.db.listReads(range.since, range.until, range.bucketSeconds),
    options.db.listChanges(range.since, range.until),
    options.db.readBounds(),
  ]);
  return json(request, options.env, { ...range, samples, changes, firstAt: bounds.firstAt, lastAt: bounds.lastAt });
}

export async function handleImportMeter(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  let csv = '';
  try {
    csv = await csvText(request);
  } catch {
    return json(request, options.env, { error: 'Send the CSV text.' }, 400);
  }
  if (!csv.trim()) {
    return json(request, options.env, { error: 'Send the CSV text.' }, 400);
  }
  try {
    const summary = await importMeterCsv(options.db, csv);
    return json(request, options.env, summary);
  } catch (error) {
    if (error instanceof MeterImportError) {
      return json(request, options.env, { error: error.message }, 400);
    }
    throw error;
  }
}

async function csvText(request: Request): Promise<string> {
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('json')) {
    const body = (await request.json()) as { csv?: unknown };
    if (typeof body.csv !== 'string') {
      return '';
    }
    return body.csv;
  }
  return request.text();
}

export async function handleCredentials(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (request.method !== 'POST') {
    return json(request, options.env, { error: 'Method not allowed.' }, 405);
  }
  const body = (await request.json()) as { token?: string; secret?: string };
  const token = body.token?.trim() ?? '';
  const secret = body.secret?.trim() ?? '';
  if (!token || !secret) {
    return json(request, options.env, { error: 'Enter both the token and the secret.' }, 400);
  }
  await options.db.saveCredentials(token, secret);
  return json(request, options.env, { ok: true });
}

export async function handleDevices(request: Request, options: HandlerOptions): Promise<Response> {
  const denied = await requireApp(request, options.env);
  if (denied) {
    return denied;
  }
  if (options.listRemoteDevices) {
    const devices = await options.listRemoteDevices();
    return json(request, options.env, { devices });
  }
  const creds = await credentials(options.db, options.env);
  if (!creds) {
    return json(request, options.env, { error: 'SwitchBot credentials are not on the server.' }, 409);
  }
  const devices = await listDevices(creds);
  return json(request, options.env, { devices });
}

export async function handlePrune(request: Request, options: HandlerOptions): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return empty(request, options.env);
  }
  if (!authorizeCron(request, options.env)) {
    return json(request, options.env, { error: 'Unauthorized.' }, 401);
  }
  return json(request, options.env, await options.db.pruneReads());
}

function meterReader(options: HandlerOptions) {
  return async (): Promise<{ temperatureF: number; humidity: number; co2Ppm: number }> => {
    const meter = (await options.db.readState()).deviceMap.meter;
    if (!meter) {
      throw new Error('No meter is mapped. Pick the meter in Settings.');
    }
    if (meter.enableCloudService === false) {
      throw new Error('The meter has cloud service turned off.');
    }
    if (options.readMeterDevice) {
      return options.readMeterDevice(meter.id);
    }
    const creds = await credentials(options.db, options.env);
    if (!creds) {
      throw new Error('SwitchBot credentials are not on the server.');
    }
    const live = await readMeter(creds, meter.id);
    return { temperatureF: live.temperatureF, humidity: live.humidity, co2Ppm: live.co2Ppm };
  };
}

export async function handleMcpRequest(request: Request, options: HandlerOptions): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return empty(request, options.env);
  }
  if (!authorizeMcp(request, options.env)) {
    return json(request, options.env, { error: 'Unauthorized.' }, 401);
  }
  const body = request.method === 'POST' ? await request.json() : { method: 'ping', id: null };
  const state = await options.db.readState();
  const creds = options.readBotBattery ? null : await credentials(options.db, options.env);
  const result = await handleMcp(options.db, body, {
    now: options.now,
    timing: options.timing,
    press: await pressWith(options, state),
    pressMode: await pressModeWith(options, state),
    readMeter: meterReader(options),
    readBattery: options.readBotBattery ?? (creds ? (deviceId) => readBotBattery(creds, deviceId) : undefined),
  });
  return json(request, options.env, result);
}
