import express, { type Request, type Response, type NextFunction } from 'express';
import {
  canAdminWarehouse,
  canReadSimpleModule,
  canReadWarehouse,
  canSuperAdmin,
  canWriteSimpleModule,
  canWriteWarehouse,
  isValidPlantCode,
  isValidRole,
  isValidSimpleModule,
  PLANTS,
  type PlantCode,
  type SimpleModule,
} from './config.ts';
import {
  clearSessionCookie,
  extractSessionToken,
  setSessionCookie,
  signSessionToken,
  verifyCsrfForCookieRequest,
  verifySessionToken,
  type SessionPayload,
} from './security.ts';
import {
  authenticateUser,
  AuthError,
  createManagedUser,
  getFreshAuthUser,
  listUsersWithPlantAccess,
  requirePlantAccess,
  resetManagedUserPassword,
  updateUserPlantAccess,
  updateUserRole,
  verifyPasswordForUser,
  writeAuditLog,
  type AuthUserRecord,
} from './authService.ts';
import { isPlantConfigured, PlantConfigError } from './supabaseClients.ts';
import * as ops from './plantOperations.ts';
import {
  getPlantOnlineUsers,
  removePlantPresence,
  subscribeToPlantEvents,
  updatePlantPresence,
} from './realtimeHub.ts';

declare global {
  namespace Express {
    interface Request {
      session?: SessionPayload;
      authUser?: AuthUserRecord;
      plantCode?: PlantCode;
    }
  }
}

function getClientIp(req: Request): string | null {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || null;
}

function sendError(res: Response, err: unknown) {
  if (err instanceof AuthError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  if (err instanceof PlantConfigError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code, plantCode: err.plantCode });
  }
  const message = (err as any)?.message || 'Terjadi kesalahan server.';
  return res.status(500).json({ error: message, code: 'INTERNAL_ERROR' });
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const { token, source } = extractSessionToken(req);
  const payload = verifySessionToken(token);
  if (!payload) {
    return res.status(401).json({ error: 'Sesi login tidak valid atau telah berakhir.', code: 'UNAUTHORIZED' });
  }
  if (source === 'cookie' && !verifyCsrfForCookieRequest(req)) {
    return res.status(403).json({ error: 'Permintaan lintas-situs ditolak (CSRF).', code: 'CSRF_REJECTED' });
  }
  req.session = payload;
  next();
}

async function requirePlant(req: Request, res: Response, next: NextFunction) {
  try {
    const rawCode = String(req.params.plantCode || '').toUpperCase();
    if (!isValidPlantCode(rawCode)) {
      return res.status(400).json({ error: 'Kode plant tidak valid.', code: 'INVALID_PLANT' });
    }
    const freshUser = await requirePlantAccess(req.session!.userId, rawCode);
    req.authUser = freshUser;
    req.plantCode = rawCode;
    next();
  } catch (err) {
    sendError(res, err);
  }
}

async function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const freshUser = await getFreshAuthUser(req.session!.userId);
    if (!canSuperAdmin(freshUser.role)) {
      return res.status(403).json({ error: 'Hanya SuperAdmin yang berwenang mengelola pengguna dan akses plant.', code: 'FORBIDDEN' });
    }
    req.authUser = freshUser;
    next();
  } catch (err) {
    sendError(res, err);
  }
}

export function createApiRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '5mb' }));

  // Non-sensitive status check for login/setup UX
  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      plants: {
        PWK: { code: 'PWK', name: PLANTS.PWK.name, configured: isPlantConfigured('PWK') },
        BDG: { code: 'BDG', name: PLANTS.BDG.name, configured: isPlantConfigured('BDG') },
      },
    });
  });

  // --- AUTH ROUTES ---
  router.post('/auth/login', async (req, res) => {
    try {
      const { username, password } = req.body || {};
      const user = await authenticateUser(String(username || ''), String(password || ''), getClientIp(req));
      const { token } = signSessionToken({ userId: user.id, username: user.username, role: user.role });
      setSessionCookie(res, token);
      res.json({
        success: true,
        token,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          allowedPlants: user.allowedPlants,
        },
        plants: user.allowedPlants.map((code) => ({
          ...PLANTS[code],
          configured: isPlantConfigured(code),
        })),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/auth/me', requireAuth, async (req, res) => {
    try {
      const user = await getFreshAuthUser(req.session!.userId);
      if (user.allowedPlants.length === 0) {
        clearSessionCookie(res);
        return res.status(403).json({
          error: 'Anda belum memiliki akses plant. Silakan hubungi Administrator.',
          code: 'NO_PLANT_ACCESS',
        });
      }
      res.json({
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          allowedPlants: user.allowedPlants,
        },
        plants: user.allowedPlants.map((code) => ({
          ...PLANTS[code],
          configured: isPlantConfigured(code),
        })),
      });
    } catch (err) {
      if (err instanceof AuthError && err.statusCode === 401) {
        clearSessionCookie(res);
      }
      sendError(res, err);
    }
  });

  router.post('/auth/logout', (req, res) => {
    const { token } = extractSessionToken(req);
    const payload = verifySessionToken(token);
    if (payload) {
      removePlantPresence('PWK', payload.userId);
      removePlantPresence('BDG', payload.userId);
      writeAuditLog({
        userId: payload.userId,
        username: payload.username,
        action: 'LOGOUT',
        ipAddress: getClientIp(req),
      }).catch(() => {});
    }
    clearSessionCookie(res);
    res.json({ success: true });
  });

  router.post('/auth/verify-password', requireAuth, async (req, res) => {
    try {
      const { password } = req.body || {};
      const valid = await verifyPasswordForUser(req.session!.userId, req.session!.username, String(password || ''));
      res.json({ valid });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/auth/switch-plant', requireAuth, async (req, res) => {
    try {
      const { fromPlant, toPlant } = req.body || {};
      const target = String(toPlant || '').toUpperCase();
      if (!isValidPlantCode(target)) {
        return res.status(400).json({ error: 'Kode plant tujuan tidak valid.', code: 'INVALID_PLANT' });
      }
      const user = await requirePlantAccess(req.session!.userId, target);
      if (fromPlant === 'PWK' || fromPlant === 'BDG') {
        removePlantPresence(fromPlant, user.id);
      }
      await writeAuditLog({
        userId: user.id,
        username: user.username,
        action: 'SWITCH_PLANT',
        plantCode: target,
        metadata: { fromPlant: fromPlant || null, toPlant: target },
        ipAddress: getClientIp(req),
      });
      res.json({
        success: true,
        activePlant: target,
        allowedPlants: user.allowedPlants,
        configured: isPlantConfigured(target),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  // --- SUPERADMIN USER & PLANT ACCESS MANAGEMENT ---
  router.get('/admin/users', requireAuth, requireSuperAdmin, async (_req, res) => {
    try {
      const users = await listUsersWithPlantAccess();
      res.json({ users });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/admin/users', requireAuth, requireSuperAdmin, async (req, res) => {
    try {
      const { username, password, role, plants } = req.body || {};
      const created = await createManagedUser({
        actor: req.authUser!,
        username: String(username || ''),
        password: String(password || ''),
        role,
        plants: Array.isArray(plants) ? plants : [],
        ipAddress: getClientIp(req),
      });
      res.status(201).json({ user: created });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/admin/users/:userId/plants', requireAuth, requireSuperAdmin, async (req, res) => {
    try {
      const { plants } = req.body || {};
      if (!Array.isArray(plants)) {
        return res.status(400).json({ error: 'Format plants harus berupa array.', code: 'INVALID_INPUT' });
      }
      const allowedPlants = await updateUserPlantAccess({
        actor: req.authUser!,
        targetUserId: String(req.params.userId),
        plants,
        ipAddress: getClientIp(req),
      });
      res.json({ success: true, allowedPlants });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/admin/users/:userId/role', requireAuth, requireSuperAdmin, async (req, res) => {
    try {
      const { role } = req.body || {};
      if (!isValidRole(role)) {
        return res.status(400).json({ error: 'Role tidak valid.', code: 'INVALID_ROLE' });
      }
      await updateUserRole({
        actor: req.authUser!,
        targetUserId: String(req.params.userId),
        role,
        ipAddress: getClientIp(req),
      });
      res.json({ success: true, role });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/admin/users/:userId/password', requireAuth, requireSuperAdmin, async (req, res) => {
    try {
      const { newPassword } = req.body || {};
      await resetManagedUserPassword({
        actor: req.authUser!,
        targetUserId: String(req.params.userId),
        newPassword: String(newPassword || ''),
        ipAddress: getClientIp(req),
      });
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  // --- PLANT-SCOPED OPERATIONAL ROUTES ---
  const plantRouter = express.Router({ mergeParams: true });
  plantRouter.use(requireAuth, requirePlant);

  // Realtime SSE stream (strictly for the validated plant)
  plantRouter.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ plantCode: req.plantCode })}\n\n`);

    const cleanup = subscribeToPlantEvents(req.plantCode!, req.authUser!.id, res);
    req.on('close', () => {
      cleanup();
    });
  });

  // Presence endpoints scoped per plant
  plantRouter.post('/presence', (req, res) => {
    const users = updatePlantPresence(req.plantCode!, {
      userId: req.authUser!.id,
      username: req.authUser!.username,
      role: req.authUser!.role,
    });
    res.json({ users });
  });

  plantRouter.delete('/presence', (req, res) => {
    removePlantPresence(req.plantCode!, req.authUser!.id);
    res.json({ success: true });
  });

  // PRODUCTS
  plantRouter.get('/products', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin membaca produk.', code: 'FORBIDDEN' });
      }
      const data = await ops.listProducts(req.plantCode!);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.get('/products/count', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin.', code: 'FORBIDDEN' });
      }
      const count = await ops.getProductsCount(req.plantCode!);
      res.json({ count });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/products', async (req, res) => {
    try {
      if (!canAdminWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin mengelola master produk.', code: 'FORBIDDEN' });
      }
      await ops.upsertProduct(req.plantCode!, req.body);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.delete('/products/:id', async (req, res) => {
    try {
      if (!canSuperAdmin(req.authUser!.role)) {
        return res.status(403).json({ error: 'Hanya SuperAdmin yang dapat menghapus produk.', code: 'FORBIDDEN' });
      }
      await ops.deleteProduct(req.plantCode!, req.params.id);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/products/balance', async (req, res) => {
    try {
      if (!canWriteWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Anda tidak dapat mengubah saldo stok.', code: 'FORBIDDEN' });
      }
      const { productName, qtyChange } = req.body || {};
      const result = await ops.updateProductBalance(req.plantCode!, String(productName || ''), Number(qtyChange) || 0);
      res.json({ success: true, result });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/products/:id/recalculate', async (req, res) => {
    try {
      if (!canAdminWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin kalkulasi ulang stok.', code: 'FORBIDDEN' });
      }
      const result = await ops.recalculateProductStock(req.plantCode!, req.params.id);
      res.json({ success: true, result });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.put('/products/:id/initial-stock', async (req, res) => {
    try {
      if (!canAdminWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin mengubah stok awal.', code: 'FORBIDDEN' });
      }
      const result = await ops.updateInitialStock(req.plantCode!, req.params.id, Number(req.body?.initialStock) || 0);
      res.json({ success: true, result });
    } catch (err) {
      sendError(res, err);
    }
  });

  // STOCK ITEMS
  plantRouter.get('/stock', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin membaca stok.', code: 'FORBIDDEN' });
      }
      const data = await ops.listStockItems(req.plantCode!);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.get('/stock/count', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin.', code: 'FORBIDDEN' });
      }
      const count = await ops.getStockCount(req.plantCode!);
      res.json({ count });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/stock/batch', async (req, res) => {
    try {
      if (!canWriteWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Anda tidak dapat menambah batch stok.', code: 'FORBIDDEN' });
      }
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      await ops.addStockItems(req.plantCode!, items);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.put('/stock/item', async (req, res) => {
    try {
      if (!canWriteWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Anda tidak dapat mengubah batch stok.', code: 'FORBIDDEN' });
      }
      await ops.updateStockItem(req.plantCode!, req.body);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/stock/extend-expiry', async (req, res) => {
    try {
      if (!canAdminWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Hanya Admin/SuperAdmin yang dapat memperpanjang tanggal kedaluwarsa.', code: 'FORBIDDEN' });
      }
      const { uniqueId, newExpiryDate } = req.body || {};
      if (!uniqueId || !newExpiryDate) {
        return res.status(400).json({ error: 'uniqueId dan newExpiryDate wajib diisi.', code: 'INVALID_INPUT' });
      }
      await ops.extendExpiryDate(req.plantCode!, String(uniqueId), String(newExpiryDate));
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  // LOGS
  plantRouter.get('/logs', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin membaca log.', code: 'FORBIDDEN' });
      }
      const sinceRaw = req.query.since ? Number(req.query.since) : undefined;
      const since = sinceRaw && !Number.isNaN(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
      const data = await ops.listLogs(req.plantCode!, since);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.get('/logs/count', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin.', code: 'FORBIDDEN' });
      }
      const count = await ops.getLogsCount(req.plantCode!);
      res.json({ count });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.get('/logs/sum', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin.', code: 'FORBIDDEN' });
      }
      const productName = String(req.query.productName || '');
      const startTs = Number(req.query.startTs) || 0;
      const sum = await ops.getProductLogMutationSum(req.plantCode!, productName, startTs);
      res.json({ sum });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/logs/batch', async (req, res) => {
    try {
      if (!canWriteWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Anda tidak dapat mencatat log transaksi.', code: 'FORBIDDEN' });
      }
      const logs = Array.isArray(req.body?.logs) ? req.body.logs : [];
      await ops.addLogEntries(req.plantCode!, logs, req.authUser!.username);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.put('/logs/:id', async (req, res) => {
    try {
      if (!canSuperAdmin(req.authUser!.role)) {
        return res.status(403).json({ error: 'Hanya SuperAdmin yang dapat mengedit log transaksi.', code: 'FORBIDDEN' });
      }
      const { newQtyChange, note, recipient } = req.body || {};
      await ops.updateLogAndAdjust(req.plantCode!, req.params.id, Number(newQtyChange) || 0, { note, recipient });
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.delete('/logs/:id', async (req, res) => {
    try {
      if (!canSuperAdmin(req.authUser!.role)) {
        return res.status(403).json({ error: 'Hanya SuperAdmin yang dapat menghapus log transaksi.', code: 'FORBIDDEN' });
      }
      await ops.deleteLogAndReverse(req.plantCode!, req.params.id);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  // SIMPLE INVENTORY (MT / GA / HR)
  plantRouter.get('/simple/:module/items', async (req, res) => {
    try {
      const mod = String(req.params.module || '').toUpperCase();
      if (!isValidSimpleModule(mod)) {
        return res.status(400).json({ error: 'Modul tidak valid.', code: 'INVALID_MODULE' });
      }
      if (!canReadSimpleModule(req.authUser!.role, mod as SimpleModule, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin mengakses modul ini.', code: 'FORBIDDEN' });
      }
      const data = await ops.listSimpleItems(req.plantCode!, mod as SimpleModule);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.get('/simple/:module/transactions', async (req, res) => {
    try {
      const mod = String(req.params.module || '').toUpperCase();
      if (!isValidSimpleModule(mod)) {
        return res.status(400).json({ error: 'Modul tidak valid.', code: 'INVALID_MODULE' });
      }
      if (!canReadSimpleModule(req.authUser!.role, mod as SimpleModule, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin mengakses modul ini.', code: 'FORBIDDEN' });
      }
      const data = await ops.listSimpleTransactions(req.plantCode!, mod as SimpleModule);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/simple/:module/transactions', async (req, res) => {
    try {
      const mod = String(req.params.module || '').toUpperCase();
      if (!isValidSimpleModule(mod)) {
        return res.status(400).json({ error: 'Modul tidak valid.', code: 'INVALID_MODULE' });
      }
      if (!canWriteSimpleModule(req.authUser!.role, mod as SimpleModule, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Viewer atau role ini tidak dapat mencatat transaksi.', code: 'FORBIDDEN' });
      }
      const saved = await ops.addSimpleTransaction(req.plantCode!, mod as SimpleModule, req.body || {}, req.authUser!.username);
      res.status(201).json({ data: saved });
    } catch (err) {
      sendError(res, err);
    }
  });

  // OPNAME REQUESTS
  plantRouter.get('/opname', async (req, res) => {
    try {
      if (!canReadWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Tidak memiliki izin.', code: 'FORBIDDEN' });
      }
      const data = await ops.listOpnameRequests(req.plantCode!);
      res.json({ data });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.post('/opname', async (req, res) => {
    try {
      if (!canWriteWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Akun Anda tidak dapat mengajukan stock opname.', code: 'FORBIDDEN' });
      }
      await ops.submitOpnameRequest(req.plantCode!, req.body || {}, req.authUser!.username);
      res.status(201).json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  plantRouter.put('/opname/:id/status', async (req, res) => {
    try {
      if (!canAdminWarehouse(req.authUser!.role, req.authUser!.username)) {
        return res.status(403).json({ error: 'Hanya Admin/SuperAdmin yang dapat menyetujui/menolak opname.', code: 'FORBIDDEN' });
      }
      const status = req.body?.status;
      if (status !== 'APPROVED' && status !== 'REJECTED') {
        return res.status(400).json({ error: 'Status opname tidak valid.', code: 'INVALID_INPUT' });
      }
      await ops.updateOpnameStatus(req.plantCode!, req.params.id, status);
      res.json({ success: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.use('/plants/:plantCode', plantRouter);

  router.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = Number(err?.status || err?.statusCode) || 500;
    const message = err?.message || 'Terjadi kesalahan internal server.';
    res.status(status).json({ error: message, code: err?.code || 'INTERNAL_ERROR' });
  });

  return router;
}
