-- ============================================================================
-- 06_egress_optimization.sql
-- TUJUAN:
--   Optimasi performa query & efisiensi egress (bandwidth keluar Supabase)
--   untuk database PURWAKARTA (PWK) dan BANDUNG (BDG).
-- SIFAT: NON-DESTRUCTIVE & IDEMPOTENT (aman dijalankan di database existing).
--
-- CARA PAKAI:
--   - Supabase PURWAKARTA (PWK): jalankan BAGIAN 1 + BAGIAN 2 + BAGIAN 3.
--   - Supabase BANDUNG (BDG):    jalankan BAGIAN 2 saja (setelah 03_bandung_setup.sql).
-- ============================================================================

-- ============================================================================
-- BAGIAN 1 — KHUSUS SUPABASE PURWAKARTA (PWK)
-- Optimasi tabel autentikasi, hak akses plant, dan retensi audit_logs.
-- ============================================================================

-- 1A. Partial covering index untuk pengecekan akses plant (dipanggil tiap request)
CREATE INDEX IF NOT EXISTS idx_user_plant_access_active_lookup
  ON public.user_plant_access (user_id)
  INCLUDE (plant_code)
  WHERE is_active = TRUE;

-- 1B. Index lookup username cepat pada tabel users
CREATE INDEX IF NOT EXISTS idx_users_username_active
  ON public.users (username)
  WHERE is_active IS DISTINCT FROM FALSE;

-- 1C. Pastikan tabel sensitif/berubah tinggi TIDAK ikut Realtime Publication
--     (mencegah pemborosan egress & kebocoran event pada tabel auth/audit)
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'user_plant_access', 'audit_logs']
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

-- 1D. Fungsi pembersihan audit_logs lama (default > 90 hari) agar DB tetap ramping
CREATE OR REPLACE FUNCTION public.cleanup_old_audit_logs(p_keep_days INTEGER DEFAULT 90)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INTEGER;
BEGIN
  DELETE FROM public.audit_logs
  WHERE created_at < NOW() - make_interval(days => GREATEST(p_keep_days, 7));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_old_audit_logs(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_old_audit_logs(INTEGER) TO service_role;


-- ============================================================================
-- BAGIAN 2 — UNTUK PURWAKARTA (PWK) DAN BANDUNG (BDG)
-- Index komposit/covering, kontrol Realtime egress, dan RPC hemat egress.
-- ============================================================================

-- 2A. Index komposit & covering agar query pagination/delta/agregasi hemat I/O
CREATE INDEX IF NOT EXISTS idx_products_name_lower
  ON public.products (LOWER(name));

CREATE INDEX IF NOT EXISTS idx_products_active_id
  ON public.products (id)
  WHERE is_active IS DISTINCT FROM FALSE;

CREATE INDEX IF NOT EXISTS idx_stock_items_ts_uid_desc
  ON public.stock_items (created_at_ts DESC, unique_id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_items_active_product
  ON public.stock_items (product_id, expiry_date)
  WHERE status IN ('IN_STOCK', 'CREATED') AND quantity > 0;

CREATE INDEX IF NOT EXISTS idx_logs_ts_id_desc
  ON public.logs (timestamp DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_logs_product_ts_covering
  ON public.logs (product_name, timestamp DESC)
  INCLUDE (quantity_change, id);

CREATE INDEX IF NOT EXISTS idx_simple_tx_mod_ts_id_desc
  ON public.simple_transactions (module, timestamp DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_simple_tx_mod_item_upper
  ON public.simple_transactions (module, UPPER(item_name));

CREATE INDEX IF NOT EXISTS idx_opname_status_submitted_desc
  ON public.opname_requests (status, submitted_at DESC);

-- 2B. Pastikan REPLICA IDENTITY DEFAULT (bukan FULL) pada tabel operasional
--     agar payload WAL Realtime tidak menggandakan egress.
ALTER TABLE IF EXISTS public.products REPLICA IDENTITY DEFAULT;
ALTER TABLE IF EXISTS public.stock_items REPLICA IDENTITY DEFAULT;
ALTER TABLE IF EXISTS public.logs REPLICA IDENTITY DEFAULT;
ALTER TABLE IF EXISTS public.simple_master_items REPLICA IDENTITY DEFAULT;
ALTER TABLE IF EXISTS public.simple_transactions REPLICA IDENTITY DEFAULT;
ALTER TABLE IF EXISTS public.opname_requests REPLICA IDENTITY DEFAULT;

-- 2C. RPC: Hitung total mutasi logs satu produk langsung di Postgres
--     (menggantikan tarik ribuan baris logs -> egress turun dari ratusan KB menjadi 1 angka)
CREATE OR REPLACE FUNCTION public.get_product_log_mutation_sum(
  p_product_name TEXT,
  p_start_ts BIGINT DEFAULT 0
)
RETURNS NUMERIC
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(SUM(quantity_change), 0)::numeric
  FROM public.logs
  WHERE product_name = p_product_name
    AND timestamp >= COALESCE(p_start_ts, 0);
$$;

REVOKE EXECUTE ON FUNCTION public.get_product_log_mutation_sum(TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_product_log_mutation_sum(TEXT, BIGINT) TO service_role;

-- 2D. RPC: Rekalkulasi stok produk langsung di server DB (1 round-trip, minim egress)
CREATE OR REPLACE FUNCTION public.recalculate_product_stock(p_product_id TEXT)
RETURNS TABLE(initial_stock NUMERIC, stock_today NUMERIC)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name TEXT;
  v_initial NUMERIC;
  v_mutation NUMERIC;
BEGIN
  SELECT p.name, COALESCE(p.initial_stock, 0)
    INTO v_name, v_initial
  FROM public.products p
  WHERE p.id = p_product_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(l.quantity_change), 0)
    INTO v_mutation
  FROM public.logs l
  WHERE l.product_name = v_name;

  UPDATE public.products
  SET stock = v_initial + v_mutation
  WHERE id = p_product_id;

  RETURN QUERY SELECT v_initial, v_initial + v_mutation;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.recalculate_product_stock(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalculate_product_stock(TEXT) TO service_role;

-- 2E. RPC: Ringkasan jumlah baris 6 tabel operasional dalam 1 request
CREATE OR REPLACE FUNCTION public.get_plant_counts()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'products', (SELECT COUNT(*) FROM public.products),
    'stock_items', (SELECT COUNT(*) FROM public.stock_items),
    'logs', (SELECT COUNT(*) FROM public.logs),
    'simple_master_items', (SELECT COUNT(*) FROM public.simple_master_items),
    'simple_transactions', (SELECT COUNT(*) FROM public.simple_transactions),
    'opname_requests', (SELECT COUNT(*) FROM public.opname_requests)
  );
$$;

REVOKE EXECUTE ON FUNCTION public.get_plant_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_plant_counts() TO service_role;


-- ============================================================================
-- BAGIAN 3 — AUDIT EGRESS & INDEX DUPLIKAT (READ-ONLY, JALANKAN DI PWK / BDG)
-- Gunakan untuk mengecek tabel terbesar, status realtime, dan baris berlebih.
-- ============================================================================

-- 3A. Ukuran tiap tabel (data + index)
SELECT
  relname AS table_name,
  n_live_tup AS estimated_rows,
  pg_size_pretty(pg_relation_size(relid)) AS table_size,
  pg_size_pretty(pg_indexes_size(relid)) AS index_size,
  pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
WHERE schemaname = 'public'
ORDER BY pg_total_relation_size(relid) DESC;

-- 3B. Cek tabel yang masuk Realtime Publication (idealnya hanya 6 tabel operasional)
SELECT pubname, schemaname, tablename
FROM pg_publication_tables
WHERE pubname = 'supabase_realtime'
ORDER BY tablename;

-- 3C. Cek duplikasi simple_master_items sebelum membuat unique index di PWK (read-only)
SELECT module, UPPER(name) AS normalized_name, COUNT(*) AS dup_count
FROM public.simple_master_items
GROUP BY module, UPPER(name)
HAVING COUNT(*) > 1;
