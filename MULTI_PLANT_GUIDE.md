# Panduan Implementasi & Operasional Multi-Plant (PWK & BDG)

## 1. Arsitektur Singkat

- **Satu aplikasi frontend** (React + TypeScript + Vite) dan **satu halaman login**.
- **Backend API proxy** (`server/` + `server.ts` untuk Node/AI Studio + `api/index.ts` untuk Vercel) yang memvalidasi sesi pengguna, memeriksa hak akses plant langsung ke Supabase Purwakarta pada **setiap request**, memeriksa batasan role (`Viewer`, `UserMT`, `UserGA`, `UserHRGA`, `User`, `AdminPPIC`, `Admin`, `SuperAdmin`), dan mengarahkan request secara ketat ke database yang sesuai (`PWK` atau `BDG`).
- **Supabase Purwakarta (`PWK`)**: Autentikasi terpusat, tabel `users`, `user_plant_access`, `audit_logs`, dan seluruh data operasional Purwakarta.
- **Supabase Bandung (`BDG`)**: Project Supabase terpisah berisi data operasional Bandung saja (kosong pada awalnya).
- **Tidak ada `service_role_key` di browser** — seluruh kredensial database hanya berada di environment backend.

## 2. Daftar File SQL & Lokasi Eksekusi

| File | Jalankan di | Sifat |
|---|---|---|
| `sql/01_inspect_existing_schema.sql` | **Supabase Purwakarta** | Read-only (inspeksi skema existing) |
| `sql/02_purwakarta_migration.sql` | **Supabase Purwakarta** | Non-destructive (tambah kolom `password_hash`, `is_active`, `client_tx_id`, tabel `audit_logs`, index) |
| `sql/05_user_plant_access.sql` | **Supabase Purwakarta** | Non-destructive (buat `user_plant_access`, backfill akses `PWK` saja untuk seluruh user existing) |
| `sql/03_bandung_setup.sql` | **Supabase Bandung** | Setup skema operasional kosong & Realtime publication |
| `sql/04_security_policies.sql` | **Bandung dulu**, lalu **Purwakarta** setelah backend proxy terverifikasi | Mengaktifkan RLS & mencabut akses langsung `anon` |

## 3. Prosedur Backup & Rollback (WAJIB Sebelum Production)

1. **Backup Purwakarta**:
   - Di Dashboard Supabase Purwakarta -> *Database -> Backups* -> pastikan backup otomatis aktif dan buat backup manual / `pg_dump` penuh (schema + data):
     ```bash
     pg_dump "postgresql://postgres:<PASS>@db.<PWK_REF>.supabase.co:5432/postgres" --format=custom --file=backup_pwk_before_multiplant.dump
     ```
2. **Urutan Eksekusi Aman**:
   1. Jalankan `01_inspect_existing_schema.sql` di PWK dan simpan hasilnya untuk mencocokkan detail kolom `03_bandung_setup.sql`.
   2. Jalankan `02_purwakarta_migration.sql` dan `05_user_plant_access.sql` di PWK.
   3. Buat project Supabase baru untuk Bandung dan jalankan `03_bandung_setup.sql` lalu `04_security_policies.sql`.
   4. Pasang environment variables backend (lihat `.env.example`), deploy aplikasi, lalu uji login PWK & BDG.
   5. Setelah login dan transaksi PWK melalui backend terverifikasi berjalan normal, jalankan `04_security_policies.sql` di PWK.
3. **Rollback**:
   - Migrasi ini bersifat additive (tidak menghapus tabel/data lama). Jika perlu rollback aplikasi, kembalikan deployment ke commit sebelumnya. Tabel baru (`user_plant_access`, `audit_logs`) dan kolom tambahan (`password_hash`, `client_tx_id`) tidak mengganggu versi lama.
   - Jika `04_security_policies.sql` sudah dijalankan di PWK dan perlu dikembalikan sementara, restore policy dari hasil backup atau snapshot Supabase.

## 4. Migrasi Akun Existing ke Password Hash (`scrypt`)

- Pada backend, set sementara `ALLOW_LEGACY_PASSWORD_MIGRATION=true` **hanya selama masa transisi**.
- Saat user lama login, backend memverifikasi password secara aman di server, lalu langsung menyimpan hash `scrypt` ke `users.password_hash` dan mencatat event `PASSWORD_MIGRATED` di `audit_logs`.
- Alternatif: SuperAdmin dapat langsung mereset password user melalui menu **Pengaturan -> Manajemen User & Akses Plant -> Reset Password**.
- Setelah seluruh user memiliki `password_hash`, ubah kembali `ALLOW_LEGACY_PASSWORD_MIGRATION=false`.

## 5. Konfigurasi Environment Variables & Deployment Vercel

Isi pada **Vercel -> Project Settings -> Environment Variables** (atau **AI Studio Secrets**):

- `SUPABASE_PWK_URL`
- `SUPABASE_PWK_SERVICE_ROLE_KEY` (server-only, **TANPA** prefix `VITE_`)
- `SUPABASE_BDG_URL`
- `SUPABASE_BDG_SERVICE_ROLE_KEY` (server-only, **TANPA** prefix `VITE_`)
- `SESSION_SECRET` (string acak minimal 32 karakter, misalnya `openssl rand -hex 32`)
- `ALLOW_LEGACY_PASSWORD_MIGRATION` (`true` hanya selama masa transisi, lalu `false`)

`vercel.json` sudah dikonfigurasi agar seluruh request `/api/*` diarahkan ke `api/index.ts` (Express serverless wrapper).

> **Catatan Realtime di Vercel Serverless**: Streaming SSE bekerja penuh di server Node persisten (`server.ts` / AI Studio). Pada Vercel Serverless yang memiliki batas durasi koneksi per invocation, aplikasi secara otomatis melakukan fallback sinkronisasi berkala (interval 180 detik pada modul utama, 15 detik pada modul MT/GA/HR) dan sinkronisasi saat tab kembali aktif.

## 6. Mengatur Akses User & Plant

Masuk sebagai **SuperAdmin**, buka ikon **Pengaturan** di header, lalu gulir ke panel **Manajemen User & Akses Plant**:
- Tambah user baru dengan username, password awal, role, dan centang plant `[ ] Purwakarta` / `[ ] Bandung`.
- Ubah role atau centang/hapus centang plant pada user existing — perubahan langsung tersimpan di `user_plant_access` pada Supabase Purwakarta dan berlaku pada sesi aktif user tersebut pada request berikutnya.
- Reset password user langsung dengan hashing `scrypt`.
