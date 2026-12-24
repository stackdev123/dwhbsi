import type { ManagedUser, Plant, PlantCode, User, UserRole } from '../types.ts';

// Keep auth bearer token strictly in JavaScript memory (NEVER localStorage / sessionStorage).
// Page refreshes rely on the server-issued HttpOnly; Secure; SameSite=None; Partitioned cookie.
let inMemoryToken: string | null = null;

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type AuthEventListener = (event: { type: 'UNAUTHORIZED' | 'PLANT_ACCESS_DENIED'; plantCode?: PlantCode; message: string }) => void;
const authListeners = new Set<AuthEventListener>();

export function onAuthEvent(listener: AuthEventListener): () => void {
  authListeners.add(listener);
  return () => authListeners.delete(listener);
}

function emitAuthEvent(event: { type: 'UNAUTHORIZED' | 'PLANT_ACCESS_DENIED'; plantCode?: PlantCode; message: string }) {
  authListeners.forEach((fn) => {
    try {
      fn(event);
    } catch {
      // ignore listener errors
    }
  });
}

export function setMemoryToken(token: string | null) {
  inMemoryToken = token;
}

export function getMemoryToken(): string | null {
  return inMemoryToken;
}

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit & { plantContext?: PlantCode; suppressAuthEvents?: boolean } = {}
): Promise<T> {
  const { plantContext, suppressAuthEvents, headers: customHeaders, ...rest } = options;
  const headers: Record<string, string> = {
    'X-Requested-With': 'DWH-MultiPlant',
    ...(customHeaders as Record<string, string> | undefined),
  };

  if (rest.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (inMemoryToken) {
    headers['Authorization'] = `Bearer ${inMemoryToken}`;
  }

  const response = await fetch(path, {
    ...rest,
    headers,
    credentials: 'include',
  });

  let data: any = null;
  let textSnippet = '';
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  } else if (!response.ok) {
    try {
      const raw = await response.text();
      textSnippet = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    } catch {
      textSnippet = '';
    }
  }

  if (!response.ok) {
    const code = data?.code || `HTTP_${response.status}`;
    const message = data?.error || (textSnippet ? `Permintaan gagal (${response.status}): ${textSnippet}` : `Permintaan gagal (${response.status})`);
    if (!suppressAuthEvents) {
      if (response.status === 401) {
        emitAuthEvent({ type: 'UNAUTHORIZED', message });
      } else if (response.status === 403 && (code === 'PLANT_ACCESS_DENIED' || code === 'NO_PLANT_ACCESS')) {
        emitAuthEvent({ type: 'PLANT_ACCESS_DENIED', plantCode: plantContext, message });
      }
    }
    throw new ApiError(response.status, code, message);
  }

  return data as T;
}

export interface LoginResponse {
  success: boolean;
  user?: User;
  plants?: Plant[];
  message?: string;
  code?: string;
}

export const authService = {
  getHealth: async (): Promise<{ ok: boolean; plants: Record<PlantCode, Plant> } | null> => {
    try {
      return await apiFetch('/api/health', { suppressAuthEvents: true });
    } catch {
      return null;
    }
  },

  login: async (username: string, password: string): Promise<LoginResponse> => {
    try {
      const res = await apiFetch<{
        success: boolean;
        token: string;
        user: User;
        plants: Plant[];
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), password }),
        suppressAuthEvents: true,
      });

      if (res.success && res.token) {
        setMemoryToken(res.token);
      }

      return {
        success: true,
        user: res.user,
        plants: res.plants,
      };
    } catch (err) {
      if (err instanceof ApiError) {
        return { success: false, message: err.message, code: err.code };
      }
      return { success: false, message: 'Koneksi ke server autentikasi gagal.' };
    }
  },

  getMe: async (): Promise<{ user: User; plants: Plant[] } | null> => {
    try {
      const res = await apiFetch<{ user: User; plants: Plant[] }>('/api/auth/me', {
        suppressAuthEvents: true,
      });
      return res;
    } catch {
      return null;
    }
  },

  logout: async (): Promise<void> => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', suppressAuthEvents: true });
    } catch {
      // ignore network failure on logout
    } finally {
      setMemoryToken(null);
    }
  },

  verifyPassword: async (password: string): Promise<boolean> => {
    try {
      const res = await apiFetch<{ valid: boolean }>('/api/auth/verify-password', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      return Boolean(res?.valid);
    } catch {
      return false;
    }
  },

  switchPlant: async (
    fromPlant: PlantCode | null,
    toPlant: PlantCode
  ): Promise<{ success: boolean; activePlant: PlantCode; allowedPlants: PlantCode[]; configured: boolean }> => {
    return apiFetch('/api/auth/switch-plant', {
      method: 'POST',
      body: JSON.stringify({ fromPlant, toPlant }),
      plantContext: toPlant,
    });
  },

  // --- SuperAdmin User & Plant Access Management ---
  adminListUsers: async (): Promise<ManagedUser[]> => {
    const res = await apiFetch<{ users: ManagedUser[] }>('/api/admin/users');
    return res.users || [];
  },

  adminCreateUser: async (payload: {
    username: string;
    password: string;
    role: UserRole;
    plants: PlantCode[];
  }): Promise<ManagedUser> => {
    const res = await apiFetch<{ user: ManagedUser }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.user;
  },

  adminUpdateUserPlants: async (userId: string, plants: PlantCode[]): Promise<PlantCode[]> => {
    const res = await apiFetch<{ allowedPlants: PlantCode[] }>(`/api/admin/users/${encodeURIComponent(userId)}/plants`, {
      method: 'PUT',
      body: JSON.stringify({ plants }),
    });
    return res.allowedPlants || [];
  },

  adminUpdateUserRole: async (userId: string, role: UserRole): Promise<void> => {
    await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    });
  },

  adminResetPassword: async (userId: string, newPassword: string): Promise<void> => {
    await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/password`, {
      method: 'PUT',
      body: JSON.stringify({ newPassword }),
    });
  },
};
