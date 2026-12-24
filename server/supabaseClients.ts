import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getEnv, PLANTS, type PlantCode } from './config.ts';

export class PlantConfigError extends Error {
  public readonly statusCode = 503;
  public readonly plantCode: PlantCode;
  public readonly code = 'PLANT_NOT_CONFIGURED';

  constructor(plantCode: PlantCode, message: string) {
    super(message);
    this.name = 'PlantConfigError';
    this.plantCode = plantCode;
  }
}

const clients: Partial<Record<PlantCode, SupabaseClient>> = {};

const DEFAULT_PWK_URL = 'https://gkivokddqirabsqexdap.supabase.co';

function getPlantCredentials(plantCode: PlantCode): { url: string; serviceKey: string } {
  if (plantCode === 'PWK') {
    const url = getEnv('SUPABASE_PWK_URL') || getEnv('VITE_SUPABASE_PWK_URL') || DEFAULT_PWK_URL;
    const serviceKey = getEnv('SUPABASE_PWK_SERVICE_ROLE_KEY');
    return { url, serviceKey };
  }
  const url = getEnv('SUPABASE_BDG_URL') || getEnv('VITE_SUPABASE_BDG_URL');
  const serviceKey = getEnv('SUPABASE_BDG_SERVICE_ROLE_KEY');
  return { url, serviceKey };
}

export function isPlantConfigured(plantCode: PlantCode): boolean {
  const { url, serviceKey } = getPlantCredentials(plantCode);
  return Boolean(url && serviceKey);
}

/**
 * Returns the server-side Supabase client for the requested plant.
 * STRICT ISOLATION: Never falls back from Bandung to Purwakarta or vice versa.
 */
export function getPlantClient(plantCode: PlantCode): SupabaseClient {
  const { url, serviceKey } = getPlantCredentials(plantCode);

  if (!url || !serviceKey) {
    const envPrefix = plantCode === 'PWK' ? 'SUPABASE_PWK' : 'SUPABASE_BDG';
    const missingVars: string[] = [];
    if (!url) missingVars.push(`${envPrefix}_URL`);
    if (!serviceKey) missingVars.push(`${envPrefix}_SERVICE_ROLE_KEY`);
    throw new PlantConfigError(
      plantCode,
      `Konfigurasi database ${PLANTS[plantCode].label} (${missingVars.join(', ')}) belum terbaca pada server.`
    );
  }

  // Validate URL format strictly
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('Invalid protocol');
    }
  } catch {
    throw new PlantConfigError(
      plantCode,
      `Format URL database ${PLANTS[plantCode].label} tidak valid.`
    );
  }

  if (!clients[plantCode]) {
    clients[plantCode] = createClient(parsedUrl.toString().replace(/\/$/, ''), serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  return clients[plantCode]!;
}

/**
 * Central identity & access-control client (always Supabase Purwakarta).
 */
export function getAuthCenterClient(): SupabaseClient {
  return getPlantClient('PWK');
}
