import {
  type LogEntry,
  type OpnameRequest,
  type PlantCode,
  type Product,
  type SimpleItem,
  type SimpleTransaction,
  type StockItem,
} from '../types.ts';
import { idbStorage } from './indexedDb.ts';
import { apiFetch, ApiError, authService } from './authService.ts';
import {
  getActivePlant,
  getActiveUserId,
  getPlantCacheKey,
  getRequestSignal,
  getSwitchEpoch,
  isRequestStale,
} from './plantService.ts';
import {
  enqueueOfflineTask,
  flushUserOfflineQueues,
  loadQueue,
  quarantineLegacyOfflineQueues,
} from './offlineQueue.ts';

interface PlantMemoryBucket {
  products: Product[];
  lastProductsFetch: number;
  productsCacheDirty: boolean;
  productsFullySynced: boolean;

  stock: StockItem[];
  lastStockFetch: number;
  stockCacheDirty: boolean;
  stockFullySynced: boolean;

  logs: LogEntry[];
  lastLogsFetch: number;
  logsCacheDirty: boolean;
  logsFullySynced: boolean;

  simpleItems: Partial<Record<'MT' | 'GA' | 'HR', { data: SimpleItem[]; timestamp: number }>>;
  simpleTx: Partial<Record<'MT' | 'GA' | 'HR', { data: SimpleTransaction[]; timestamp: number }>>;

  opnameRequests: OpnameRequest[];
  lastOpnameFetch: number;

  hydrated: boolean;
  hydratingPromise: Promise<void> | null;
}

const memoryBuckets = new Map<string, PlantMemoryBucket>();
const LEGACY_CACHE_MIGRATED_KEY = 'bsi_dwh_legacy_cache_migrated_pwk_v3';

function bucketKey(plantCode: PlantCode, userId: string): string {
  return `${plantCode}:${userId}`;
}

function createEmptyBucket(): PlantMemoryBucket {
  return {
    products: [],
    lastProductsFetch: 0,
    productsCacheDirty: true,
    productsFullySynced: false,
    stock: [],
    lastStockFetch: 0,
    stockCacheDirty: true,
    stockFullySynced: false,
    logs: [],
    lastLogsFetch: 0,
    logsCacheDirty: true,
    logsFullySynced: false,
    simpleItems: {},
    simpleTx: {},
    opnameRequests: [],
    lastOpnameFetch: 0,
    hydrated: false,
    hydratingPromise: null,
  };
}

function safeGetStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function safeSetStorage(key: string, val: any): void {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore quota error (IndexedDB stores full dataset)
  }
}

function requireContext(): { plantCode: PlantCode; userId: string; epoch: number } {
  const plantCode = getActivePlant();
  const userId = getActiveUserId();
  if (!plantCode || !userId) {
    throw new Error('Plant aktif belum dipilih. Silakan pilih plant terlebih dahulu.');
  }
  return { plantCode, userId, epoch: getSwitchEpoch() };
}

function getBucket(plantCode: PlantCode, userId: string): PlantMemoryBucket {
  const k = bucketKey(plantCode, userId);
  let bucket = memoryBuckets.get(k);
  if (!bucket) {
    bucket = createEmptyBucket();
    // Fast synchronous boot from namespaced localStorage
    const pKey = getPlantCacheKey(plantCode, userId, 'products');
    const sKey = getPlantCacheKey(plantCode, userId, 'stock');
    const lKey = getPlantCacheKey(plantCode, userId, 'logs');
    bucket.products = safeGetStorage<Product[]>(pKey, []);
    bucket.stock = safeGetStorage<StockItem[]>(sKey, []);
    bucket.logs = safeGetStorage<LogEntry[]>(lKey, []);
    bucket.productsCacheDirty = bucket.products.length === 0;
    bucket.stockCacheDirty = bucket.stock.length === 0;
    bucket.logsCacheDirty = bucket.logs.length === 0;
    memoryBuckets.set(k, bucket);
  }
  return bucket;
}

/**
 * Safely migrates pre-Multi-Plant local caches strictly into Plant Purwakarta (PWK).
 * NEVER copies legacy cache to Bandung (BDG).
 */
async function migrateLegacyCachesToPwkIfNeeded(userId: string): Promise<void> {
  try {
    if (localStorage.getItem(LEGACY_CACHE_MIGRATED_KEY) === 'true') return;
    await quarantineLegacyOfflineQueues();

    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith('bsi_dwh_cache_products_') && !k.includes('_PWK_') && !k.includes('_BDG_')) {
        const legacyProducts = await idbStorage.get<Product[]>(k, safeGetStorage<Product[]>(k, []));
        if (Array.isArray(legacyProducts) && legacyProducts.length > 0) {
          await idbStorage.set(getPlantCacheKey('PWK', userId, 'products'), legacyProducts);
        }
      } else if (k.startsWith('bsi_dwh_cache_stock_') && !k.includes('_PWK_') && !k.includes('_BDG_')) {
        const legacyStock = await idbStorage.get<StockItem[]>(k, safeGetStorage<StockItem[]>(k, []));
        if (Array.isArray(legacyStock) && legacyStock.length > 0) {
          await idbStorage.set(getPlantCacheKey('PWK', userId, 'stock'), legacyStock);
        }
      } else if (k.startsWith('bsi_dwh_cache_logs_') && !k.includes('_PWK_') && !k.includes('_BDG_')) {
        const legacyLogs = await idbStorage.get<LogEntry[]>(k, safeGetStorage<LogEntry[]>(k, []));
        if (Array.isArray(legacyLogs) && legacyLogs.length > 0) {
          await idbStorage.set(getPlantCacheKey('PWK', userId, 'logs'), legacyLogs);
        }
      }
    }
    localStorage.setItem(LEGACY_CACHE_MIGRATED_KEY, 'true');
  } catch {
    // non-fatal
  }
}

async function ensureBucketHydrated(plantCode: PlantCode, userId: string): Promise<PlantMemoryBucket> {
  const bucket = getBucket(plantCode, userId);
  if (bucket.hydrated) return bucket;
  if (!bucket.hydratingPromise) {
    bucket.hydratingPromise = (async () => {
      try {
        if (plantCode === 'PWK') {
          await migrateLegacyCachesToPwkIfNeeded(userId);
        }
        const pKey = getPlantCacheKey(plantCode, userId, 'products');
        const sKey = getPlantCacheKey(plantCode, userId, 'stock');
        const lKey = getPlantCacheKey(plantCode, userId, 'logs');
        const [p, s, l] = await Promise.all([
          idbStorage.get<Product[]>(pKey, bucket.products),
          idbStorage.get<StockItem[]>(sKey, bucket.stock),
          idbStorage.get<LogEntry[]>(lKey, bucket.logs),
        ]);
        if (Array.isArray(p) && p.length > 0) {
          bucket.products = p;
          bucket.productsCacheDirty = false;
        }
        if (Array.isArray(s) && s.length > 0) {
          bucket.stock = s;
          bucket.stockCacheDirty = false;
        }
        if (Array.isArray(l) && l.length > 0) {
          bucket.logs = l;
          bucket.logsCacheDirty = false;
        }
      } catch (err) {
        console.warn('[DWH] IndexedDB hydration warning:', err);
      } finally {
        bucket.hydrated = true;
      }
    })();
  }
  await bucket.hydratingPromise;
  return bucket;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  initialDelayMs = 400,
  timeoutMs = 15000
): Promise<T> {
  let lastError: any;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      let timerId: any;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(
          () => reject(new Error(`Timeout koneksi database (${timeoutMs / 1000}s)`)),
          timeoutMs
        );
      });
      const result = await Promise.race([fn(), timeoutPromise]);
      clearTimeout(timerId);
      return result;
    } catch (err: any) {
      lastError = err;
      // Do not retry auth/permission/abort/config errors
      if (
        err?.name === 'AbortError' ||
        (err instanceof ApiError && [400, 401, 403, 404, 409, 503].includes(err.status))
      ) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, initialDelayMs * Math.pow(1.5, attempt - 1)));
      }
    }
  }
  throw lastError;
}

export const db = {
  getCachedProducts: (): Product[] => {
    const p = getActivePlant();
    const u = getActiveUserId();
    return p && u ? getBucket(p, u).products : [];
  },
  getCachedStock: (): StockItem[] => {
    const p = getActivePlant();
    const u = getActiveUserId();
    return p && u ? getBucket(p, u).stock : [];
  },
  getCachedLogs: (): LogEntry[] => {
    const p = getActivePlant();
    const u = getActiveUserId();
    return p && u ? getBucket(p, u).logs : [];
  },

  invalidateProductsCache: () => {
    const p = getActivePlant();
    const u = getActiveUserId();
    if (p && u) getBucket(p, u).productsCacheDirty = true;
  },
  invalidateStockCache: () => {
    const p = getActivePlant();
    const u = getActiveUserId();
    if (p && u) getBucket(p, u).stockCacheDirty = true;
  },
  invalidateLogsCache: () => {
    const p = getActivePlant();
    const u = getActiveUserId();
    if (p && u) getBucket(p, u).logsCacheDirty = true;
  },
  invalidateSimpleTxCache: (mod?: 'MT' | 'GA' | 'HR') => {
    const p = getActivePlant();
    const u = getActiveUserId();
    if (!p || !u) return;
    const b = getBucket(p, u);
    if (mod) {
      delete b.simpleTx[mod];
    } else {
      b.simpleTx = {};
    }
  },
  clearAllCache: () => {
    const p = getActivePlant();
    const u = getActiveUserId();
    if (!p || !u) return;
    const b = getBucket(p, u);
    b.productsCacheDirty = true;
    b.stockCacheDirty = true;
    b.logsCacheDirty = true;
    b.productsFullySynced = false;
    b.stockFullySynced = false;
    b.logsFullySynced = false;
    b.simpleTx = {};
    b.simpleItems = {};
    b.lastProductsFetch = 0;
    b.lastStockFetch = 0;
    b.lastLogsFetch = 0;
    b.lastOpnameFetch = 0;
  },
  resetMemoryBuckets: () => {
    memoryBuckets.clear();
  },

  // --- AUTH DELEGATES ---
  login: async (user: string, pass: string) => authService.login(user, pass),
  verifyPassword: async (_username: string, pass: string) => authService.verifyPassword(pass),
  updatePresence: async (_username: string) => {},
  getOnlineUsers: async () => [],

  // --- PRODUCTS ---
  getProducts: async (forceFresh = false): Promise<Product[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = await ensureBucketHydrated(plantCode, userId);
    const now = Date.now();

    if (
      !forceFresh &&
      !bucket.productsCacheDirty &&
      bucket.productsFullySynced &&
      bucket.products.length > 0 &&
      now - bucket.lastProductsFetch < 180000
    ) {
      return bucket.products;
    }

    const pKey = getPlantCacheKey(plantCode, userId, 'products');
    try {
      const countRes = await withRetry(() =>
        apiFetch<{ count: number }>(`/api/plants/${plantCode}/products/count`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];
      const total = countRes.count || 0;

      if (!forceFresh && !bucket.productsCacheDirty && bucket.products.length === total && total > 0) {
        bucket.productsFullySynced = true;
        bucket.lastProductsFetch = now;
        return bucket.products;
      }

      const res = await withRetry(() =>
        apiFetch<{ data: Product[] }>(`/api/plants/${plantCode}/products`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];

      const mapped = Array.isArray(res.data) ? res.data : [];
      bucket.products = mapped;
      bucket.productsCacheDirty = false;
      bucket.productsFullySynced = true;
      bucket.lastProductsFetch = now;
      idbStorage.set(pKey, mapped);
      safeSetStorage(pKey, mapped.slice(0, 500));
      return mapped;
    } catch (e: any) {
      if (e?.name === 'AbortError' || isRequestStale(epoch, plantCode)) return [];
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 503)) throw e;
      console.warn(`[DWH:${plantCode}] getProducts warning, using cache:`, e);
      return bucket.products;
    }
  },

  upsertProduct: async (product: Product): Promise<void> => {
    const { plantCode, userId } = requireContext();
    getBucket(plantCode, userId).productsCacheDirty = true;
    await apiFetch(`/api/plants/${plantCode}/products`, {
      method: 'POST',
      body: JSON.stringify(product),
      plantContext: plantCode,
    });
  },

  deleteProduct: async (productId: string): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.productsCacheDirty = true;
    await apiFetch(`/api/plants/${plantCode}/products/${encodeURIComponent(productId)}`, {
      method: 'DELETE',
      plantContext: plantCode,
    });
    bucket.products = bucket.products.filter((p) => p.id !== productId);
    const pKey = getPlantCacheKey(plantCode, userId, 'products');
    idbStorage.set(pKey, bucket.products);
    safeSetStorage(pKey, bucket.products.slice(0, 500));
  },

  updateProductBalance: async (productName: string, qtyChange: number, allowQueue = true): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.productsCacheDirty = true;
    try {
      const res = await withRetry(() =>
        apiFetch<{ result: { id: string; stock: number } | null }>(`/api/plants/${plantCode}/products/balance`, {
          method: 'POST',
          body: JSON.stringify({ productName, qtyChange }),
          plantContext: plantCode,
        })
      );
      if (res.result) {
        bucket.products = bucket.products.map((p) =>
          p.id === res.result!.id ? { ...p, stockToday: res.result!.stock } : p
        );
        const pKey = getPlantCacheKey(plantCode, userId, 'products');
        idbStorage.set(pKey, bucket.products);
        safeSetStorage(pKey, bucket.products.slice(0, 500));
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 503)) throw err;
      if (allowQueue) {
        await enqueueOfflineTask({
          plantCode,
          userId,
          type: 'PRODUCT_BALANCE',
          payload: { productName, qtyChange },
        });
      } else {
        throw err;
      }
    }
  },

  recalculateProductStock: async (productId: string): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.productsCacheDirty = true;
    const res = await apiFetch<{ result: { initialStock: number; stockToday: number } | null }>(
      `/api/plants/${plantCode}/products/${encodeURIComponent(productId)}/recalculate`,
      { method: 'POST', plantContext: plantCode }
    );
    if (res.result) {
      bucket.products = bucket.products.map((p) =>
        p.id === productId
          ? { ...p, initialStock: res.result!.initialStock, stockToday: res.result!.stockToday }
          : p
      );
      const pKey = getPlantCacheKey(plantCode, userId, 'products');
      idbStorage.set(pKey, bucket.products);
      safeSetStorage(pKey, bucket.products.slice(0, 500));
    }
  },

  updateInitialStock: async (productId: string, newInitialQty: number): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.productsCacheDirty = true;
    const res = await apiFetch<{ result: { initialStock: number; stockToday: number } | null }>(
      `/api/plants/${plantCode}/products/${encodeURIComponent(productId)}/initial-stock`,
      {
        method: 'PUT',
        body: JSON.stringify({ initialStock: newInitialQty }),
        plantContext: plantCode,
      }
    );
    if (res.result) {
      bucket.products = bucket.products.map((p) =>
        p.id === productId
          ? { ...p, initialStock: res.result!.initialStock, stockToday: res.result!.stockToday }
          : p
      );
      const pKey = getPlantCacheKey(plantCode, userId, 'products');
      idbStorage.set(pKey, bucket.products);
      safeSetStorage(pKey, bucket.products.slice(0, 500));
    }
  },

  // --- STOCK ITEMS ---
  getAllStock: async (forceFresh = false): Promise<StockItem[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = await ensureBucketHydrated(plantCode, userId);
    const now = Date.now();

    if (
      !forceFresh &&
      !bucket.stockCacheDirty &&
      bucket.stockFullySynced &&
      bucket.stock.length > 0 &&
      now - bucket.lastStockFetch < 180000
    ) {
      return bucket.stock;
    }

    const sKey = getPlantCacheKey(plantCode, userId, 'stock');
    try {
      const countRes = await withRetry(() =>
        apiFetch<{ count: number }>(`/api/plants/${plantCode}/stock/count`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];
      const total = countRes.count || 0;

      if (!forceFresh && !bucket.stockCacheDirty && bucket.stock.length === total && total > 0) {
        bucket.stockFullySynced = true;
        bucket.lastStockFetch = now;
        return bucket.stock;
      }

      const res = await withRetry(() =>
        apiFetch<{ data: StockItem[] }>(`/api/plants/${plantCode}/stock`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];

      const mapped = Array.isArray(res.data) ? res.data : [];
      const fetchedIds = new Set(mapped.map((s) => s.uniqueId));
      const nowTs = Date.now();
      const pendingLocal = bucket.stock.filter(
        (s) => !fetchedIds.has(s.uniqueId) && nowTs - (Number(s.createdAt) || 0) < 600000
      );

      const queue = await loadQueue(plantCode, userId);
      queue.forEach((task) => {
        if (task.type === 'STOCK_ITEMS' && Array.isArray(task.payload)) {
          task.payload.forEach((item: StockItem) => {
            if (!fetchedIds.has(item.uniqueId) && !pendingLocal.some((p) => p.uniqueId === item.uniqueId)) {
              pendingLocal.push(item);
            }
          });
        }
      });

      const merged = [...mapped, ...pendingLocal];
      bucket.stock = merged;
      bucket.stockCacheDirty = false;
      bucket.stockFullySynced = true;
      bucket.lastStockFetch = now;
      idbStorage.set(sKey, merged);
      safeSetStorage(sKey, merged.slice(0, 500));
      return merged;
    } catch (e: any) {
      if (e?.name === 'AbortError' || isRequestStale(epoch, plantCode)) return [];
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 503)) throw e;
      console.warn(`[DWH:${plantCode}] getAllStock warning, using cache:`, e);
      return bucket.stock;
    }
  },

  addStockItems: async (items: StockItem[], allowQueue = true): Promise<void> => {
    if (!items || items.length === 0) return;
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.stockCacheDirty = true;
    bucket.productsCacheDirty = true;

    const existingMap = new Map(bucket.stock.map((s) => [s.uniqueId, s]));
    items.forEach((it) => existingMap.set(it.uniqueId, it));
    bucket.stock = Array.from(existingMap.values());
    const sKey = getPlantCacheKey(plantCode, userId, 'stock');
    idbStorage.set(sKey, bucket.stock);
    safeSetStorage(sKey, bucket.stock.slice(0, 500));

    try {
      await withRetry(() =>
        apiFetch(`/api/plants/${plantCode}/stock/batch`, {
          method: 'POST',
          body: JSON.stringify({ items }),
          plantContext: plantCode,
        })
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 503)) throw err;
      if (allowQueue) {
        await enqueueOfflineTask({
          plantCode,
          userId,
          type: 'STOCK_ITEMS',
          payload: items,
        });
      } else {
        throw err;
      }
    }
  },

  updateStockItem: async (item: StockItem, allowQueue = true): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.stockCacheDirty = true;
    bucket.productsCacheDirty = true;

    bucket.stock = bucket.stock.map((s) => (s.uniqueId === item.uniqueId ? item : s));
    const sKey = getPlantCacheKey(plantCode, userId, 'stock');
    idbStorage.set(sKey, bucket.stock);
    safeSetStorage(sKey, bucket.stock.slice(0, 500));

    try {
      await withRetry(() =>
        apiFetch(`/api/plants/${plantCode}/stock/item`, {
          method: 'PUT',
          body: JSON.stringify(item),
          plantContext: plantCode,
        })
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 503)) throw err;
      if (allowQueue) {
        await enqueueOfflineTask({
          plantCode,
          userId,
          type: 'UPDATE_STOCK_ITEM',
          payload: item,
        });
      } else {
        throw err;
      }
    }
  },

  extendExpiryDate: async (uniqueId: string, newExpiryDate: string): Promise<void> => {
    const { plantCode, userId } = requireContext();
    getBucket(plantCode, userId).stockCacheDirty = true;
    await withRetry(() =>
      apiFetch(`/api/plants/${plantCode}/stock/extend-expiry`, {
        method: 'POST',
        body: JSON.stringify({ uniqueId, newExpiryDate }),
        plantContext: plantCode,
      })
    );
  },

  // --- LOGS ---
  getAllLogs: async (forceFresh = false): Promise<LogEntry[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = await ensureBucketHydrated(plantCode, userId);
    const now = Date.now();
    const lKey = getPlantCacheKey(plantCode, userId, 'logs');

    try {
      if (!forceFresh && !bucket.logsCacheDirty && bucket.logs.length > 0) {
        if (bucket.logsFullySynced && now - bucket.lastLogsFetch < 45000) {
          return bucket.logs;
        }

        let cacheComplete = bucket.logsFullySynced;
        if (!cacheComplete) {
          const countRes = await apiFetch<{ count: number }>(`/api/plants/${plantCode}/logs/count`, {
            plantContext: plantCode,
            signal: getRequestSignal(),
          });
          if (isRequestStale(epoch, plantCode)) return [];
          if (typeof countRes.count === 'number' && bucket.logs.length >= countRes.count) {
            cacheComplete = true;
            bucket.logsFullySynced = true;
          }
        }

        if (cacheComplete) {
          const maxTs = bucket.logs.reduce((max, l) => ((Number(l.timestamp) || 0) > max ? Number(l.timestamp) : max), 0);
          const deltaRes = await apiFetch<{ data: LogEntry[] }>(`/api/plants/${plantCode}/logs?since=${maxTs}`, {
            plantContext: plantCode,
            signal: getRequestSignal(),
          });
          if (isRequestStale(epoch, plantCode)) return [];
          bucket.lastLogsFetch = now;
          const deltaLogs = Array.isArray(deltaRes.data) ? deltaRes.data : [];
          if (deltaLogs.length === 0) return bucket.logs;

          const idSet = new Set(deltaLogs.map((l) => l.id));
          bucket.logs = [...deltaLogs, ...bucket.logs.filter((l) => !idSet.has(l.id))].sort(
            (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
          );
          idbStorage.set(lKey, bucket.logs);
          safeSetStorage(lKey, bucket.logs.slice(0, 500));
          return bucket.logs;
        }
      }

      const res = await withRetry(() =>
        apiFetch<{ data: LogEntry[] }>(`/api/plants/${plantCode}/logs`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];

      const mapped = Array.isArray(res.data) ? res.data : [];
      const fetchedIds = new Set(mapped.map((l) => l.id));
      const nowTs = Date.now();
      const pendingLocal = bucket.logs.filter(
        (l) => !fetchedIds.has(l.id) && nowTs - (Number(l.timestamp) || 0) < 600000
      );

      const queue = await loadQueue(plantCode, userId);
      const offlineLogs: LogEntry[] = [];
      queue.forEach((task) => {
        if (task.type === 'LOGS' && Array.isArray(task.payload)) {
          task.payload.forEach((item: LogEntry) => {
            if (
              !fetchedIds.has(item.id) &&
              !pendingLocal.some((p) => p.id === item.id) &&
              !offlineLogs.some((o) => o.id === item.id)
            ) {
              offlineLogs.push(item);
            }
          });
        }
      });

      const merged = [...pendingLocal, ...offlineLogs, ...mapped].sort(
        (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
      );
      bucket.logs = merged;
      bucket.logsCacheDirty = false;
      bucket.logsFullySynced = true;
      bucket.lastLogsFetch = now;
      idbStorage.set(lKey, merged);
      safeSetStorage(lKey, merged.slice(0, 500));
      return merged;
    } catch (e: any) {
      if (e?.name === 'AbortError' || isRequestStale(epoch, plantCode)) return [];
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 503)) throw e;
      console.warn(`[DWH:${plantCode}] getAllLogs warning, using cache:`, e);
      return bucket.logs;
    }
  },

  getProductLogMutationSum: async (productName: string, startTimestamp: number): Promise<number> => {
    const { plantCode } = requireContext();
    const qs = new URLSearchParams({
      productName,
      startTs: String(startTimestamp || 0),
    });
    const res = await apiFetch<{ sum: number }>(`/api/plants/${plantCode}/logs/sum?${qs.toString()}`, {
      plantContext: plantCode,
    });
    return Number(res.sum) || 0;
  },

  addLogEntries: async (logs: LogEntry[], allowQueue = true): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.logsCacheDirty = true;
    bucket.productsCacheDirty = true;

    const currentMap = new Map(bucket.logs.map((l) => [l.id, l]));
    logs.forEach((l) => currentMap.set(l.id, l));
    bucket.logs = Array.from(currentMap.values()).sort(
      (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
    );
    const lKey = getPlantCacheKey(plantCode, userId, 'logs');
    idbStorage.set(lKey, bucket.logs);
    safeSetStorage(lKey, bucket.logs.slice(0, 500));

    try {
      await withRetry(() =>
        apiFetch(`/api/plants/${plantCode}/logs/batch`, {
          method: 'POST',
          body: JSON.stringify({ logs }),
          plantContext: plantCode,
        })
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 503)) throw err;
      if (allowQueue) {
        await enqueueOfflineTask({
          plantCode,
          userId,
          type: 'LOGS',
          payload: logs,
        });
      } else {
        throw err;
      }
    }
  },

  deleteLogAndReverse: async (log: LogEntry): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.logsCacheDirty = true;
    bucket.productsCacheDirty = true;
    bucket.stockCacheDirty = true;

    await apiFetch(`/api/plants/${plantCode}/logs/${encodeURIComponent(log.id)}`, {
      method: 'DELETE',
      plantContext: plantCode,
    });

    bucket.logs = bucket.logs.filter((l) => l.id !== log.id);
    const lKey = getPlantCacheKey(plantCode, userId, 'logs');
    idbStorage.set(lKey, bucket.logs);
    safeSetStorage(lKey, bucket.logs.slice(0, 500));
  },

  updateLogAndAdjust: async (
    log: LogEntry,
    newQtyChange: number,
    updates: { note?: string; recipient?: string }
  ): Promise<void> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    bucket.logsCacheDirty = true;
    bucket.productsCacheDirty = true;
    bucket.stockCacheDirty = true;

    await apiFetch(`/api/plants/${plantCode}/logs/${encodeURIComponent(log.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ newQtyChange, ...updates }),
      plantContext: plantCode,
    });

    bucket.logs = bucket.logs.map((l) =>
      l.id === log.id ? { ...l, quantityChange: newQtyChange, ...updates } : l
    );
    const lKey = getPlantCacheKey(plantCode, userId, 'logs');
    idbStorage.set(lKey, bucket.logs);
    safeSetStorage(lKey, bucket.logs.slice(0, 500));
  },

  // --- SIMPLE INVENTORY (MT / GA / HR) ---
  getSimpleItems: async (module: 'MT' | 'GA' | 'HR', forceFresh = false): Promise<SimpleItem[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = await ensureBucketHydrated(plantCode, userId);
    const now = Date.now();
    const cacheKey = getPlantCacheKey(plantCode, userId, `simple_items_${module}`);

    let cached = bucket.simpleItems[module]?.data;
    if (!cached || cached.length === 0) {
      cached = await idbStorage.get<SimpleItem[]>(cacheKey, []);
      if (cached && cached.length > 0) {
        bucket.simpleItems[module] = { data: cached, timestamp: 0 };
      }
    }

    if (
      !forceFresh &&
      cached &&
      cached.length > 0 &&
      bucket.simpleItems[module]?.timestamp &&
      now - bucket.simpleItems[module]!.timestamp < 180000
    ) {
      return cached;
    }

    try {
      const res = await withRetry(() =>
        apiFetch<{ data: SimpleItem[] }>(`/api/plants/${plantCode}/simple/${module}/items`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];
      const mapped = Array.isArray(res.data) ? res.data : [];
      bucket.simpleItems[module] = { data: mapped, timestamp: now };
      idbStorage.set(cacheKey, mapped);
      return mapped;
    } catch (e: any) {
      if (e?.name === 'AbortError' || isRequestStale(epoch, plantCode)) return [];
      return cached || [];
    }
  },

  getSimpleTransactions: async (module: 'MT' | 'GA' | 'HR', forceFresh = false): Promise<SimpleTransaction[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = await ensureBucketHydrated(plantCode, userId);
    const now = Date.now();
    const cacheKey = getPlantCacheKey(plantCode, userId, `simple_tx_${module}`);

    let cached = bucket.simpleTx[module]?.data;
    if (!cached || cached.length === 0) {
      cached = await idbStorage.get<SimpleTransaction[]>(cacheKey, []);
      if (cached && cached.length > 0) {
        bucket.simpleTx[module] = { data: cached, timestamp: 0 };
      }
    }

    if (
      !forceFresh &&
      cached &&
      cached.length > 0 &&
      bucket.simpleTx[module]?.timestamp &&
      now - bucket.simpleTx[module]!.timestamp < 3000
    ) {
      return cached;
    }

    try {
      const res = await withRetry(() =>
        apiFetch<{ data: SimpleTransaction[] }>(`/api/plants/${plantCode}/simple/${module}/transactions`, {
          plantContext: plantCode,
          signal: getRequestSignal(),
        })
      );
      if (isRequestStale(epoch, plantCode)) return [];

      const mapped = Array.isArray(res.data) ? res.data : [];
      const fetchedIds = new Set(mapped.map((t) => t.id));
      const pendingLocal: SimpleTransaction[] = [];

      const queue = await loadQueue(plantCode, userId);
      queue.forEach((task) => {
        if (task.type === 'SIMPLE_TX' && task.payload?.module === module) {
          const txItem = task.payload as SimpleTransaction;
          const exists =
            fetchedIds.has(txItem.id) ||
            mapped.some(
              (m) =>
                m.itemName === txItem.itemName &&
                m.type === txItem.type &&
                Math.abs((Number(m.timestamp) || 0) - (Number(txItem.timestamp) || 0)) < 15000
            );
          if (!exists && !pendingLocal.some((p) => p.id === txItem.id)) {
            pendingLocal.push(txItem);
          }
        }
      });

      const merged = [...pendingLocal, ...mapped].sort(
        (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
      );
      bucket.simpleTx[module] = { data: merged, timestamp: now };
      idbStorage.set(cacheKey, merged);
      return merged;
    } catch (e: any) {
      if (e?.name === 'AbortError' || isRequestStale(epoch, plantCode)) return [];
      return cached || [];
    }
  },

  addSimpleTransaction: async (tx: SimpleTransaction, allowQueue = true): Promise<SimpleTransaction> => {
    const { plantCode, userId } = requireContext();
    const bucket = getBucket(plantCode, userId);
    delete bucket.simpleItems[tx.module];

    const clientTxId =
      tx.clientTxId || `stx-${plantCode}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const savedTx: SimpleTransaction = {
      id: tx.id || clientTxId,
      clientTxId,
      timestamp: tx.timestamp || Date.now(),
      type: tx.type,
      itemName: (tx.itemName || '').trim().toUpperCase(),
      quantity: Number(tx.quantity) || 0,
      unit: tx.unit || 'Pcs',
      supplier: tx.supplier || undefined,
      recipient: tx.recipient || undefined,
      officer: tx.officer,
      note: tx.note || undefined,
      module: tx.module,
    };

    const cacheKey = getPlantCacheKey(plantCode, userId, `simple_tx_${tx.module}`);
    const prevCached = bucket.simpleTx[tx.module]?.data || (await idbStorage.get<SimpleTransaction[]>(cacheKey, []));
    const updated = [savedTx, ...prevCached.filter((t) => t.id !== savedTx.id)];
    bucket.simpleTx[tx.module] = { data: updated, timestamp: Date.now() };
    await idbStorage.set(cacheKey, updated);

    try {
      const res = await withRetry(() =>
        apiFetch<{ data: SimpleTransaction }>(`/api/plants/${plantCode}/simple/${tx.module}/transactions`, {
          method: 'POST',
          body: JSON.stringify(savedTx),
          plantContext: plantCode,
        })
      );
      if (res.data?.id) {
        const oldId = savedTx.id;
        savedTx.id = res.data.id;
        const current = bucket.simpleTx[tx.module]?.data || [];
        const synced = current.map((t) => (t.id === oldId ? { ...t, id: res.data.id } : t));
        bucket.simpleTx[tx.module] = { data: synced, timestamp: Date.now() };
        idbStorage.set(cacheKey, synced);
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 503)) throw err;
      if (allowQueue) {
        await enqueueOfflineTask({
          plantCode,
          userId,
          type: 'SIMPLE_TX',
          payload: savedTx,
          transactionId: clientTxId,
        });
      } else {
        throw err;
      }
    }

    return savedTx;
  },

  // --- OFFLINE QUEUE ---
  flushOfflineQueue: async (): Promise<number> => {
    const userId = getActiveUserId();
    if (!userId) return 0;
    const res = await flushUserOfflineQueues(userId);
    return res.processed;
  },

  getPendingOfflineCount: async (): Promise<number> => {
    const plantCode = getActivePlant();
    const userId = getActiveUserId();
    if (!plantCode || !userId) return 0;
    const q = await loadQueue(plantCode, userId);
    return q.length;
  },

  // --- OPNAME REQUESTS ---
  getOpnameRequests: async (forceFresh = false): Promise<OpnameRequest[]> => {
    const { plantCode, userId, epoch } = requireContext();
    const bucket = getBucket(plantCode, userId);
    const now = Date.now();
    if (!forceFresh && bucket.opnameRequests.length > 0 && now - bucket.lastOpnameFetch < 60000) {
      return bucket.opnameRequests;
    }
    try {
      const res = await apiFetch<{ data: OpnameRequest[] }>(`/api/plants/${plantCode}/opname`, {
        plantContext: plantCode,
        signal: getRequestSignal(),
      });
      if (isRequestStale(epoch, plantCode)) return [];
      const mapped = Array.isArray(res.data) ? res.data : [];
      bucket.opnameRequests = mapped;
      bucket.lastOpnameFetch = now;
      return mapped;
    } catch {
      return bucket.opnameRequests;
    }
  },

  submitOpnameRequest: async (request: Partial<OpnameRequest>): Promise<void> => {
    const { plantCode, userId } = requireContext();
    getBucket(plantCode, userId).lastOpnameFetch = 0;
    await apiFetch(`/api/plants/${plantCode}/opname`, {
      method: 'POST',
      body: JSON.stringify(request),
      plantContext: plantCode,
    });
  },

  updateOpnameStatus: async (requestId: string, status: 'APPROVED' | 'REJECTED'): Promise<void> => {
    const { plantCode, userId } = requireContext();
    getBucket(plantCode, userId).lastOpnameFetch = 0;
    await apiFetch(`/api/plants/${plantCode}/opname/${encodeURIComponent(requestId)}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
      plantContext: plantCode,
    });
  },
};

// Auto-flush offline queues strictly to their origin plant when connectivity returns
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const userId = getActiveUserId();
    if (userId) {
      flushUserOfflineQueues(userId).catch(() => {});
    }
  });
  setInterval(() => {
    const userId = getActiveUserId();
    if (userId && typeof navigator !== 'undefined' && navigator.onLine) {
      flushUserOfflineQueues(userId).catch(() => {});
    }
  }, 20000);
}