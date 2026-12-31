import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { MAX_PAGE_LIMIT } from '../dbQuery.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { idempotencyGuard } from '../middleware/idempotency.js';
import { hasPermission } from '../permissions.js';
import { audit } from '../audit.js';
import { uid, formatDate, parseDateInput, comparePassword, isPeriodClosed, sendRouteError } from '../utils.js';
import { createSystemNotification, financialMovementLabel, formatMoney } from '../financialNotifications.js';
import { broadcastDataChange } from '../realtime.js';
import { parsePaymentChannelsJson } from './settings.js';

const router = Router();
router.use(requireAuth);

// Strict rate limiter for early-settlement admin password verification (prevents brute-forcing admin credentials)
const earlySettlementAuthAttempts = new Map<string, { count: number; resetAt: number }>();
const EARLY_SETTLEMENT_MAX_ATTEMPTS = 5;
const EARLY_SETTLEMENT_WINDOW_MS = 15 * 60 * 1000;

function checkEarlySettlementAuthLimit(key: string): boolean {
  const now = Date.now();
  const entry = earlySettlementAuthAttempts.get(key);
  if (!entry || now > entry.resetAt) return true;
  return entry.count < EARLY_SETTLEMENT_MAX_ATTEMPTS;
}

function recordEarlySettlementAuthFailure(key: string): void {
  const now = Date.now();
  const entry = earlySettlementAuthAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    earlySettlementAuthAttempts.set(key, { count: 1, resetAt: now + EARLY_SETTLEMENT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

async function nextReceiptNumber(txDb?: any) {
  const executor = txDb || (await dbPromise);
  const row = (await executor.get(
    `SELECT TOP 1 receipt_number
     FROM payments WITH (UPDLOCK, HOLDLOCK)
     WHERE receipt_number LIKE 'RCPT-%'
       AND TRY_CONVERT(INT, SUBSTRING(receipt_number, 6, 32)) IS NOT NULL
     ORDER BY TRY_CONVERT(INT, SUBSTRING(receipt_number, 6, 32)) DESC`
  )) as { receipt_number: string } | undefined;
  const maxNum = row ? parseInt(row.receipt_number.replace('RCPT-', ''), 10) : 5000;
  return `RCPT-${maxNum + 1}`;
}

const roundMoney = (value: number) => Number(Number(value || 0).toFixed(2));
const cairoToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const NORMALIZED_CHANNEL_SQL = `CASE
  WHEN channel IS NULL OR LTRIM(RTRIM(channel)) = '' OR channel = 'other' THEN 'cash'
  ELSE channel
END`;

const paymentSchema = z.object({
  type: z.enum(['in', 'out']),
  amount: z.number().nonnegative(),
  saleId: z.string().optional().nullable(),
  installmentId: z.string().optional().nullable(),
  customerId: z.string().optional().nullable(),
  supplierId: z.string().optional().nullable(),
  referenceId: z.string().optional().nullable(),
  referenceType: z.enum(['customer', 'supplier', 'sale', 'purchase', 'expense', 'internal_transfer', 'other']).default('other'),
  description: z.string().min(1),
  date: z.string().min(8),
  channel: z.string().trim().min(1).max(64).default('cash'),
  invoiceNumber: z.string().optional().nullable(),
  affectsCustomerBalance: z.boolean().default(true),
  isEarlySettlement: z.boolean().optional().default(false),
  settlementDiscount: z.number().nonnegative().optional().default(0),
  adminUsername: z.string().optional(),
  adminPassword: z.string().optional(),
}).refine((d) => d.amount > 0 || Boolean(d.isEarlySettlement), {
  message: 'يجب أن يكون مبلغ الدفع أكبر من الصفر',
  path: ['amount'],
});

// GET /payments/summary — daily breakdown + admin-only cumulative totals
router.get('/summary', requireAnyPermission('payments:read', 'reports:read'), async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const isAdminUser = req.user?.role === 'admin';
    const todayDate =
      typeof req.query.date === 'string' && req.query.date.trim()
        ? req.query.date.trim().slice(0, 10)
        : new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());

    const [payRow, expRow, channelRows, configuredRow] = await Promise.all([
      db.get<any>(
        `SELECT
           COUNT(*) AS totalCount,
           COUNT(CASE WHEN (status IS NULL OR status != 'voided') AND COALESCE(reference_type, '') != 'internal_transfer' AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23) THEN 1 END) AS todayCount,
           COALESCE(SUM(CASE WHEN type = 'in' AND (status IS NULL OR status != 'voided') AND COALESCE(reference_type, '') != 'internal_transfer' THEN amount ELSE 0 END), 0) AS totalIn,
           COALESCE(SUM(CASE WHEN type = 'out' AND (status IS NULL OR status != 'voided') AND COALESCE(reference_type, '') != 'internal_transfer' THEN amount ELSE 0 END), 0) AS totalOut,
           COALESCE(SUM(CASE WHEN type = 'in' AND (status IS NULL OR status != 'voided') AND COALESCE(reference_type, '') != 'internal_transfer' AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23) THEN amount ELSE 0 END), 0) AS todayIn,
           COALESCE(SUM(CASE WHEN type = 'out' AND (status IS NULL OR status != 'voided') AND COALESCE(reference_type, '') != 'internal_transfer' AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23) THEN amount ELSE 0 END), 0) AS todayOut
         FROM payments
         WHERE COALESCE(created_by, '') != 'import'`,
        todayDate,
        todayDate,
        todayDate,
      ),
      db.get<any>(
        `SELECT
           COALESCE(SUM(e.amount), 0) AS totalExpenses,
           COALESCE(SUM(CASE WHEN COALESCE(TRY_CONVERT(date, e.date), TRY_CONVERT(date, e.date, 103)) = TRY_CONVERT(date, ?, 23) THEN e.amount ELSE 0 END), 0) AS todayExpenses
         FROM expenses e
         WHERE COALESCE(e.created_by, '') != 'import'
           AND NOT EXISTS (
             SELECT 1 FROM payments p
             WHERE p.reference_type = 'expense'
               AND p.reference_id = e.id
               AND (p.status IS NULL OR p.status != 'voided')
           )`,
        todayDate,
      ),
      db.all<any>(
        `SELECT
           ${NORMALIZED_CHANNEL_SQL} AS normChannel,
           COALESCE(SUM(CASE WHEN type = 'in' THEN amount ELSE 0 END), 0) AS totalIn,
           COALESCE(SUM(CASE WHEN type = 'out' THEN amount ELSE 0 END), 0) AS totalOut,
           COALESCE(SUM(CASE WHEN type = 'in' AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23) THEN amount ELSE 0 END), 0) AS todayIn,
           COALESCE(SUM(CASE WHEN type = 'out' AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23) THEN amount ELSE 0 END), 0) AS todayOut
         FROM payments
         WHERE (status IS NULL OR status != 'voided')
           AND COALESCE(created_by, '') != 'import'
         GROUP BY ${NORMALIZED_CHANNEL_SQL}`,
        todayDate,
        todayDate,
      ),
      db.get<{ payment_channels_json?: string | null; starting_cash_balance?: number }>(
        'SELECT TOP 1 payment_channels_json, starting_cash_balance FROM settings',
      ).catch(() => null),
    ]);

    const totalIn = Number(payRow?.totalIn || 0);
    const totalOut = Number(payRow?.totalOut || 0);
    const totalExpenses = Number(expRow?.totalExpenses || 0);
    const todayIn = Number(payRow?.todayIn || 0);
    const todayOut = Number(payRow?.todayOut || 0);
    const todayExpenses = Number(expRow?.todayExpenses || 0);

    const configuredChannels = parsePaymentChannelsJson(configuredRow?.payment_channels_json);

    const makeEmptyChannel = () => ({
      balance: isAdminUser ? 0 : null,
      totalIn: isAdminUser ? 0 : null,
      totalOut: isAdminUser ? 0 : null,
      todayIn: 0,
      todayOut: 0,
      todayNet: 0,
    });
    const channels: Record<
      string,
      { balance: number | null; totalIn: number | null; totalOut: number | null; todayIn: number; todayOut: number; todayNet: number }
    > = {};

    for (const ch of configuredChannels) {
      channels[ch.id] = makeEmptyChannel();
    }

    for (const r of channelRows) {
      const key = String(r.normChannel || 'cash').trim() || 'cash';
      if (!channels[key]) {
        channels[key] = makeEmptyChannel();
      }
      const chIn = roundMoney(r.totalIn);
      const chOut = roundMoney(r.totalOut);
      const chTodayIn = roundMoney(r.todayIn);
      const chTodayOut = roundMoney(r.todayOut);
      channels[key] = {
        totalIn: isAdminUser ? chIn : null,
        totalOut: isAdminUser ? chOut : null,
        balance: isAdminUser ? roundMoney(chIn - chOut) : null,
        todayIn: chTodayIn,
        todayOut: chTodayOut,
        todayNet: roundMoney(chTodayIn - chTodayOut),
      };
    }

    const startingCashBalance = roundMoney(Number(configuredRow?.starting_cash_balance || 0));

    if (totalExpenses !== 0 || todayExpenses !== 0 || startingCashBalance !== 0) {
      if (!channels.cash) channels.cash = makeEmptyChannel();
      if (isAdminUser && channels.cash.totalOut !== null && channels.cash.totalIn !== null) {
        channels.cash.totalOut = roundMoney(channels.cash.totalOut + totalExpenses);
        channels.cash.balance = roundMoney(startingCashBalance + channels.cash.totalIn - channels.cash.totalOut);
      }
      channels.cash.todayOut = roundMoney(channels.cash.todayOut + todayExpenses);
      channels.cash.todayNet = roundMoney(channels.cash.todayIn - channels.cash.todayOut);
    }

    // Optional date-range summary for accurate server-side Period Closing & Date-Range KPIs (daily / range / monthly)
    const rawStartDate = typeof req.query.startDate === 'string' && req.query.startDate.trim() ? req.query.startDate.trim().slice(0, 10) : null;
    const rawEndDate = typeof req.query.endDate === 'string' && req.query.endDate.trim() ? req.query.endDate.trim().slice(0, 10) : null;
    let period: {
      startDate: string;
      endDate: string;
      totalIn: number;
      totalOut: number;
      totalExpenses: number;
      count: number;
      net: number;
      closingBalance: number;
      channels: Record<string, { totalIn: number; totalOut: number; net: number }>;
    } | null = null;

    if (rawStartDate && rawEndDate) {
      const [periodPayRow, periodExpRow, periodChannelRows, upToPayRow, upToExpRow] = await Promise.all([
        db.get<any>(
          `SELECT
             COUNT(*) AS cnt,
             COALESCE(SUM(CASE WHEN type = 'in' THEN amount ELSE 0 END), 0) AS pIn,
             COALESCE(SUM(CASE WHEN type = 'out' THEN amount ELSE 0 END), 0) AS pOut
           FROM payments
           WHERE (status IS NULL OR status != 'voided')
             AND COALESCE(created_by, '') != 'import'
             AND COALESCE(reference_type, '') != 'internal_transfer'
             AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) >= TRY_CONVERT(date, ?, 23)
             AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) <= TRY_CONVERT(date, ?, 23)`,
          rawStartDate,
          rawEndDate,
        ),
        db.get<any>(
          `SELECT COALESCE(SUM(e.amount), 0) AS pExp
           FROM expenses e
           WHERE COALESCE(e.created_by, '') != 'import'
             AND COALESCE(TRY_CONVERT(date, e.date), TRY_CONVERT(date, e.date, 103)) >= TRY_CONVERT(date, ?, 23)
             AND COALESCE(TRY_CONVERT(date, e.date), TRY_CONVERT(date, e.date, 103)) <= TRY_CONVERT(date, ?, 23)
             AND NOT EXISTS (
               SELECT 1 FROM payments p
               WHERE p.reference_type = 'expense' AND p.reference_id = e.id
                 AND (p.status IS NULL OR p.status != 'voided')
             )`,
          rawStartDate,
          rawEndDate,
        ),
        db.all<any>(
          `SELECT
             ${NORMALIZED_CHANNEL_SQL} AS normChannel,
             COALESCE(SUM(CASE WHEN type = 'in' THEN amount ELSE 0 END), 0) AS pIn,
             COALESCE(SUM(CASE WHEN type = 'out' THEN amount ELSE 0 END), 0) AS pOut
           FROM payments
           WHERE (status IS NULL OR status != 'voided')
             AND COALESCE(created_by, '') != 'import'
             AND COALESCE(reference_type, '') != 'internal_transfer'
             AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) >= TRY_CONVERT(date, ?, 23)
             AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) <= TRY_CONVERT(date, ?, 23)
           GROUP BY ${NORMALIZED_CHANNEL_SQL}`,
          rawStartDate,
          rawEndDate,
        ),
        db.get<any>(
          `SELECT
             COALESCE(SUM(CASE WHEN type = 'in' THEN amount ELSE 0 END), 0) AS cumIn,
             COALESCE(SUM(CASE WHEN type = 'out' THEN amount ELSE 0 END), 0) AS cumOut
           FROM payments
           WHERE (status IS NULL OR status != 'voided')
             AND COALESCE(created_by, '') != 'import'
             AND COALESCE(reference_type, '') != 'internal_transfer'
             AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) <= TRY_CONVERT(date, ?, 23)`,
          rawEndDate,
        ),
        db.get<any>(
          `SELECT COALESCE(SUM(e.amount), 0) AS cumExp
           FROM expenses e
           WHERE COALESCE(e.created_by, '') != 'import'
             AND COALESCE(TRY_CONVERT(date, e.date), TRY_CONVERT(date, e.date, 103)) <= TRY_CONVERT(date, ?, 23)
             AND NOT EXISTS (
               SELECT 1 FROM payments p
               WHERE p.reference_type = 'expense' AND p.reference_id = e.id
                 AND (p.status IS NULL OR p.status != 'voided')
             )`,
          rawEndDate,
        ),
      ]);
      const pIn = roundMoney(periodPayRow?.pIn || 0);
      const pOut = roundMoney(periodPayRow?.pOut || 0);
      const pExp = roundMoney(periodExpRow?.pExp || 0);
      const cumIn = roundMoney(upToPayRow?.cumIn || 0);
      const cumOut = roundMoney(upToPayRow?.cumOut || 0);
      const cumExp = roundMoney(upToExpRow?.cumExp || 0);
      const periodChannels: Record<string, { totalIn: number; totalOut: number; net: number }> = {};
      for (const ch of configuredChannels) {
        periodChannels[ch.id] = { totalIn: 0, totalOut: 0, net: 0 };
      }
      for (const r of periodChannelRows) {
        const key = String(r.normChannel || 'cash').trim() || 'cash';
        const cIn = roundMoney(r.pIn || 0);
        const cOut = roundMoney(r.pOut || 0);
        periodChannels[key] = { totalIn: cIn, totalOut: cOut, net: roundMoney(cIn - cOut) };
      }
      if (pExp !== 0) {
        if (!periodChannels.cash) periodChannels.cash = { totalIn: 0, totalOut: 0, net: 0 };
        periodChannels.cash.totalOut = roundMoney(periodChannels.cash.totalOut + pExp);
        periodChannels.cash.net = roundMoney(periodChannels.cash.totalIn - periodChannels.cash.totalOut);
      }
      period = {
        startDate: rawStartDate,
        endDate: rawEndDate,
        totalIn: pIn,
        totalOut: roundMoney(pOut + pExp),
        totalExpenses: pExp,
        count: Number(periodPayRow?.cnt || 0),
        net: roundMoney(pIn - pOut - pExp),
        closingBalance: roundMoney(startingCashBalance + cumIn - cumOut - cumExp),
        channels: periodChannels,
      };
    }

    return res.json({
      totalCount: Number(payRow?.totalCount || 0),
      todayCount: Number(payRow?.todayCount || 0),
      totalIn: isAdminUser ? totalIn : null,
      totalOut: isAdminUser ? totalOut : null,
      totalExpenses: isAdminUser ? totalExpenses : null,
      startingCashBalance: isAdminUser ? startingCashBalance : null,
      netCash: isAdminUser ? roundMoney(startingCashBalance + totalIn - totalOut - totalExpenses) : null,
      todayIn,
      todayOut,
      todayExpenses,
      todayNet: roundMoney(todayIn - todayOut - todayExpenses),
      channels,
      period,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// GET /payments
router.get('/', requireAnyPermission('payments:read', 'reports:read'), async (req, res) => {
  try {
    const db = await dbPromise;

    // Extract query parameters
    const date = typeof req.query.date === 'string' ? req.query.date.slice(0, 10) : '';
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.slice(0, 10) : '';
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.slice(0, 10) : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const includeMeta = req.query.includeMeta === '1' || req.query.includeMeta === 'true';
    const rawPage = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;

    // Build pagination object only when both page and limit are supplied (aligned with dbQuery MAX_PAGE_LIMIT)
    const pagination =
      rawPage && rawLimit
        ? { page: Math.max(1, Math.trunc(rawPage)), limit: Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(rawLimit))) }
        : undefined;

    const where: string[] = [];
    const params: any[] = [];

    if (startDate && endDate) {
      where.push('COALESCE(TRY_CONVERT(date, p.date), TRY_CONVERT(date, p.date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)');
      params.push(startDate, endDate);
    } else if (date) {
      where.push('COALESCE(TRY_CONVERT(date, p.date), TRY_CONVERT(date, p.date, 103)) = TRY_CONVERT(date, ?, 23)');
      params.push(date);
    }

    if (channel) {
      if (channel === 'cash') {
        where.push("(p.channel IS NULL OR LTRIM(RTRIM(p.channel)) = '' OR p.channel IN ('cash', 'other'))");
      } else {
        where.push('p.channel = ?');
        params.push(channel);
      }
    }

    if (search) {
      where.push(`(
        p.description LIKE ? OR
        p.receipt_number LIKE ? OR
        p.invoice_number LIKE ? OR
        c.name LIKE ? OR
        s.name LIKE ?
      )`);
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const searchJoins = search
      ? `LEFT JOIN customers c ON c.id = p.customer_id OR (p.reference_type = 'customer' AND c.id = p.reference_id)
         LEFT JOIN suppliers s ON s.id = p.supplier_id OR (p.reference_type = 'supplier' AND s.id = p.reference_id)`
      : '';

    const rows = await db.all<any>(
      `SELECT p.*
         FROM payments p
         ${searchJoins}
         ${whereSql}
         ORDER BY p.created_at DESC, p.id DESC`,
      params,
      pagination,
    );
    const mapped = rows.map((row: any) => ({
      id: row.id,
      type: row.type,
      amount: Number(row.amount),
      saleId: row.sale_id,
      installmentId: row.installment_id,
      description: row.description,
      date: formatDate(row.date),
      receiptNumber: row.receipt_number,
      status: row.status,
      voidRef: row.void_ref,
      approvedBy: row.approved_by,
      channel: row.channel,
      createdBy: row.created_by,
      createdAt: formatDate(row.created_at),
      customerId: row.customer_id,
      supplierId: row.supplier_id,
      referenceId: row.reference_id,
      referenceType: row.reference_type || 'other',
      invoiceNumber: row.invoice_number,
      affectsCustomerBalance: row.affects_customer_balance === 1 || row.affects_customer_balance === true,
    }));

    if (includeMeta && pagination) {
      const countRow = await db.get<{ total: number }>(
        `SELECT COUNT(*) AS total
         FROM payments p
         ${searchJoins}
         ${whereSql}`,
        ...params,
      );
      const total = Number(countRow?.total || 0);
      return res.json({
        total,
        page: pagination.page,
        limit: pagination.limit,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        payments: mapped,
      });
    }

    return res.json(mapped);
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /payments
router.post('/', requirePermission('payments:write'), idempotencyGuard(), async (req: AuthedRequest, res) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid payment payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  // Parse date input (DD/MM/YYYY) to ISO
  try {
    data.date = parseDateInput(data.date);
  } catch (e) {
    return res.status(400).json({ message: e instanceof Error ? e.message : 'Invalid date format' });
  }
  const db = await dbPromise;
  const now = new Date().toISOString();
  const id = uid();
  let receiptNumber = '';

  try {
    if (req.user?.role !== 'admin' && await isPeriodClosed(db, data.date)) {
      return res.status(403).json({ message: 'لا يمكن تسجيل عملية دفع في تاريخ مغلق مالياً' });
    }

    let authorizingAdminName: string | null = null;

    if (data.isEarlySettlement) {
      const canSettleDirectly = hasPermission(req.user!.role, 'payments:early_settlement', req.user!.permissions);
      if (req.user?.role !== 'admin' && !canSettleDirectly) {
        const { adminUsername, adminPassword } = data;
        if (!adminUsername || !adminPassword) {
          return res.status(403).json({
            message: 'تكييش وتصفية العقد تتطلب موافقة المدير. يرجى اختيار المدير وإدخال كلمة المرور.',
          });
        }

        const authLimitKey = `${req.user?.userId || req.ip}:${String(adminUsername).trim().toLowerCase()}`;
        if (!checkEarlySettlementAuthLimit(authLimitKey)) {
          return res.status(429).json({
            message: 'تم تجاوز الحد الأقصى لمحاولات التحقق من كلمة مرور المدير، يرجى الانتظار 15 دقيقة.',
          });
        }

        const adminUser = await db.get<{ id: string; name: string; username: string; role: string; password_hash: string; is_active: number | boolean }>(
          "SELECT id, name, username, role, password_hash, is_active FROM users WHERE username = ? AND role = 'admin'",
          adminUsername,
        );

        if (!adminUser || !(adminUser.is_active === 1 || adminUser.is_active === true)) {
          recordEarlySettlementAuthFailure(authLimitKey);
          return res.status(403).json({ message: 'حساب المدير المحدد غير موجود أو غير نشط' });
        }

        const passwordMatch = await comparePassword(adminPassword, adminUser.password_hash);
        if (!passwordMatch) {
          recordEarlySettlementAuthFailure(authLimitKey);
          return res.status(401).json({ message: 'كلمة مرور المدير غير صحيحة، تم رفض الموافقة' });
        }

        earlySettlementAuthAttempts.delete(authLimitKey);
        authorizingAdminName = adminUser.name || adminUser.username;
      }

      if (!data.saleId) {
        return res.status(400).json({ message: 'يجب اختيار الفاتورة/العقد المراد تكييشه' });
      }
    }

    // Validate sale exists and amount before transaction
    let finalCustomerId = data.customerId || null;
    let finalSupplierId = data.supplierId || (data.referenceType === 'supplier' ? data.referenceId || null : null);
    let resolvedInvoiceNumber = data.invoiceNumber || null;
    let saleRemainingBeforeSettlement = 0;
    const isDownPayment = data.type === 'in' && Boolean(data.saleId) && data.affectsCustomerBalance === false;
    if (isDownPayment) {
      return res.status(400).json({
        message: 'يتم تسجيل الدفعة المقدمة وإيصال البيع النقدي تلقائياً داخل فاتورة البيع ولا يجوز تسجيلها كإيصال منفصل.',
      });
    }

    if (data.type === 'in' && data.saleId) {
      const sale = await db.get<{ id: string; customer_id: string; paid: number; remaining: number; total: number; invoice_number: string; status: string; notes?: string | null }>(
        'SELECT id, customer_id, paid, remaining, total, invoice_number, status, notes FROM sales WHERE id = ?',
        data.saleId,
      );
      if (!sale) return res.status(404).json({ message: 'Sale invoice not found' });
      if (sale.status === 'cancelled') {
        return res.status(409).json({ message: 'لا يمكن تسجيل دفعة أو تكييش على فاتورة ملغاة أو مرتجعة.' });
      }
      if (String(sale.notes || '').includes('تم التنازل عن المتبقي')) {
        return res.status(409).json({ message: 'لا يمكن تسجيل دفعة أو تكييش على عقد تم التنازل عنه لعميل آخر.' });
      }
      saleRemainingBeforeSettlement = Number(sale.remaining || 0);
      if (!resolvedInvoiceNumber) resolvedInvoiceNumber = sale.invoice_number || null;

      if (!isDownPayment) {
        if (data.isEarlySettlement) {
          if (sale.status === 'settled_early' || saleRemainingBeforeSettlement <= 0.01) {
            return res.status(409).json({ message: 'هذه الفاتورة مسددة أو مكيّشة بالكامل بالفعل.' });
          }
          const discount = Number(data.settlementDiscount || 0);
          if (discount > saleRemainingBeforeSettlement + 0.01) {
            return res.status(400).json({ message: 'قيمة خصم التعجيل لا يمكن أن تتجاوز المبلغ المتبقي' });
          }
          const expectedNet = Math.max(0, Number((saleRemainingBeforeSettlement - discount).toFixed(2)));
          if (Math.abs(roundMoney(data.amount) - roundMoney(expectedNet)) > 0.01) {
            return res.status(400).json({
              message: `مبلغ السداد يجب أن يساوي صافي التسوية المطلوب بالضبط (${expectedNet}). عدّل قيمة الخصم أولاً لتغيير المبلغ المدفوع.`,
            });
          }
          // Guarantee early-settlement marker in description so reversal always detects it even if user edited description
          const desc = String(data.description || '').trim();
          if (!desc.includes('تكييش') && !desc.includes('تصفية') && !desc.includes('سداد مبكر')) {
            data.description = `تكييش وتصفية - ${desc}`;
          }
        } else {
          if (roundMoney(data.amount) > roundMoney(sale.remaining)) {
            return res.status(400).json({ message: 'Payment amount cannot exceed the remaining sale balance' });
          }
        }
      }
      finalCustomerId = sale.customer_id;
    }

    const paymentSplits: Array<{ installmentId: string; amount: number; description: string; monthIndex?: number }> = [];

    // Run all DB mutations inside a single transaction with row-level locks to prevent double-payment races
    await db.withTransaction(async (tx) => {
      paymentSplits.length = 0;
      receiptNumber = await nextReceiptNumber(tx);
      let liveRemainingForSettlement = saleRemainingBeforeSettlement;
      // 1. If paying installments/balance for a sale (not a down-payment treasury record), lock sale row & update installments
      if (data.type === 'in' && data.saleId && !isDownPayment) {
        const lockedSale = await tx.get(
          'SELECT id, paid, remaining, total, status, notes FROM sales WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
          data.saleId,
        );
        if (!lockedSale) {
          const err: any = new Error('الفاتورة غير موجودة');
          err.statusCode = 404;
          throw err;
        }
        if (lockedSale.status === 'cancelled' || String(lockedSale.notes || '').includes('تم التنازل عن المتبقي')) {
          const err: any = new Error('لا يمكن تسجيل دفعة على فاتورة ملغاة أو تم التنازل عنها.');
          err.statusCode = 409;
          throw err;
        }
        const liveRemaining = Number(lockedSale.remaining || 0);
        liveRemainingForSettlement = liveRemaining;
        if (data.isEarlySettlement) {
          const discount = Number(data.settlementDiscount || 0);
          const expectedNet = Math.max(0, Number((liveRemaining - discount).toFixed(2)));
          if (liveRemaining <= 0.01 || lockedSale.status === 'settled_early' || Math.abs(roundMoney(data.amount) - roundMoney(expectedNet)) > 0.01) {
            const err: any = new Error('تم سداد هذه الفاتورة أو تغير رصيدها من جهاز آخر، يرجى تحديث الصفحة.');
            err.statusCode = 409;
            throw err;
          }
        } else if (roundMoney(data.amount) > roundMoney(liveRemaining)) {
          const err: any = new Error('تم سداد جزء من هذه الفاتورة من جهاز آخر وأصبح المبلغ أكبر من المتبقي، يرجى تحديث الصفحة.');
          err.statusCode = 409;
          throw err;
        }

        if (data.isEarlySettlement) {
          const discount = Number(data.settlementDiscount || 0);
          await tx.run(
            `UPDATE sales
             SET paid = paid + ?,
                 remaining = 0,
                 locked = 1,
                 status = 'settled_early',
                 discount = discount + ?,
                 collection_note = NULL,
                 last_edited_by = ?,
                 last_edited_at = ?
             WHERE id = ?`,
            data.amount,
            discount,
            req.user?.name || 'system',
            now,
            data.saleId,
          );

          await tx.run(
            `UPDATE installment_schedules
             SET status = 'settled_early',
                 paid_at = ?,
                 notes = NULL
             WHERE sale_id = ? AND status <> 'paid'`,
            data.date,
            data.saleId,
          );
        } else {
          await tx.run(
            `UPDATE sales
             SET paid = paid + ?,
                 remaining = CASE WHEN total - (paid + ?) < 0 THEN 0 ELSE total - (paid + ?) END,
                 locked = 1,
                 status = CASE WHEN (paid + ?) >= total - 0.01 THEN 'completed' ELSE 'pending' END,
                 collection_note = CASE WHEN (paid + ?) >= (total - 0.01) THEN NULL ELSE collection_note END
             WHERE id = ?`,
            data.amount, data.amount, data.amount, data.amount, data.amount, data.saleId,
          );

          if (data.installmentId) {
            const schedule = await tx.get(
              'SELECT id, amount, paid_amount, month_index, sale_id, status FROM installment_schedules WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
              data.installmentId,
            );
            if (schedule) {
              if (schedule.status === 'paid' || (schedule.amount - schedule.paid_amount) <= 0.01) {
                const err: any = new Error('تم تحصيل هذا القسط بالفعل من جهاز آخر، يرجى تحديث الصفحة.');
                err.statusCode = 409;
                throw err;
              }
              const schRemaining = Math.max(0, Number((schedule.amount - schedule.paid_amount).toFixed(2)));
              const applied = Math.min(schRemaining, data.amount);
              const nextPaid = Number((schedule.paid_amount + applied).toFixed(2));
              const isPaid = (schedule.amount - nextPaid) <= 0.01;
              const finalPaid = isPaid ? schedule.amount : nextPaid;
              const nextStatus = isPaid ? 'paid' : (finalPaid > 0 ? 'partial' : 'unpaid');
              await tx.run(
                `UPDATE installment_schedules SET paid_amount = ?, status = ?, paid_at = ?, notes = CASE WHEN ? = 'paid' THEN NULL ELSE notes END WHERE id = ?`,
                finalPaid,
                nextStatus,
                data.date,
                nextStatus,
                data.installmentId,
              );

              // If payment exceeds current installment, cascade surplus to subsequent installments
              let surplus = Number((data.amount - applied).toFixed(2));
              if (surplus > 0) {
                paymentSplits.push({
                  installmentId: schedule.id,
                  amount: applied,
                  description: data.description,
                  monthIndex: Number(schedule.month_index || 0) || undefined,
                } as any);
                const subsequentSchedules = await tx.all(
                  `SELECT id, month_index, amount, paid_amount FROM installment_schedules
                   WHERE sale_id = ? AND status <> 'paid' AND id <> ? AND month_index > ?
                   ORDER BY month_index ASC`,
                  schedule.sale_id,
                  schedule.id,
                  schedule.month_index,
                );
                for (const nextSch of subsequentSchedules) {
                  if (surplus <= 0) break;
                  const nextRemaining = Math.max(0, Number((nextSch.amount - nextSch.paid_amount).toFixed(2)));
                  const nextApplied = Math.min(nextRemaining, surplus);
                  if (nextApplied <= 0) continue;
                  const nextSchPaid = Number((nextSch.paid_amount + nextApplied).toFixed(2));
                  surplus = Number((surplus - nextApplied).toFixed(2));
                  const isNextPaid = (nextSch.amount - nextSchPaid) <= 0.01;
                  const finalNextPaid = isNextPaid ? nextSch.amount : nextSchPaid;
                  const nextSchStatus = isNextPaid ? 'paid' : (finalNextPaid > 0 ? 'partial' : 'unpaid');
                  await tx.run(
                    `UPDATE installment_schedules SET paid_amount = ?, status = ?, paid_at = ?, notes = CASE WHEN ? = 'paid' THEN NULL ELSE notes END WHERE id = ?`,
                    finalNextPaid,
                    nextSchStatus,
                    data.date,
                    nextSchStatus,
                    nextSch.id,
                  );
                  paymentSplits.push({
                    installmentId: nextSch.id,
                    amount: nextApplied,
                    description: `سداد القسط ${nextSch.month_index} (مرحل من القسط ${schedule.month_index}) من الفاتورة ${resolvedInvoiceNumber || ''}`.trim(),
                    monthIndex: Number(nextSch.month_index || 0) || undefined,
                  } as any);
                }
                if (surplus > 0.01 && paymentSplits.length > 0) {
                  paymentSplits[paymentSplits.length - 1].amount = Number(
                    (paymentSplits[paymentSplits.length - 1].amount + surplus).toFixed(2),
                  );
                }
              }
            }
          } else {
            const schedules = await tx.all(
              `SELECT id, amount, paid_amount FROM installment_schedules
               WHERE sale_id = ? AND status <> 'paid' ORDER BY month_index ASC`,
              data.saleId,
            );
            let remainingPayment = data.amount;
            for (const sch of schedules) {
              if (remainingPayment <= 0) break;
              const schRemaining = Number((sch.amount - sch.paid_amount).toFixed(2));
              const applied = Math.min(schRemaining, remainingPayment);
              const nextPaidAmount = Number((sch.paid_amount + applied).toFixed(2));
              remainingPayment = Number((remainingPayment - applied).toFixed(2));
              const isSchPaid = (sch.amount - nextPaidAmount) <= 0.01;
              const finalSchPaid = isSchPaid ? sch.amount : nextPaidAmount;
              const schStatus = isSchPaid ? 'paid' : (finalSchPaid > 0 ? 'partial' : 'unpaid');
              await tx.run(
                `UPDATE installment_schedules SET paid_amount = ?, status = ?, paid_at = ?, notes = CASE WHEN ? = 'paid' THEN NULL ELSE notes END WHERE id = ?`,
                finalSchPaid,
                schStatus,
                data.date,
                schStatus,
                sch.id,
              );
            }
          }
        }
      }

      // 2. Update Customer Balance
      if (data.type === 'in' && finalCustomerId && data.affectsCustomerBalance) {
        const customerDeduction = data.isEarlySettlement ? liveRemainingForSettlement : data.amount;
        await tx.run(
          `UPDATE customers
           SET balance = ROUND(balance - ?, 2), updated_at = ?
           WHERE id = ?`,
          customerDeduction, now, finalCustomerId,
        );

        // If customer has no active remaining debt left across all sales, clear legal lawsuit flag
        const remainingCustomerDebt = (await tx.get(
          `SELECT COALESCE(SUM(remaining), 0) as total_debt
           FROM sales
           WHERE customer_id = ? AND status NOT IN ('cancelled', 'settled_early')`,
          finalCustomerId,
        )) as { total_debt: number } | undefined;
        if (Number(remainingCustomerDebt?.total_debt || 0) <= 0.5) {
          await tx.run(
            `UPDATE customers SET is_sued = 0, updated_at = ? WHERE id = ? AND is_sued = 1`,
            now,
            finalCustomerId,
          );
        }
      }

      // 3. Update Supplier Balance & FIFO-allocate payment onto open purchase invoices so SUM(suppliers.balance) === SUM(purchases.remaining)
      if (finalSupplierId) {
        if (data.type === 'out') {
          await tx.run(
            `UPDATE suppliers
             SET balance = ROUND(balance - ?, 2), updated_at = ?
             WHERE id = ?`,
            data.amount, now, finalSupplierId,
          );

          const openPurchases = (await tx.all(
            `SELECT id, paid, remaining
             FROM purchases WITH (UPDLOCK, ROWLOCK)
             WHERE supplier_id = ? AND status <> 'cancelled' AND remaining > 0
             ORDER BY date ASC, created_at ASC`,
            finalSupplierId,
          )) as Array<{ id: string; paid: number; remaining: number }>;

          let toAllocate = roundMoney(data.amount);
          for (const po of openPurchases) {
            if (toAllocate <= 0.005) break;
            const poRem = roundMoney(Number(po.remaining || 0));
            const applied = roundMoney(Math.min(poRem, toAllocate));
            if (applied <= 0) continue;
            const nextPaid = roundMoney(Number(po.paid || 0) + applied);
            const nextRem = roundMoney(Math.max(0, poRem - applied));
            const nextStatus = nextRem <= 0.01 ? 'completed' : 'pending';
            await tx.run(
              'UPDATE purchases SET paid = ?, remaining = ?, status = ? WHERE id = ?',
              nextPaid,
              nextRem <= 0.01 ? 0 : nextRem,
              nextStatus,
              po.id,
            );
            toAllocate = roundMoney(toAllocate - applied);
          }
        } else if (data.type === 'in') {
          await tx.run(
            `UPDATE suppliers
             SET balance = ROUND(balance + ?, 2), updated_at = ?
             WHERE id = ?`,
            data.amount, now, finalSupplierId,
          );

          const paidPurchases = (await tx.all(
            `SELECT id, total, paid, remaining
             FROM purchases WITH (UPDLOCK, ROWLOCK)
             WHERE supplier_id = ? AND status <> 'cancelled' AND paid > 0
             ORDER BY date DESC, created_at DESC`,
            finalSupplierId,
          )) as Array<{ id: string; total: number; paid: number; remaining: number }>;

          let toRestore = roundMoney(data.amount);
          for (const po of paidPurchases) {
            if (toRestore <= 0.005) break;
            const poPaid = roundMoney(Number(po.paid || 0));
            const applied = roundMoney(Math.min(poPaid, toRestore));
            if (applied <= 0) continue;
            const nextPaid = roundMoney(Math.max(0, poPaid - applied));
            const nextRem = roundMoney(Math.min(Number(po.total || 0), Number(po.remaining || 0) + applied));
            await tx.run(
              "UPDATE purchases SET paid = ?, remaining = ?, status = CASE WHEN ? <= 0.01 THEN 'completed' ELSE 'pending' END WHERE id = ?",
              nextPaid,
              nextRem,
              nextRem,
              po.id,
            );
            toRestore = roundMoney(toRestore - applied);
          }
        }
      }

      // 4. Insert payment record(s) — split per installment when surplus cascades so every installment can be edited/reversed independently
      if (paymentSplits.length > 1) {
        for (let idx = 0; idx < paymentSplits.length; idx++) {
          const split = paymentSplits[idx];
          const splitId = idx === 0 ? id : crypto.randomUUID();
          const splitReceipt = idx === 0 ? receiptNumber : `${receiptNumber}-${idx + 1}`;
          await tx.run(
            `INSERT INTO payments (
              id, type, amount, sale_id, installment_id, description, date, receipt_number, status, channel,
              reference_id, reference_type, customer_id, supplier_id, invoice_number, affects_customer_balance,
              created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            splitId,
            data.type,
            split.amount,
            data.saleId || null,
            split.installmentId,
            split.description,
            data.date,
            splitReceipt,
            data.channel,
            data.referenceId || null,
            data.referenceType,
            finalCustomerId,
            finalSupplierId,
            resolvedInvoiceNumber,
            data.affectsCustomerBalance ? 1 : 0,
            req.user?.name || 'system',
            now,
          );
        }
      } else {
        await tx.run(
          `INSERT INTO payments (
            id, type, amount, sale_id, installment_id, description, date, receipt_number, status, channel,
            reference_id, reference_type, customer_id, supplier_id, invoice_number, affects_customer_balance,
            created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          data.type,
          data.amount,
          data.saleId || null,
          data.installmentId || null,
          data.description,
          data.date,
          receiptNumber,
          data.channel,
          data.referenceId || null,
          data.referenceType,
          finalCustomerId,
          finalSupplierId,
          resolvedInvoiceNumber,
          data.affectsCustomerBalance ? 1 : 0,
          req.user?.name || 'system',
          now,
        );
      }
    });

    // Build client info
    let clientName = '';
    if (finalCustomerId) {
      const custRow = await db.get<any>(`SELECT name FROM customers WHERE id = ?`, finalCustomerId);
      if (custRow) clientName = custRow.name;
    }

    if (data.isEarlySettlement) {
      await audit('payment.early_settlement', 'payment', id, req.user?.name || 'system', {
        id,
        receiptNumber,
        amount: data.amount,
        discount: data.settlementDiscount,
        saleId: data.saleId,
        authorizedBy: authorizingAdminName || (req.user?.role === 'admin' ? req.user?.name : null),
      });

      const adminNote = authorizingAdminName ? ` بموافقة المدير: ${authorizingAdminName}` : '';
      const detailedMessage = `تكييش وتصفية عقد: استلام ${formatMoney(data.amount)} (خصم تسوية ${formatMoney(data.settlementDiscount)}) - إيصال ${receiptNumber} - عميل ${clientName} - فاتورة ${data.invoiceNumber || ''}${adminNote}`;
      await createSystemNotification(
        'success',
        'تكييش وتصفية عقد',
        detailedMessage,
      );
    } else {
      await audit('payment.create', 'payment', id, req.user?.name || 'system', {
        id,
        receiptNumber,
        amount: data.amount,
        type: data.type,
      });

      let actionLabel = '';
      if (paymentSplits.length > 1) {
        const splitLabels = paymentSplits.map((sp: any) => {
          const match = sp.description?.match(/قسط\s+(\d+)/);
          const idx = sp.monthIndex || (match ? match[1] : '');
          return `${idx ? `القسط ${idx}` : 'قسط'}: ${formatMoney(sp.amount)}`;
        });
        actionLabel = `سداد الأقساط (${splitLabels.join(' + ')}) من الفاتورة ${resolvedInvoiceNumber || data.invoiceNumber || ''}`.trim();
      } else if (data.description?.includes('مقدم') || data.description?.includes('دفعة مقدمة')) {
        actionLabel = `تحصيل دفعة مقدمة للفاتورة ${data.invoiceNumber || ''}`.trim();
      } else {
        const installmentMatch = data.description?.match(/قسط\s+(\d+)/);
        const installmentNo = installmentMatch ? installmentMatch[1] : (data.installmentId ?? '');
        if (installmentNo) {
          actionLabel = `سداد القسط رقم ${installmentNo} من الفاتورة ${data.invoiceNumber || ''}`.trim();
        } else {
          actionLabel = `${data.description || 'حركة خزينة'} ${data.invoiceNumber ? `للفاتورة ${data.invoiceNumber}` : ''}`.trim();
        }
      }
      const detailedMessage = `${financialMovementLabel(data.type)} ${formatMoney(data.amount)} - ${actionLabel} - إيصال ${receiptNumber}${clientName ? ` - عميل ${clientName}` : ''}`;
      await createSystemNotification(
        data.type === 'in' ? 'success' : 'warning',
        `حركة خزينة ${financialMovementLabel(data.type)}`,
        detailedMessage,
      );
    }

    broadcastDataChange('payments', 'create', id);
    broadcastDataChange('sales', 'update', data.saleId || undefined);
    broadcastDataChange('customers', 'update', data.customerId || undefined);
    broadcastDataChange('notifications', 'create');
    return res.status(201).json({ id, receiptNumber });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /payments/:id/reverse
router.post('/:id/reverse', requirePermission('payments:reverse'), async (req: AuthedRequest, res) => {
  const db = await dbPromise;
  const original = await db.get<any>(
    'SELECT * FROM payments WHERE id = ?',
    req.params.id,
  );
  if (!original) return res.status(404).json({ message: 'Payment not found' });
  if (original.status === 'voided') return res.status(409).json({ message: 'Payment is already voided' });
  if (original.void_ref || String(original.description || '').startsWith('Reverse of ')) {
    return res.status(409).json({ message: 'لا يمكن عكس حركة عكسية مرة أخرى.' });
  }
  if (original.reference_type === 'purchase_downpayment') {
    return res.status(409).json({
      message: 'لا يمكن عكس دفعة مقدمة لفاتورة شراء مباشرة من الخزينة حتى لا يختل رصيد المورد؛ يرجى تعديل أو حذف فاتورة الشراء نفسها.',
    });
  }
  if (original.reference_type === 'sale_return') {
    return res.status(409).json({
      message: 'لا يمكن عكس إيصال استرداد مرتجع مباشرة من الخزينة؛ الفاتورة المرتبطة ملغاة ومرتجعة بالفعل.',
    });
  }
  const isShareholderReceipt =
    String(original.receipt_number || '').toUpperCase().startsWith('RCPT-SH-') ||
    (original.reference_id
      ? Boolean(await db.get('SELECT 1 AS ok FROM shareholder_transactions WHERE id = ?', original.reference_id))
      : false);
  if (isShareholderReceipt) {
    return res.status(409).json({
      message: 'لا يمكن عكس حركة شريك مباشرة من الخزينة حتى لا تختل حسابات الشركاء؛ يرجى إلغاء أو حذف الحركة من شاشة الشركاء.',
    });
  }

  const now = new Date().toISOString();
  const todayCairo = cairoToday();
  const reverseId = uid();
  let receiptNumber = '';
  const reverseType = original.type === 'in' ? 'out' : 'in';

  try {
    if (req.user?.role !== 'admin' && (await isPeriodClosed(db, original.date) || await isPeriodClosed(db, todayCairo))) {
      return res.status(403).json({ message: 'لا يمكن عكس حركة مالية في تاريخ مغلق مالياً' });
    }
    await db.withTransaction(async (tx) => {
      const lockedOriginal = (await tx.get(
        'SELECT status, void_ref FROM payments WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
        req.params.id,
      )) as { status?: string; void_ref?: string | null } | undefined;
      if (!lockedOriginal || lockedOriginal.status === 'voided' || lockedOriginal.void_ref) {
        const conflictErr: any = new Error('Payment is already voided');
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      if (original.reference_type === 'internal_transfer' && original.reference_id) {
        const pairedLegs = (await tx.all(
          `SELECT * FROM payments WITH (UPDLOCK, ROWLOCK)
           WHERE reference_type = 'internal_transfer'
             AND reference_id = ?
             AND (status IS NULL OR status != 'voided')`,
          original.reference_id,
        )) as any[];
        for (const leg of pairedLegs) {
          const contraId = leg.id === original.id ? reverseId : uid();
          const contraReceipt = await nextReceiptNumber(tx);
          if (leg.id === original.id) {
            receiptNumber = contraReceipt;
          }
          const legReverseType = leg.type === 'in' ? 'out' : 'in';
          await tx.run(
            `INSERT INTO payments (
              id, type, amount, sale_id, installment_id, description, date, receipt_number, status, void_ref, approved_by, channel,
              reference_id, reference_type, customer_id, supplier_id, invoice_number, affects_customer_balance,
              created_by, created_at
            ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'voided', ?, ?, ?, ?, 'internal_transfer', NULL, NULL, NULL, 0, ?, ?)`,
            contraId,
            legReverseType,
            leg.amount,
            `Reverse of ${leg.description}`,
            todayCairo,
            contraReceipt,
            leg.id,
            req.user?.name || 'system',
            leg.channel || 'cash',
            leg.reference_id,
            req.user?.name || 'system',
            now,
          );
          await tx.run(
            "UPDATE payments SET status = 'voided', void_ref = ?, approved_by = ? WHERE id = ?",
            contraId,
            req.user?.name || 'system',
            leg.id,
          );
        }
        return;
      }

      receiptNumber = await nextReceiptNumber(tx);
      // 1. If reversing any payment linked to a sale, lock the sale row and enforce invariants
      let isEarlySettlementReversal = false;
      let restoredEarlyRemaining = 0;
      const isDownPaymentReversal = !(original.affects_customer_balance === 1 || original.affects_customer_balance === true);

      if (original.sale_id) {
        const linkedSale = (await tx.get(
          'SELECT id, status, discount, total, paid, remaining, notes FROM sales WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
          original.sale_id,
        )) as { id: string; status: string; discount: number; total: number; paid: number; remaining: number; notes?: string | null } | undefined;

        if (linkedSale && linkedSale.status === 'cancelled') {
          throw Object.assign(
            new Error('لا يمكن عكس أي إيصال مرتبط بفاتورة ملغاة أو مرتجعة حفاظاً على رصيد الخزينة.'),
            { statusCode: 409 },
          );
        }

        if (linkedSale && String(linkedSale.notes || '').includes('تم التنازل عن المتبقي')) {
          throw Object.assign(new Error('لا يمكن عكس دفعة على عقد تم التنازل عنه لعميل آخر حفاظاً على سلامة الأرصدة.'), { statusCode: 409 });
        }

        if (original.type === 'in' && isDownPaymentReversal) {
          const isPenaltyReceipt =
            original.reference_type === 'sale' && String(original.description || '').includes('غرامة');
          throw Object.assign(
            new Error(
              isPenaltyReceipt
                ? 'لا يمكن عكس غرامة الترحيل مباشرة من الخزينة؛ يرجى استخدام زر التراجع عن الترحيل في تفاصيل التعاقد.'
                : 'لا يمكن عكس الدفعة المقدمة أو إيصال البيع النقدي مباشرة من الخزينة؛ يرجى تنفيذ مرتجع أو إلغاء الفاتورة من سجل التعاقدات.',
            ),
            { statusCode: 409 },
          );
        }

        if (original.type === 'in' && !isDownPaymentReversal) {
          const descStr = String(original.description || '');
          const isActualEarlySettlementPayment =
            !original.installment_id &&
            (descStr.includes('سداد مبكر') || descStr.includes('تكييش') || descStr.includes('تصفية'));

          if (linkedSale && linkedSale.status === 'settled_early' && !isActualEarlySettlementPayment) {
            throw Object.assign(
              new Error('لا يمكن عكس قسط عادي لفاتورة تم تكييشها وتصفيتها بالفعل؛ يرجى عكس إيصال التكييش والتصفية أولاً.'),
              { statusCode: 409 },
            );
          }

          if (linkedSale && linkedSale.status === 'settled_early' && isActualEarlySettlementPayment) {
            isEarlySettlementReversal = true;
            // 1. Reopen all early settled schedules (works safely even if sale has 0 schedule rows)
            await tx.run(
              `UPDATE installment_schedules
               SET status = CASE WHEN paid_amount > 0 THEN 'partial' ELSE 'unpaid' END,
                   paid_at = CASE WHEN paid_amount > 0 THEN paid_at ELSE NULL END
               WHERE sale_id = ? AND status = 'settled_early'`,
              original.sale_id,
            );

            // 2. Restore exact paid, remaining, and original pre-settlement discount
            const restoredPaid = Math.max(0, roundMoney(Number(linkedSale.paid || 0) - Number(original.amount || 0)));
            restoredEarlyRemaining = Math.max(0, roundMoney(Number(linkedSale.total || 0) - restoredPaid));
            const settlementDiscountToRevert = Math.max(
              0,
              roundMoney(restoredEarlyRemaining - Number(original.amount || 0)),
            );
            const restoredDiscount = Math.max(
              0,
              roundMoney(Number(linkedSale.discount || 0) - settlementDiscountToRevert),
            );

            await tx.run(
              `UPDATE sales
               SET paid = ?,
                   remaining = ?,
                   discount = ?,
                   locked = 0,
                   status = CASE WHEN ? <= 0.01 THEN 'completed' ELSE 'pending' END,
                   last_edited_by = ?,
                   last_edited_at = ?
               WHERE id = ?`,
              restoredPaid,
              restoredEarlyRemaining,
              restoredDiscount,
              restoredEarlyRemaining,
              req.user?.name || 'system',
              now,
              original.sale_id,
            );
          } else {
          await tx.run(
            `UPDATE sales
             SET paid = CASE WHEN paid - ? < 0 THEN 0 ELSE paid - ? END,
                 remaining = CASE WHEN remaining + ? > total THEN total ELSE remaining + ? END,
                 locked = CASE WHEN (paid - ?) <= 0 THEN 0 ELSE 1 END,
                 status = CASE WHEN (paid - ?) >= total THEN 'completed' ELSE 'pending' END
             WHERE id = ?`,
            original.amount,
            original.amount,
            original.amount,
            original.amount,
            original.amount,
            original.amount,
            original.sale_id,
          );

          // Revert schedules
          if (original.installment_id) {
            const schedule = (await tx.get(
              'SELECT id, paid_amount, month_index, sale_id FROM installment_schedules WHERE id = ?',
              original.installment_id,
            )) as { id: string; paid_amount: number; month_index: number; sale_id: string } | undefined;
            if (schedule) {
              const targetRevert = Math.min(Number(schedule.paid_amount || 0), Number(original.amount || 0));
              const nextPaidAmount = Math.max(0, Number((schedule.paid_amount - targetRevert).toFixed(2)));
              const scheduleStatus = nextPaidAmount <= 0 ? 'unpaid' : 'partial';
              const latestPayment = nextPaidAmount > 0 ? ((await tx.get(
                'SELECT date FROM payments WHERE sale_id = ? AND status = \'posted\' AND id <> ? ORDER BY date DESC',
                schedule.sale_id,
                original.id,
              )) as { date: string } | undefined) : null;
              await tx.run(
                `UPDATE installment_schedules
                 SET paid_amount = ?,
                     status = ?,
                     paid_at = ?
                 WHERE id = ?`,
                nextPaidAmount,
                scheduleStatus,
                latestPayment ? latestPayment.date : null,
                original.installment_id,
              );

              // Also revert any cascaded surplus on subsequent installments
              let surplusRevert = Number((Number(original.amount || 0) - targetRevert).toFixed(2));
              if (surplusRevert > 0.005) {
                const subsequentPaid = (await tx.all(
                  'SELECT id, paid_amount, sale_id FROM installment_schedules WHERE sale_id = ? AND month_index > ? AND paid_amount > 0 ORDER BY month_index DESC',
                  schedule.sale_id,
                  schedule.month_index,
                )) as { id: string; paid_amount: number; sale_id: string }[];
                for (const nextSch of subsequentPaid) {
                  if (surplusRevert <= 0) break;
                  const applied = Math.min(Number(nextSch.paid_amount || 0), surplusRevert);
                  const nextSubPaid = Math.max(0, Number((nextSch.paid_amount - applied).toFixed(2)));
                  surplusRevert = Number((surplusRevert - applied).toFixed(2));
                  const latestSubPay = nextSubPaid > 0 ? ((await tx.get(
                    'SELECT date FROM payments WHERE sale_id = ? AND status = \'posted\' AND id <> ? ORDER BY date DESC',
                    nextSch.sale_id,
                    original.id,
                  )) as { date: string } | undefined) : null;
                  await tx.run(
                    `UPDATE installment_schedules
                     SET paid_amount = ?,
                         status = ?,
                         paid_at = ?
                     WHERE id = ?`,
                    nextSubPaid,
                    nextSubPaid <= 0 ? 'unpaid' : 'partial',
                    latestSubPay ? latestSubPay.date : null,
                    nextSch.id,
                  );
                }
              }
            }
          } else {
            // Auto-revert schedules in reverse order (month_index DESC)
            const schedules = (await tx.all(
              'SELECT id, paid_amount, sale_id FROM installment_schedules WHERE sale_id = ? AND paid_amount > 0 ORDER BY month_index DESC',
              original.sale_id,
            )) as { id: string; paid_amount: number; sale_id: string }[];
            let remainingRevert = original.amount;
            for (const sch of schedules) {
              if (remainingRevert <= 0) break;
              const applied = Math.min(sch.paid_amount, remainingRevert);
              const nextPaidAmount = Number((sch.paid_amount - applied).toFixed(2));
              remainingRevert = Number((remainingRevert - applied).toFixed(2));

              const latestPayment = nextPaidAmount > 0 ? ((await tx.get(
                'SELECT date FROM payments WHERE sale_id = ? AND status = \'posted\' AND id <> ? ORDER BY date DESC',
                sch.sale_id,
                original.id,
              )) as { date: string } | undefined) : null;

              await tx.run(
                `UPDATE installment_schedules
                 SET paid_amount = ?,
                     status = ?,
                     paid_at = ?
                 WHERE id = ?`,
                nextPaidAmount,
                nextPaidAmount <= 0 ? 'unpaid' : 'partial',
                latestPayment ? latestPayment.date : null,
                sch.id,
              );
            }
          }
        }
        }
      }

      // 2. Revert Customer Balance (outgoing reverse payment increases debtor balance)
      if (original.type === 'in' && original.customer_id && original.affects_customer_balance) {
        const revertBalanceAmount = isEarlySettlementReversal && restoredEarlyRemaining > 0
          ? restoredEarlyRemaining
          : original.amount;

        await tx.run(
          `UPDATE customers
           SET balance = balance + ?,
               updated_at = ?
           WHERE id = ?`,
          revertBalanceAmount,
          now,
          original.customer_id,
        );
      }

      // 3. Revert Supplier Balance & reverse-allocate LIFO onto purchases so purchases.remaining stays synchronized
      const revSupplierId = original.supplier_id || (original.reference_type === 'supplier' ? original.reference_id : null);
      if (revSupplierId) {
        if (original.type === 'out') {
          await tx.run(
            `UPDATE suppliers
             SET balance = ROUND(balance + ?, 2),
                 updated_at = ?
             WHERE id = ?`,
            original.amount,
            now,
            revSupplierId,
          );

          const paidPurchases = (await tx.all(
            `SELECT id, total, paid, remaining
             FROM purchases WITH (UPDLOCK, ROWLOCK)
             WHERE supplier_id = ? AND status <> 'cancelled' AND paid > 0
             ORDER BY date DESC, created_at DESC`,
            revSupplierId,
          )) as Array<{ id: string; total: number; paid: number; remaining: number }>;

          let toRevert = roundMoney(original.amount);
          for (const po of paidPurchases) {
            if (toRevert <= 0.005) break;
            const poPaid = roundMoney(Number(po.paid || 0));
            const applied = roundMoney(Math.min(poPaid, toRevert));
            if (applied <= 0) continue;
            const nextPaid = roundMoney(Math.max(0, poPaid - applied));
            const nextRem = roundMoney(Math.min(Number(po.total || 0), Number(po.remaining || 0) + applied));
            await tx.run(
              "UPDATE purchases SET paid = ?, remaining = ?, status = CASE WHEN ? <= 0.01 THEN 'completed' ELSE 'pending' END WHERE id = ?",
              nextPaid,
              nextRem,
              nextRem,
              po.id,
            );
            toRevert = roundMoney(toRevert - applied);
          }
        } else if (original.type === 'in') {
          await tx.run(
            `UPDATE suppliers
             SET balance = ROUND(balance - ?, 2),
                 updated_at = ?
             WHERE id = ?`,
            original.amount,
            now,
            revSupplierId,
          );
        }
      }

      // 3b. If reversing an expense payment, also delete the linked expense row so profit & balance sheet stay reconciled
      if (original.type === 'out' && original.reference_type === 'expense' && original.reference_id) {
        await tx.run('DELETE FROM expenses WHERE id = ?', original.reference_id);
      }

      // 4. Create voided contra-entry audit log (status='voided' prevents 2x subtraction in treasury totals since original is also marked voided)
      await tx.run(
        `INSERT INTO payments (
          id, type, amount, sale_id, installment_id, description, date, receipt_number, status, void_ref, approved_by, channel,
          reference_id, reference_type, customer_id, supplier_id, invoice_number, affects_customer_balance,
          created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'voided', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        reverseId,
        reverseType,
        original.amount,
        original.sale_id || null,
        original.installment_id || null,
        `Reverse of ${original.description}`,
        todayCairo,
        receiptNumber,
        original.id,
        req.user?.name || 'system',
        original.channel || 'other',
        original.reference_id || null,
        original.reference_type || 'other',
        original.customer_id || null,
        original.supplier_id || null,
        original.invoice_number || null,
        (original.affects_customer_balance === 1 || original.affects_customer_balance === true) ? 1 : 0,
        req.user?.name || 'system',
        now,
      );

      // 5. Update original payment status to voided
      await tx.run(
        'UPDATE payments SET status = \'voided\', void_ref = ?, approved_by = ? WHERE id = ?',
        reverseId,
        req.user?.name || 'system',
        original.id,
      );
    });

    await audit('payment.reverse', 'payment', original.id, req.user?.name || 'system', { reverseId });
    await createSystemNotification(
      reverseType === 'in' ? 'success' : 'warning',
      'عكس حركة مالية',
      `${financialMovementLabel(reverseType)} ${formatMoney(original.amount)} لعكس الإيصال ${original.receipt_number || original.id} - إيصال ${receiptNumber}`,
    );
    broadcastDataChange('payments', 'update', original.id);
    if (original.sale_id) broadcastDataChange('sales', 'update', original.sale_id);
    if (original.customer_id) broadcastDataChange('customers', 'update', original.customer_id);
    if (original.supplier_id) broadcastDataChange('suppliers', 'update', original.supplier_id);
    return res.json({ message: 'Reversed', reverseId });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

const editInstallmentPaymentSchema = z.object({
  amount: z.number().positive(),
  date: z.string().min(8),
  description: z.string().min(1).optional(),
});

// PATCH /payments/:id — Admin-only metadata edit (date/description); amount edits are blocked in favor of immutable reversal
router.patch('/:id', requireAdmin, async (req: AuthedRequest, res) => {
  const parsed = editInstallmentPaymentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid payment edit payload', issues: parsed.error.issues });
  }

  const db = await dbPromise;
  const original = await db.get<any>('SELECT * FROM payments WHERE id = ?', req.params.id);
  if (!original) return res.status(404).json({ message: 'Payment not found' });
  if (original.status === 'voided') return res.status(409).json({ message: 'لا يمكن تعديل حركة ملغاة.' });
  if (original.void_ref || String(original.description || '').startsWith('Reverse of ')) {
    return res.status(409).json({ message: 'لا يمكن تعديل حركة عكسية.' });
  }
  const affectsBalance = original.affects_customer_balance === 1 || original.affects_customer_balance === true;
  if (original.type !== 'in' || !original.sale_id || !affectsBalance) {
    return res.status(400).json({ message: 'التعديل المباشر متاح لحركات سداد الأقساط فقط.' });
  }

  const newAmount = roundMoney(parsed.data.amount);
  let newDate = '';
  try {
    newDate = parseDateInput(parsed.data.date);
  } catch (e) {
    return res.status(400).json({ message: e instanceof Error ? e.message : 'صيغة التاريخ غير صالحة' });
  }
  const newDescription = parsed.data.description?.trim() || original.description;
  const oldAmount = roundMoney(Number(original.amount || 0));
  const delta = roundMoney(newAmount - oldAmount);
  const now = new Date().toISOString();

  if (Math.abs(delta) > 0.001) {
    return res.status(403).json({
      message: 'لا يمكن تعديل مبلغ إيصال مرحّل مباشرة حفاظاً على سلامة الخزينة؛ يرجى عكس الإيصال وتسجيل إيصال جديد بالمبلغ الصحيح.',
    });
  }

  if (!original.installment_id && delta !== 0) {
    return res.status(400).json({
      message: 'لا يمكن تعديل مبلغ إيصال غير مرتبط بقسط محدد مباشرة؛ يرجى عكس الإيصال وتسجيل إيصال جديد لضمان تطابق جدول الأقساط.',
    });
  }

  if (String(original.created_by || '') === 'import' && delta !== 0) {
    return res.status(400).json({
      message: 'لا يمكن تعديل مبلغ إيصال تاريخي مستورد من النظام القديم حتى لا يختل رصيد الخزينة. يمكنك إلغاء الإيصال أو تسجيل سداد جديد.',
    });
  }

  if (req.user?.role !== 'admin') {
    const oldDate = String(original.date || '').slice(0, 10);
    if ((oldDate && await isPeriodClosed(db, oldDate)) || await isPeriodClosed(db, newDate)) {
      return res.status(403).json({ message: 'لا يمكن تعديل حركة في فترة مغلقة مالياً.' });
    }
  }

  try {
    let lockedOldAmount = oldAmount;
    await db.withTransaction(async (tx: any) => {
      const lockedPayment = await tx.get('SELECT * FROM payments WITH (UPDLOCK, ROWLOCK) WHERE id = ?', req.params.id);
      if (!lockedPayment || lockedPayment.status === 'voided') {
        throw new Error('لا يمكن تعديل حركة غير موجودة أو ملغاة.');
      }
      lockedOldAmount = roundMoney(Number(lockedPayment.amount || 0));
      const liveDelta = roundMoney(newAmount - lockedOldAmount);

      const sale = await tx.get('SELECT * FROM sales WITH (UPDLOCK, ROWLOCK) WHERE id = ?', lockedPayment.sale_id);
      if (!sale) throw new Error('الفاتورة المرتبطة غير موجودة.');
      if (sale.status === 'cancelled') {
        throw Object.assign(new Error('لا يمكن تعديل دفعة على عقد ملغى أو مرتجع.'), { statusCode: 409 });
      }
      if (sale.status === 'settled_early') {
        throw Object.assign(
          new Error('لا يمكن تعديل إيصال على فاتورة تم تكييشها وتصفيتها بالفعل؛ يرجى عكس إيصال التكييش أولاً إن لزم الأمر.'),
          { statusCode: 409 },
        );
      }
      if (String(sale.notes || '').includes('تم التنازل عن المتبقي')) {
        throw Object.assign(new Error('لا يمكن تعديل دفعة على عقد تم التنازل عنه لعميل آخر حفاظاً على سلامة الأرصدة.'), { statusCode: 409 });
      }

      if (liveDelta !== 0) {
        if (liveDelta > roundMoney(Number(sale.remaining || 0)) + 0.01) {
          throw new Error('المبلغ الجديد يتجاوز الرصيد المتبقي على الفاتورة.');
        }

        if (lockedPayment.installment_id && liveDelta > 0) {
          const checkSch = await tx.get(
            'SELECT amount, paid_amount FROM installment_schedules WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
            lockedPayment.installment_id
          );
          if (checkSch) {
            const schedAmount = roundMoney(Number(checkSch.amount || 0));
            const projectedPaid = roundMoney(Number(checkSch.paid_amount || 0) + liveDelta);
            if (projectedPaid > schedAmount + 0.01) {
              throw new Error(
                `لا يمكن زيادة التعديل عن قيمة هذا القسط (${schedAmount}). لتحصيل مبلغ أكبر يرجى تسجيل دفعة جديدة لترحيل الفائض تلقائياً.`,
              );
            }
          }
        }

        const nextPaid = roundMoney(Math.max(0, Number(sale.paid || 0) + liveDelta));
        const nextRemaining = roundMoney(Math.max(0, Number(sale.remaining || 0) - liveDelta));
        const nextStatus = sale.status === 'settled_early' ? 'settled_early' : nextRemaining <= 0.01 ? 'completed' : 'pending';

        await tx.run(
          'UPDATE sales SET paid = ?, remaining = ?, status = ? WHERE id = ?',
          nextPaid,
          nextRemaining,
          nextStatus,
          sale.id
        );

        if (lockedPayment.customer_id) {
          await tx.run(
            'UPDATE customers SET balance = ROUND(balance - ?, 2), updated_at = ? WHERE id = ?',
            liveDelta,
            now,
            lockedPayment.customer_id
          );
        }

        if (lockedPayment.installment_id) {
          const schedule = await tx.get(
            'SELECT * FROM installment_schedules WITH (UPDLOCK, ROWLOCK) WHERE id = ?',
            lockedPayment.installment_id
          );
          if (schedule) {
            const schedAmount = roundMoney(Number(schedule.amount || 0));
            const nextSchedPaid = roundMoney(
              Math.max(0, Math.min(schedAmount, Number(schedule.paid_amount || 0) + liveDelta))
            );
            const nextSchedStatus =
              nextSchedPaid >= schedAmount - 0.01
                ? 'paid'
                : nextSchedPaid > 0.01
                  ? 'partial'
                  : 'unpaid';
            await tx.run(
              'UPDATE installment_schedules SET paid_amount = ?, status = ?, paid_at = ? WHERE id = ?',
              nextSchedPaid,
              nextSchedStatus,
              nextSchedPaid > 0 ? newDate : null,
              schedule.id
            );
          }
        }
      } else if (lockedPayment.installment_id) {
        await tx.run(
          'UPDATE installment_schedules SET paid_at = ? WHERE id = ? AND paid_amount > 0',
          newDate,
          lockedPayment.installment_id
        );
      }

      await tx.run(
        'UPDATE payments SET amount = ?, date = ?, description = ?, approved_by = ? WHERE id = ?',
        newAmount,
        newDate,
        newDescription,
        req.user?.name || 'system',
        lockedPayment.id
      );
    });

    await audit('payment.update', 'payment', original.id, req.user?.name || 'system', {
      oldAmount: lockedOldAmount,
      newAmount,
      newDate,
    });
    broadcastDataChange('payments', 'update', original.id);
    if (original.sale_id) broadcastDataChange('sales', 'update', original.sale_id);
    return res.json({ message: 'Updated' });
  } catch (error: any) {
    return sendRouteError(res, error, 'تعذر تحديث بيانات الحركة المالية.');
  }
});

export default router;






