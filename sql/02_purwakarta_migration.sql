-- ============================================================================
-- 02_purwakarta_migration.sql
-- JALANKAN DI: Supabase PURWAKARTA (PWK)
-- SIFAT: NON-DESTRUCTIVE & IDEMPOTENT (tidak menghapus tabel/data existing!)
-- TUJUAN:
--   1. Menambahkan kolom keamanan baru pada tabel users (password_hash,
--      is_active, email, auth_user_id, created_at, updated_at) tanpa menghapus
--      kolom lama atau data user existing.
--   2. Menambahkan kolom client_tx_id pada simple_transactions untuk
--      idempotency antrean offline (mencegah duplikat transaksi saat retry).
--   3. Membuat tabel audit_logs untuk pencatatan aktivitas keamanan penting
--      (login, logout, switch plant, perubahan akses plant, perubahan role).
--   4. Menambahkan index performa yang aman (IF NOT EXISTS).
-- ============================================================================

-- 1. Pastikan extension pgcrypto tersedia untuk utilitas UUID/hash bila diperlukan
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 2. Perluas tabel users secara aman (tanpa mengubah atau menghapus kolom existing)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'users'
  ) THEN
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS auth_user_id UUID;
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  END IF;
END $$;

-- 3. Tambahkan kolom client_tx_id pada simple_transactions untuk pencegahan duplikat retry offline
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'simple_transactions'
  ) THEN
    ALTER TABLE public.simple_transactions ADD COLUMN IF NOT EXISTS client_tx_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_simple_transactions_module_client_tx_id
      ON public.simple_transactions (module, client_tx_id)
      WHERE client_tx_id IS NOT NULL;
  END IF;
END $$;

-- 4. Buat tabel audit_logs (tanpa pernah menyimpan password atau token!)
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT,
  username TEXT,
  action TEXT NOT NULL,
  plant_code TEXT CHECK (plant_code IS NULL OR plant_code IN ('PWK', 'BDG')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_username ON public.audit_logs (username);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON public.audit_logs (action);

-- 5. Pastikan index performa operasional tersedia pada Purwakarta
CREATE INDEX IF NOT EXISTS idx_logs_timestamp_desc ON public.logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_logs_product_name ON public.logs (product_name);
CREATE INDEX IF NOT EXISTS idx_stock_items_product_id ON public.stock_items (product_id);
CREATE INDEX IF NOT EXISTS idx_stock_items_created_at_ts_desc ON public.stock_items (created_at_ts DESC);
CREATE INDEX IF NOT EXISTS idx_simple_tx_module_ts_desc ON public.simple_transactions (module, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_opname_submitted_at_desc ON public.opname_requests (submitted_at DESC);

-- CATATAN PENTING:
--   Jangan menghapus kolom `password` lama sebelum SELURUH user berhasil dimigrasi
--   ke `password_hash` (melalui ALLOW_LEGACY_PASSWORD_MIGRATION=true sementara
--   atau reset password oleh SuperAdmin). Setelah seluruh baris users memiliki
--   password_hash IS NOT NULL, Anda dapat mengosongkan kolom password lama
--   secara aman setelah backup penuh.
