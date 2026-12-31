import type { NextFunction, Response } from 'express';
import { dbPromise } from '../db.js';
import type { AuthedRequest } from './auth.js';

/**
 * Enforces idempotency for financial POST mutations when the client supplies
 * an `Idempotency-Key` HTTP header.
 *
 * - First request inserts a lock row in `idempotency_keys` (PK conflict = duplicate).
 * - Concurrent duplicate while first request is still running receives HTTP 409.
 * - Subsequent duplicate after a 2xx response replays the exact stored status & JSON body.
 * - If the request fails with 4xx/5xx or aborts before completing, the key row is deleted
 *   so the caller can safely retry after fixing the issue.
 */
export function idempotencyGuard() {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const rawKey = req.get('idempotency-key') || req.get('x-idempotency-key');
    const key = typeof rawKey === 'string' ? rawKey.trim().slice(0, 128) : '';
    if (!key) {
      return next();
    }

    const method = req.method.toUpperCase();
    const rawPath = (req.originalUrl || req.path || '').split('?')[0].replace(/^\/api/, '').slice(0, 255);
    const userId = String(req.user?.userId || 'anonymous').slice(0, 64);

    try {
      const db = await dbPromise;
      try {
        await db.run(
          `INSERT INTO idempotency_keys (idempotency_key, method, path, user_id, status_code, response_body)
           VALUES (?, ?, ?, ?, NULL, NULL)`,
          key,
          method,
          rawPath,
          userId,
        );
      } catch (insertErr: any) {
        const msg = String(insertErr?.message || '');
        const errNum = Number(insertErr?.number || insertErr?.originalError?.info?.number || 0);
        const isDuplicate =
          errNum === 2627 ||
          errNum === 2601 ||
          msg.includes('PRIMARY KEY') ||
          msg.includes('UNIQUE') ||
          msg.includes('duplicate key');

        if (!isDuplicate) {
          throw insertErr;
        }

        const existing = await db.get<{ status_code: number | null; response_body: string | null }>(
          `SELECT status_code, response_body
           FROM idempotency_keys
           WHERE idempotency_key = ? AND method = ? AND path = ? AND user_id = ?`,
          key,
          method,
          rawPath,
          userId,
        );

        if (!existing || existing.status_code === null) {
          return res.status(409).json({
            message: 'هذا الطلب قيد التنفيذ بالفعل، يرجى الانتظار وعدم تكرار الضغط.',
            code: 'IDEMPOTENCY_IN_PROGRESS',
          });
        }

        res.setHeader('Idempotency-Replayed', 'true');
        let parsedBody: any = null;
        try {
          parsedBody = existing.response_body ? JSON.parse(existing.response_body) : {};
        } catch {
          parsedBody = { message: existing.response_body || 'OK' };
        }
        return res.status(existing.status_code).json(parsedBody);
      }

      let finalized = false;
      const cleanupKey = () => {
        if (finalized) return;
        finalized = true;
        void db
          .run(
            `DELETE FROM idempotency_keys
             WHERE idempotency_key = ? AND method = ? AND path = ? AND user_id = ?`,
            key,
            method,
            rawPath,
            userId,
          )
          .catch(() => {});
      };

      const origJson = res.json.bind(res);
      res.json = ((body: any) => {
        const statusCode = res.statusCode || 200;
        if (!finalized) {
          finalized = true;
          if (statusCode >= 200 && statusCode < 300) {
            const serialized = (() => {
              try {
                return JSON.stringify(body ?? {});
              } catch {
                return '{}';
              }
            })();
            void db
              .run(
                `UPDATE idempotency_keys
                 SET status_code = ?, response_body = ?
                 WHERE idempotency_key = ? AND method = ? AND path = ? AND user_id = ?`,
                statusCode,
                serialized,
                key,
                method,
                rawPath,
                userId,
              )
              .catch(() => {});
          } else {
            void db
              .run(
                `DELETE FROM idempotency_keys
                 WHERE idempotency_key = ? AND method = ? AND path = ? AND user_id = ?`,
                key,
                method,
                rawPath,
                userId,
              )
              .catch(() => {});
          }
        }
        return origJson(body);
      }) as any;

      res.on('close', () => {
        if (!finalized) {
          cleanupKey();
        }
      });

      return next();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[Idempotency] Middleware error:', err);
      return next();
    }
  };
}
