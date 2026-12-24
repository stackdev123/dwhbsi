import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check, Factory } from 'lucide-react';
import { usePlant } from '../contexts/PlantContext.tsx';
import type { PlantCode } from '../types.ts';

const PlantSwitcher: React.FC = () => {
  const { activePlant, activePlantInfo, allowedPlants, canSwitchPlant, isSwitchingPlant, switchPlant } = usePlant();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  if (!activePlantInfo) return null;

  const badgeColor =
    activePlant === 'PWK'
      ? 'text-red-600'
      : 'text-blue-600';

  if (!canSwitchPlant) {
    return (
      <span className={`text-[8px] md:text-[9px] font-black uppercase tracking-widest mt-0.5 leading-none inline-flex items-center gap-1 ${badgeColor}`}>
        <Factory size={10} />
        {activePlantInfo.label || `Plant ${activePlantInfo.name}`}
      </span>
    );
  }

  const handleSelect = async (code: PlantCode) => {
    setOpen(false);
    if (code === activePlant) return;
    await switchPlant(code);
  };

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        type="button"
        disabled={isSwitchingPlant}
        onClick={() => setOpen((prev) => !prev)}
        className={`text-[8px] md:text-[9px] font-black uppercase tracking-widest mt-0.5 leading-none inline-flex items-center gap-1 hover:opacity-80 transition-opacity disabled:opacity-50 ${badgeColor}`}
        title="Ganti Plant Operasional"
      >
        <Factory size={10} />
        <span>{activePlantInfo.label || `Plant ${activePlantInfo.name}`}</span>
        <ChevronDown size={11} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="absolute left-0 mt-2 w-48 bg-white rounded-2xl shadow-2xl border border-slate-200 z-[300] overflow-hidden animate-in fade-in slide-in-from-top-1 duration-150">
          <div className="px-3 py-2 bg-slate-50 border-b border-slate-100">
            <span className="text-[8px] font-black text-slate-400 uppercase tracking-widest">
              Pilih Plant Aktif
            </span>
          </div>
          <div className="p-1.5 space-y-1">
            {allowedPlants.map((plant) => {
              const isSelected = plant.code === activePlant;
              return (
                <button
                  key={plant.code}
                  type="button"
                  onClick={() => handleSelect(plant.code)}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left transition-colors ${
                    isSelected
                      ? plant.code === 'PWK'
                        ? 'bg-red-50 text-red-700'
                        : 'bg-blue-50 text-blue-700'
                      : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex flex-col">
                    <span className="text-[10px] font-black uppercase tracking-tight">
                      {plant.name}
                    </span>
                    <span className="text-[8px] font-bold uppercase text-slate-400">
                      {plant.code}
                    </span>
                  </div>
                  {isSelected && <Check size={14} />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default PlantSwitcher;
