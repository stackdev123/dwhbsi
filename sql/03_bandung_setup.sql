-- ============================================================================
-- 03_bandung_setup.sql
-- JALANKAN DI: Supabase BANDUNG (BDG) — PROJECT BARU
-- SIFAT: SETUP SKEMA OPERASIONAL KOSONG (TANPA DATA PURWAKARTA!)
-- PERHATIAN:
--   - Tabel `users`, `user_plant_access`, dan `audit_logs` TIDAK dibuat di sini
--     karena pusat identitas dan hak akses berada di Supabase PURWAKARTA.
--   - Sebelum menjalankan di production, bandingkan hasil
--     01_inspect_existing_schema.sql dari Purwakarta agar seluruh tipe kolom,
--     default, dan constraint identik 100% dengan database existing Anda.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Master Produk
CREATE TABLE IF NOT EXISTS public.products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Other',
  unit TEXT NOT NULL DEFAULT 'Pcs',
  initial_stock NUMERIC NOT NULL DEFAULT 0,
  safety_stock NUMERIC NOT NULL DEFAULT 0,
  stock NUMERIC NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_products_name ON public.products (name);
CREATE INDEX IF NOT EXISTS idx_products_category ON public.products (category);

-- 2. Stock Items (Unit / Batch Unik ber-QR)
CREATE TABLE IF NOT EXISTS public.stock_items (
  unique_id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  batch_code TEXT,
  arrival_date TEXT NOT NULL,
  expiry_date TEXT,
  supplier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CREATED',
  created_at_ts BIGINT NOT NULL,
  quantity NUMERIC NOT NULL DEFAULT 0,
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_stock_items_product_id ON public.stock_items (product_id);
CREATE INDEX IF NOT EXISTS idx_stock_items_created_at_ts_desc ON public.stock_items (created_at_ts DESC);
CREATE INDEX IF NOT EXISTS idx_stock_items_status ON public.stock_items (status);

-- 3. Logs Transaksi Gudang Utama
CREATE TABLE IF NOT EXISTS public.logs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('IN', 'OUT', 'CREATE', 'ADJUST')),
  stock_item_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  timestamp BIGINT NOT NULL,
  recipient TEXT,
  note TEXT,
  quantity_change NUMERIC NOT NULL DEFAULT 0,
  "user" TEXT
);

CREATE INDEX IF NOT EXISTS idx_logs_timestamp_desc ON public.logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_logs_product_name ON public.logs (product_name);
CREATE INDEX IF NOT EXISTS idx_logs_stock_item_id ON public.logs (stock_item_id);

-- 4. Simple Master Items (Modul MT / GA / HR)
CREATE TABLE IF NOT EXISTS public.simple_master_items (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'Pcs',
  module TEXT NOT NULL CHECK (module IN ('MT', 'GA', 'HR')),
  initial_stock NUMERIC NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_simple_master_items_mod_name
  ON public.simple_master_items (module, UPPER(name));

-- 5. Simple Transactions (Modul MT / GA / HR)
CREATE TABLE IF NOT EXISTS public.simple_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_tx_id TEXT,
  timestamp BIGINT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('IN', 'OUT')),
  item_name TEXT NOT NULL,
  quantity NUMERIC NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'Pcs',
  supplier TEXT,
  recipient TEXT,
  officer TEXT NOT NULL,
  note TEXT,
  module TEXT NOT NULL CHECK (module IN ('MT', 'GA', 'HR'))
);

CREATE INDEX IF NOT EXISTS idx_simple_tx_module_ts_desc ON public.simple_transactions (module, timestamp DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_simple_transactions_module_client_tx_id
  ON public.simple_transactions (module, client_tx_id)
  WHERE client_tx_id IS NOT NULL;

-- 6. Opname Requests
CREATE TABLE IF NOT EXISTS public.opname_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  batch_code TEXT,
  system_qty NUMERIC NOT NULL DEFAULT 0,
  physical_qty NUMERIC NOT NULL DEFAULT 0,
  variance NUMERIC NOT NULL DEFAULT 0,
  note TEXT,
  is_initial_adj BOOLEAN NOT NULL DEFAULT FALSE,
  reference_date TEXT,
  submitted_by TEXT NOT NULL,
  submitted_at BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED'))
);

CREATE INDEX IF NOT EXISTS idx_opname_submitted_at_desc ON public.opname_requests (submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_opname_status ON public.opname_requests (status);

-- 7. Aktifkan Realtime Publication untuk seluruh tabel operasional Bandung
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products',
    'stock_items',
    'logs',
    'simple_master_items',
    'simple_transactions',
    'opname_requests'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
