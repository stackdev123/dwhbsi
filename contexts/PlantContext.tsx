import React, { createContext, useContext } from 'react';
import type { Plant, PlantCode } from '../types.ts';
import { useAuth } from './AuthContext.tsx';
import { PLANTS } from '../services/plantService.ts';

interface PlantContextValue {
  activePlant: PlantCode | null;
  activePlantInfo: Plant | null;
  allowedPlants: Plant[];
  canSwitchPlant: boolean;
  isSwitchingPlant: boolean;
  switchingMessage: string | null;
  switchPlant: (target: PlantCode) => Promise<boolean>;
}

const PlantContext = createContext<PlantContextValue | null>(null);

export const PlantProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { activePlant, allowedPlants, isSwitchingPlant, switchingMessage, selectPlant } = useAuth();
  const activePlantInfo = activePlant
    ? allowedPlants.find((p) => p.code === activePlant) || PLANTS[activePlant]
    : null;

  return (
    <PlantContext.Provider
      value={{
        activePlant,
        activePlantInfo,
        allowedPlants,
        canSwitchPlant: allowedPlants.length > 1,
        isSwitchingPlant,
        switchingMessage,
        switchPlant: (target) => selectPlant(target),
      }}
    >
      {children}
    </PlantContext.Provider>
  );
};

export function usePlant(): PlantContextValue {
  const ctx = useContext(PlantContext);
  if (!ctx) throw new Error('usePlant must be used inside PlantProvider');
  return ctx;
}
