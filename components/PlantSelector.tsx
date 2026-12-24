import React, { useState } from 'react';
import type { Plant, PlantCode, User } from '../types.ts';
import { Factory, ArrowRight, LogOut, RefreshCw, AlertCircle } from 'lucide-react';

interface PlantSelectorProps {
  user: User;
  plants: Plant[];
  error?: string | null;
  onSelect: (plantCode: PlantCode) => Promise<boolean>;
  onLogout: () => void;
}

const PlantSelector: React.FC<PlantSelectorProps> = ({ user, plants, error, onSelect, onLogout }) => {
  const [selectingCode, setSelectingCode] = useState<PlantCode | null>(null);

  const handleChoose = async (code: PlantCode) => {
    setSelectingCode(code);
    try {
      await onSelect(code);
    } finally {
      setSelectingCode(null);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-6 relative overflow-hidden">
      <div className="absolute top-[-10%] left-[-10%] w-[40%] h-[40%] bg-red-600/10 blur-[120px] rounded-full"></div>
      <div className="absolute bottom-[-10%] right-[-10%] w-[40%] h-[40%] bg-blue-600/10 blur-[120px] rounded-full"></div>

      <div className="w-full max-w-xl animate-in fade-in zoom-in duration-500">
        <div className="bg-white/5 backdrop-blur-xl border border-white/10 p-8 rounded-[2.5rem] shadow-2xl">
          <div className="flex flex-col items-center mb-8 text-center">
            <img
              src="logo2.png"
              alt="BSI Logo"
              className="w-20 h-20 object-contain mb-4 drop-shadow-[0_0_15px_rgba(220,38,38,0.3)]"
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = 'none';
              }}
            />
            <h1 className="text-xl md:text-2xl font-black text-white uppercase tracking-tighter">
              Pilih Lokasi Plant
            </h1>
            <p className="text-slate-400 font-bold text-xs uppercase tracking-widest mt-2">
              {user.username} • {user.role}
            </p>
          </div>

          {error && (
            <div className="mb-6 bg-red-500/10 border border-red-500/20 p-4 rounded-2xl flex items-center gap-3 text-red-400 text-xs font-bold">
              <AlertCircle size={16} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {plants.map((plant) => {
              const isBusy = selectingCode === plant.code;
              const isDisabled = selectingCode !== null;
              const isPwk = plant.code === 'PWK';
              return (
                <button
                  key={plant.code}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => handleChoose(plant.code)}
                  className={`group text-left p-6 rounded-3xl border transition-all active:scale-[0.98] disabled:opacity-60 ${
                    isPwk
                      ? 'bg-white/5 border-white/10 hover:border-red-500/60 hover:bg-red-600/10'
                      : 'bg-white/5 border-white/10 hover:border-blue-500/60 hover:bg-blue-600/10'
                  }`}
                >
                  <div className="flex items-center justify-between mb-4">
                    <div
                      className={`p-3 rounded-2xl ${
                        isPwk ? 'bg-red-600/20 text-red-400' : 'bg-blue-600/20 text-blue-400'
                      }`}
                    >
                      {isBusy ? <RefreshCw size={22} className="animate-spin" /> : <Factory size={22} />}
                    </div>
                    <span className="text-[10px] font-black uppercase tracking-widest text-slate-400 bg-white/5 px-2.5 py-1 rounded-full border border-white/10">
                      {plant.code}
                    </span>
                  </div>

                  <h2 className="text-lg font-black text-white uppercase tracking-tight">
                    {plant.name}
                  </h2>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mt-1">
                    {isBusy
                      ? `Memuat data Plant ${plant.name}...`
                      : `Database Operasional ${plant.name}`}
                  </p>

                  {plant.configured === false && (
                    <p className="text-[9px] font-bold text-amber-400 uppercase mt-2">
                      Konfigurasi server belum tersedia
                    </p>
                  )}

                  <div className="mt-5 flex items-center gap-2 text-[10px] font-black uppercase tracking-widest text-slate-300 group-hover:text-white">
                    <span>Masuk Plant</span>
                    <ArrowRight size={14} className="transition-transform group-hover:translate-x-1" />
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mt-6 flex justify-center">
            <button
              type="button"
              onClick={onLogout}
              className="flex items-center gap-2 px-4 py-2 text-[10px] font-black uppercase tracking-widest text-slate-400 hover:text-white transition-colors"
            >
              <LogOut size={14} /> Keluar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PlantSelector;
