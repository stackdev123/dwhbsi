export type PlantCode = 'PWK' | 'BDG';

export type UserRole =
  | 'SuperAdmin'
  | 'Admin'
  | 'AdminPPIC'
  | 'User'
  | 'UserMT'
  | 'UserGA'
  | 'UserHRGA'
  | 'Viewer';

export type SimpleModule = 'MT' | 'GA' | 'HR';

export interface PlantDefinition {
  code: PlantCode;
  name: string;
  label: string;
}

export const PLANTS: Record<PlantCode, PlantDefinition> = {
  PWK: { code: 'PWK', name: 'Purwakarta', label: 'Plant Purwakarta' },
  BDG: { code: 'BDG', name: 'Bandung', label: 'Plant Bandung' },
};

export const VALID_PLANT_CODES: readonly PlantCode[] = ['PWK', 'BDG'] as const;

export function isValidPlantCode(value: unknown): value is PlantCode {
  return value === 'PWK' || value === 'BDG';
}

export const VALID_ROLES: readonly UserRole[] = [
  'SuperAdmin',
  'Admin',
  'AdminPPIC',
  'User',
  'UserMT',
  'UserGA',
  'UserHRGA',
  'Viewer',
] as const;

export function isValidRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (VALID_ROLES as readonly string[]).includes(value);
}

export function isValidSimpleModule(value: unknown): value is SimpleModule {
  return value === 'MT' || value === 'GA' || value === 'HR';
}

export function isFullWarehouseRole(role: UserRole, username?: string): boolean {
  return (
    role === 'SuperAdmin' ||
    role === 'Admin' ||
    role === 'AdminPPIC' ||
    role === 'User' ||
    (username || '').toLowerCase() === 'adminppic'
  );
}

export function canReadWarehouse(role: UserRole, username?: string): boolean {
  return isFullWarehouseRole(role, username) || role === 'Viewer';
}

export function canWriteWarehouse(role: UserRole, username?: string): boolean {
  if (role === 'Viewer') return false;
  return isFullWarehouseRole(role, username);
}

export function canAdminWarehouse(role: UserRole, username?: string): boolean {
  if (role === 'Viewer') return false;
  return (
    role === 'SuperAdmin' ||
    role === 'Admin' ||
    role === 'AdminPPIC' ||
    (username || '').toLowerCase() === 'adminppic'
  );
}

export function canSuperAdmin(role: UserRole): boolean {
  return role === 'SuperAdmin';
}

export function canReadSimpleModule(role: UserRole, module: SimpleModule, username?: string): boolean {
  if (isFullWarehouseRole(role, username) || role === 'Viewer') return true;
  if (module === 'MT' && role === 'UserMT') return true;
  if ((module === 'GA' || module === 'HR') && (role === 'UserGA' || role === 'UserHRGA')) return true;
  return false;
}

export function canWriteSimpleModule(role: UserRole, module: SimpleModule, username?: string): boolean {
  if (role === 'Viewer') return false;
  return canReadSimpleModule(role, module, username);
}

export function getEnv(name: string): string {
  return (process.env[name] || '').trim();
}

export function isLegacyPasswordMigrationAllowed(): boolean {
  return getEnv('ALLOW_LEGACY_PASSWORD_MIGRATION').toLowerCase() === 'true';
}

export const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
export const SESSION_COOKIE_NAME = 'dwh_bsi_session';
