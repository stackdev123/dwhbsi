import type { Plant, PlantCode } from '../types.ts';

export const PLANTS: Record<PlantCode, Plant> = {
  PWK: { code: 'PWK', name: 'Purwakarta', label: 'Plant Purwakarta' },
  BDG: { code: 'BDG', name: 'Bandung', label: 'Plant Bandung' },
};

const ACTIVE_PLANT_HINT_KEY = 'bsi_dwh_last_plant_hint';

let activePlantCode: PlantCode | null = null;
let activeUserId: string | null = null;
let switchEpoch = 0;
let currentAbortController: AbortController | null = null;

export function getPlantMeta(code: PlantCode | null): Plant | null {
  if (!code) return null;
  return PLANTS[code] || null;
}

export function isValidPlantCode(value: unknown): value is PlantCode {
  return value === 'PWK' || value === 'BDG';
}

export function getActivePlant(): PlantCode | null {
  return activePlantCode;
}

export function getActiveUserId(): string | null {
  return activeUserId;
}

export function getSwitchEpoch(): number {
  return switchEpoch;
}

export function isRequestStale(capturedEpoch: number, capturedPlant: PlantCode | null): boolean {
  return capturedEpoch !== switchEpoch || capturedPlant !== activePlantCode;
}

export function getRequestSignal(): AbortSignal | undefined {
  if (!currentAbortController) {
    currentAbortController = new AbortController();
  }
  return currentAbortController.signal;
}

export function abortInFlightRequests(): void {
  switchEpoch += 1;
  if (currentAbortController) {
    try {
      currentAbortController.abort();
    } catch {
      // ignore abort error
    }
  }
  currentAbortController = new AbortController();
}

export function setPlantSessionContext(plantCode: PlantCode | null, userId: string | null): void {
  if (plantCode !== activePlantCode || userId !== activeUserId) {
    abortInFlightRequests();
  }
  activePlantCode = plantCode;
  activeUserId = userId;
}

/**
 * UI-only hint for remembering last selected plant across browser refreshes.
 * NEVER trusted for authorization — always intersected with server-verified allowedPlants.
 */
export function saveLastPlantHint(userId: string, plantCode: PlantCode): void {
  try {
    localStorage.setItem(`${ACTIVE_PLANT_HINT_KEY}_${userId}`, plantCode);
  } catch {
    // ignore storage errors
  }
}

export function readLastPlantHint(userId: string): PlantCode | null {
  try {
    const val = localStorage.getItem(`${ACTIVE_PLANT_HINT_KEY}_${userId}`);
    return isValidPlantCode(val) ? val : null;
  } catch {
    return null;
  }
}

export function clearLastPlantHint(userId?: string): void {
  try {
    if (userId) {
      localStorage.removeItem(`${ACTIVE_PLANT_HINT_KEY}_${userId}`);
    }
  } catch {
    // ignore
  }
}

/**
 * Generates strict plant- and user-namespaced cache key:
 * Example: bsi_dwh_PWK_<userId>_products
 */
export function getPlantCacheKey(plantCode: PlantCode, userId: string, resource: string): string {
  const safeUserId = String(userId || 'anon').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `bsi_dwh_${plantCode}_${safeUserId}_${resource}`;
}

export const plantService = {
  PLANTS,
  getPlantMeta,
  getActivePlant,
  getActiveUserId,
  getSwitchEpoch,
  isRequestStale,
  getRequestSignal,
  abortInFlightRequests,
  setPlantSessionContext,
  saveLastPlantHint,
  readLastPlantHint,
  clearLastPlantHint,
  getPlantCacheKey,
};
