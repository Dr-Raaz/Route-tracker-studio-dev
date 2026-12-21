import { Capacitor } from '@capacitor/core';
import {
  WaylineTracking,
  type WaylineGroupRideRecordingStatusSnapshot,
  type WaylinePersistedGroupRideRecord,
} from '../gps/WaylineTrackingPlugin';
import type {
  GroupRideLocalTrackPoint,
  LocalGroupRideStorePort,
} from '../../features/groupRide/groupRideStorageBoundary';
import type {
  CompletedGroupRideSummary,
  GroupRideParticipantRole,
  GroupRideTransportCategory,
} from '../../features/groupRide/groupRideTypes';
import type { FilteredRoutePoint } from '../../types/journey';

/**
 * Dedicated local storage boundary for Group Ride history and GPS samples.
 *
 * Isolation guarantee:
 * - On Android native, reads/writes ONLY `group_ride_records` and `group_ride_samples`
 *   in Room v3 via `WaylineTrackingPlugin` (`GROUP_RIDE_RECORDING` consumer), NEVER
 *   touching solo `tracking_sessions` or `gps_samples`.
 * - On Web, uses its own IndexedDB database `wayline-group-ride-db` (distinct from
 *   solo `wayline-gps-db`), upgraded non-destructively to v2 keyed by `localRecordId`
 *   so multiple accounts recording the same `rideId` never overwrite each other.
 * - Legacy rows with `participantUserId == null` are preserved on disk and strictly
 *   excluded from account-scoped reads, recovery, edits, and deletions.
 */
export const GROUP_RIDE_INDEXED_DB_NAME = 'wayline-group-ride-db';
const GROUP_RIDE_INDEXED_DB_VERSION = 2;
const STORE_RECORDS_V1 = 'group_ride_records';
const STORE_RECORDS_V2 = 'group_ride_records_v2';
const STORE_SAMPLES = 'group_ride_samples';

export function buildGroupRideLocalRecordId(trackingSessionId: string): string {
  return `grr:${trackingSessionId}`;
}

export interface GroupRideLocalRecord {
  localRecordId: string;
  rideId: string;
  name: string;
  groupUsername: string | null;
  destination: string | null;
  transportCategory: GroupRideTransportCategory;
  role: GroupRideParticipantRole;
  status: 'recording' | 'completed' | 'interrupted';
  participantCount: number;
  participantNames: string[];
  createdAtMs: number;
  startedAtMs: number;
  endedAtMs: number | null;
  updatedAtMs: number;
  durationMs: number;
  distanceMeters: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  sampleCount: number;
  startLocation?: { latitude: number; longitude: number } | null;
  endLocation?: { latitude: number; longitude: number } | null;
  previewCoordinates: [number, number][];
  participantUserId?: string | null;
  trackingSessionId?: string | null;
}

export interface GroupRideLocalSample {
  id: number;
  localRecordId: string;
  rideId: string;
  trackingSessionId?: string | null;
  latitude: number;
  longitude: number;
  timestampMs: number;
  accuracyMeters: number | null;
  speedMps: number | null;
  headingDegrees: number | null;
}

export interface GroupRideNativeAuthCredentials {
  supabaseUrl: string;
  publishableKey: string;
  accessToken: string;
  refreshToken: string;
}

export interface StartLocalGroupRideInput {
  rideId: string;
  localRecordId?: string | null;
  name: string;
  groupUsername?: string | null;
  destination?: string | null;
  transportCategory: GroupRideTransportCategory;
  role: GroupRideParticipantRole;
  participantCount: number;
  participantNames: string[];
  startedAtMs?: number;
  participantUserId?: string | null;
  trackingSessionId?: string | null;
  auth?: GroupRideNativeAuthCredentials | null;
}

export function isValidGroupRideTrackPoint(point: GroupRideLocalTrackPoint): boolean {
  return (
    Number.isFinite(point.latitude) &&
    point.latitude >= -90 &&
    point.latitude <= 90 &&
    Number.isFinite(point.longitude) &&
    point.longitude >= -180 &&
    point.longitude <= 180 &&
    Number.isFinite(point.timestampMs) &&
    point.timestampMs > 0
  );
}

export function isDuplicateGroupRideTrackPoint(
  existingSamples: readonly Pick<GroupRideLocalSample, 'timestampMs' | 'latitude' | 'longitude'>[],
  candidate: Pick<GroupRideLocalTrackPoint, 'timestampMs' | 'latitude' | 'longitude'>
): boolean {
  const cLat = Math.round(candidate.latitude * 1_000_000);
  const cLng = Math.round(candidate.longitude * 1_000_000);
  return existingSamples.some(
    (s) =>
      s.timestampMs === candidate.timestampMs &&
      Math.round(s.latitude * 1_000_000) === cLat &&
      Math.round(s.longitude * 1_000_000) === cLng
  );
}

function isAndroidNativeGroupRideBridgeAvailable(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'android' &&
    typeof WaylineTracking.startGroupRideRecording === 'function'
  );
}

function normalizeTransportCategory(raw: string): GroupRideTransportCategory {
  if (raw === 'motorcycle' || raw === 'car' || raw === 'bicycle' || raw === 'walking') {
    return raw;
  }
  return 'car';
}

function normalizeRole(raw: string): GroupRideParticipantRole {
  if (raw === 'leader' || raw === 'sweep' || raw === 'rider') {
    return raw;
  }
  return 'rider';
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function parseJsonCoords(raw: string): [number, number][] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: [number, number][] = [];
    for (const pair of parsed) {
      if (
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === 'number' &&
        typeof pair[1] === 'number' &&
        Number.isFinite(pair[0]) &&
        Number.isFinite(pair[1])
      ) {
        result.push([pair[0], pair[1]]);
      }
    }
    return result;
  } catch {
    return [];
  }
}

function mapNativeRecord(record: WaylinePersistedGroupRideRecord): GroupRideLocalRecord {
  return {
    localRecordId: record.localRecordId,
    rideId: record.rideId,
    participantUserId: record.participantUserId ?? null,
    trackingSessionId: record.trackingSessionId ?? null,
    name: record.name,
    groupUsername: record.groupUsername ?? null,
    destination: record.destination ?? null,
    transportCategory: normalizeTransportCategory(record.transportCategory),
    role: normalizeRole(record.role),
    status: record.status,
    participantCount: Math.max(1, record.participantCount),
    participantNames: parseJsonStringArray(record.participantNamesJson),
    createdAtMs: record.createdAt,
    startedAtMs: record.startedAt,
    endedAtMs: record.endedAt ?? null,
    updatedAtMs: record.updatedAt,
    durationMs: Math.max(0, record.durationMs),
    distanceMeters: Math.max(0, record.distanceMeters),
    averageSpeedMps: record.averageSpeedMps ?? null,
    maxSpeedMps: record.maxSpeedMps ?? null,
    sampleCount: Math.max(0, record.sampleCount),
    startLocation: record.startLocation ?? null,
    endLocation: record.endLocation ?? null,
    previewCoordinates: parseJsonCoords(record.previewCoordinatesJson),
  };
}

export function haversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const rLat1 = (lat1 * Math.PI) / 180;
  const rLat2 = (lat2 * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function downsampleCoordinates(
  samples: readonly GroupRideLocalSample[],
  maxPoints = 64
): [number, number][] {
  if (samples.length === 0) return [];
  if (samples.length <= maxPoints) {
    return samples.map((s) => [s.longitude, s.latitude]);
  }
  const result: [number, number][] = [];
  const step = (samples.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(samples.length - 1, Math.round(i * step));
    const s = samples[idx];
    result.push([s.longitude, s.latitude]);
  }
  return result;
}

const KNOWN_ACCURACY_LIMIT_METERS = 5_000;
const MAX_PLAUSIBLE_SPEED_MPS = 90;

function isValidLatLng(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function knownAccuracyOrNull(accuracyMeters: number | null | undefined): number | null {
  if (
    accuracyMeters === null ||
    accuracyMeters === undefined ||
    !Number.isFinite(accuracyMeters) ||
    accuracyMeters < 0 ||
    accuracyMeters >= KNOWN_ACCURACY_LIMIT_METERS
  ) {
    return null;
  }
  return accuracyMeters;
}

/**
 * Separates raw persisted Group Ride GPS samples from filtered route geometry & distance stats.
 * Raw samples are never discarded; outlier spikes and non-monotonic / duplicate-timestamp
 * teleports are excluded from distance and displayed polyline without advancing `lastAccepted`.
 */
export function buildFilteredGroupRidePoints(
  samples: readonly GroupRideLocalSample[]
): FilteredRoutePoint[] {
  if (samples.length === 0) return [];
  const ordered = [...samples].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.id - b.id
  );
  const points: FilteredRoutePoint[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i];
    if (!isValidLatLng(s.latitude, s.longitude)) continue;

    const lastAccepted = points.length > 0 ? points[points.length - 1] : null;
    if (!lastAccepted) {
      points.push({
        rawIndex: i,
        cumulativeDistanceMeters: 0,
        sample: {
          latitude: s.latitude,
          longitude: s.longitude,
          timestamp: s.timestampMs,
          accuracy: s.accuracyMeters ?? -1,
          altitude: null,
          speed: s.speedMps ?? null,
          heading: s.headingDegrees ?? null,
        },
      });
      continue;
    }

    const dtMs = s.timestampMs - lastAccepted.sample.timestamp;
    if (dtMs <= 0) {
      continue;
    }

    const seg = haversineDistanceMeters(
      lastAccepted.sample.latitude,
      lastAccepted.sample.longitude,
      s.latitude,
      s.longitude
    );
    if (!Number.isFinite(seg)) {
      continue;
    }

    const dtSec = dtMs / 1000;
    const impliedSpeedMps = seg / dtSec;
    const prevAcc = knownAccuracyOrNull(lastAccepted.sample.accuracy);
    const currAcc = knownAccuracyOrNull(s.accuracyMeters);
    const combinedUncertainty =
      prevAcc !== null && currAcc !== null ? Math.max(25, prevAcc + currAcc) : 50;
    const isDegradedAccuracyHop =
      prevAcc !== null &&
      currAcc !== null &&
      prevAcc <= 25 &&
      currAcc > 120 &&
      seg > Math.max(80, currAcc * 1.5);
    const isHighUncertaintyHop =
      currAcc !== null &&
      currAcc > 150 &&
      seg > Math.max(50, combinedUncertainty * 1.5);
    const isSpeedSpike =
      impliedSpeedMps > MAX_PLAUSIBLE_SPEED_MPS && seg > combinedUncertainty + 35;

    if (isDegradedAccuracyHop || isHighUncertaintyHop || isSpeedSpike) {
      continue;
    }

    points.push({
      rawIndex: i,
      cumulativeDistanceMeters: lastAccepted.cumulativeDistanceMeters + seg,
      sample: {
        latitude: s.latitude,
        longitude: s.longitude,
        timestamp: s.timestampMs,
        accuracy: s.accuracyMeters ?? -1,
        altitude: null,
        speed: s.speedMps ?? null,
        heading: s.headingDegrees ?? null,
      },
    });
  }

  return points;
}

export function computeRecordStatsFromSamples(
  startedAtMs: number,
  endedAtMs: number | null,
  samples: readonly GroupRideLocalSample[]
): {
  distanceMeters: number;
  durationMs: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  startLocation: { latitude: number; longitude: number } | null;
  endLocation: { latitude: number; longitude: number } | null;
  previewCoordinates: [number, number][];
} {
  if (samples.length === 0) {
    const durationMs =
      endedAtMs !== null && endedAtMs >= startedAtMs ? endedAtMs - startedAtMs : 0;
    return {
      distanceMeters: 0,
      durationMs,
      averageSpeedMps: null,
      maxSpeedMps: null,
      startLocation: null,
      endLocation: null,
      previewCoordinates: [],
    };
  }
  const ordered = [...samples].sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id);
  const filteredPoints = buildFilteredGroupRidePoints(ordered);
  const distanceMeters =
    filteredPoints.length > 0
      ? filteredPoints[filteredPoints.length - 1].cumulativeDistanceMeters
      : 0;

  let maxSpeedMps: number | null = null;
  for (const point of filteredPoints) {
    const spd = point.sample.speed;
    if (spd !== null && Number.isFinite(spd) && spd >= 0 && spd <= 120) {
      maxSpeedMps = maxSpeedMps === null ? spd : Math.max(maxSpeedMps, spd);
    }
  }

  const effectiveStart = Math.min(startedAtMs, ordered[0].timestampMs);
  const effectiveEnd = Math.max(
    endedAtMs ?? ordered[ordered.length - 1].timestampMs,
    ordered[ordered.length - 1].timestampMs
  );
  const durationMs = Math.max(0, effectiveEnd - effectiveStart);
  const averageSpeedMps =
    durationMs > 0 && distanceMeters > 0 ? distanceMeters / (durationMs / 1000) : null;

  const previewSamples = filteredPoints.map((p) => ordered[p.rawIndex]);
  const startLocation =
    filteredPoints.length >= 1
      ? {
          latitude: filteredPoints[0].sample.latitude,
          longitude: filteredPoints[0].sample.longitude,
        }
      : null;
  const endLocation =
    filteredPoints.length >= 2
      ? {
          latitude: filteredPoints[filteredPoints.length - 1].sample.latitude,
          longitude: filteredPoints[filteredPoints.length - 1].sample.longitude,
        }
      : null;

  return {
    distanceMeters,
    durationMs,
    averageSpeedMps,
    maxSpeedMps,
    startLocation,
    endLocation,
    previewCoordinates: downsampleCoordinates(previewSamples),
  };
}

export function toCompletedGroupRideSummary(record: GroupRideLocalRecord): CompletedGroupRideSummary {
  const startIso = new Date(record.startedAtMs).toISOString();
  const endIso = new Date(record.endedAtMs ?? record.updatedAtMs).toISOString();
  return {
    id: record.rideId,
    name: record.name,
    destination: record.destination,
    transportCategory: record.transportCategory,
    startedAtIso: startIso,
    endedAtIso: endIso,
    distanceMeters: record.distanceMeters,
    durationMs: record.durationMs,
    participantCount: record.participantCount,
    routeCoordinates: record.previewCoordinates,
  };
}

// ── Web Dedicated IndexedDB Backing Store (v2: keyed by localRecordId) ────────

export interface WebIdbBackend {
  putRecord(record: GroupRideLocalRecord): Promise<void>;
  getRecord(localRecordId: string): Promise<GroupRideLocalRecord | null>;
  getAllRecords(): Promise<GroupRideLocalRecord[]>;
  deleteRecord(localRecordId: string): Promise<boolean>;
  addSample(sample: Omit<GroupRideLocalSample, 'id'>): Promise<GroupRideLocalSample>;
  getSamples(localRecordId: string): Promise<GroupRideLocalSample[]>;
}

function resolveRecordKey(record: Partial<GroupRideLocalRecord> & { rideId: string }): string {
  return record.localRecordId?.trim() || `legacy:${record.rideId}`;
}

function resolveSampleRecordKey(sample: Partial<GroupRideLocalSample> & { rideId: string }): string {
  return sample.localRecordId?.trim() || `legacy:${sample.rideId}`;
}

function createInMemoryBackend(): WebIdbBackend {
  const records = new Map<string, GroupRideLocalRecord>();
  const samples = new Map<string, GroupRideLocalSample[]>();
  let nextId = 1;

  return {
    async putRecord(record) {
      const key = resolveRecordKey(record);
      records.set(key, { ...record, localRecordId: key });
    },
    async getRecord(localRecordId) {
      const r = records.get(localRecordId);
      return r ? { ...r } : null;
    },
    async getAllRecords() {
      return [...records.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
    },
    async deleteRecord(localRecordId) {
      samples.delete(localRecordId);
      return records.delete(localRecordId);
    },
    async addSample(sample) {
      const key = resolveSampleRecordKey(sample);
      const list = samples.get(key) ?? [];
      const created: GroupRideLocalSample = { ...sample, localRecordId: key, id: nextId++ };
      list.push(created);
      samples.set(key, list);
      return created;
    },
    async getSamples(localRecordId) {
      return [...(samples.get(localRecordId) ?? [])].sort(
        (a, b) => a.timestampMs - b.timestampMs || a.id - b.id
      );
    },
  };
}

function openDedicatedGroupRideIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    const req = indexedDB.open(GROUP_RIDE_INDEXED_DB_NAME, GROUP_RIDE_INDEXED_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction;
      const oldVersion = event.oldVersion;

      // Create v2 records store keyed by localRecordId (supports multiple users on same rideId).
      if (!db.objectStoreNames.contains(STORE_RECORDS_V2)) {
        const recordStoreV2 = db.createObjectStore(STORE_RECORDS_V2, { keyPath: 'localRecordId' });
        recordStoreV2.createIndex('rideId', 'rideId', { unique: false });
        recordStoreV2.createIndex('participantUserId', 'participantUserId', { unique: false });
        recordStoreV2.createIndex('startedAtMs', 'startedAtMs', { unique: false });
      }

      // Ensure samples store exists and has localRecordId index.
      let sampleStore: IDBObjectStore;
      if (!db.objectStoreNames.contains(STORE_SAMPLES)) {
        sampleStore = db.createObjectStore(STORE_SAMPLES, {
          keyPath: 'id',
          autoIncrement: true,
        });
        sampleStore.createIndex('localRecordId', 'localRecordId', { unique: false });
        sampleStore.createIndex('rideId', 'rideId', { unique: false });
        sampleStore.createIndex('rideId_timestampMs', ['rideId', 'timestampMs'], { unique: false });
      } else if (tx) {
        sampleStore = tx.objectStore(STORE_SAMPLES);
        if (!sampleStore.indexNames.contains('localRecordId')) {
          sampleStore.createIndex('localRecordId', 'localRecordId', { unique: false });
        }
      }

      // Non-destructive v1 -> v2 migration: copy legacy records with NULL unknown ownership
      // unless the record already carried an explicit participantUserId.
      if (oldVersion < 2 && tx && db.objectStoreNames.contains(STORE_RECORDS_V1)) {
        const oldStore = tx.objectStore(STORE_RECORDS_V1);
        const newStore = tx.objectStore(STORE_RECORDS_V2);
        const oldRecordsReq = oldStore.getAll();
        oldRecordsReq.onsuccess = () => {
          const oldRecords = (oldRecordsReq.result as Array<Partial<GroupRideLocalRecord> & { rideId: string }>) ?? [];
          for (const legacy of oldRecords) {
            const migratedLocalId = legacy.localRecordId?.trim() || `legacy:${legacy.rideId}`;
            newStore.put({
              ...legacy,
              localRecordId: migratedLocalId,
              participantUserId: legacy.participantUserId ?? null,
              trackingSessionId: legacy.trackingSessionId ?? `legacy-session:${legacy.rideId}`,
            });
          }
        };

        if (db.objectStoreNames.contains(STORE_SAMPLES)) {
          const samplesCursorReq = tx.objectStore(STORE_SAMPLES).openCursor();
          samplesCursorReq.onsuccess = () => {
            const cursor = samplesCursorReq.result;
            if (!cursor) return;
            const value = cursor.value as Partial<GroupRideLocalSample> & { rideId: string };
            if (!value.localRecordId) {
              cursor.update({
                ...value,
                localRecordId: `legacy:${value.rideId}`,
                trackingSessionId: value.trackingSessionId ?? `legacy-session:${value.rideId}`,
              });
            }
            cursor.continue();
          };
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open Group Ride local DB.'));
  });
}

function createIndexedDbBackend(): WebIdbBackend {
  const memoryFallback = createInMemoryBackend();
  let dbPromise: Promise<IDBDatabase> | null = null;

  const getDb = async (): Promise<IDBDatabase | null> => {
    if (typeof indexedDB === 'undefined') return null;
    if (!dbPromise) {
      dbPromise = openDedicatedGroupRideIdb().catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    try {
      return await dbPromise;
    } catch {
      return null;
    }
  };

  return {
    async putRecord(record) {
      const db = await getDb();
      if (!db) return memoryFallback.putRecord(record);
      const normalized = { ...record, localRecordId: resolveRecordKey(record) };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS_V2, 'readwrite');
        tx.objectStore(STORE_RECORDS_V2).put(normalized);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async getRecord(localRecordId) {
      const db = await getDb();
      if (!db) return memoryFallback.getRecord(localRecordId);
      return new Promise<GroupRideLocalRecord | null>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS_V2, 'readonly');
        const req = tx.objectStore(STORE_RECORDS_V2).get(localRecordId);
        req.onsuccess = () => resolve((req.result as GroupRideLocalRecord | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
    },
    async getAllRecords() {
      const db = await getDb();
      if (!db) return memoryFallback.getAllRecords();
      return new Promise<GroupRideLocalRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS_V2, 'readonly');
        const req = tx.objectStore(STORE_RECORDS_V2).getAll();
        req.onsuccess = () => {
          const all = ((req.result as GroupRideLocalRecord[]) ?? []).map((r) => ({
            ...r,
            localRecordId: resolveRecordKey(r),
          }));
          resolve(all.sort((a, b) => b.startedAtMs - a.startedAtMs));
        };
        req.onerror = () => reject(req.error);
      });
    },
    async deleteRecord(localRecordId) {
      const db = await getDb();
      if (!db) return memoryFallback.deleteRecord(localRecordId);
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction([STORE_RECORDS_V2, STORE_SAMPLES], 'readwrite');
        const recStore = tx.objectStore(STORE_RECORDS_V2);
        const existingReq = recStore.get(localRecordId);
        let existed = false;
        existingReq.onsuccess = () => {
          existed = Boolean(existingReq.result);
          recStore.delete(localRecordId);
          const sampleStore = tx.objectStore(STORE_SAMPLES);
          const sampleIndex = sampleStore.index('localRecordId');
          const keyReq = sampleIndex.getAllKeys(localRecordId);
          keyReq.onsuccess = () => {
            for (const key of keyReq.result) {
              sampleStore.delete(key);
            }
          };
        };
        tx.oncomplete = () => resolve(existed);
        tx.onerror = () => reject(tx.error);
      });
    },
    async addSample(sample) {
      const db = await getDb();
      if (!db) return memoryFallback.addSample(sample);
      const normalized = { ...sample, localRecordId: resolveSampleRecordKey(sample) };
      return new Promise<GroupRideLocalSample>((resolve, reject) => {
        const tx = db.transaction(STORE_SAMPLES, 'readwrite');
        const req = tx.objectStore(STORE_SAMPLES).add(normalized);
        req.onsuccess = () => resolve({ ...normalized, id: Number(req.result) });
        tx.onerror = () => reject(tx.error);
      });
    },
    async getSamples(localRecordId) {
      const db = await getDb();
      if (!db) return memoryFallback.getSamples(localRecordId);
      return new Promise<GroupRideLocalSample[]>((resolve, reject) => {
        const tx = db.transaction(STORE_SAMPLES, 'readonly');
        const idx = tx.objectStore(STORE_SAMPLES).index('localRecordId');
        const req = idx.getAll(localRecordId);
        req.onsuccess = () => {
          const rows = (req.result as GroupRideLocalSample[]) ?? [];
          resolve(rows.sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id));
        };
        req.onerror = () => reject(req.error);
      });
    },
  };
}

function normalizeUserId(userId: string | null | undefined): string | null {
  if (typeof userId !== 'string') return null;
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class GroupRideLocalHistoryStore implements LocalGroupRideStorePort {
  private readonly webBackend: WebIdbBackend;

  constructor(webBackend?: WebIdbBackend) {
    this.webBackend = webBackend ?? createIndexedDbBackend();
  }

  private async findWebRecordForParticipant(
    rideId: string,
    participantUserId: string | null,
    localRecordId?: string | null
  ): Promise<GroupRideLocalRecord | null> {
    if (!participantUserId) return null;
    if (localRecordId?.trim()) {
      const exact = await this.webBackend.getRecord(localRecordId.trim());
      if (exact && exact.participantUserId === participantUserId && exact.rideId === rideId) {
        return exact;
      }
      return null;
    }
    const all = await this.webBackend.getAllRecords();
    return (
      all.find(
        (r) => r.rideId === rideId && r.participantUserId === participantUserId
      ) ?? null
    );
  }

  async startRecording(
    input: StartLocalGroupRideInput
  ): Promise<{ started: boolean; localRecordId?: string; trackingSessionId?: string }> {
    const now = input.startedAtMs ?? Date.now();
    const cleanUserId = normalizeUserId(input.participantUserId);
    if (!cleanUserId) {
      throw new Error('Sign in required to start local Group Ride recording.');
    }
    const trackingSessionId =
      input.trackingSessionId?.trim() ||
      `grs-${input.rideId}-${cleanUserId}-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const localRecordId =
      input.localRecordId?.trim() || buildGroupRideLocalRecordId(trackingSessionId);

    if (isAndroidNativeGroupRideBridgeAvailable()) {
      const result = await WaylineTracking.startGroupRideRecording!({
        rideId: input.rideId,
        localRecordId,
        participantUserId: cleanUserId,
        trackingSessionId,
        name: input.name,
        groupUsername: input.groupUsername ?? undefined,
        destination: input.destination ?? undefined,
        transportCategory: input.transportCategory,
        role: input.role,
        participantCount: Math.max(1, input.participantCount),
        participantNamesJson: JSON.stringify(input.participantNames),
        createdAtMs: now,
        ...(input.auth
          ? {
              supabaseUrl: input.auth.supabaseUrl,
              publishableKey: input.auth.publishableKey,
              accessToken: input.auth.accessToken,
              refreshToken: input.auth.refreshToken,
            }
          : {}),
      });
      if (!result || result.started !== true) {
        throw new Error('Native Group Ride recording did not confirm startup.');
      }
      return {
        started: true,
        localRecordId: result.localRecordId ?? localRecordId,
        trackingSessionId: result.trackingSessionId ?? trackingSessionId,
      };
    }

    const existing = await this.findWebRecordForParticipant(input.rideId, cleanUserId);
    if (existing && existing.status === 'completed') {
      throw new Error('This Group Ride has already ended and cannot be resumed.');
    }
    const preservedLocalRecordId = existing?.localRecordId ?? localRecordId;
    const preservedSessionId = existing?.trackingSessionId ?? trackingSessionId;

    const next: GroupRideLocalRecord = {
      localRecordId: preservedLocalRecordId,
      rideId: input.rideId,
      participantUserId: cleanUserId,
      trackingSessionId: preservedSessionId,
      name: input.name.trim(),
      groupUsername: input.groupUsername ?? existing?.groupUsername ?? null,
      destination: input.destination ?? existing?.destination ?? null,
      transportCategory: input.transportCategory,
      role: input.role,
      status: 'recording',
      participantCount: Math.max(1, input.participantCount, existing?.participantCount ?? 1),
      participantNames:
        input.participantNames.length > 0
          ? input.participantNames
          : existing?.participantNames ?? [],
      createdAtMs: existing?.createdAtMs ?? now,
      startedAtMs: existing?.startedAtMs ?? now,
      endedAtMs: null,
      updatedAtMs: now,
      durationMs: existing?.durationMs ?? 0,
      distanceMeters: existing?.distanceMeters ?? 0,
      averageSpeedMps: existing?.averageSpeedMps ?? null,
      maxSpeedMps: existing?.maxSpeedMps ?? null,
      sampleCount: existing?.sampleCount ?? 0,
      startLocation: existing?.startLocation ?? null,
      endLocation: existing?.endLocation ?? null,
      previewCoordinates: existing?.previewCoordinates ?? [],
    };
    await this.webBackend.putRecord(next);
    return {
      started: true,
      localRecordId: preservedLocalRecordId,
      trackingSessionId: preservedSessionId,
    };
  }

  async reconcileRemoteRecording(
    auth?: GroupRideNativeAuthCredentials | null,
    participantUserId?: string | null
  ): Promise<void> {
    if (
      !isAndroidNativeGroupRideBridgeAvailable() ||
      typeof WaylineTracking.reconcileGroupRideRecording !== 'function'
    ) {
      return;
    }
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return;
    await WaylineTracking.reconcileGroupRideRecording({
      participantUserId: cleanUserId,
      ...(auth
        ? {
            supabaseUrl: auth.supabaseUrl,
            publishableKey: auth.publishableKey,
            accessToken: auth.accessToken,
            refreshToken: auth.refreshToken,
          }
        : {}),
    });
  }

  async updateMetadata(
    rideId: string,
    patch: Partial<
      Pick<
        StartLocalGroupRideInput,
        'name' | 'groupUsername' | 'destination' | 'transportCategory' | 'role' | 'participantCount' | 'participantNames'
      >
    >,
    participantUserId?: string | null
  ): Promise<void> {
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return;

    if (isAndroidNativeGroupRideBridgeAvailable()) {
      await WaylineTracking.updateGroupRideRecordingMetadata!({
        rideId,
        participantUserId: cleanUserId,
        name: patch.name,
        groupUsername: patch.groupUsername ?? undefined,
        destination: patch.destination ?? undefined,
        transportCategory: patch.transportCategory,
        role: patch.role,
        participantCount: patch.participantCount,
        participantNamesJson: patch.participantNames
          ? JSON.stringify(patch.participantNames)
          : undefined,
      });
      return;
    }

    const existing = await this.findWebRecordForParticipant(rideId, cleanUserId);
    if (!existing) return;
    await this.webBackend.putRecord({
      ...existing,
      ...(patch.name ? { name: patch.name.trim() } : {}),
      ...(patch.groupUsername !== undefined ? { groupUsername: patch.groupUsername } : {}),
      ...(patch.destination !== undefined ? { destination: patch.destination } : {}),
      ...(patch.transportCategory ? { transportCategory: patch.transportCategory } : {}),
      ...(patch.role ? { role: patch.role } : {}),
      ...(patch.participantCount !== undefined
        ? { participantCount: Math.max(1, patch.participantCount) }
        : {}),
      ...(patch.participantNames ? { participantNames: patch.participantNames } : {}),
      updatedAtMs: Date.now(),
    });
  }

  async appendTrackPoint(
    rideId: string,
    point: GroupRideLocalTrackPoint,
    participantUserId?: string | null,
    localRecordId?: string | null
  ): Promise<void> {
    // On Android native, samples are persisted directly by FusedLocationEngine in Room v3.
    if (isAndroidNativeGroupRideBridgeAvailable()) return;
    if (!isValidGroupRideTrackPoint(point)) return;
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return;

    const existing = await this.findWebRecordForParticipant(rideId, cleanUserId, localRecordId);
    if (!existing || existing.status !== 'recording') return;
    const priorSamples = await this.webBackend.getSamples(existing.localRecordId);
    if (isDuplicateGroupRideTrackPoint(priorSamples, point)) return;

    const insertedSample = await this.webBackend.addSample({
      localRecordId: existing.localRecordId,
      rideId: existing.rideId,
      trackingSessionId: existing.trackingSessionId ?? null,
      latitude: point.latitude,
      longitude: point.longitude,
      timestampMs: point.timestampMs,
      accuracyMeters: point.accuracyMeters,
      speedMps: point.speedMps,
      headingDegrees: point.headingDegrees,
    });
    const samples = [...priorSamples, insertedSample];
    const stats = computeRecordStatsFromSamples(existing.startedAtMs, existing.endedAtMs, samples);
    await this.webBackend.putRecord({
      ...existing,
      sampleCount: samples.length,
      distanceMeters: stats.distanceMeters,
      durationMs: stats.durationMs,
      averageSpeedMps: stats.averageSpeedMps,
      maxSpeedMps: stats.maxSpeedMps,
      startLocation: stats.startLocation,
      endLocation: stats.endLocation,
      previewCoordinates: stats.previewCoordinates,
      updatedAtMs: Date.now(),
    });
  }

  async finalizeRideRecording(
    rideId: string,
    endedAtIso?: string,
    participantUserId?: string | null,
    targetStatus: 'completed' | 'interrupted' = 'completed'
  ): Promise<CompletedGroupRideSummary | null> {
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return null;

    if (isAndroidNativeGroupRideBridgeAvailable()) {
      const parsedEnd = endedAtIso ? Date.parse(endedAtIso) : Number.NaN;
      const endedAtMs = Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : undefined;
      await WaylineTracking.stopGroupRideRecording!({
        rideId,
        participantUserId: cleanUserId,
        endedAtMs,
      });
      const record = await this.getRecord(rideId, cleanUserId);
      return record ? toCompletedGroupRideSummary(record) : null;
    }

    const existing = await this.findWebRecordForParticipant(rideId, cleanUserId);
    if (!existing) return null;
    if (existing.status === 'completed' && existing.endedAtMs !== null) {
      return toCompletedGroupRideSummary(existing);
    }
    if (
      targetStatus === 'interrupted' &&
      existing.status === 'interrupted' &&
      existing.endedAtMs !== null
    ) {
      return toCompletedGroupRideSummary(existing);
    }

    const samples = await this.webBackend.getSamples(existing.localRecordId);
    const lastSampleTs =
      samples.length > 0 ? samples[samples.length - 1].timestampMs : null;
    const parsedEnd = endedAtIso ? Date.parse(endedAtIso) : Number.NaN;
    const fallbackEndMs =
      targetStatus === 'interrupted'
        ? (lastSampleTs ?? existing.updatedAtMs)
        : Date.now();
    const resolvedEndMs =
      Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : fallbackEndMs;
    const endedAtMs = Math.max(existing.startedAtMs, resolvedEndMs);

    const stats = computeRecordStatsFromSamples(existing.startedAtMs, endedAtMs, samples);
    const finalized: GroupRideLocalRecord = {
      ...existing,
      status: targetStatus,
      endedAtMs,
      updatedAtMs: Date.now(),
      durationMs: stats.durationMs,
      distanceMeters: stats.distanceMeters,
      averageSpeedMps: stats.averageSpeedMps,
      maxSpeedMps: stats.maxSpeedMps,
      sampleCount: samples.length,
      startLocation: stats.startLocation,
      endLocation: stats.endLocation,
      previewCoordinates: stats.previewCoordinates,
    };
    await this.webBackend.putRecord(finalized);
    return toCompletedGroupRideSummary(finalized);
  }

  /**
   * Safely finalizes an orphaned/interrupted local recording without touching an actively
   * running Group Ride recording or destroying any persisted GPS samples.
   */
  async finalizeInterruptedRecord(
    rideId: string,
    participantUserId?: string | null,
    activeRecordingRideId?: string | null
  ): Promise<CompletedGroupRideSummary | null> {
    if (activeRecordingRideId && activeRecordingRideId === rideId) {
      throw new Error('Cannot finalize a Group Ride that is currently recording.');
    }
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return null;

    const existing = await this.getRecord(rideId, cleanUserId);
    if (!existing) return null;
    if (existing.status === 'completed' && existing.endedAtMs !== null) {
      return toCompletedGroupRideSummary(existing);
    }
    if (existing.status === 'interrupted' && existing.endedAtMs !== null) {
      return toCompletedGroupRideSummary(existing);
    }

    const samples = await this.getSamples(rideId, cleanUserId, existing.localRecordId);
    const lastSampleTs =
      samples.length > 0 ? samples[samples.length - 1].timestampMs : null;
    const endMs = Math.max(
      existing.startedAtMs,
      lastSampleTs ?? existing.updatedAtMs ?? existing.startedAtMs
    );
    return this.finalizeRideRecording(
      rideId,
      new Date(endMs).toISOString(),
      cleanUserId,
      'interrupted'
    );
  }

  async listRecords(participantUserId?: string | null): Promise<GroupRideLocalRecord[]> {
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) {
      return [];
    }
    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.getGroupRideRecords) {
      const res = await WaylineTracking.getGroupRideRecords({ participantUserId: cleanUserId });
      return res.records
        .map(mapNativeRecord)
        .filter((r) => r.participantUserId === cleanUserId);
    }
    const all = await this.webBackend.getAllRecords();
    return all.filter((r) => r.participantUserId === cleanUserId);
  }

  async getRecordingStatus(
    participantUserId?: string | null
  ): Promise<WaylineGroupRideRecordingStatusSnapshot | null> {
    if (
      !isAndroidNativeGroupRideBridgeAvailable() ||
      typeof WaylineTracking.getGroupRideRecordingStatus !== 'function'
    ) {
      return null;
    }
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return null;
    try {
      const snapshot = await WaylineTracking.getGroupRideRecordingStatus({
        participantUserId: cleanUserId,
      });
      if (
        snapshot.activeParticipantUserId &&
        snapshot.activeParticipantUserId !== cleanUserId
      ) {
        return {
          activeRideId: null,
          activeLocalRecordId: null,
          activeParticipantUserId: null,
          activeTrackingSessionId: null,
          phase: 'idle',
          sampleCount: 0,
          lastSampleTimestampMs: null,
          isLocationAvailable: true,
          locationServicesEnabled: snapshot.locationServicesEnabled,
          lastError: null,
        };
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  async getRecord(
    rideId: string,
    participantUserId?: string | null
  ): Promise<GroupRideLocalRecord | null> {
    const records = await this.listRecords(participantUserId);
    return records.find((r) => r.rideId === rideId) ?? null;
  }

  async getSamples(
    rideId: string,
    participantUserId?: string | null,
    localRecordId?: string | null
  ): Promise<GroupRideLocalSample[]> {
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return [];

    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.getGroupRideSamples) {
      const collected: GroupRideLocalSample[] = [];
      let afterSampleId = 0;
      let guard = 0;
      while (guard < 200) {
        guard++;
        const page = await WaylineTracking.getGroupRideSamples({
          rideId,
          participantUserId: cleanUserId,
          ...(localRecordId?.trim() ? { localRecordId: localRecordId.trim() } : {}),
          afterSampleId,
          limit: 500,
        });
        for (const s of page.samples) {
          collected.push({
            id: s.id,
            localRecordId: s.localRecordId ?? page.localRecordId,
            rideId: s.rideId,
            trackingSessionId: s.trackingSessionId ?? null,
            latitude: s.latitude,
            longitude: s.longitude,
            timestampMs: s.timestamp,
            accuracyMeters: Number.isFinite(s.accuracy) && s.accuracy >= 0 ? s.accuracy : null,
            speedMps: s.speed ?? null,
            headingDegrees: s.bearing ?? null,
          });
        }
        if (!page.hasMore || page.samples.length === 0) break;
        afterSampleId = page.nextAfterSampleId;
      }
      return collected.sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id);
    }

    const existing = await this.findWebRecordForParticipant(rideId, cleanUserId, localRecordId);
    if (!existing) return [];
    return this.webBackend.getSamples(existing.localRecordId);
  }

  async deleteRecord(
    rideId: string,
    participantUserId?: string | null,
    localRecordId?: string | null
  ): Promise<boolean> {
    const cleanUserId = normalizeUserId(participantUserId);
    if (!cleanUserId) return false;

    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.deleteGroupRideRecord) {
      const res = await WaylineTracking.deleteGroupRideRecord({
        rideId,
        participantUserId: cleanUserId,
        ...(localRecordId?.trim() ? { localRecordId: localRecordId.trim() } : {}),
      });
      return res.deleted;
    }

    const existing = await this.findWebRecordForParticipant(rideId, cleanUserId, localRecordId);
    if (!existing) return false;
    return this.webBackend.deleteRecord(existing.localRecordId);
  }

  async listCompletedRides(
    participantUserId?: string | null
  ): Promise<CompletedGroupRideSummary[]> {
    const records = await this.listRecords(participantUserId);
    return records.map(toCompletedGroupRideSummary);
  }

  async getCompletedRideById(
    rideId: string,
    participantUserId?: string | null
  ): Promise<CompletedGroupRideSummary | null> {
    const record = await this.getRecord(rideId, participantUserId);
    return record ? toCompletedGroupRideSummary(record) : null;
  }

  async listRecoverableDrafts(
    participantUserId?: string | null,
    activeRecordingRideId?: string | null
  ) {
    const records = await this.listRecords(participantUserId);
    return records
      .filter((r) => {
        if (activeRecordingRideId && r.rideId === activeRecordingRideId) {
          return false;
        }
        return r.status === 'recording' || r.status === 'interrupted';
      })
      .map((r) => ({
        rideId: r.rideId,
        rideName: r.name,
        transportCategory: r.transportCategory,
        startedAtIso: new Date(r.startedAtMs).toISOString(),
        endedAtIso: r.endedAtMs !== null ? new Date(r.endedAtMs).toISOString() : null,
        status: r.status,
        points: [],
      }));
  }
}

export const groupRideLocalHistoryStore = new GroupRideLocalHistoryStore();
