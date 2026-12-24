-- ============================================================================
-- 05_user_plant_access.sql
-- JALANKAN DI: Supabase PURWAKARTA (PWK) — WAJIB SEBELUM LAUNCH MULTI-PLANT
-- SIFAT: NON-DESTRUCTIVE & IDEMPOTENT
-- TUJUAN:
--   1. Membuat tabel `user_plant_access` sebagai sumber kebenaran hak akses
--      plant per pengguna (terpisah dari konsep `role`).
--   2. Menyertakan kolom `username` agar mudah dibaca langsung di Table Editor.
--   3. Mendukung 3 nilai plant_code dalam SATU baris per user:
--        - 'PWK'    = Hanya Purwakarta
--        - 'BDG'    = Hanya Bandung
--        - 'PWKBDG' = Keduanya (Purwakarta & Bandung)
--   4. Copy seluruh user existing dari `public.users` ke `public.user_plant_access`
--      dengan default plant_code = 'PWK' saja.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Buat tabel user_plant_access (jika belum ada)
CREATE TABLE IF NOT EXISTS public.user_plant_access (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  username TEXT,
  plant_code TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_plant_access_user_plant UNIQUE (user_id, plant_code),
  CONSTRAINT chk_user_plant_access_plant_code CHECK (plant_code IN ('PWK', 'BDG', 'PWKBDG'))
);

-- 1B. Jika tabel sudah terlanjur dibuat sebelumnya, tambahkan kolom username
--     dan perbarui CHECK constraint agar menerima 'PWKBDG' tanpa hapus data.
ALTER TABLE public.user_plant_access ADD COLUMN IF NOT EXISTS username TEXT;

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'user_plant_access'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%plant_code%'
  LOOP
    EXECUTE format('ALTER TABLE public.user_plant_access DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE public.user_plant_access
    ADD CONSTRAINT chk_user_plant_access_plant_code
    CHECK (plant_code IN ('PWK', 'BDG', 'PWKBDG'));
END $$;

CREATE INDEX IF NOT EXISTS idx_user_plant_access_user_id ON public.user_plant_access (user_id);
CREATE INDEX IF NOT EXISTS idx_user_plant_access_username ON public.user_plant_access (username);
CREATE INDEX IF NOT EXISTS idx_user_plant_access_plant_code ON public.user_plant_access (plant_code);

-- 2. Trigger pembaruan otomatis kolom updated_at & auto-isi username dari public.users
CREATE OR REPLACE FUNCTION public.set_updated_at_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_user_plant_access_updated_at ON public.user_plant_access;
CREATE TRIGGER trg_user_plant_access_updated_at
  BEFORE UPDATE ON public.user_plant_access
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at_timestamp();

CREATE OR REPLACE FUNCTION public.sync_user_plant_access_username()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.username IS NULL OR BTRIM(NEW.username) = '' THEN
    SELECT u.username INTO NEW.username
    FROM public.users u
    WHERE u.id::text = NEW.user_id
    LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_user_plant_access_sync_username ON public.user_plant_access;
CREATE TRIGGER trg_user_plant_access_sync_username
  BEFORE INSERT OR UPDATE ON public.user_plant_access
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_user_plant_access_username();

-- 3. Default backfill: copy seluruh user existing dari `public.users`
--    ke `public.user_plant_access` dengan default plant_code = 'PWK' saja.
INSERT INTO public.user_plant_access (user_id, username, plant_code, is_active)
SELECT u.id::text, u.username, 'PWK', TRUE
FROM public.users u
WHERE NOT EXISTS (
  SELECT 1
  FROM public.user_plant_access upa
  WHERE upa.user_id = u.id::text
);

-- 3B. Lengkapi kolom username untuk baris yang sudah ada sebelumnya (jika masih NULL)
UPDATE public.user_plant_access upa
SET username = u.username
FROM public.users u
WHERE upa.user_id = u.id::text
  AND (upa.username IS NULL OR upa.username <> u.username);

-- 4. Verifikasi hasil
SELECT upa.user_id, upa.username, u.role, upa.plant_code, upa.is_active
FROM public.user_plant_access upa
LEFT JOIN public.users u ON u.id::text = upa.user_id
ORDER BY upa.username, upa.plant_code;

-- ============================================================================
-- CONTOH SQL MANUAL (1 BARIS PER USER)
-- ============================================================================
-- Beri akses KEDUANYA ('PWKBDG') untuk 1 user:
--   UPDATE public.user_plant_access
--   SET is_active = FALSE
--   WHERE user_id = (SELECT id::text FROM public.users WHERE username = 'superadmin')
--     AND plant_code IN ('PWK', 'BDG');
--
--   INSERT INTO public.user_plant_access (user_id, username, plant_code, is_active)
--   SELECT id::text, username, 'PWKBDG', TRUE FROM public.users WHERE username = 'superadmin'
--   ON CONFLICT (user_id, plant_code) DO UPDATE SET is_active = TRUE, username = EXCLUDED.username;
