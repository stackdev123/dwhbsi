import type { SupabaseClient } from '@supabase/supabase-js';
import type { PlantCode, SimpleModule } from './config.ts';
import { getPlantClient } from './supabaseClients.ts';

const PAGE_SIZE = 1000;

async function fetchAllPaginated(
  client: SupabaseClient,
  table: string,
  selectColumns: string,
  orderClauses: { col: string; ascending: boolean }[],
  filterFn?: (q: any) => any
): Promise<any[]> {
  let countQuery = client.from(table).select(selectColumns.split(',')[0].trim(), { count: 'exact', head: true });
  if (filterFn) countQuery = filterFn(countQuery);
  const { count, error: countErr } = await countQuery;
  if (countErr) throw countErr;

  const total = count || 0;
  if (total === 0) return [];

  const numPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const results: any[] = [];

  for (let i = 0; i < numPages; i++) {
    let q = client.from(table).select(selectColumns);
    if (filterFn) q = filterFn(q);
    for (const ord of orderClauses) {
      q = q.order(ord.col, { ascending: ord.ascending });
    }
    const { data, error } = await q.range(i * PAGE_SIZE, (i + 1) * PAGE_SIZE - 1);
    if (error) throw error;
    if (Array.isArray(data)) results.push(...data);
  }
  return results;
}

function dbFor(plantCode: PlantCode): SupabaseClient {
  return getPlantClient(plantCode);
}

// --- PRODUCTS ---
export async function listProducts(plantCode: PlantCode) {
  const client = dbFor(plantCode);
  const rows = await fetchAllPaginated(
    client,
    'products',
    'id, name, category, unit, initial_stock, safety_stock, stock, is_active',
    [{ col: 'id', ascending: true }]
  );
  return rows.map((item) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    unit: item.unit,
    initialStock: Number(item.initial_stock) || 0,
    safetyStock: Number(item.safety_stock) || 0,
    stockToday: Number(item.stock) || 0,
    isActive: item.is_active !== false,
  }));
}

export async function getProductsCount(plantCode: PlantCode): Promise<number> {
  const { count, error } = await dbFor(plantCode).from('products').select('id', { count: 'exact', head: true });
  if (error) throw error;
  return count || 0;
}

export async function upsertProduct(plantCode: PlantCode, product: any): Promise<void> {
  const payload = {
    id: String(product.id || '').trim(),
    name: String(product.name || '').trim(),
    category: String(product.category || 'Other').trim(),
    unit: String(product.unit || 'Pcs').trim(),
    initial_stock: Number(product.initialStock) || 0,
    safety_stock: Number(product.safetyStock) || 0,
    stock: Number(product.stockToday) || 0,
    is_active: product.isActive !== false,
  };
  if (!payload.id || !payload.name) {
    throw new Error('ID dan Nama produk wajib diisi.');
  }
  const { error } = await dbFor(plantCode).from('products').upsert(payload);
  if (error) throw error;
}

export async function deleteProduct(plantCode: PlantCode, productId: string): Promise<void> {
  const { error } = await dbFor(plantCode).from('products').delete().eq('id', productId);
  if (error) throw error;
}

export async function updateProductBalance(plantCode: PlantCode, productName: string, qtyChange: number): Promise<{ id: string; stock: number } | null> {
  const cleanName = (productName || '').trim();
  if (!cleanName) return null;
  const client = dbFor(plantCode);

  let prod: any = null;
  const { data, error } = await client
    .from('products')
    .select('id, stock')
    .eq('name', cleanName)
    .maybeSingle();

  if (!error && data) {
    prod = data;
  } else {
    const { data: dataIlike } = await client
      .from('products')
      .select('id, stock')
      .ilike('name', cleanName)
      .maybeSingle();
    if (dataIlike) prod = dataIlike;
  }

  if (!prod) return null;
  const newStock = (Number(prod.stock) || 0) + (Number(qtyChange) || 0);
  const { error: updateErr } = await client
    .from('products')
    .update({ stock: newStock })
    .eq('id', prod.id);
  if (updateErr) throw updateErr;

  return { id: prod.id, stock: newStock };
}

export async function recalculateProductStock(plantCode: PlantCode, productId: string): Promise<{ initialStock: number; stockToday: number } | null> {
  const client = dbFor(plantCode);

  // Low-egress fast path via Postgres RPC (returns 1 row instead of all product logs)
  const rpcRes = await client.rpc('recalculate_product_stock', { p_product_id: productId });
  if (!rpcRes.error && Array.isArray(rpcRes.data)) {
    const row = rpcRes.data[0];
    if (!row) return null;
    return {
      initialStock: Number(row.initial_stock) || 0,
      stockToday: Number(row.stock_today) || 0,
    };
  }

  // Fallback if sql/06_egress_optimization.sql has not been run yet
  const isMissingRpc = rpcRes.error?.code === 'PGRST202' || rpcRes.error?.code === '42883';
  if (rpcRes.error && !isMissingRpc) {
    throw rpcRes.error;
  }

  const { data: product, error: pErr } = await client
    .from('products')
    .select('id, name, initial_stock')
    .eq('id', productId)
    .single();
  if (pErr || !product) return null;

  const logs = await fetchAllPaginated(
    client,
    'logs',
    'quantity_change, id',
    [{ col: 'id', ascending: true }],
    (q) => q.eq('product_name', product.name)
  );
  const totalMutation = logs.reduce((acc, l) => acc + (Number(l.quantity_change) || 0), 0);
  const initialStock = Number(product.initial_stock) || 0;
  const correctStock = initialStock + totalMutation;

  const { error: uErr } = await client
    .from('products')
    .update({ stock: correctStock })
    .eq('id', productId);
  if (uErr) throw uErr;

  return { initialStock, stockToday: correctStock };
}

export async function updateInitialStock(plantCode: PlantCode, productId: string, newInitialQty: number) {
  const client = dbFor(plantCode);
  const { error } = await client
    .from('products')
    .update({ initial_stock: Number(newInitialQty) || 0 })
    .eq('id', productId);
  if (error) throw error;
  return recalculateProductStock(plantCode, productId);
}

// --- STOCK ITEMS ---
export async function listStockItems(plantCode: PlantCode) {
  const rows = await fetchAllPaginated(
    dbFor(plantCode),
    'stock_items',
    'unique_id, product_id, product_name, batch_code, arrival_date, expiry_date, supplier, status, created_at_ts, quantity, note',
    [
      { col: 'created_at_ts', ascending: false },
      { col: 'unique_id', ascending: false },
    ]
  );
  return rows.map((s) => ({
    id: s.unique_id,
    uniqueId: s.unique_id,
    productId: s.product_id,
    productName: s.product_name,
    batchCode: s.batch_code,
    arrivalDate: s.arrival_date,
    expiryDate: s.expiry_date,
    supplier: s.supplier,
    status: s.status,
    createdAt: Number(s.created_at_ts) || 0,
    quantity: Number(s.quantity) || 0,
    note: s.note,
  }));
}

export async function getStockCount(plantCode: PlantCode): Promise<number> {
  const { count, error } = await dbFor(plantCode).from('stock_items').select('unique_id', { count: 'exact', head: true });
  if (error) throw error;
  return count || 0;
}

export async function addStockItems(plantCode: PlantCode, items: any[]): Promise<void> {
  if (!Array.isArray(items) || items.length === 0) return;
  const client = dbFor(plantCode);

  const dedupedMap = new Map<string, any>();
  for (const item of items) {
    const uid = String(item?.uniqueId || '').trim();
    if (!uid) continue;
    dedupedMap.set(uid, { ...item, uniqueId: uid });
  }
  const dedupedItems = Array.from(dedupedMap.values());
  if (dedupedItems.length === 0) return;

  const existingIds = new Set<string>();
  const allUids = dedupedItems.map((i) => i.uniqueId);
  for (let i = 0; i < allUids.length; i += 200) {
    const chunk = allUids.slice(i, i + 200);
    const { data: existingRows, error: checkErr } = await client
      .from('stock_items')
      .select('unique_id')
      .in('unique_id', chunk);
    if (!checkErr && Array.isArray(existingRows)) {
      for (const row of existingRows) {
        if (row?.unique_id) existingIds.add(row.unique_id);
      }
    }
  }

  for (const item of dedupedItems) {
    const updateFields = {
      product_id: item.productId,
      product_name: item.productName,
      batch_code: item.batchCode || null,
      arrival_date: item.arrivalDate,
      expiry_date: item.expiryDate || null,
      supplier: item.supplier,
      status: item.status,
      created_at_ts: Number(item.createdAt) || Date.now(),
      quantity: Number(item.quantity) || 0,
      note: item.note || null,
    };

    if (existingIds.has(item.uniqueId)) {
      const { error: updateErr } = await client
        .from('stock_items')
        .update(updateFields)
        .eq('unique_id', item.uniqueId);
      if (updateErr) throw updateErr;
      continue;
    }

    const { error } = await client
      .from('stock_items')
      .upsert({ unique_id: item.uniqueId, ...updateFields }, { onConflict: 'unique_id' });

    if (error) {
      const errMsg = String(error.message || '').toLowerCase();
      if (error.code === '23505' || errMsg.includes('duplicate key')) {
        const { error: fallbackErr } = await client
          .from('stock_items')
          .update(updateFields)
          .eq('unique_id', item.uniqueId);
        if (fallbackErr) throw fallbackErr;
        existingIds.add(item.uniqueId);
      } else {
        throw error;
      }
    }
  }
}

export async function updateStockItem(plantCode: PlantCode, item: any): Promise<void> {
  if (!item?.uniqueId || item.uniqueId === item.productId || item.uniqueId === 'SYSTEM-MIGRATION') {
    return;
  }
  const { error } = await dbFor(plantCode)
    .from('stock_items')
    .update({
      status: item.status,
      quantity: Number(item.quantity) || 0,
      note: item.note ?? null,
    })
    .eq('unique_id', item.uniqueId);
  if (error) throw error;
}

export async function updateStockItemBalance(plantCode: PlantCode, uniqueId: string, qtyChange: number): Promise<void> {
  if (!uniqueId || uniqueId === 'SYSTEM-MIGRATION') return;
  const client = dbFor(plantCode);
  const { data: item } = await client
    .from('stock_items')
    .select('quantity')
    .eq('unique_id', uniqueId)
    .maybeSingle();
  if (!item) return;

  const newQty = (Number(item.quantity) || 0) + (Number(qtyChange) || 0);
  const { error } = await client
    .from('stock_items')
    .update({
      quantity: newQty,
      status: newQty > 0 ? 'IN_STOCK' : 'OUTBOUND',
    })
    .eq('unique_id', uniqueId);
  if (error) throw error;
}

export async function extendExpiryDate(plantCode: PlantCode, uniqueId: string, newExpiryDate: string): Promise<void> {
  const client = dbFor(plantCode);
  const { data: item, error: getErr } = await client
    .from('stock_items')
    .select('note, expiry_date')
    .eq('unique_id', uniqueId)
    .single();
  if (getErr) throw getErr;

  let updatedNote = item?.note || '';
  if (!updatedNote.includes(`[EXT_FROM:${item?.expiry_date}]`)) {
    updatedNote = updatedNote
      ? `${updatedNote} [EXTENDED] [EXT_FROM:${item?.expiry_date}]`
      : `[EXTENDED] [EXT_FROM:${item?.expiry_date}]`;
  }
  const { error } = await client
    .from('stock_items')
    .update({ expiry_date: newExpiryDate, note: updatedNote })
    .eq('unique_id', uniqueId);
  if (error) throw error;
}

// --- LOGS ---
export async function listLogs(plantCode: PlantCode, sinceTimestamp?: number) {
  const client = dbFor(plantCode);
  const mapRow = (l: any) => ({
    id: l.id,
    type: l.type,
    stockItemId: l.stock_item_id,
    productName: l.product_name,
    timestamp: Number(l.timestamp) || 0,
    recipient: l.recipient,
    note: l.note,
    quantityChange: Number(l.quantity_change) || 0,
    user: l.user,
  });

  if (typeof sinceTimestamp === 'number' && sinceTimestamp > 0) {
    const { data, error } = await client
      .from('logs')
      .select('id, type, stock_item_id, product_name, timestamp, recipient, note, quantity_change, user')
      .gt('timestamp', sinceTimestamp)
      .order('timestamp', { ascending: false })
      .order('id', { ascending: false });
    if (error) throw error;
    return (data || []).map(mapRow);
  }

  const rows = await fetchAllPaginated(
    client,
    'logs',
    'id, type, stock_item_id, product_name, timestamp, recipient, note, quantity_change, user',
    [
      { col: 'timestamp', ascending: false },
      { col: 'id', ascending: false },
    ]
  );
  return rows.map(mapRow);
}

export async function getLogsCount(plantCode: PlantCode): Promise<number> {
  const { count, error } = await dbFor(plantCode).from('logs').select('id', { count: 'exact', head: true });
  if (error) throw error;
  return count || 0;
}

export async function getProductLogMutationSum(plantCode: PlantCode, productName: string, startTimestamp: number): Promise<number> {
  const client = dbFor(plantCode);

  // Low-egress fast path via Postgres RPC (returns a single scalar instead of all matching log rows)
  const rpcRes = await client.rpc('get_product_log_mutation_sum', {
    p_product_name: productName,
    p_start_ts: Number(startTimestamp) || 0,
  });
  if (!rpcRes.error && rpcRes.data !== null && rpcRes.data !== undefined) {
    return Number(rpcRes.data) || 0;
  }

  const isMissingRpc = rpcRes.error?.code === 'PGRST202' || rpcRes.error?.code === '42883';
  if (rpcRes.error && !isMissingRpc) {
    throw rpcRes.error;
  }

  const rows = await fetchAllPaginated(
    client,
    'logs',
    'quantity_change, id',
    [{ col: 'id', ascending: true }],
    (q) => q.eq('product_name', productName).gte('timestamp', startTimestamp)
  );
  return rows.reduce((acc, l) => acc + (Number(l.quantity_change) || 0), 0);
}

export async function addLogEntries(plantCode: PlantCode, logs: any[], usernameFallback: string): Promise<void> {
  if (!Array.isArray(logs) || logs.length === 0) return;
  const client = dbFor(plantCode);

  // Check existing log IDs for idempotency so retries NEVER double-count product stock balance!
  const allIds = logs.map((l) => String(l?.id || '').trim()).filter(Boolean);
  const existingIds = new Set<string>();
  for (let i = 0; i < allIds.length; i += 200) {
    const chunk = allIds.slice(i, i + 200);
    const { data } = await client.from('logs').select('id').in('id', chunk);
    for (const row of data || []) {
      if (row?.id) existingIds.add(String(row.id));
    }
  }

  const newLogs = logs.filter((l) => l?.id && !existingIds.has(String(l.id)));
  if (newLogs.length === 0) return;

  const payload = newLogs.map((l) => ({
    id: String(l.id),
    type: l.type,
    stock_item_id: l.stockItemId,
    product_name: l.productName,
    timestamp: Number(l.timestamp) || Date.now(),
    recipient: l.recipient || null,
    note: l.note || null,
    quantity_change: Number(l.quantityChange) || 0,
    user: l.user || usernameFallback,
  }));

  const { error } = await client.from('logs').upsert(payload, { onConflict: 'id' });
  if (error) throw error;

  for (const log of newLogs) {
    const qtyChange = Number(log.quantityChange) || 0;
    if (qtyChange !== 0) {
      await updateProductBalance(plantCode, log.productName, qtyChange);
    }
  }
}

export async function deleteLogAndReverse(plantCode: PlantCode, logId: string): Promise<void> {
  const client = dbFor(plantCode);
  const { data: logRow, error: fetchErr } = await client
    .from('logs')
    .select('id, product_name, stock_item_id, quantity_change')
    .eq('id', logId)
    .single();
  if (fetchErr || !logRow) throw fetchErr || new Error('Log tidak ditemukan.');

  const { error: delErr } = await client.from('logs').delete().eq('id', logId);
  if (delErr) throw delErr;

  const qtyChange = Number(logRow.quantity_change) || 0;
  if (qtyChange !== 0) {
    await updateProductBalance(plantCode, logRow.product_name, -qtyChange);
    if (logRow.stock_item_id && logRow.stock_item_id !== 'SYSTEM-MIGRATION') {
      await updateStockItemBalance(plantCode, logRow.stock_item_id, -qtyChange);
    }
  }
}

export async function updateLogAndAdjust(
  plantCode: PlantCode,
  logId: string,
  newQtyChange: number,
  updates: { note?: string; recipient?: string }
): Promise<void> {
  const client = dbFor(plantCode);
  const { data: logRow, error: fetchErr } = await client
    .from('logs')
    .select('id, product_name, stock_item_id, quantity_change')
    .eq('id', logId)
    .single();
  if (fetchErr || !logRow) throw fetchErr || new Error('Log tidak ditemukan.');

  const diff = (Number(newQtyChange) || 0) - (Number(logRow.quantity_change) || 0);
  const { error: updErr } = await client
    .from('logs')
    .update({
      quantity_change: Number(newQtyChange) || 0,
      note: updates.note ?? null,
      recipient: updates.recipient ?? null,
    })
    .eq('id', logId);
  if (updErr) throw updErr;

  if (diff !== 0) {
    await updateProductBalance(plantCode, logRow.product_name, diff);
    if (logRow.stock_item_id && logRow.stock_item_id !== 'SYSTEM-MIGRATION') {
      await updateStockItemBalance(plantCode, logRow.stock_item_id, diff);
    }
  }
}

// --- SIMPLE INVENTORY (MT / GA / HR) ---
export async function listSimpleItems(plantCode: PlantCode, module: SimpleModule) {
  const rows = await fetchAllPaginated(
    dbFor(plantCode),
    'simple_master_items',
    'id, name, unit, module, initial_stock',
    [{ col: 'name', ascending: true }],
    (q) => q.eq('module', module)
  );
  return rows.map((item) => ({
    id: item.id,
    name: item.name,
    unit: item.unit,
    module: item.module,
    initialStock: Number(item.initial_stock) || 0,
  }));
}

export async function listSimpleTransactions(plantCode: PlantCode, module: SimpleModule) {
  const rows = await fetchAllPaginated(
    dbFor(plantCode),
    'simple_transactions',
    'id, timestamp, type, item_name, quantity, unit, supplier, recipient, officer, note, module',
    [
      { col: 'timestamp', ascending: false },
      { col: 'id', ascending: false },
    ],
    (q) => q.eq('module', module)
  );
  return rows.map((t) => ({
    id: t.id,
    timestamp: Number(t.timestamp) || 0,
    type: t.type,
    itemName: t.item_name,
    quantity: Number(t.quantity) || 0,
    unit: t.unit,
    supplier: t.supplier,
    recipient: t.recipient,
    officer: t.officer,
    note: t.note,
    module: t.module,
  }));
}

export async function addSimpleTransaction(
  plantCode: PlantCode,
  module: SimpleModule,
  tx: any,
  officerUsername: string
) {
  const client = dbFor(plantCode);
  const cleanName = String(tx.itemName || '').trim().toUpperCase();
  const cleanQty = Number(tx.quantity) || 0;
  const cleanUnit = String(tx.unit || 'Pcs').trim();
  const clientTxId = typeof tx.clientTxId === 'string' && tx.clientTxId.trim() ? tx.clientTxId.trim() : null;

  if (!cleanName || cleanQty <= 0) {
    throw new Error('Nama barang dan kuantitas (> 0) wajib diisi.');
  }

  // Idempotency check if clientTxId is provided (prevents duplicates on offline queue retry)
  if (clientTxId) {
    const existingTx = await client
      .from('simple_transactions')
      .select('id, timestamp, type, item_name, quantity, unit, supplier, recipient, officer, note, module')
      .eq('module', module)
      .eq('client_tx_id', clientTxId)
      .maybeSingle();

    if (!existingTx.error && existingTx.data) {
      const t = existingTx.data;
      return {
        id: t.id,
        timestamp: Number(t.timestamp) || 0,
        type: t.type,
        itemName: t.item_name,
        quantity: Number(t.quantity) || 0,
        unit: t.unit,
        supplier: t.supplier,
        recipient: t.recipient,
        officer: t.officer,
        note: t.note,
        module: t.module,
      };
    }
  }

  // Ensure master item exists (non-fatal)
  try {
    const { data: existingMaster } = await client
      .from('simple_master_items')
      .select('id')
      .ilike('name', cleanName)
      .eq('module', module)
      .maybeSingle();
    if (!existingMaster) {
      await client.from('simple_master_items').insert({
        name: cleanName,
        unit: cleanUnit,
        module,
        initial_stock: 0,
      });
    }
  } catch {
    // Non-fatal
  }

  const basePayload: Record<string, any> = {
    timestamp: Number(tx.timestamp) || Date.now(),
    type: tx.type === 'OUT' ? 'OUT' : 'IN',
    item_name: cleanName,
    quantity: cleanQty,
    unit: cleanUnit,
    supplier: tx.supplier || null,
    recipient: tx.recipient || null,
    officer: officerUsername,
    note: tx.note || null,
    module,
  };

  let insertRes = await client
    .from('simple_transactions')
    .insert(clientTxId ? { ...basePayload, client_tx_id: clientTxId } : basePayload)
    .select('id, timestamp, type, item_name, quantity, unit, supplier, recipient, officer, note, module')
    .single();

  // Compatibility fallback if pre-migration schema lacks client_tx_id column
  if (insertRes.error && insertRes.error.code === '42703' && clientTxId) {
    insertRes = await client
      .from('simple_transactions')
      .insert(basePayload)
      .select('id, timestamp, type, item_name, quantity, unit, supplier, recipient, officer, note, module')
      .single();
  }

  if (insertRes.error || !insertRes.data) throw insertRes.error || new Error('Gagal menyimpan transaksi.');
  const t = insertRes.data;
  return {
    id: t.id,
    timestamp: Number(t.timestamp) || 0,
    type: t.type,
    itemName: t.item_name,
    quantity: Number(t.quantity) || 0,
    unit: t.unit,
    supplier: t.supplier,
    recipient: t.recipient,
    officer: t.officer,
    note: t.note,
    module: t.module,
  };
}

// --- OPNAME REQUESTS ---
export async function listOpnameRequests(plantCode: PlantCode) {
  const rows = await fetchAllPaginated(
    dbFor(plantCode),
    'opname_requests',
    'id, product_id, product_name, batch_code, system_qty, physical_qty, variance, note, is_initial_adj, reference_date, submitted_by, submitted_at, status',
    [{ col: 'submitted_at', ascending: false }]
  );
  return rows.map((r) => ({
    id: r.id,
    productId: r.product_id,
    productName: r.product_name,
    batchCode: r.batch_code,
    systemQty: Number(r.system_qty) || 0,
    physicalQty: Number(r.physical_qty) || 0,
    variance: Number(r.variance) || 0,
    note: r.note,
    isInitialStockAdjustment: Boolean(r.is_initial_adj),
    referenceDate: r.reference_date,
    submittedBy: r.submitted_by,
    submittedAt: Number(r.submitted_at) || 0,
    status: r.status,
  }));
}

export async function submitOpnameRequest(plantCode: PlantCode, reqData: any, submittedBy: string): Promise<void> {
  const payload = {
    product_id: reqData.productId,
    product_name: reqData.productName,
    batch_code: reqData.batchCode,
    system_qty: Number(reqData.systemQty) || 0,
    physical_qty: Number(reqData.physicalQty) || 0,
    variance: Number(reqData.variance) || 0,
    note: reqData.note || null,
    is_initial_adj: Boolean(reqData.isInitialStockAdjustment),
    reference_date: reqData.referenceDate || null,
    submitted_by: submittedBy,
    submitted_at: Date.now(),
    status: 'PENDING',
  };
  const { error } = await dbFor(plantCode).from('opname_requests').insert(payload);
  if (error) throw error;
}

export async function updateOpnameStatus(
  plantCode: PlantCode,
  requestId: string,
  status: 'APPROVED' | 'REJECTED'
): Promise<void> {
  const { error } = await dbFor(plantCode)
    .from('opname_requests')
    .update({ status })
    .eq('id', requestId);
  if (error) throw error;
}
