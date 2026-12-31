// src/middleware/errorHandler.ts
import { Request, Response, NextFunction } from 'express';

// Centralized error handling middleware (never leaks raw SQL/internal 5xx errors)
export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  console.error('Error:', err);
  const rawStatus = Number(err?.statusCode || err?.status || 500);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  const message =
    status >= 500
      ? 'حدث خطأ داخلي في الخادم، يرجى المحاولة مرة أخرى.'
      : err?.message || 'طلب غير صالح';
  res.status(status).json({
    success: false,
    status,
    message,
  });
}
