import type { OfflineTask, PlantCode } from '../types.ts';
import { idbStorage } from './indexedDb.ts';
import { getPlantCacheKey } from './plantService.ts';
import { apiFetch, ApiError } from './authService.ts';

const QUARANTINE_KEY = 'bsi_dwh_quarantined_legacy_queue';
const LEGACY_MIGRATION_DONE_KEY = 'bsi_dwh_legacy_queue_migrated_v3';

function safeGetLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function safeSetLocal(key: string, val: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // IndexedDB holds the full queue when localStorage hits quota
  }
}

function queueStorageKey(plantCode: PlantCode, userId: string): string {
  return getPlantCacheKey(plantCode, userId, 'offline_queue');
}

/**
 * Safely quarantines any pre-Multi-Plant offline queue entries whose owner/plant
 * cannot be verified. They are NEVER auto-synced to avoid cross-plant contamination.
 */
export async function quarantineLegacyOfflineQueues(): Promise<number> {
  try {
    if (localStorage.getItem(LEGACY_MIGRATION_DONE_KEY) === 'true') return 0;

    const legacyItems: any[] = [];
    const keysToInspect: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('bsi_dwh_offline_queue_') && !k.includes('_PWK_') && !k.includes('_BDG_')) {
        keysToInspect.push(k);
      }
    }

    for (const k of keysToInspect) {
      const data = safeGetLocal<any[]>(k, []);
      if (Array.isArray(data) && data.length > 0) {
        data.forEach((item) => {
          legacyItems.push({
            ...item,
            legacySourceKey: k,
            quarantinedAt: Date.now(),
            reason: 'Unverified pre-Multi-Plant offline queue item — requires admin reconciliation.',
          });
        });
      }
      localStorage.removeItem(k);
    }

    if (legacyItems.length > 0) {
      const existing = await idbStorage.get<any[]>(QUARANTINE_KEY, []);
      const combined = [...existing, ...legacyItems];
      await idbStorage.set(QUARANTINE_KEY, combined);
      safeSetLocal(QUARANTINE_KEY, combined.slice(-200));
    }

    localStorage.setItem(LEGACY_MIGRATION_DONE_KEY, 'true');
    return legacyItems.length;
  } catch {
    return 0;
  }
}

export async function getQuarantinedLegacyItems(): Promise<any[]> {
  return idbStorage.get<any[]>(QUARANTINE_KEY, safeGetLocal<any[]>(QUARANTINE_KEY, []));
}

export async function loadQueue(plantCode: PlantCode, userId: string): Promise<OfflineTask[]> {
  const key = queueStorageKey(plantCode, userId);
  const fromLocal = safeGetLocal<OfflineTask[]>(key, []);
  const fromIdb = await idbStorage.get<OfflineTask[]>(key, fromLocal);
  if (Array.isArray(fromIdb) && fromIdb.length >= fromLocal.length) {
    return fromIdb;
  }
  return fromLocal;
}

export async function saveQueue(plantCode: PlantCode, userId: string, queue: OfflineTask[]): Promise<void> {
  const key = queueStorageKey(plantCode, userId);
  safeSetLocal(key, queue);
  await idbStorage.set(key, queue);
}

export async function enqueueOfflineTask(params: {
  plantCode: PlantCode;
  userId: string;
  type: OfflineTask['type'];
  payload: any;
  transactionId?: string;
}): Promise<OfflineTask> {
  const queue = await loadQueue(params.plantCode, params.userId);
  const txId =
    params.transactionId ||
    `tx-${params.plantCode}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Idempotency guard: prevent duplicate queue entry with same transactionId
  if (queue.some((t) => t.transactionId === txId)) {
    return queue.find((t) => t.transactionId === txId)!;
  }

  const task: OfflineTask = {
    id: `queue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    transactionId: txId,
    plantCode: params.plantCode,
    userId: params.userId,
    type: params.type,
    payload: params.payload,
    timestamp: Date.now(),
    syncStatus: 'PENDING',
    retryCount: 0,
  };

  queue.push(task);
  await saveQueue(params.plantCode, params.userId, queue);
  return task;
}

async function dispatchTaskToOriginPlant(task: OfflineTask): Promise<void> {
  // Always send strictly to task.plantCode — NEVER to whichever plant happens to be active!
  const base = `/api/plants/${task.plantCode}`;
  if (task.type === 'STOCK_ITEMS') {
    await apiFetch(`${base}/stock/batch`, {
      method: 'POST',
      body: JSON.stringify({ items: task.payload }),
      plantContext: task.plantCode,
      suppressAuthEvents: true,
    });
  } else if (task.type === 'LOGS') {
    await apiFetch(`${base}/logs/batch`, {
      method: 'POST',
      body: JSON.stringify({ logs: task.payload }),
      plantContext: task.plantCode,
      suppressAuthEvents: true,
    });
  } else if (task.type === 'UPDATE_STOCK_ITEM') {
    await apiFetch(`${base}/stock/item`, {
      method: 'PUT',
      body: JSON.stringify(task.payload),
      plantContext: task.plantCode,
      suppressAuthEvents: true,
    });
  } else if (task.type === 'PRODUCT_BALANCE') {
    await apiFetch(`${base}/products/balance`, {
      method: 'POST',
      body: JSON.stringify(task.payload),
      plantContext: task.plantCode,
      suppressAuthEvents: true,
    });
  } else if (task.type === 'SIMPLE_TX') {
    const mod = String(task.payload?.module || 'MT').toUpperCase();
    await apiFetch(`${base}/simple/${mod}/transactions`, {
      method: 'POST',
      body: JSON.stringify({
        ...task.payload,
        clientTxId: task.payload?.clientTxId || task.transactionId,
      }),
      plantContext: task.plantCode,
      suppressAuthEvents: true,
    });
  }
}

export interface FlushResult {
  processed: number;
  remaining: number;
  revokedCount: number;
}

let isFlushing = false;

/**
 * Flushes offline queues for ALL plants belonging to the currently authenticated user,
 * routing each task STRICTLY to its original task.plantCode.
 * Tasks whose plant access has been revoked are held with syncStatus = 'ACCESS_REVOKED'.
 */
export async function flushUserOfflineQueues(userId: string): Promise<FlushResult> {
  if (!userId || (typeof navigator !== 'undefined' && !navigator.onLine) || isFlushing) {
    return { processed: 0, remaining: 0, revokedCount: 0 };
  }

  isFlushing = true;
  let processed = 0;
  let remainingTotal = 0;
  let revokedCount = 0;

  try {
    const plants: PlantCode[] = ['PWK', 'BDG'];
    for (const plantCode of plants) {
      const queue = await loadQueue(plantCode, userId);
      if (queue.length === 0) continue;

      const updated: OfflineTask[] = [];
      for (const task of queue) {
        if (task.userId !== userId || task.plantCode !== plantCode) {
          // Safety check: never dispatch mismatched task
          updated.push(task);
          continue;
        }
        try {
          await dispatchTaskToOriginPlant(task);
          processed++;
        } catch (err: any) {
          if (err instanceof ApiError && err.status === 403) {
            revokedCount++;
            updated.push({
              ...task,
              syncStatus: 'ACCESS_REVOKED',
              lastError: err.message,
              retryCount: (task.retryCount || 0) + 1,
            });
          } else if (err instanceof ApiError && err.status === 401) {
            // Session expired — keep task intact until next login
            updated.push({
              ...task,
              syncStatus: 'PENDING',
              lastError: err.message,
            });
          } else {
            const msg = String(err?.message || err);
            if (msg.includes('duplicate key') || msg.includes('23505')) {
              processed++;
            } else {
              updated.push({
                ...task,
                syncStatus: 'FAILED',
                lastError: msg,
                retryCount: (task.retryCount || 0) + 1,
              });
            }
          }
        }
      }

      await saveQueue(plantCode, userId, updated);
      remainingTotal += updated.length;
    }
  } finally {
    isFlushing = false;
  }

  return { processed, remaining: remainingTotal, revokedCount };
}

export async function getOfflineQueueSummary(userId: string): Promise<{
  PWK: { total: number; revoked: number };
  BDG: { total: number; revoked: number };
  quarantined: number;
}> {
  const [pwk, bdg, quarantined] = await Promise.all([
    userId ? loadQueue('PWK', userId) : Promise.resolve([]),
    userId ? loadQueue('BDG', userId) : Promise.resolve([]),
    getQuarantinedLegacyItems(),
  ]);
  return {
    PWK: { total: pwk.length, revoked: pwk.filter((t) => t.syncStatus === 'ACCESS_REVOKED').length },
    BDG: { total: bdg.length, revoked: bdg.filter((t) => t.syncStatus === 'ACCESS_REVOKED').length },
    quarantined: quarantined.length,
  };
}
