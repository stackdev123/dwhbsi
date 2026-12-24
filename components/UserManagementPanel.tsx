import React, { useEffect, useState, useCallback } from 'react';
import type { ManagedUser, PlantCode, UserRole } from '../types.ts';
import { authService } from '../services/authService.ts';
import { Users, RefreshCw, Plus, CheckCircle2, AlertCircle, KeyRound, Save, X } from 'lucide-react';

const ALL_ROLES: UserRole[] = [
  'SuperAdmin',
  'Admin',
  'AdminPPIC',
  'User',
  'UserMT',
  'UserGA',
  'UserHRGA',
  'Viewer',
];

const UserManagementPanel: React.FC = () => {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [newUser, setNewUser] = useState<{
    username: string;
    password: string;
    role: UserRole;
    pwk: boolean;
    bdg: boolean;
  }>({ username: '', password: '', role: 'User', pwk: true, bdg: false });

  const [resetTarget, setResetTarget] = useState<ManagedUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await authService.adminListUsers();
      setUsers(list);
    } catch (err: any) {
      setError(err?.message || 'Gagal memuat daftar pengguna.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const showTempNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 3500);
  };

  const handleTogglePlant = async (user: ManagedUser, code: PlantCode) => {
    const hasPlant = user.allowedPlants.includes(code);
    const nextPlants: PlantCode[] = hasPlant
      ? user.allowedPlants.filter((p) => p !== code)
      : [...user.allowedPlants, code];

    setSavingId(user.id);
    setError(null);
    try {
      const saved = await authService.adminUpdateUserPlants(user.id, nextPlants);
      setUsers((prev) =>
        prev.map((u) => (u.id === user.id ? { ...u, allowedPlants: saved } : u))
      );
      showTempNotice(`Akses plant ${user.username} diperbarui.`);
    } catch (err: any) {
      setError(err?.message || 'Gagal memperbarui akses plant.');
    } finally {
      setSavingId(null);
    }
  };

  const handleRoleChange = async (user: ManagedUser, role: UserRole) => {
    setSavingId(user.id);
    setError(null);
    try {
      await authService.adminUpdateUserRole(user.id, role);
      setUsers((prev) => prev.map((u) => (u.id === user.id ? { ...u, role } : u)));
      showTempNotice(`Role ${user.username} diperbarui ke ${role}.`);
    } catch (err: any) {
      setError(err?.message || 'Gagal memperbarui role pengguna.');
    } finally {
      setSavingId(null);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const plants: PlantCode[] = [];
    if (newUser.pwk) plants.push('PWK');
    if (newUser.bdg) plants.push('BDG');

    setSavingId('new');
    setError(null);
    try {
      const created = await authService.adminCreateUser({
        username: newUser.username.trim(),
        password: newUser.password,
        role: newUser.role,
        plants,
      });
      setUsers((prev) => [...prev, created].sort((a, b) => a.username.localeCompare(b.username)));
      setNewUser({ username: '', password: '', role: 'User', pwk: true, bdg: false });
      setShowCreate(false);
      showTempNotice(`User ${created.username} berhasil ditambahkan.`);
    } catch (err: any) {
      setError(err?.message || 'Gagal menambah pengguna baru.');
    } finally {
      setSavingId(null);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget || !resetPassword) return;
    setSavingId(resetTarget.id);
    setError(null);
    try {
      await authService.adminResetPassword(resetTarget.id, resetPassword);
      setUsers((prev) =>
        prev.map((u) => (u.id === resetTarget.id ? { ...u, hasPasswordHash: true } : u))
      );
      showTempNotice(`Password ${resetTarget.username} berhasil direset.`);
      setResetTarget(null);
      setResetPassword('');
    } catch (err: any) {
      setError(err?.message || 'Gagal reset password.');
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="bg-white p-6 md:p-8 rounded-[2.5rem] shadow-sm border border-slate-200 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-red-600/10 text-red-600 rounded-xl">
            <Users size={22} />
          </div>
          <div>
            <h2 className="text-sm md:text-base font-black text-slate-900 uppercase tracking-tight">
              Manajemen User & Akses Plant
            </h2>
            <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider mt-0.5">
              Khusus SuperAdmin • Perubahan langsung berlaku di backend
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadUsers}
            disabled={loading}
            className="p-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors"
            title="Muat ulang daftar user"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => setShowCreate((prev) => !prev)}
            className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[10px] font-black uppercase tracking-wider flex items-center gap-1.5 transition-colors"
          >
            <Plus size={14} /> Tambah User
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-[11px] font-bold flex items-center gap-2">
          <AlertCircle size={15} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl text-[11px] font-bold flex items-center gap-2">
          <CheckCircle2 size={15} className="shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {showCreate && (
        <form onSubmit={handleCreateUser} className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[9px] font-black text-slate-500 uppercase tracking-wider mb-1">Username</label>
              <input
                type="text"
                required
                value={newUser.username}
                onChange={(e) => setNewUser((p) => ({ ...p, username: e.target.value }))}
                placeholder="min. 3 karakter"
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold outline-none focus:border-red-500"
              />
            </div>
            <div>
              <label className="block text-[9px] font-black text-slate-500 uppercase tracking-wider mb-1">Password Awal</label>
              <input
                type="password"
                required
                minLength={6}
                value={newUser.password}
                onChange={(e) => setNewUser((p) => ({ ...p, password: e.target.value }))}
                placeholder="min. 6 karakter"
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold outline-none focus:border-red-500"
              />
            </div>
            <div>
              <label className="block text-[9px] font-black text-slate-500 uppercase tracking-wider mb-1">Role</label>
              <select
                value={newUser.role}
                onChange={(e) => setNewUser((p) => ({ ...p, role: e.target.value as UserRole }))}
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold outline-none focus:border-red-500"
              >
                {ALL_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-4">
              <span className="text-[9px] font-black text-slate-500 uppercase tracking-wider">Akses Plant:</span>
              <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newUser.pwk}
                  onChange={(e) => setNewUser((p) => ({ ...p, pwk: e.target.checked }))}
                  className="rounded border-slate-300 accent-red-600"
                />
                Purwakarta
              </label>
              <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newUser.bdg}
                  onChange={(e) => setNewUser((p) => ({ ...p, bdg: e.target.checked }))}
                  className="rounded border-slate-300 accent-blue-600"
                />
                Bandung
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="px-3 py-2 rounded-xl bg-slate-200 text-slate-700 text-[10px] font-black uppercase"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={savingId === 'new'}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-[10px] font-black uppercase flex items-center gap-1.5 disabled:opacity-50"
              >
                <Save size={13} /> Simpan
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="overflow-x-auto border border-slate-200 rounded-2xl">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-[9px] font-black uppercase tracking-wider text-slate-500">
            <tr>
              <th className="px-4 py-3">Username</th>
              <th className="px-4 py-3">Role</th>
              <th className="px-4 py-3">Purwakarta</th>
              <th className="px-4 py-3">Bandung</th>
              <th className="px-4 py-3 text-right">Keamanan</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {users.map((u) => {
              const busy = savingId === u.id;
              return (
                <tr key={u.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="px-4 py-3 font-black text-slate-900 uppercase">
                    {u.username}
                    {u.allowedPlants.length === 0 && (
                      <span className="block text-[8px] font-bold text-amber-600 normal-case">
                        Belum memiliki akses plant
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <select
                      disabled={busy}
                      value={u.role}
                      onChange={(e) => handleRoleChange(u, e.target.value as UserRole)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-[10px] font-black uppercase outline-none focus:border-red-500 disabled:opacity-50"
                    >
                      {ALL_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                  </td>
                  <td className="px-4 py-3">
                    <label className="inline-flex items-center gap-2 text-[11px] font-bold text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={u.allowedPlants.includes('PWK')}
                        onChange={() => handleTogglePlant(u, 'PWK')}
                        className="w-4 h-4 rounded border-slate-300 accent-red-600"
                      />
                      Purwakarta
                    </label>
                  </td>
                  <td className="px-4 py-3">
                    <label className="inline-flex items-center gap-2 text-[11px] font-bold text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={u.allowedPlants.includes('BDG')}
                        onChange={() => handleTogglePlant(u, 'BDG')}
                        className="w-4 h-4 rounded border-slate-300 accent-blue-600"
                      />
                      Bandung
                    </label>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => {
                        setResetTarget(u);
                        setResetPassword('');
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[9px] font-black uppercase"
                      title="Reset password user"
                    >
                      <KeyRound size={12} /> Reset Password
                    </button>
                  </td>
                </tr>
              );
            })}
            {!loading && users.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-xs font-bold text-slate-400">
                  Tidak ada data pengguna atau tabel user_plant_access belum dimigrasi.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {resetTarget && (
        <div className="fixed inset-0 z-[500] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleResetPassword}
            className="w-full max-w-sm bg-white rounded-3xl p-6 border border-slate-200 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black text-slate-900 uppercase">
                Reset Password: {resetTarget.username}
              </h3>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X size={18} />
              </button>
            </div>
            <input
              type="password"
              required
              minLength={6}
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              placeholder="Password baru (min. 6 karakter)"
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold outline-none focus:border-red-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-[10px] font-black uppercase"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={savingId === resetTarget.id}
                className="px-4 py-2 rounded-xl bg-red-600 text-white text-[10px] font-black uppercase disabled:opacity-50"
              >
                Simpan Password
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default UserManagementPanel;
