import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import type { Plant, PlantCode, User } from '../types.ts';
import { authService, onAuthEvent } from '../services/authService.ts';
import { db } from '../services/database.ts';
import { realtimeService } from '../services/realtimeService.ts';
import {
  clearLastPlantHint,
  getActivePlant,
  readLastPlantHint,
  saveLastPlantHint,
  setPlantSessionContext,
} from '../services/plantService.ts';

interface AuthContextValue {
  currentUser: User | null;
  allowedPlants: Plant[];
  activePlant: PlantCode | null;
  isAuthChecking: boolean;
  isSwitchingPlant: boolean;
  switchingMessage: string | null;
  authError: string | null;
  hasUnsavedChanges: boolean;
  setHasUnsavedChanges: (dirty: boolean) => void;
  completeLogin: (user: User, plants: Plant[]) => void;
  selectPlant: (plantCode: PlantCode, options?: { skipUnsavedConfirm?: boolean }) => Promise<boolean>;
  logout: (skipConfirm?: boolean) => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [allowedPlants, setAllowedPlants] = useState<Plant[]>([]);
  const [activePlant, setActivePlant] = useState<PlantCode | null>(null);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [isSwitchingPlant, setIsSwitchingPlant] = useState(false);
  const [switchingMessage, setSwitchingMessage] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const applyActivePlant = useCallback((plantCode: PlantCode | null, userId: string | null) => {
    setPlantSessionContext(plantCode, userId);
    setActivePlant(plantCode);
    if (plantCode && userId) {
      saveLastPlantHint(userId, plantCode);
    }
  }, []);

  const performLogout = useCallback(async (skipConfirm = false) => {
    if (!skipConfirm && !window.confirm('Keluar dari sistem?')) return;
    const prevPlant = getActivePlant();
    const prevUserId = currentUser?.id;

    realtimeService.disconnectAll();
    if (prevPlant) {
      await realtimeService.leavePresence(prevPlant);
    }
    setPlantSessionContext(null, null);
    db.resetMemoryBuckets();
    if (prevUserId) {
      clearLastPlantHint(prevUserId);
    }
    await authService.logout();

    setCurrentUser(null);
    setAllowedPlants([]);
    setActivePlant(null);
    setHasUnsavedChanges(false);
    setAuthError(null);
  }, [currentUser?.id]);

  const refreshSession = useCallback(async () => {
    const me = await authService.getMe();
    if (!me || !me.user) {
      setCurrentUser(null);
      setAllowedPlants([]);
      applyActivePlant(null, null);
      return;
    }

    const user = me.user;
    const plants = Array.isArray(me.plants) ? me.plants : [];
    setCurrentUser(user);
    setAllowedPlants(plants);

    if (plants.length === 0) {
      applyActivePlant(null, user.id || null);
      setAuthError('Anda belum memiliki akses plant. Silakan hubungi Administrator.');
      return;
    }

    // Condition A & B: Single plant access -> auto enter without selector
    if (plants.length === 1) {
      applyActivePlant(plants[0].code, user.id || null);
      return;
    }

    // Condition C: Multi-plant access -> restore UI hint ONLY if still in server-verified allowedPlants
    const allowedCodes = new Set(plants.map((p) => p.code));
    const current = getActivePlant();
    if (current && allowedCodes.has(current)) {
      applyActivePlant(current, user.id || null);
      return;
    }

    const hint = user.id ? readLastPlantHint(user.id) : null;
    if (hint && allowedCodes.has(hint)) {
      applyActivePlant(hint, user.id || null);
    } else {
      // Require explicit user choice on PlantSelector
      applyActivePlant(null, user.id || null);
    }
  }, [applyActivePlant]);

  // Initial session validation on mount (supports browser refresh cleanly)
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await refreshSession();
      } finally {
        if (mounted) setIsAuthChecking(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [refreshSession]);

  // Listen for revoked session or revoked plant access from backend
  useEffect(() => {
    return onAuthEvent((evt) => {
      if (evt.type === 'UNAUTHORIZED') {
        realtimeService.disconnectAll();
        setPlantSessionContext(null, null);
        db.resetMemoryBuckets();
        setCurrentUser(null);
        setAllowedPlants([]);
        setActivePlant(null);
        setAuthError(evt.message || 'Sesi login telah berakhir. Silakan login kembali.');
      } else if (evt.type === 'PLANT_ACCESS_DENIED') {
        realtimeService.disconnectAll();
        setAuthError(evt.message || 'Akses plant telah dicabut oleh Administrator.');
        refreshSession().catch(() => {});
      }
    });
  }, [refreshSession]);

  const completeLogin = useCallback((user: User, plants: Plant[]) => {
    setAuthError(null);
    db.resetMemoryBuckets();
    setCurrentUser(user);
    setAllowedPlants(plants);
    setHasUnsavedChanges(false);

    if (plants.length === 1) {
      applyActivePlant(plants[0].code, user.id || null);
    } else {
      // Condition C: Force showing PlantSelector right after login
      setPlantSessionContext(null, user.id || null);
      setActivePlant(null);
    }
  }, [applyActivePlant]);

  const selectPlant = useCallback(async (
    plantCode: PlantCode,
    options?: { skipUnsavedConfirm?: boolean }
  ): Promise<boolean> => {
    if (!currentUser) return false;
    if (plantCode === activePlant) return true;

    // 1. Check unsaved form/transaction guard
    if (activePlant && hasUnsavedChanges && !options?.skipUnsavedConfirm) {
      const ok = window.confirm(
        'Terdapat perubahan atau form transaksi yang belum disimpan. Yakin ingin berpindah plant?'
      );
      if (!ok) return false;
    }

    const plantName = plantCode === 'PWK' ? 'Purwakarta' : 'Bandung';
    setIsSwitchingPlant(true);
    setSwitchingMessage(`Memuat data Plant ${plantName}...`);
    setAuthError(null);

    try {
      // 2. Re-validate plant access on the backend BEFORE switching
      const prevPlant = activePlant;
      await authService.switchPlant(prevPlant, plantCode);

      // 3. Stop previous realtime subscription & abort in-flight requests
      realtimeService.disconnectAll();
      if (prevPlant) {
        await realtimeService.leavePresence(prevPlant);
      }

      // 4. Switch context (increments epoch & isolates cache automatically)
      applyActivePlant(plantCode, currentUser.id || null);
      setHasUnsavedChanges(false);
      return true;
    } catch (err: any) {
      const msg = err?.message || `Gagal berpindah ke Plant ${plantName}.`;
      setAuthError(msg);
      return false;
    } finally {
      setIsSwitchingPlant(false);
      setSwitchingMessage(null);
    }
  }, [currentUser, activePlant, hasUnsavedChanges, applyActivePlant]);

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        allowedPlants,
        activePlant,
        isAuthChecking,
        isSwitchingPlant,
        switchingMessage,
        authError,
        hasUnsavedChanges,
        setHasUnsavedChanges,
        completeLogin,
        selectPlant,
        logout: performLogout,
        refreshSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
