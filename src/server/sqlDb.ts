import type { BatteryReading } from '../domain/batteryFetch';
import type { ChangeCursor, HistorySample, SetpointChange } from '../domain/history';
import { activeDegrees } from '../domain/modeSetpoint';
import { isSystemMode, modeStepOf } from '../domain/systemMode';
import type { LeaseView, SharedSnapshot } from './types';

type Query = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

export type StoredChange = SetpointChange & { id: number };

function normalizeSnapshot(raw: SharedSnapshot): SharedSnapshot {
  const deviceMap = {
    up: raw.deviceMap?.up ?? null,
    down: raw.deviceMap?.down ?? null,
    mode: raw.deviceMap?.mode ?? null,
    meter: raw.deviceMap?.meter ?? null,
  };
  const settings = { ...raw.settings, modeStep: modeStepOf(raw.settings?.modeStep) };
  const batteryCache = raw.batteryCache ?? null;
  if (!isSystemMode(raw.systemMode)) {
    return {
      ...raw,
      systemMode: 'unknown',
      heatSetpoint: raw.heatSetpoint ?? null,
      coolSetpoint: raw.coolSetpoint ?? null,
      batteryCache,
      deviceMap,
      settings,
      virtualSetpoint: raw.virtualSetpoint ?? null,
    };
  }
  const heatSetpoint = raw.heatSetpoint ?? null;
  const coolSetpoint = raw.coolSetpoint ?? null;
  return {
    ...raw,
    systemMode: raw.systemMode,
    heatSetpoint,
    coolSetpoint,
    batteryCache,
    deviceMap,
    settings,
    virtualSetpoint: activeDegrees(raw.systemMode, { heat: heatSetpoint, cool: coolSetpoint }),
  };
}

function asJson<T>(value: unknown): T {
  if (typeof value === 'string') {
    return JSON.parse(value) as T;
  }
  return value as T;
}

export type SetpointDb = {
  readState: () => Promise<SharedSnapshot>;
  patchState: (version: number | null, patch: Record<string, unknown>) => Promise<SharedSnapshot | null>;
  acquireLease: (owner: string, ttlSeconds: number) => Promise<boolean>;
  touchLease: (owner: string, ttlSeconds: number) => Promise<void>;
  readLease: () => Promise<LeaseView>;
  writeProgress: (owner: string, progress: LeaseView['progress']) => Promise<void>;
  requestCancel: () => Promise<void>;
  releaseLease: (owner: string) => Promise<void>;
  insertRead: (sample: HistorySample) => Promise<void>;
  importReads: (samples: HistorySample[]) => Promise<number>;
  insertChange: (change: SetpointChange) => Promise<void>;
  listReads: (sinceIso: string, untilIso?: string | null, bucketSeconds?: number) => Promise<HistorySample[]>;
  listChanges: (sinceIso: string, untilIso?: string | null) => Promise<SetpointChange[]>;
  listChangesPage: (before: ChangeCursor | null, limit: number) => Promise<{ changes: StoredChange[]; more: boolean }>;
  readBounds: () => Promise<{ firstAt: string | null; lastAt: string | null }>;
  pruneReads: () => Promise<{ rolled: number; deleted: number }>;
  saveBatteryCache: (cache: BatteryReading) => Promise<void>;
  saveCredentials: (token: string, secret: string) => Promise<void>;
  readCredentials: () => Promise<{ token: string; secret: string } | null>;
};

export function createSqlDb(query: Query): SetpointDb {
  return {
    async readState() {
      const rows = await query<{ read_shared_state: unknown }>('select public.read_shared_state() as read_shared_state');
      return normalizeSnapshot(asJson<SharedSnapshot>(rows[0]?.read_shared_state));
    },
    async patchState(version, patch) {
      const rows = await query<{ patch_shared_state: unknown }>(
        'select public.patch_shared_state($1::int, $2::jsonb) as patch_shared_state',
        [version, JSON.stringify(patch)],
      );
      const value = rows[0]?.patch_shared_state;
      if (value === null || value === undefined) {
        return null;
      }
      return normalizeSnapshot(asJson<SharedSnapshot>(value));
    },
    async acquireLease(owner, ttlSeconds) {
      const rows = await query<{ acquire_press_lease: boolean }>(
        'select public.acquire_press_lease($1::text, $2::int) as acquire_press_lease',
        [owner, ttlSeconds],
      );
      return Boolean(rows[0]?.acquire_press_lease);
    },
    async touchLease(owner, ttlSeconds) {
      await query('select public.touch_press_lease($1::text, $2::int)', [owner, ttlSeconds]);
    },
    async readLease() {
      const rows = await query<{ read_press_lease: unknown }>('select public.read_press_lease() as read_press_lease');
      return asJson<LeaseView>(rows[0]?.read_press_lease);
    },
    async writeProgress(owner, progress) {
      await query('select public.write_press_progress($1::text, $2::jsonb)', [owner, JSON.stringify(progress)]);
    },
    async requestCancel() {
      await query('select public.request_press_cancel()');
    },
    async releaseLease(owner) {
      await query('select public.release_press_lease($1::text)', [owner]);
    },
    async insertRead(sample) {
      await query('select public.insert_meter_read($1::timestamptz, $2::float8, $3::float8, $4::int)', [
        sample.at,
        sample.temperatureF,
        sample.humidity,
        sample.co2Ppm,
      ]);
    },
    async importReads(samples) {
      const payload = samples.map((sample) => ({
        at: sample.at,
        temperatureF: sample.temperatureF,
        humidity: sample.humidity,
        co2Ppm: sample.co2Ppm,
      }));
      const rows = await query<{ import_meter_reads: unknown }>(
        'select public.import_meter_reads($1::jsonb) as import_meter_reads',
        [JSON.stringify(payload)],
      );
      const value = asJson<{ inserted?: number }>(rows[0]?.import_meter_reads ?? { inserted: 0 });
      const inserted = Number(value?.inserted ?? 0);
      if (!Number.isFinite(inserted)) {
        return 0;
      }
      return inserted;
    },
    async insertChange(change) {
      await query(
        'select public.insert_setpoint_change($1::timestamptz, $2::int, $3::text, $4::text, $5::text, $6::text, $7::text)',
        [change.at, change.setpoint, change.source, change.label, change.fromMode ?? null, change.toMode ?? null, change.mode ?? null],
      );
    },
    async listReads(sinceIso, untilIso = null, bucketSeconds = 0) {
      const rows = await query<{ list_meter_reads: unknown }>(
        'select public.list_meter_reads($1::timestamptz, $2::timestamptz, $3::int) as list_meter_reads',
        [sinceIso, untilIso, bucketSeconds],
      );
      return asJson<HistorySample[]>(rows[0]?.list_meter_reads ?? []);
    },
    async listChanges(sinceIso, untilIso = null) {
      const rows = await query<{ list_setpoint_changes: unknown }>(
        'select public.list_setpoint_changes($1::timestamptz, $2::timestamptz) as list_setpoint_changes',
        [sinceIso, untilIso],
      );
      return asJson<SetpointChange[]>(rows[0]?.list_setpoint_changes ?? []);
    },
    async listChangesPage(before, limit) {
      const rows = await query<{ list_setpoint_changes_page: unknown }>(
        'select public.list_setpoint_changes_page($1::timestamptz, $2::bigint, $3::int) as list_setpoint_changes_page',
        [before?.at ?? null, before?.id ?? null, limit + 1],
      );
      const listed = asJson<StoredChange[]>(rows[0]?.list_setpoint_changes_page ?? []).map((row) => ({
        ...row,
        id: Number(row.id),
      }));
      return { changes: listed.slice(0, limit), more: listed.length > limit };
    },
    async readBounds() {
      const rows = await query<{ meter_read_bounds: unknown }>('select public.meter_read_bounds() as meter_read_bounds');
      const value = asJson<{ firstAt?: string | null; lastAt?: string | null } | null>(rows[0]?.meter_read_bounds ?? null);
      return { firstAt: value?.firstAt ?? null, lastAt: value?.lastAt ?? null };
    },
    async pruneReads() {
      const rows = await query<{ prune_meter_reads: unknown }>('select public.prune_meter_reads() as prune_meter_reads');
      return asJson<{ rolled: number; deleted: number }>(rows[0]?.prune_meter_reads);
    },
    async saveBatteryCache(cache) {
      await query('select public.save_battery_cache($1::jsonb)', [JSON.stringify(cache)]);
    },
    async saveCredentials(token, secret) {
      await query('select public.save_switchbot_credentials($1::text, $2::text)', [token, secret]);
    },
    async readCredentials() {
      const rows = await query<{ service_switchbot_credentials: unknown }>(
        'select public.service_switchbot_credentials() as service_switchbot_credentials',
      );
      const value = rows[0]?.service_switchbot_credentials;
      if (!value) {
        return null;
      }
      return asJson<{ token: string; secret: string }>(value);
    },
  };
}
