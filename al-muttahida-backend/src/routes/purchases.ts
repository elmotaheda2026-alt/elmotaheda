import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { idempotencyGuard } from '../middleware/idempotency.js';
import { audit } from '../audit.js';
import { uid, formatDate, parseDateInput, isPeriodClosed } from '../utils.js';

const router = Router();
router.use(requireAuth);

const purchaseItemSchema = z.object({
  productId: z.string().min(1),
  productName: z.string().min(1),
  barcode: z.string().optional().nullable(),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
  discount: z.number().nonnegative().default(0),
  tax: z.number().nonnegative().default(0),
  total: z.number().nonnegative(),
});

const purchaseSchema = z.object({
  invoiceNumber: z.string().trim().optional().nullable(),
  supplierId: z.string().min(1),
  supplierName: z.string().min(1),
  items: z.array(purchaseItemSchema).min(1),
  subtotal: z.number().nonnegative(),
  discount: z.number().nonnegative().default(0),
  tax: z.number().nonnegative().default(0),
  total: z.number().positive(),
  paid: z.number().nonnegative().default(0),
  date: z.string().min(8),
  notes: z.string().optional().nullable(),
});

type PurchaseInput = z.infer<typeof purchaseSchema>;

const roundMoney = (value: number) => Number(Number(value || 0).toFixed(2));

function validatePurchaseTotals(data: PurchaseInput): string | null {
  const subtotal = roundMoney(data.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
  const itemsDiscount = roundMoney(data.items.reduce((sum, item) => sum + item.quantity * item.discount, 0));
  const discount = roundMoney(data.discount || itemsDiscount);
  const tax = roundMoney(data.items.reduce((sum, item) => sum + item.quantity * item.tax, 0));
  const total = roundMoney(subtotal - discount + tax);
  const itemsMismatch = data.items.some(
    (item) => roundMoney(item.total) !== roundMoney(item.quantity * item.unitPrice - item.quantity * item.discount + item.quantity * item.tax),
  );

  if (itemsMismatch) return 'Purchase item totals do not match quantity, unit price, discount, and tax.';
  if (roundMoney(data.subtotal) !== subtotal) return 'Purchase subtotal does not match item subtotal.';
  if (roundMoney(data.tax) !== tax) return 'Purchase tax does not match item taxes.';
  if (roundMoney(data.total) !== total) return 'Purchase total does not match subtotal - discount + tax.';
  if (roundMoney(data.paid) > total) return 'Paid amount cannot exceed purchase total.';
  return null;
}

// GET /purchases
router.get('/', requirePermission('purchases:manage'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const rows = await db.all('SELECT * FROM purchases ORDER BY created_at DESC');
    const mapped = rows.map((row: any) => ({
      id: row.id,
      invoiceNumber: row.invoice_number,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      subtotal: Number(row.subtotal),
      discount: Number(row.discount),
      tax: Number(row.tax),
      total: Number(row.total),
      paid: Number(row.paid),
      remaining: Number(row.remaining),
      status: row.status,
      date: formatDate(row.date),
      notes: row.notes,
      createdBy: row.created_by,
      createdAt: formatDate(row.created_at),
    }));
    return res.json(mapped);
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// GET /purchases/:id
router.get('/:id', requirePermission('purchases:manage'), async (req, res) => {
  try {
    const db = await dbPromise;
    const purchase = await db.get<any>('SELECT * FROM purchases WHERE id = ?', req.params.id);
    if (!purchase) {
      return res.status(404).json({ message: 'Purchase invoice not found' });
    }

    const items = await db.all('SELECT * FROM purchase_items WHERE purchase_id = ?', req.params.id);
    const mappedItems = items.map((item: any) => ({
      productId: item.product_id,
      productName: item.product_name,
      barcode: item.barcode || '',
      quantity: Number(item.quantity),
      unitPrice: Number(item.unit_price),
      discount: Number(item.discount),
      tax: Number(item.tax),
      total: Number(item.total),
    }));

    return res.json({
      id: purchase.id,
      invoiceNumber: purchase.invoice_number,
      supplierId: purchase.supplier_id,
      supplierName: purchase.supplier_name,
      subtotal: Number(purchase.subtotal),
      discount: Number(purchase.discount),
      tax: Number(purchase.tax),
      total: Number(purchase.total),
      paid: Number(purchase.paid),
      remaining: Number(purchase.remaining),
      status: purchase.status,
      date: formatDate(purchase.date),
      notes: purchase.notes,
      createdBy: purchase.created_by,
      createdAt: formatDate(purchase.created_at),
      items: mappedItems,
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// POST /purchases
router.post('/', requirePermission('purchases:manage'), idempotencyGuard(), async (req: AuthedRequest, res) => {
  const parsed = purchaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid purchase payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const totalsError = validatePurchaseTotals(data);
  if (totalsError) {
    return res.status(400).json({ message: totalsError });
  }
  // Parse date input (DD/MM/YYYY) to ISO
  try {
    data.date = parseDateInput(data.date);
  } catch (e) {
    return res.status(400).json({ message: e instanceof Error ? e.message : 'Invalid date format' });
  }
  const id = uid();
  const now = new Date().toISOString();
  const remaining = Number((data.total - data.paid).toFixed(2));
  const status = remaining <= 0 ? 'completed' : 'pending';

  try {
    const db = await dbPromise;
    if (req.user?.role !== 'admin' && await isPeriodClosed(db, data.date)) {
      return res.status(403).json({ message: 'الفترة المالية مغلقة ولا يمكن تسجيل فواتير شراء فيها إلا بواسطة المدير.' });
    }

    await db.withTransaction(async (txDb) => {
      // Verify supplier exists
      const supplier = await txDb.get('SELECT id FROM suppliers WHERE id = ?', data.supplierId);
      if (!supplier) {
        throw Object.assign(new Error('المورد المحدد غير موجود في النظام'), { statusCode: 400 });
      }

      // Reject explicit duplicate purchase invoice numbers with 409 instead of silently duplicating.
      // Auto-generate atomically only when invoiceNumber is omitted/empty.
      const requestedInvoiceNumber = String(data.invoiceNumber || '').trim();
      if (requestedInvoiceNumber) {
        const existingPo = await txDb.get(
          'SELECT 1 AS ok FROM purchases WITH (UPDLOCK, HOLDLOCK) WHERE invoice_number = ?',
          requestedInvoiceNumber,
        );
        if (existingPo) {
          throw Object.assign(
            new Error(`رقم فاتورة الشراء (${requestedInvoiceNumber}) مستخدم بالفعل؛ لا يمكن تكرار رقم الفاتورة.`),
            { statusCode: 409 },
          );
        }
        data.invoiceNumber = requestedInvoiceNumber;
      } else {
        const prefix = 'INV-PO-';
        const maxPo = (await txDb.get(
          `SELECT MAX(TRY_CONVERT(BIGINT, SUBSTRING(invoice_number, LEN(?) + 1, 32))) AS max_num
           FROM purchases WITH (UPDLOCK, HOLDLOCK)
           WHERE invoice_number LIKE ?
             AND TRY_CONVERT(BIGINT, SUBSTRING(invoice_number, LEN(?) + 1, 32)) IS NOT NULL`,
          prefix,
          `${prefix}%`,
          prefix,
        )) as { max_num: number | null } | undefined;
        const nextNum = Math.max(1000, Number(maxPo?.max_num || 0)) + 1;
        data.invoiceNumber = `${prefix}${nextNum}`;
      }

      // Insert purchase invoice
      await txDb.run(
        `INSERT INTO purchases (
          id, invoice_number, supplier_id, supplier_name, subtotal, discount, tax,
          total, paid, remaining, status, date, notes, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        data.invoiceNumber,
        data.supplierId,
        data.supplierName,
        data.subtotal,
        data.discount,
        data.tax,
        data.total,
        data.paid,
        remaining,
        status,
        data.date,
        data.notes || null,
        req.user?.name || 'system',
        now,
      );

      // Insert purchase items
      for (const item of data.items) {
        const itemId = uid();
        // Insert purchase item
        await txDb.run(
          `INSERT INTO purchase_items (
            id, purchase_id, product_id, product_name, barcode, quantity, unit_price, discount, tax, total
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          itemId,
          id,
          item.productId,
          item.productName,
          item.barcode || null,
          item.quantity,
          item.unitPrice,
          item.discount,
          item.tax,
          item.total,
        );

        // Compute net landed unit cost incorporating per-unit discount and tax so inventory valuation matches purchase total
        const netUnitCost = roundMoney(Math.max(0, Number(item.unitPrice || 0) - Number(item.discount || 0) + Number(item.tax || 0)));

        // Increase product inventory in SQL Server (only for stocked warehouse products) and update weighted-average purchase price
        await txDb.run(
          `UPDATE products
           SET purchase_price = CASE
                 WHEN ? > 0 AND fulfillment_type = 'stocked' AND quantity > 0 AND purchase_price > 0
                   THEN ROUND(((quantity * purchase_price) + (? * ?)) / (quantity + ?), 2)
                 WHEN ? > 0 THEN ?
                 ELSE purchase_price
               END,
               quantity = CASE WHEN fulfillment_type = 'stocked' THEN quantity + ? ELSE quantity END,
               updated_at = ?
           WHERE id = ?`,
          netUnitCost,
          item.quantity,
          netUnitCost,
          item.quantity,
          netUnitCost,
          netUnitCost,
          item.quantity,
          now,
          item.productId,
        );
      }

      // Update supplier balance (add the remaining unpaid amount to their creditor balance)
      await txDb.run(
        `UPDATE suppliers
         SET balance = balance + ?,
             updated_at = ?
         WHERE id = ?`,
        remaining,
        now,
        data.supplierId,
      );

      // Record cash outflow in treasury when upfront cash is paid on the purchase invoice
      if (Number(data.paid || 0) > 0) {
        await txDb.run(
          `INSERT INTO payments (
            id, type, amount, description, date, receipt_number, status, channel,
            reference_id, reference_type, supplier_id, invoice_number, affects_customer_balance,
            created_by, created_at
          ) VALUES (?, 'out', ?, ?, ?, ?, 'posted', 'cash', ?, 'purchase_downpayment', ?, ?, 0, ?, ?)`,
          uid(),
          Number(data.paid),
          `سداد نقدي مع فاتورة شراء رقم ${data.invoiceNumber} - ${data.supplierName}`,
          data.date,
          `PUR-${id.slice(-6).toUpperCase()}`,
          id,
          data.supplierId,
          data.invoiceNumber,
          req.user?.name || 'system',
          now,
        );
      }
    });

    await audit('purchase.create', 'purchase', id, req.user?.name || 'system', {
      id,
      invoiceNumber: data.invoiceNumber,
      total: data.total,
      paid: data.paid,
      remaining,
    });

    return res.status(201).json({ id });
  } catch (error: any) {
    if (error.message === 'المورد المحدد غير موجود في النظام') {
      return res.status(400).json({ message: error.message });
    }
    if (error.message?.includes('UNIQUE') || error.message?.includes('violates UNIQUE constraint')) {
      return res.status(409).json({ message: 'رقم فاتورة الشراء مسجل بالفعل' });
    }
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// DELETE /purchases/:id — Cancel/return purchase invoice cleanly
router.delete('/:id', requirePermission('purchases:manage'), requireAdmin, async (req: AuthedRequest, res) => {
  const now = new Date().toISOString();
  try {
    const db = await dbPromise;
    const purchase = await db.get<any>('SELECT * FROM purchases WHERE id = ?', req.params.id);
    if (!purchase) {
      return res.status(404).json({ message: 'فاتورة الشراء غير موجودة' });
    }
    if (req.user?.role !== 'admin' && await isPeriodClosed(db, String(purchase.date || '').slice(0, 10))) {
      return res.status(403).json({ message: 'الفترة المالية مغلقة ولا يمكن إلغاء الفاتورة.' });
    }

    await db.withTransaction(async (txDb) => {
      const lockedPurchase = (await txDb.get(
        'SELECT * FROM purchases WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
        req.params.id,
      )) as any;
      if (!lockedPurchase) {
        throw Object.assign(new Error('فاتورة الشراء غير موجودة أو تم حذفها بالفعل'), { statusCode: 404 });
      }

      // Block deleting a purchase if subsequent supplier payments have been allocated against it
      const downPayRow = (await txDb.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM payments
         WHERE reference_type = 'purchase_downpayment' AND reference_id = ? AND (status IS NULL OR status <> 'voided')`,
        req.params.id,
      )) as { total: number } | undefined;
      const upfrontPaid = roundMoney(Number(downPayRow?.total || 0));
      const allocatedSubsequentPayments = roundMoney(Number(lockedPurchase.paid || 0) - upfrontPaid);
      if (allocatedSubsequentPayments > 0.01) {
        throw Object.assign(
          new Error(`لا يمكن حذف فاتورة الشراء لأنها تحتوي على دفعات مورد مسددة بقيمة (${allocatedSubsequentPayments} جنيه)؛ يرجى عكس دفعات المورد أولاً.`),
          { statusCode: 409 },
        );
      }

      const items = (await txDb.all(
        'SELECT product_id, product_name, quantity FROM purchase_items WHERE purchase_id = ?',
        req.params.id,
      )) as Array<{ product_id: string; product_name?: string; quantity: number }>;

      for (const item of items) {
        const prod = (await txDb.get(
          "SELECT id, name, quantity, fulfillment_type FROM products WITH (UPDLOCK, ROWLOCK) WHERE id = ?",
          item.product_id,
        )) as { id: string; name: string; quantity: number; fulfillment_type: string } | undefined;
        if (prod && prod.fulfillment_type === 'stocked' && Number(prod.quantity || 0) < Number(item.quantity || 0)) {
          throw Object.assign(
            new Error(`لا يمكن حذف فاتورة الشراء لأن جزءاً من كمية الصنف «${prod.name}» تم بيعه بالفعل (المتاح: ${prod.quantity}، المطلوب خصمه: ${item.quantity}).`),
            { statusCode: 409 },
          );
        }
      }

      for (const item of items) {
        await txDb.run(
          `UPDATE products
           SET quantity = CASE WHEN fulfillment_type = 'stocked' THEN quantity - ? ELSE quantity END,
               updated_at = ?
           WHERE id = ?`,
          item.quantity,
          now,
          item.product_id,
        );
      }

      if (Number(lockedPurchase.remaining || 0) !== 0) {
        await txDb.run(
          'UPDATE suppliers SET balance = ROUND(balance - ?, 2), updated_at = ? WHERE id = ?',
          Number(lockedPurchase.remaining || 0),
          now,
          lockedPurchase.supplier_id,
        );
      }

      await txDb.run(
        `UPDATE payments SET status = 'voided', approved_by = ? WHERE reference_type = 'purchase_downpayment' AND reference_id = ?`,
        req.user?.name || 'system',
        req.params.id,
      );

      await txDb.run('DELETE FROM purchase_items WHERE purchase_id = ?', req.params.id);
      await txDb.run('DELETE FROM purchases WHERE id = ?', req.params.id);
    });

    await audit('purchase.delete', 'purchase', req.params.id, req.user?.name || 'system', {
      invoiceNumber: purchase.invoice_number,
      supplierId: purchase.supplier_id,
      total: purchase.total,
    });
    return res.json({ message: 'تم إلغاء فاتورة الشراء ورد كمياتها للمخزون وتعديل حساب المورد بنجاح.' });
  } catch (error: any) {
    return res.status(error?.statusCode || 500).json({ message: error.message || 'Database error' });
  }
});

export default router;
