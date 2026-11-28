import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';
import { uid, formatDate } from '../utils.js';
import { broadcastDataChange } from '../realtime.js';

const router = Router();
router.use(requireAuth);

const salesRepSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(1),
  email: z.string().email().optional().nullable().or(z.literal('')),
  address: z.string().default(''),
  area: z.string().default(''),
  target: z.number().nonnegative().default(0),
  achieved: z.number().nonnegative().default(0),
  commission: z.number().min(0).max(100).default(0),
  isActive: z.boolean().default(true),
});

// GET /sales-reps
router.get('/', requireAnyPermission('sales:read', 'reports:read'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const rows = await db.all(
      `SELECT r.*,
              COALESCE((SELECT SUM(CASE WHEN s.status = 'settled_early' THEN s.paid ELSE s.total END)
                        FROM sales s
                        WHERE s.sales_rep_id = r.id AND s.status != 'cancelled'), 0) AS live_achieved
       FROM sales_reps r
       ORDER BY r.created_at DESC`,
    );
    const mapped = rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      email: row.email,
      address: row.address,
      area: row.area,
      target: Number(row.target),
      achieved: Math.max(Number(row.achieved || 0), Number(row.live_achieved || 0)),
      commission: Number(row.commission),
      isActive: row.is_active === 1 || row.is_active === true,
      createdAt: formatDate(row.created_at),
    }));
    return res.json(mapped);
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// POST /sales-reps
router.post('/', requirePermission('users:manage'), async (req: AuthedRequest, res) => {
  const parsed = salesRepSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid sales rep payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const id = uid();
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    await db.run(
      `INSERT INTO sales_reps (
        id, name, phone, email, address, area, target, achieved, commission, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      data.name,
      data.phone,
      data.email || null,
      data.address,
      data.area,
      data.target,
      data.achieved,
      data.commission,
      data.isActive ? 1 : 0,
      now,
    );

    await audit('sales_rep.create', 'sales_rep', id, req.user?.name || 'system', data);
    return res.status(201).json({ id });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// PUT /sales-reps/:id
router.put('/:id', requirePermission('users:manage'), async (req: AuthedRequest, res) => {
  const parsed = salesRepSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid sales rep payload', errors: parsed.error.format() });
  }

  const data = parsed.data;

  try {
    const db = await dbPromise;
    const existing = await db.get<{ id: string; achieved: number }>('SELECT id, achieved FROM sales_reps WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Sales representative not found' });
    }

    const hasExplicitAchieved = req.body && Object.prototype.hasOwnProperty.call(req.body, 'achieved') && req.body.achieved !== undefined;
    const nextAchieved = hasExplicitAchieved ? data.achieved : Number(existing.achieved || 0);

    await db.run(
      `UPDATE sales_reps
       SET name = ?, phone = ?, email = ?, address = ?, area = ?, target = ?, achieved = ?, commission = ?, is_active = ?
       WHERE id = ?`,
      data.name,
      data.phone,
      data.email || null,
      data.address,
      data.area,
      data.target,
      nextAchieved,
      data.commission,
      data.isActive ? 1 : 0,
      req.params.id,
    );

    await audit('sales_rep.update', 'sales_rep', req.params.id, req.user?.name || 'system', data);
    return res.json({ message: 'Sales representative updated successfully' });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// POST /sales-reps/:id/transfer-clients — Reassign a rep's contracts/clients to another rep
router.post('/:id/transfer-clients', requirePermission('users:manage'), async (req: AuthedRequest, res) => {
  const transferSchema = z.object({
    targetRepId: z.string().min(1),
    scope: z.enum(['open_only', 'all']).default('open_only'),
    deactivateSource: z.boolean().default(false),
  });
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات نقل العملاء غير صالحة', errors: parsed.error.format() });
  }

  const { targetRepId, scope, deactivateSource } = parsed.data;
  const sourceRepId = req.params.id;
  if (sourceRepId === targetRepId) {
    return res.status(400).json({ message: 'لا يمكن نقل العملاء إلى نفس المندوب.' });
  }

  try {
    const db = await dbPromise;
    const [sourceRep, targetRep] = await Promise.all([
      db.get<{ id: string; name: string }>('SELECT id, name FROM sales_reps WHERE id = ?', sourceRepId),
      db.get<{ id: string; name: string; is_active: number | boolean }>('SELECT id, name, is_active FROM sales_reps WHERE id = ?', targetRepId),
    ]);
    if (!sourceRep) {
      return res.status(404).json({ message: 'المندوب المصدر غير موجود.' });
    }
    if (!targetRep) {
      return res.status(404).json({ message: 'المندوب البديل غير موجود.' });
    }
    if (!(targetRep.is_active === 1 || targetRep.is_active === true)) {
      return res.status(400).json({ message: 'لا يمكن نقل العملاء إلى مندوب موقوف؛ يرجى تفعيله أولاً.' });
    }

    const whereScope =
      scope === 'open_only'
        ? "sales_rep_id = ? AND status NOT IN ('cancelled', 'completed', 'settled_early') AND remaining > 0.01"
        : "sales_rep_id = ? AND status <> 'cancelled'";

    let transferredCount = 0;
    await db.withTransaction(async (txDb) => {
      const countRow = (await txDb.get(
        `SELECT COUNT(1) AS cnt FROM sales WHERE ${whereScope}`,
        sourceRepId,
      )) as { cnt: number } | undefined;
      transferredCount = Number(countRow?.cnt || 0);

      if (transferredCount > 0) {
        await txDb.run(
          `UPDATE sales
           SET sales_rep_id = ?, sales_rep_name = ?
           WHERE ${whereScope}`,
          targetRep.id,
          targetRep.name,
          sourceRepId,
        );
      }

      if (deactivateSource) {
        await txDb.run('UPDATE sales_reps SET is_active = 0 WHERE id = ?', sourceRepId);
      }
    });

    await audit('sales_rep.transfer_clients', 'sales_rep', sourceRepId, req.user?.name || 'system', {
      sourceRepId,
      sourceRepName: sourceRep.name,
      targetRepId: targetRep.id,
      targetRepName: targetRep.name,
      scope,
      transferredCount,
      deactivateSource,
    });
    broadcastDataChange('sales', 'update');
    broadcastDataChange('sales-reps', 'update');

    return res.json({
      message:
        transferredCount > 0
          ? `تم نقل ${transferredCount} عقد/فاتورة من «${sourceRep.name}» إلى «${targetRep.name}» بنجاح.${deactivateSource ? ' وتم تعطيل المندوب القديم.' : ''}`
          : `لا توجد عقود مطابقة للنقل من «${sourceRep.name}».${deactivateSource ? ' تم تعطيل المندوب القديم.' : ''}`,
      transferredCount,
      sourceRepName: sourceRep.name,
      targetRepName: targetRep.name,
      deactivatedSource: deactivateSource,
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// DELETE /sales-reps/:id
router.delete('/:id', requirePermission('users:manage'), requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const existing = await db.get('SELECT id FROM sales_reps WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Sales representative not found' });
    }

    const linkedSales = await db.get<{ count: number }>(
      "SELECT COUNT(1) AS count FROM sales WHERE sales_rep_id = ? AND status <> 'cancelled'",
      req.params.id,
    );
    if (linkedSales && Number(linkedSales.count || 0) > 0) {
      return res.status(400).json({
        message: `لا يمكن حذف المندوب لوجود ${linkedSales.count} فاتورة سارية مرتبطة به. يمكنك تعطيله مؤقتاً بدلاً من حذفه.`,
      });
    }

    await db.run('DELETE FROM sales_reps WHERE id = ?', req.params.id);
    await audit('sales_rep.delete', 'sales_rep', req.params.id, req.user?.name || 'system', { id: req.params.id });
    return res.json({ message: 'Sales representative deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

export default router;
