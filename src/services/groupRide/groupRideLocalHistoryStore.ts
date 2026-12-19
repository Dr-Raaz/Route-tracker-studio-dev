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

/**
 * Dedicated local storage boundary for Group Ride history and GPS samples.
 *
 * Isolation guarantee:
 * - On Android native, reads/writes ONLY `group_ride_records` and `group_ride_samples`
 *   in Room v2 via `WaylineTrackingPlugin` (`GROUP_RIDE_RECORDING` consumer), NEVER
 *   touching solo `tracking_sessions` or `gps_samples`.
 * - On Web, uses its own IndexedDB database `wayline-group-ride-db` (distinct from
 *   solo `wayline-gps-db`), with clean in-memory fallback when IndexedDB is unavailable.
 */
export const GROUP_RIDE_INDEXED_DB_NAME = 'wayline-group-ride-db';
const GROUP_RIDE_INDEXED_DB_VERSION = 1;
const STORE_RECORDS = 'group_ride_records';
const STORE_SAMPLES = 'group_ride_samples';

export interface GroupRideLocalRecord {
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
  previewCoordinates: [number, number][];
  participantUserId?: string | null;
  trackingSessionId?: string | null;
}

export interface GroupRideLocalSample {
  id: number;
  rideId: string;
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
    rideId: record.rideId,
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

export function computeRecordStatsFromSamples(
  startedAtMs: number,
  endedAtMs: number | null,
  samples: readonly GroupRideLocalSample[]
): {
  distanceMeters: number;
  durationMs: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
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
      previewCoordinates: [],
    };
  }
  const ordered = [...samples].sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id);
  let distanceMeters = 0;
  let maxSpeedMps: number | null =
    ordered[0].speedMps !== null && ordered[0].speedMps >= 0 ? ordered[0].speedMps : null;

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    const seg = haversineDistanceMeters(prev.latitude, prev.longitude, curr.latitude, curr.longitude);
    const dtSec = Math.max(0, (curr.timestampMs - prev.timestampMs) / 1000);
    if (Number.isFinite(seg) && (dtSec <= 0 || seg / dtSec <= 90)) {
      distanceMeters += seg;
    }
    if (curr.speedMps !== null && Number.isFinite(curr.speedMps) && curr.speedMps >= 0) {
      maxSpeedMps = maxSpeedMps === null ? curr.speedMps : Math.max(maxSpeedMps, curr.speedMps);
    }
  }

  const effectiveStart = Math.min(startedAtMs, ordered[0].timestampMs);
  const effectiveEnd = Math.max(endedAtMs ?? ordered[ordered.length - 1].timestampMs, ordered[ordered.length - 1].timestampMs);
  const durationMs = Math.max(0, effectiveEnd - effectiveStart);
  const averageSpeedMps = durationMs > 0 && distanceMeters > 0 ? distanceMeters / (durationMs / 1000) : null;

  return {
    distanceMeters,
    durationMs,
    averageSpeedMps,
    maxSpeedMps,
    previewCoordinates: downsampleCoordinates(ordered),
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

// ── Web Dedicated IndexedDB Backing Store ─────────────────────────────────────

interface WebIdbBackend {
  putRecord(record: GroupRideLocalRecord): Promise<void>;
  getRecord(rideId: string): Promise<GroupRideLocalRecord | null>;
  getAllRecords(): Promise<GroupRideLocalRecord[]>;
  deleteRecord(rideId: string): Promise<boolean>;
  addSample(sample: Omit<GroupRideLocalSample, 'id'>): Promise<GroupRideLocalSample>;
  getSamples(rideId: string): Promise<GroupRideLocalSample[]>;
}

function createInMemoryBackend(): WebIdbBackend {
  const records = new Map<string, GroupRideLocalRecord>();
  const samples = new Map<string, GroupRideLocalSample[]>();
  let nextId = 1;

  return {
    async putRecord(record) {
      records.set(record.rideId, { ...record });
    },
    async getRecord(rideId) {
      const r = records.get(rideId);
      return r ? { ...r } : null;
    },
    async getAllRecords() {
      return [...records.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
    },
    async deleteRecord(rideId) {
      samples.delete(rideId);
      return records.delete(rideId);
    },
    async addSample(sample) {
      const list = samples.get(sample.rideId) ?? [];
      const created: GroupRideLocalSample = { ...sample, id: nextId++ };
      list.push(created);
      samples.set(sample.rideId, list);
      return created;
    },
    async getSamples(rideId) {
      return [...(samples.get(rideId) ?? [])].sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id);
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
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_RECORDS)) {
        const recordStore = db.createObjectStore(STORE_RECORDS, { keyPath: 'rideId' });
        recordStore.createIndex('startedAtMs', 'startedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SAMPLES)) {
        const sampleStore = db.createObjectStore(STORE_SAMPLES, {
          keyPath: 'id',
          autoIncrement: true,
        });
        sampleStore.createIndex('rideId', 'rideId', { unique: false });
        sampleStore.createIndex('rideId_timestampMs', ['rideId', 'timestampMs'], { unique: false });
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
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS, 'readwrite');
        tx.objectStore(STORE_RECORDS).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async getRecord(rideId) {
      const db = await getDb();
      if (!db) return memoryFallback.getRecord(rideId);
      return new Promise<GroupRideLocalRecord | null>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS, 'readonly');
        const req = tx.objectStore(STORE_RECORDS).get(rideId);
        req.onsuccess = () => resolve((req.result as GroupRideLocalRecord | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
    },
    async getAllRecords() {
      const db = await getDb();
      if (!db) return memoryFallback.getAllRecords();
      return new Promise<GroupRideLocalRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_RECORDS, 'readonly');
        const req = tx.objectStore(STORE_RECORDS).getAll();
        req.onsuccess = () => {
          const all = (req.result as GroupRideLocalRecord[]) ?? [];
          resolve(all.sort((a, b) => b.startedAtMs - a.startedAtMs));
        };
        req.onerror = () => reject(req.error);
      });
    },
    async deleteRecord(rideId) {
      const db = await getDb();
      if (!db) return memoryFallback.deleteRecord(rideId);
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction([STORE_RECORDS, STORE_SAMPLES], 'readwrite');
        const recStore = tx.objectStore(STORE_RECORDS);
        const existingReq = recStore.get(rideId);
        let existed = false;
        existingReq.onsuccess = () => {
          existed = Boolean(existingReq.result);
          recStore.delete(rideId);
          const sampleIndex = tx.objectStore(STORE_SAMPLES).index('rideId');
          const keyReq = sampleIndex.getAllKeys(rideId);
          keyReq.onsuccess = () => {
            const sampleStore = tx.objectStore(STORE_SAMPLES);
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
      return new Promise<GroupRideLocalSample>((resolve, reject) => {
        const tx = db.transaction(STORE_SAMPLES, 'readwrite');
        const req = tx.objectStore(STORE_SAMPLES).add(sample);
        req.onsuccess = () => resolve({ ...sample, id: Number(req.result) });
        tx.onerror = () => reject(tx.error);
      });
    },
    async getSamples(rideId) {
      const db = await getDb();
      if (!db) return memoryFallback.getSamples(rideId);
      return new Promise<GroupRideLocalSample[]>((resolve, reject) => {
        const tx = db.transaction(STORE_SAMPLES, 'readonly');
        const idx = tx.objectStore(STORE_SAMPLES).index('rideId');
        const req = idx.getAll(rideId);
        req.onsuccess = () => {
          const rows = (req.result as GroupRideLocalSample[]) ?? [];
          resolve(rows.sort((a, b) => a.timestampMs - b.timestampMs || a.id - b.id));
        };
        req.onerror = () => reject(req.error);
      });
    },
  };
}

export class GroupRideLocalHistoryStore implements LocalGroupRideStorePort {
  private readonly webBackend: WebIdbBackend;

  constructor(webBackend?: WebIdbBackend) {
    this.webBackend = webBackend ?? createIndexedDbBackend();
  }

  async startRecording(input: StartLocalGroupRideInput): Promise<{ started: boolean }> {
    const now = input.startedAtMs ?? Date.now();
    if (isAndroidNativeGroupRideBridgeAvailable()) {
      const result = await WaylineTracking.startGroupRideRecording!({
        rideId: input.rideId,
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
      return { started: true };
    }

    const existing = await this.webBackend.getRecord(input.rideId);
    if (existing && existing.status === 'completed') {
      throw new Error('This Group Ride has already ended and cannot be resumed.');
    }
    const next: GroupRideLocalRecord = {
      rideId: input.rideId,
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
      previewCoordinates: existing?.previewCoordinates ?? [],
      participantUserId: input.participantUserId ?? existing?.participantUserId ?? null,
      trackingSessionId: existing?.trackingSessionId ?? input.trackingSessionId ?? null,
    };
    await this.webBackend.putRecord(next);
    return { started: true };
  }

  async reconcileRemoteRecording(auth?: GroupRideNativeAuthCredentials | null): Promise<void> {
    if (
      !isAndroidNativeGroupRideBridgeAvailable() ||
      typeof WaylineTracking.reconcileGroupRideRecording !== 'function'
    ) {
      return;
    }
    await WaylineTracking.reconcileGroupRideRecording(
      auth
        ? {
            supabaseUrl: auth.supabaseUrl,
            publishableKey: auth.publishableKey,
            accessToken: auth.accessToken,
            refreshToken: auth.refreshToken,
          }
        : undefined
    );
  }

  async updateMetadata(
    rideId: string,
    patch: Partial<
      Pick<
        StartLocalGroupRideInput,
        'name' | 'groupUsername' | 'destination' | 'transportCategory' | 'role' | 'participantCount' | 'participantNames'
      >
    >
  ): Promise<void> {
    if (isAndroidNativeGroupRideBridgeAvailable()) {
      await WaylineTracking.updateGroupRideRecordingMetadata!({
        rideId,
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

    const existing = await this.webBackend.getRecord(rideId);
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

  async appendTrackPoint(rideId: string, point: GroupRideLocalTrackPoint): Promise<void> {
    // On Android native, samples are persisted directly by FusedLocationEngine in Room v2.
    if (isAndroidNativeGroupRideBridgeAvailable()) return;
    if (!isValidGroupRideTrackPoint(point)) return;

    const existing = await this.webBackend.getRecord(rideId);
    if (!existing || existing.status !== 'recording') return;
    const priorSamples = await this.webBackend.getSamples(rideId);
    if (isDuplicateGroupRideTrackPoint(priorSamples, point)) return;

    await this.webBackend.addSample({
      rideId,
      latitude: point.latitude,
      longitude: point.longitude,
      timestampMs: point.timestampMs,
      accuracyMeters: point.accuracyMeters,
      speedMps: point.speedMps,
      headingDegrees: point.headingDegrees,
    });
    const samples = await this.webBackend.getSamples(rideId);
    const stats = computeRecordStatsFromSamples(existing.startedAtMs, existing.endedAtMs, samples);
    await this.webBackend.putRecord({
      ...existing,
      sampleCount: samples.length,
      distanceMeters: stats.distanceMeters,
      durationMs: stats.durationMs,
      averageSpeedMps: stats.averageSpeedMps,
      maxSpeedMps: stats.maxSpeedMps,
      previewCoordinates: stats.previewCoordinates,
      updatedAtMs: Date.now(),
    });
  }

  async finalizeRideRecording(
    rideId: string,
    endedAtIso = new Date().toISOString()
  ): Promise<CompletedGroupRideSummary | null> {
    if (isAndroidNativeGroupRideBridgeAvailable()) {
      const parsedEnd = Date.parse(endedAtIso);
      const endedAtMs = Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : undefined;
      await WaylineTracking.stopGroupRideRecording!({ rideId, endedAtMs });
      const record = await this.getRecord(rideId);
      return record ? toCompletedGroupRideSummary(record) : null;
    }

    const existing = await this.webBackend.getRecord(rideId);
    if (!existing) return null;
    if (existing.status === 'completed' && existing.endedAtMs !== null) {
      return toCompletedGroupRideSummary(existing);
    }
    const endedAtMs = Math.max(
      existing.startedAtMs,
      Date.parse(endedAtIso) || Date.now()
    );
    const samples = await this.webBackend.getSamples(rideId);
    const stats = computeRecordStatsFromSamples(existing.startedAtMs, endedAtMs, samples);
    const finalized: GroupRideLocalRecord = {
      ...existing,
      status: 'completed',
      endedAtMs,
      updatedAtMs: endedAtMs,
      durationMs: stats.durationMs,
      distanceMeters: stats.distanceMeters,
      averageSpeedMps: stats.averageSpeedMps,
      maxSpeedMps: stats.maxSpeedMps,
      sampleCount: samples.length,
      previewCoordinates: stats.previewCoordinates,
    };
    await this.webBackend.putRecord(finalized);
    return toCompletedGroupRideSummary(finalized);
  }

  async listRecords(): Promise<GroupRideLocalRecord[]> {
    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.getGroupRideRecords) {
      const res = await WaylineTracking.getGroupRideRecords();
      return res.records.map(mapNativeRecord);
    }
    return this.webBackend.getAllRecords();
  }

  async getRecordingStatus(): Promise<WaylineGroupRideRecordingStatusSnapshot | null> {
    if (
      !isAndroidNativeGroupRideBridgeAvailable() ||
      typeof WaylineTracking.getGroupRideRecordingStatus !== 'function'
    ) {
      return null;
    }
    try {
      return await WaylineTracking.getGroupRideRecordingStatus();
    } catch {
      return null;
    }
  }

  async getRecord(rideId: string): Promise<GroupRideLocalRecord | null> {
    const records = await this.listRecords();
    return records.find((r) => r.rideId === rideId) ?? null;
  }

  async getSamples(rideId: string): Promise<GroupRideLocalSample[]> {
    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.getGroupRideSamples) {
      const collected: GroupRideLocalSample[] = [];
      let afterSampleId = 0;
      let guard = 0;
      while (guard < 200) {
        guard++;
        const page = await WaylineTracking.getGroupRideSamples({
          rideId,
          afterSampleId,
          limit: 500,
        });
        for (const s of page.samples) {
          collected.push({
            id: s.id,
            rideId: s.rideId,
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
    return this.webBackend.getSamples(rideId);
  }

  async deleteRecord(rideId: string): Promise<boolean> {
    if (isAndroidNativeGroupRideBridgeAvailable() && WaylineTracking.deleteGroupRideRecord) {
      const res = await WaylineTracking.deleteGroupRideRecord({ rideId });
      return res.deleted;
    }
    return this.webBackend.deleteRecord(rideId);
  }

  async listCompletedRides(): Promise<CompletedGroupRideSummary[]> {
    const records = await this.listRecords();
    return records.map(toCompletedGroupRideSummary);
  }

  async getCompletedRideById(rideId: string): Promise<CompletedGroupRideSummary | null> {
    const record = await this.getRecord(rideId);
    return record ? toCompletedGroupRideSummary(record) : null;
  }

  async listRecoverableDrafts() {
    const records = await this.listRecords();
    return records
      .filter((r) => r.status === 'recording')
      .map((r) => ({
        rideId: r.rideId,
        rideName: r.name,
        transportCategory: r.transportCategory,
        startedAtIso: new Date(r.startedAtMs).toISOString(),
        endedAtIso: null,
        status: r.status,
        points: [],
      }));
  }
}

export const groupRideLocalHistoryStore = new GroupRideLocalHistoryStore();
