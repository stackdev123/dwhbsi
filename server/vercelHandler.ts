import express, { type Request, type Response, type NextFunction } from 'express';
import { createApiRouter } from './router.ts';

const app = express();
app.set('trust proxy', 1);

const apiRouter = createApiRouter();
app.use('/api', apiRouter);
// Fallback in case a serverless proxy strips the leading /api prefix
app.use('/', apiRouter);

// Always return JSON errors instead of Express's default HTML 500 page
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  const status = Number(err?.status || err?.statusCode) || 500;
  const message = err?.message || 'Terjadi kesalahan internal server.';
  res.status(status).json({
    error: message,
    code: err?.code || 'INTERNAL_ERROR',
  });
});

export default app;
