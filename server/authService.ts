import {
  isLegacyPasswordMigrationAllowed,
  isValidPlantCode,
  isValidRole,
  PLANTS,
  type PlantCode,
  type UserRole,
} from './config.ts';
import {
  hashPassword,
  sanitizeAuditMetadata,
  timingSafeEqualString,
  verifyPasswordHash,
} from './security.ts';
import { getAuthCenterClient, PlantConfigError } from './supabaseClients.ts';

export interface AuthUserRecord {
  id: string;
  username: string;
  role: UserRole;
  allowedPlants: PlantCode[];
  isActive: boolean;
}

export interface ManagedUserRecord {
  id: string;
  username: string;
  role: UserRole;
  isActive: boolean;
  hasPasswordHash: boolean;
  allowedPlants: PlantCode[];
  createdAt?: string;
}

export class AuthError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function writeAuditLog(params: {
  userId?: string | null;
  username?: string | null;
  action: 'LOGIN' | 'LOGIN_FAILED' | 'LOGOUT' | 'SWITCH_PLANT' | 'PLANT_ACCESS_UPDATE' | 'ROLE_UPDATE' | 'USER_CREATED' | 'PASSWORD_MIGRATED';
  plantCode?: PlantCode | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}): Promise<void> {
  try {
    const authDb = getAuthCenterClient();
    await authDb.from('audit_logs').insert({
      user_id: params.userId || null,
      username: params.username || null,
      action: params.action,
      plant_code: params.plantCode || null,
      metadata: sanitizeAuditMetadata(params.metadata),
      ip_address: params.ipAddress || null,
      created_at: new Date().toISOString(),
    });
  } catch {
    // Non-fatal: audit_logs table may not be created yet before migration SQL runs.
  }
}

function expandPlantAccessCode(rawCode: unknown): PlantCode[] {
  const code = String(rawCode || '').trim().toUpperCase();
  if (code === 'PWKBDG') return ['PWK', 'BDG'];
  if (isValidPlantCode(code)) return [code];
  return [];
}

function encodePlantAccessCode(plants: PlantCode[]): 'PWK' | 'BDG' | 'PWKBDG' | null {
  const hasPwk = plants.includes('PWK');
  const hasBdg = plants.includes('BDG');
  if (hasPwk && hasBdg) return 'PWKBDG';
  if (hasPwk) return 'PWK';
  if (hasBdg) return 'BDG';
  return null;
}

/**
 * Queries allowed active plants from Supabase Purwakarta user_plant_access table.
 * Supports single-row codes: 'PWK', 'BDG', and 'PWKBDG' (both plants), as well as legacy 2-row entries.
 */
export async function getUserAllowedPlants(userId: string): Promise<PlantCode[]> {
  const authDb = getAuthCenterClient();
  const { data, error } = await authDb
    .from('user_plant_access')
    .select('plant_code, is_active')
    .eq('user_id', userId)
    .eq('is_active', true);

  if (error) {
    // 42P01 = relation "user_plant_access" does not exist
    if (error.code === '42P01') {
      throw new AuthError(
        503,
        'MIGRATION_REQUIRED',
        'Tabel user_plant_access belum tersedia di Supabase Purwakarta. Silakan jalankan sql/05_user_plant_access.sql terlebih dahulu.'
      );
    }
    throw new AuthError(500, 'PLANT_ACCESS_LOOKUP_FAILED', 'Gagal memeriksa hak akses plant pengguna.');
  }

  const unique = new Set<PlantCode>();
  for (const row of data || []) {
    if (!row?.is_active) continue;
    for (const expanded of expandPlantAccessCode(row.plant_code)) {
      unique.add(expanded);
    }
  }
  return Array.from(unique).sort((a, b) => (a === 'PWK' ? -1 : b === 'PWK' ? 1 : 0));
}

async function fetchUserRowByUsername(username: string): Promise<any | null> {
  const authDb = getAuthCenterClient();
  const cleanUsername = (username || '').trim();
  if (!cleanUsername) return null;

  // Query minimal columns; tolerate databases where password_hash/is_active haven't been added yet
  const fullResult = await authDb
    .from('users')
    .select('id, username, role, password_hash, password, is_active, email, auth_user_id')
    .eq('username', cleanUsername)
    .maybeSingle();

  if (!fullResult.error) {
    return fullResult.data || null;
  }

  // Fallback for pre-migration schema that doesn't have password_hash / is_active / email / auth_user_id
  if (fullResult.error.code === '42703') {
    const legacyResult = await authDb
      .from('users')
      .select('id, username, role, password')
      .eq('username', cleanUsername)
      .maybeSingle();
    if (legacyResult.error) {
      throw new AuthError(500, 'USER_LOOKUP_FAILED', 'Gagal memuat data pengguna dari Supabase Purwakarta.');
    }
    return legacyResult.data || null;
  }

  throw new AuthError(500, 'USER_LOOKUP_FAILED', 'Gagal memuat data pengguna dari Supabase Purwakarta.');
}

async function verifyUserCredentials(userRow: any, plainPassword: string): Promise<{ ok: boolean; migrated: boolean }> {
  // 1. Preferred: scrypt password hash stored on users.password_hash
  if (userRow.password_hash && typeof userRow.password_hash === 'string') {
    const valid = verifyPasswordHash(plainPassword, userRow.password_hash);
    return { ok: valid, migrated: false };
  }

  // 2. Supabase Auth fallback when user has email linked to auth.users
  if (userRow.email && typeof userRow.email === 'string' && userRow.auth_user_id) {
    try {
      const authDb = getAuthCenterClient();
      const { data, error } = await authDb.auth.signInWithPassword({
        email: userRow.email,
        password: plainPassword,
      });
      if (!error && data?.user) {
        await authDb.auth.signOut().catch(() => {});
        return { ok: true, migrated: false };
      }
    } catch {
      // Continue to legacy check only if explicitly enabled
    }
  }

  // 3. Optional backend-only legacy plaintext migration (never exposed to browser)
  if (isLegacyPasswordMigrationAllowed() && typeof userRow.password === 'string' && userRow.password.length > 0) {
    if (timingSafeEqualString(userRow.password, plainPassword)) {
      // Non-destructively upgrade by writing scrypt password_hash
      try {
        const authDb = getAuthCenterClient();
        const newHash = hashPassword(plainPassword);
        const { error: upgradeErr } = await authDb
          .from('users')
          .update({ password_hash: newHash })
          .eq('id', userRow.id);
        return { ok: true, migrated: !upgradeErr };
      } catch {
        return { ok: true, migrated: false };
      }
    }
  }

  return { ok: false, migrated: false };
}

export async function authenticateUser(
  username: string,
  password: string,
  ipAddress?: string | null
): Promise<AuthUserRecord> {
  const cleanUsername = (username || '').trim();
  if (!cleanUsername || !password) {
    throw new AuthError(400, 'INVALID_INPUT', 'Username dan Password wajib diisi.');
  }

  let userRow: any | null;
  try {
    userRow = await fetchUserRowByUsername(cleanUsername);
  } catch (err) {
    if (err instanceof PlantConfigError || err instanceof AuthError) throw err;
    throw new AuthError(500, 'DB_ERROR', 'Koneksi database autentikasi Purwakarta gagal.');
  }

  if (!userRow) {
    await writeAuditLog({
      username: cleanUsername,
      action: 'LOGIN_FAILED',
      metadata: { reason: 'user_not_found' },
      ipAddress,
    });
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Username atau Password salah.');
  }

  if (userRow.is_active === false) {
    await writeAuditLog({
      userId: String(userRow.id),
      username: userRow.username,
      action: 'LOGIN_FAILED',
      metadata: { reason: 'inactive_user' },
      ipAddress,
    });
    throw new AuthError(403, 'USER_INACTIVE', 'Akun ini sedang dinonaktifkan. Silakan hubungi Administrator.');
  }

  const credCheck = await verifyUserCredentials(userRow, password);
  if (!credCheck.ok) {
    await writeAuditLog({
      userId: String(userRow.id),
      username: userRow.username,
      action: 'LOGIN_FAILED',
      metadata: { reason: 'invalid_password' },
      ipAddress,
    });
    if (!userRow.password_hash && !isLegacyPasswordMigrationAllowed() && userRow.password) {
      throw new AuthError(
        401,
        'MIGRATION_REQUIRED',
        'Akun lama memerlukan migrasi hash password. Jalankan prosedur migrasi atau aktifkan ALLOW_LEGACY_PASSWORD_MIGRATION sementara di server.'
      );
    }
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Username atau Password salah.');
  }

  if (credCheck.migrated) {
    await writeAuditLog({
      userId: String(userRow.id),
      username: userRow.username,
      action: 'PASSWORD_MIGRATED',
      metadata: { method: 'scrypt_upgrade_on_login' },
      ipAddress,
    });
  }

  const role: UserRole = isValidRole(userRow.role) ? userRow.role : 'Viewer';
  const userId = String(userRow.id);
  const allowedPlants = await getUserAllowedPlants(userId);

  if (allowedPlants.length === 0) {
    await writeAuditLog({
      userId,
      username: userRow.username,
      action: 'LOGIN_FAILED',
      metadata: { reason: 'no_plant_access' },
      ipAddress,
    });
    throw new AuthError(
      403,
      'NO_PLANT_ACCESS',
      'Anda belum memiliki akses plant. Silakan hubungi Administrator.'
    );
  }

  await writeAuditLog({
    userId,
    username: userRow.username,
    action: 'LOGIN',
    plantCode: allowedPlants.length === 1 ? allowedPlants[0] : null,
    metadata: { allowedPlants, role },
    ipAddress,
  });

  return {
    id: userId,
    username: userRow.username,
    role,
    allowedPlants,
    isActive: true,
  };
}

/**
 * Re-validates user status, current role, and allowed plants against Supabase Purwakarta.
 * Ensures revoked permissions or role changes take effect immediately on active sessions.
 */
export async function getFreshAuthUser(userId: string): Promise<AuthUserRecord> {
  const authDb = getAuthCenterClient();
  let userRow: any | null = null;

  const fullResult = await authDb
    .from('users')
    .select('id, username, role, is_active')
    .eq('id', userId)
    .maybeSingle();

  if (!fullResult.error) {
    userRow = fullResult.data;
  } else if (fullResult.error.code === '42703') {
    const legacyResult = await authDb
      .from('users')
      .select('id, username, role')
      .eq('id', userId)
      .maybeSingle();
    if (legacyResult.error) {
      throw new AuthError(500, 'USER_LOOKUP_FAILED', 'Gagal memvalidasi sesi pengguna.');
    }
    userRow = legacyResult.data;
  } else {
    throw new AuthError(500, 'USER_LOOKUP_FAILED', 'Gagal memvalidasi sesi pengguna.');
  }

  if (!userRow || userRow.is_active === false) {
    throw new AuthError(401, 'SESSION_REVOKED', 'Sesi pengguna tidak lagi aktif. Silakan login kembali.');
  }

  const allowedPlants = await getUserAllowedPlants(String(userRow.id));
  const role: UserRole = isValidRole(userRow.role) ? userRow.role : 'Viewer';

  return {
    id: String(userRow.id),
    username: userRow.username,
    role,
    allowedPlants,
    isActive: true,
  };
}

export async function verifyPasswordForUser(userId: string, username: string, plainPassword: string): Promise<boolean> {
  if (!plainPassword) return false;
  const userRow = await fetchUserRowByUsername(username);
  if (!userRow || String(userRow.id) !== String(userId)) return false;
  if (userRow.is_active === false) return false;
  const check = await verifyUserCredentials(userRow, plainPassword);
  return check.ok;
}

export async function requirePlantAccess(userId: string, plantCode: PlantCode): Promise<AuthUserRecord> {
  const user = await getFreshAuthUser(userId);
  if (!user.allowedPlants.includes(plantCode)) {
    throw new AuthError(
      403,
      'PLANT_ACCESS_DENIED',
      `Akses ke ${PLANTS[plantCode].label} ditolak atau telah dicabut.`
    );
  }
  return user;
}

// --- SuperAdmin User & Plant Access Management ---

export async function listUsersWithPlantAccess(): Promise<ManagedUserRecord[]> {
  const authDb = getAuthCenterClient();

  let usersData: any[] = [];
  const fullUsers = await authDb
    .from('users')
    .select('id, username, role, is_active, password_hash, created_at')
    .order('username', { ascending: true });

  if (!fullUsers.error && fullUsers.data) {
    usersData = fullUsers.data;
  } else if (fullUsers.error?.code === '42703') {
    const legacyUsers = await authDb
      .from('users')
      .select('id, username, role')
      .order('username', { ascending: true });
    if (legacyUsers.error) {
      throw new AuthError(500, 'USERS_LIST_FAILED', 'Gagal mengambil daftar pengguna.');
    }
    usersData = legacyUsers.data || [];
  } else {
    throw new AuthError(500, 'USERS_LIST_FAILED', 'Gagal mengambil daftar pengguna.');
  }

  const { data: accessRows, error: accessErr } = await authDb
    .from('user_plant_access')
    .select('user_id, plant_code, is_active');

  if (accessErr) {
    if (accessErr.code === '42P01') {
      throw new AuthError(
        503,
        'MIGRATION_REQUIRED',
        'Tabel user_plant_access belum tersedia. Jalankan sql/05_user_plant_access.sql terlebih dahulu.'
      );
    }
    throw new AuthError(500, 'ACCESS_LIST_FAILED', 'Gagal mengambil daftar akses plant.');
  }

  const accessMap = new Map<string, PlantCode[]>();
  for (const row of accessRows || []) {
    if (!row?.is_active) continue;
    const expanded = expandPlantAccessCode(row.plant_code);
    if (expanded.length === 0) continue;
    const uid = String(row.user_id);
    const list = accessMap.get(uid) || [];
    for (const code of expanded) {
      if (!list.includes(code)) list.push(code);
    }
    accessMap.set(uid, list);
  }

  return usersData.map((u) => {
    const uid = String(u.id);
    const plants = (accessMap.get(uid) || []).sort((a, b) => (a === 'PWK' ? -1 : b === 'PWK' ? 1 : 0));
    return {
      id: uid,
      username: u.username,
      role: isValidRole(u.role) ? u.role : 'Viewer',
      isActive: u.is_active !== false,
      hasPasswordHash: Boolean(u.password_hash),
      allowedPlants: plants,
      createdAt: u.created_at,
    };
  });
}

export async function updateUserPlantAccess(params: {
  actor: AuthUserRecord;
  targetUserId: string;
  plants: PlantCode[];
  targetUsername?: string;
  ipAddress?: string | null;
}): Promise<PlantCode[]> {
  const authDb = getAuthCenterClient();
  const cleanPlants = Array.from(new Set(params.plants.filter(isValidPlantCode)));
  const targetCode = encodePlantAccessCode(cleanPlants);
  const nowIso = new Date().toISOString();

  // Resolve username so user_plant_access stays human-readable in Table Editor
  let resolvedUsername = params.targetUsername?.trim() || '';
  if (!resolvedUsername) {
    const { data: userRow } = await authDb
      .from('users')
      .select('username')
      .eq('id', params.targetUserId)
      .maybeSingle();
    if (userRow?.username) resolvedUsername = String(userRow.username);
  }

  const upsertAccessRow = async (plantCodeValue: string) => {
    const basePayload: Record<string, any> = {
      user_id: params.targetUserId,
      plant_code: plantCodeValue,
      is_active: true,
      updated_at: nowIso,
    };
    if (resolvedUsername) {
      basePayload.username = resolvedUsername;
    }

    let res = await authDb
      .from('user_plant_access')
      .upsert(basePayload, { onConflict: 'user_id,plant_code' });

    // Compatibility fallback if pre-migration DB lacks username column (code 42703)
    if (res.error && res.error.code === '42703' && 'username' in basePayload) {
      delete basePayload.username;
      res = await authDb
        .from('user_plant_access')
        .upsert(basePayload, { onConflict: 'user_id,plant_code' });
    }
    return res;
  };

  // First try single-row format ('PWK', 'BDG', or 'PWKBDG')
  let usedLegacyMultiRow = false;
  if (targetCode) {
    const { error: upsertErr } = await upsertAccessRow(targetCode);

    if (upsertErr) {
      // Fallback if DB CHECK constraint does not yet allow 'PWKBDG' (code 23514)
      if (targetCode === 'PWKBDG' && upsertErr.code === '23514') {
        usedLegacyMultiRow = true;
        for (const code of ['PWK', 'BDG'] as PlantCode[]) {
          const { error: legErr } = await upsertAccessRow(code);
          if (legErr) {
            throw new AuthError(500, 'ACCESS_UPDATE_FAILED', `Gagal memperbarui akses ${PLANTS[code].label}.`);
          }
        }
      } else {
        throw new AuthError(500, 'ACCESS_UPDATE_FAILED', 'Gagal memperbarui akses plant pengguna.');
      }
    }
  }

  // Deactivate any other plant_code rows for this user so active access stays unambiguous
  if (!usedLegacyMultiRow) {
    const allStoredCodes = ['PWK', 'BDG', 'PWKBDG'];
    for (const code of allStoredCodes) {
      if (code === targetCode) continue;
      await authDb
        .from('user_plant_access')
        .update({ is_active: false, updated_at: nowIso })
        .eq('user_id', params.targetUserId)
        .eq('plant_code', code);
    }
  }

  await writeAuditLog({
    userId: params.actor.id,
    username: params.actor.username,
    action: 'PLANT_ACCESS_UPDATE',
    metadata: {
      targetUserId: params.targetUserId,
      allowedPlants: cleanPlants,
      storedCode: targetCode,
    },
    ipAddress: params.ipAddress,
  });

  return cleanPlants;
}

export async function updateUserRole(params: {
  actor: AuthUserRecord;
  targetUserId: string;
  role: UserRole;
  ipAddress?: string | null;
}): Promise<void> {
  if (!isValidRole(params.role)) {
    throw new AuthError(400, 'INVALID_ROLE', 'Role pengguna tidak valid.');
  }
  const authDb = getAuthCenterClient();
  const { error } = await authDb
    .from('users')
    .update({ role: params.role })
    .eq('id', params.targetUserId);

  if (error) {
    throw new AuthError(500, 'ROLE_UPDATE_FAILED', 'Gagal memperbarui role pengguna.');
  }

  await writeAuditLog({
    userId: params.actor.id,
    username: params.actor.username,
    action: 'ROLE_UPDATE',
    metadata: {
      targetUserId: params.targetUserId,
      newRole: params.role,
    },
    ipAddress: params.ipAddress,
  });
}

export async function createManagedUser(params: {
  actor: AuthUserRecord;
  username: string;
  password: string;
  role: UserRole;
  plants: PlantCode[];
  ipAddress?: string | null;
}): Promise<ManagedUserRecord> {
  const cleanUsername = (params.username || '').trim();
  if (cleanUsername.length < 3) {
    throw new AuthError(400, 'INVALID_USERNAME', 'Username minimal 3 karakter.');
  }
  if (!params.password || params.password.length < 6) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'Password minimal 6 karakter.');
  }
  if (!isValidRole(params.role)) {
    throw new AuthError(400, 'INVALID_ROLE', 'Role pengguna tidak valid.');
  }

  const authDb = getAuthCenterClient();
  const existing = await authDb
    .from('users')
    .select('id')
    .eq('username', cleanUsername)
    .maybeSingle();

  if (existing.data) {
    throw new AuthError(409, 'USER_EXISTS', 'Username sudah digunakan.');
  }

  const passwordHash = hashPassword(params.password);
  const { data: created, error } = await authDb
    .from('users')
    .insert({
      username: cleanUsername,
      role: params.role,
      password_hash: passwordHash,
      is_active: true,
    })
    .select('id, username, role, is_active, created_at')
    .single();

  if (error || !created) {
    throw new AuthError(500, 'USER_CREATE_FAILED', 'Gagal membuat pengguna baru.');
  }

  const cleanPlants = await updateUserPlantAccess({
    actor: params.actor,
    targetUserId: String(created.id),
    targetUsername: cleanUsername,
    plants: params.plants,
    ipAddress: params.ipAddress,
  });

  await writeAuditLog({
    userId: params.actor.id,
    username: params.actor.username,
    action: 'USER_CREATED',
    metadata: {
      targetUserId: String(created.id),
      targetUsername: cleanUsername,
      role: params.role,
      allowedPlants: cleanPlants,
    },
    ipAddress: params.ipAddress,
  });

  return {
    id: String(created.id),
    username: created.username,
    role: params.role,
    isActive: true,
    hasPasswordHash: true,
    allowedPlants: cleanPlants,
    createdAt: created.created_at,
  };
}

export async function resetManagedUserPassword(params: {
  actor: AuthUserRecord;
  targetUserId: string;
  newPassword: string;
  ipAddress?: string | null;
}): Promise<void> {
  if (!params.newPassword || params.newPassword.length < 6) {
    throw new AuthError(400, 'INVALID_PASSWORD', 'Password baru minimal 6 karakter.');
  }
  const authDb = getAuthCenterClient();
  const passwordHash = hashPassword(params.newPassword);
  const { error } = await authDb
    .from('users')
    .update({ password_hash: passwordHash })
    .eq('id', params.targetUserId);

  if (error) {
    throw new AuthError(500, 'PASSWORD_RESET_FAILED', 'Gagal memperbarui password pengguna.');
  }

  await writeAuditLog({
    userId: params.actor.id,
    username: params.actor.username,
    action: 'ROLE_UPDATE',
    metadata: { targetUserId: params.targetUserId, action: 'password_reset' },
    ipAddress: params.ipAddress,
  });
}
