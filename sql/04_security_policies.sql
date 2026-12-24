-- ============================================================================
-- 04_security_policies.sql
-- JALANKAN DI:
--   - Bagian A: Supabase BANDUNG (BDG)
--   - Bagian B: Supabase PURWAKARTA (PWK) — JALANKAN SETELAH backend proxy
--               aktif & seluruh environment variable production terpasang!
--
-- ARSITEKTUR KEAMANAN:
--   Seluruh operasi aplikasi melalui backend API menggunakan SERVICE ROLE KEY
--   (yang secara otomatis melewati RLS setelah memeriksa sesi, role, dan
--   user_plant_access secara eksplisit di server).
--   Dengan mengaktifkan RLS dan menolak akses langsung dari role `anon` /
--   `authenticated` client, tidak ada pengguna yang dapat mengakses tabel
--   operasional atau tabel akses plant secara langsung dari browser.
-- ============================================================================

-- --- AKTIFKAN RLS PADA TABEL OPERASIONAL (JALANKAN DI PWK & BDG) ---
ALTER TABLE IF EXISTS public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stock_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.simple_master_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.simple_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.opname_requests ENABLE ROW LEVEL SECURITY;

-- Hapus policy publik lama jika sebelumnya terbuka lebar (opsional, tinjau dulu
-- hasil 01_inspect_existing_schema.sql sebelum menjalankan DROP POLICY di PWK!)
-- Contoh pencabutan akses langsung anon ke tabel operasional:
REVOKE ALL ON TABLE public.products FROM anon;
REVOKE ALL ON TABLE public.stock_items FROM anon;
REVOKE ALL ON TABLE public.logs FROM anon;
REVOKE ALL ON TABLE public.simple_master_items FROM anon;
REVOKE ALL ON TABLE public.simple_transactions FROM anon;
REVOKE ALL ON TABLE public.opname_requests FROM anon;

-- --- KHUSUS SUPABASE PURWAKARTA (PWK): TABEL IDENTITAS & KEAMANAN ---
ALTER TABLE IF EXISTS public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_plant_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.audit_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users') THEN
    REVOKE ALL ON TABLE public.users FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'user_plant_access') THEN
    REVOKE ALL ON TABLE public.user_plant_access FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'audit_logs') THEN
    REVOKE ALL ON TABLE public.audit_logs FROM anon;
  END IF;
END $$;

-- CATATAN:
--   Service role (SUPABASE_PWK_SERVICE_ROLE_KEY / SUPABASE_BDG_SERVICE_ROLE_KEY)
--   tetap dapat membaca dan menulis penuh dari backend API.
--   Pastikan Anda sudah memverifikasi login & transaksi melalui backend API
--   SEBELUM mencabut policy `anon` pada Purwakarta agar operasional existing
--   tidak terputus.
