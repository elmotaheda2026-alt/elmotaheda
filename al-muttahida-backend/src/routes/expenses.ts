import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { idempotencyGuard } from '../middleware/idempotency.js';
import { audit } from '../audit.js';
import { uid, formatDate, parseDateInput, isPeriodClosed, nextPrefixedReceiptNumber, sendRouteError } from '../utils.js';
import { createSystemNotification, formatMoney } from '../financialNotifications.js';
import { broadcastDataChange } from '../realtime.js';

const router = Router();
router.use(requireAuth);

const expenseSchema = z.object({
  category: z.string().trim().min(1, 'يرجى تحديد تصنيف المصروف'),
  description: z.string().trim().min(1, 'يرجى إدخال وصف/بيان المصروف'),
  amount: z.number().positive('مبلغ المصروف يجب أن يكون أكبر من الصفر'),
  date: z.string().min(8),
  receipt: z.string().optional().nullable(),
  channel: z.string().trim().min(1).max(64).default('cash'),
  costCenter: z.enum(['financing', 'warehouse']).optional(),
});

function resolveExpenseCostCenter(costCenter?: 'financing' | 'warehouse', category?: string): 'financing' | 'warehouse' {
  if (costCenter === 'warehouse' || costCenter === 'financing') return costCenter;
  const norm = String(category || '').trim().toLowerCase();
  if (norm === 'مصاريف مخزن' || norm === 'مصاريف المخزن' || norm === 'مخزن' || norm === 'warehouse') {
    return 'warehouse';
  }
  return 'financing';
}

// GET /expenses
router.get('/', requireAnyPermission('payments:read', 'reports:read'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const rows = await db.all(
      `;WITH ExpenseChannel AS (
         SELECT p.reference_id,
                p.channel,
                p.receipt_number,
                ROW_NUMBER() OVER (PARTITION BY p.reference_id ORDER BY p.created_at DESC) AS rn
         FROM payments p
         WHERE p.reference_type = 'expense'
           AND (p.status IS NULL OR p.status != 'voided')
       )
       SELECT e.id,
              e.category,
              e.description,
              e.amount,
              e.date,
              e.receipt,
              COALESCE(e.cost_center, 'financing') AS cost_center,
              e.created_by,
              e.created_at,
              COALESCE(ec.channel, 'cash') AS channel,
              ec.receipt_number
       FROM expenses e
       LEFT JOIN ExpenseChannel ec ON ec.reference_id = e.id AND ec.rn = 1
       ORDER BY e.date DESC, e.created_at DESC`,
    );
    const mapped = rows.map((row: any) => ({
      id: row.id,
      category: row.category,
      description: row.description,
      amount: Number(row.amount),
      date: formatDate(row.date),
      receipt: row.receipt,
      receiptNumber: row.receipt_number || undefined,
      channel: row.channel || 'cash',
      costCenter: row.cost_center === 'warehouse' ? 'warehouse' : 'financing',
      createdBy: row.created_by,
      createdAt: formatDate(row.created_at),
    }));
    return res.json(mapped);
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /expenses
router.post('/', requirePermission('payments:write'), idempotencyGuard(), async (req: AuthedRequest, res) => {
  const parsed = expenseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid expense payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  // Parse date input (DD/MM/YYYY) to ISO
  try {
    data.date = parseDateInput(data.date);
  } catch (e) {
    return res.status(400).json({ message: e instanceof Error ? e.message : 'Invalid date format' });
  }
  const id = uid();
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    if (req.user?.role !== 'admin' && await isPeriodClosed(db, data.date)) {
      return res.status(403).json({ message: 'الفترة المالية مغلقة ولا يمكن تسجيل مصروفات فيها إلا بواسطة المدير.' });
    }
    const resolvedCostCenter = resolveExpenseCostCenter(data.costCenter, data.category);
    let receiptNumber = '';
    await db.withTransaction(async (tx) => {
      receiptNumber = await nextPrefixedReceiptNumber(tx, 'EXP-', 1000);
      await tx.run(
        `INSERT INTO expenses (
          id, category, description, amount, date, receipt, cost_center, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        data.category,
        data.description,
        data.amount,
        data.date,
        data.receipt || null,
        resolvedCostCenter,
        req.user?.name || 'system',
        now,
      );

      // Automatically record corresponding cash-out treasury payment with sequential receipt number
      await tx.run(
        `INSERT INTO payments (
          id, type, amount, description, date, receipt_number, status, channel,
          reference_id, reference_type, created_by, created_at, affects_customer_balance
        ) VALUES (?, 'out', ?, ?, ?, ?, 'posted', ?, ?, 'expense', ?, ?, 0)`,
        uid(),
        data.amount,
        `سند صرف: ${data.category} - ${data.description}`,
        data.date,
        receiptNumber,
        data.channel || 'cash',
        id,
        req.user?.name || 'system',
        now,
      );
    });

    await audit('expense.create', 'expense', id, req.user?.name || 'system', { ...data, receiptNumber });
    await createSystemNotification(
      'warning',
      'سند صرف جديد',
      `صادر ${formatMoney(data.amount)} - ${data.category}: ${data.description}`,
    );
    broadcastDataChange('expenses', 'create', id);
    broadcastDataChange('payments', 'create', id);
    return res.status(201).json({ id, receiptNumber });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PUT /expenses/:id
router.put('/:id', requirePermission('payments:write'), async (req: AuthedRequest, res) => {
  const parsed = expenseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid expense payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  // Parse date input (DD/MM/YYYY) to ISO
  try {
    data.date = parseDateInput(data.date);
  } catch (e) {
    return res.status(400).json({ message: e instanceof Error ? e.message : 'Invalid date format' });
  }

  try {
    const db = await dbPromise;
    const existing = await db.get<{ id: string; date: string }>('SELECT id, date FROM expenses WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Expense not found' });
    }
    if (req.user?.role !== 'admin' && (await isPeriodClosed(db, existing.date) || await isPeriodClosed(db, data.date))) {
      return res.status(403).json({ message: 'الفترة المالية مغلقة ولا يمكن تعديل مصروفاتها إلا بواسطة المدير.' });
    }

    const resolvedCostCenter = resolveExpenseCostCenter(data.costCenter, data.category);
    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE expenses
         SET category = ?, description = ?, amount = ?, date = ?, receipt = ?, cost_center = ?
         WHERE id = ?`,
        data.category,
        data.description,
        data.amount,
        data.date,
        data.receipt || null,
        resolvedCostCenter,
        req.params.id,
      );

      await tx.run(
        `UPDATE payments
         SET amount = ?, date = ?, description = ?, channel = ?
         WHERE reference_type = 'expense' AND reference_id = ? AND (status IS NULL OR status != 'voided')`,
        data.amount,
        data.date,
        `سند صرف: ${data.category} - ${data.description}`,
        data.channel || 'cash',
        req.params.id,
      );
    });

    await audit('expense.update', 'expense', req.params.id, req.user?.name || 'system', data);
    broadcastDataChange('expenses', 'update', req.params.id);
    broadcastDataChange('payments', 'update', req.params.id);
    return res.json({ message: 'Expense updated successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// DELETE /expenses/:id
router.delete('/:id', requirePermission('payments:write'), requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const existing = await db.get<{ id: string; date: string }>('SELECT id, date FROM expenses WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Expense not found' });
    }
    if (req.user?.role !== 'admin' && await isPeriodClosed(db, existing.date)) {
      return res.status(403).json({ message: 'الفترة المالية مغلقة ولا يمكن حذف مصروفاتها إلا بواسطة المدير.' });
    }
    await db.withTransaction(async (tx) => {
      await tx.run('DELETE FROM expenses WHERE id = ?', req.params.id);
      await tx.run("DELETE FROM payments WHERE reference_type = 'expense' AND reference_id = ?", req.params.id);
    });
    await audit('expense.delete', 'expense', req.params.id, req.user?.name || 'system', { id: req.params.id });
    broadcastDataChange('expenses', 'delete', req.params.id);
    broadcastDataChange('payments', 'delete', req.params.id);
    return res.json({ message: 'Expense deleted successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;

