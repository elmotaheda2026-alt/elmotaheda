import { Router } from 'express';
import { dbPromise } from '../db.js';
import { requireAnyPermission, requireAuth } from '../middleware/auth.js';
import { formatDate, sendRouteError } from '../utils.js';

const router = Router();
router.use(requireAuth);

export interface DueCollectionRow {
  sale_id: string;
  invoice_number: string;
  customer_id: string;
  customer_name: string;
  customer_phone?: string;
  customer_address?: string;
  customer_number?: string;
  sales_rep_id?: string;
  sales_rep_name?: string;
  is_sued?: boolean | number;
  guarantors?: string;
  installment_id: string;
  month_index: number;
  installment_label: string;
  total_installments?: number;
  due_date: string;
  parsed_due_date?: Date | null;
  installment_amount: number;
  paid_amount?: number;
  remaining_amount: number;
  status: string;
  paid_at?: string;
  notes?: string | null;
  invoice_note?: string | null;
  effective_payment_date?: string | Date | null;
  last_payment_date?: string;
  parsed_last_payment_date?: Date | null;
  total_invoice_remaining?: number;
}

export type CollectionStatusFilter = 'unpaid' | 'paid' | 'all';
export type CollectionDateBasis = 'actual_payment' | 'due_date';

export async function getCollectionDues(params: {
  from?: string;
  to?: string;
  search?: string;
  salesRepId?: string;
  hideSued?: boolean;
  includeOverdue?: boolean;
  strictDate?: boolean;
  statusFilter?: CollectionStatusFilter;
  dateBasis?: CollectionDateBasis;
}) {
  const db = await dbPromise;

  const from = (params.from || '').trim();
  const to = (params.to || '').trim();
  const search = (params.search || '').trim();
  const salesRepId = (params.salesRepId || '').trim();
  const hideSued = Boolean(params.hideSued);
  const statusFilter: CollectionStatusFilter = params.statusFilter || 'unpaid';
  const dateBasis: CollectionDateBasis = params.dateBasis || 'actual_payment';

  // includeOverdue only applies to unpaid/open installments
  const includeOverdue = Boolean(params.includeOverdue) && !params.strictDate && statusFilter !== 'paid';

  const useActualPeriodPayments = statusFilter === 'paid' && dateBasis === 'actual_payment' && Boolean(from || to);

  // Build early-pushed predicates for Branch 1 (explicit installment_schedules)
  // so SQL Server filters rows BEFORE joining customers/NVARCHAR(MAX) guarantors and sorting.
  const b1Where: string[] = ["s.status NOT IN ('cancelled', 'settled_early')"];
  const b1Args: any[] = [];

  if (salesRepId && salesRepId !== 'all') {
    b1Where.push('s.sales_rep_id = ?');
    b1Args.push(salesRepId);
  }
  if (hideSued) {
    b1Where.push('ISNULL(c.is_sued, 0) = 0');
  }
  if (search) {
    b1Where.push(
      "(s.customer_name LIKE ? OR s.invoice_number LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR COALESCE(c.national_id, N'') LIKE ? OR COALESCE(c.guarantors, N'') LIKE ?)"
    );
    b1Args.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  if (statusFilter === 'unpaid') {
    b1Where.push("sch.status NOT IN ('paid', 'settled_early')");
    b1Where.push('(sch.amount - sch.paid_amount) >= 1.0');
    if (includeOverdue) {
      if (to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) IS NULL OR TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(to);
      }
    } else {
      if (from && to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?) AND TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(from, to);
      } else if (from) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?))');
        b1Args.push(from);
      } else if (to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(to);
      }
    }
  } else if (statusFilter === 'paid') {
    if (useActualPeriodPayments) {
      b1Where.push("(p_inst_period.installment_id IS NOT NULL OR sch.paid_amount > 0.01 OR sch.status IN ('paid', 'partial', 'settled_early') OR (sch.amount - sch.paid_amount) < 1.0)");
    } else {
      b1Where.push("(sch.paid_amount > 0.01 OR sch.status IN ('paid', 'partial', 'settled_early') OR (sch.amount - sch.paid_amount) < 1.0)");
    }
    if (dateBasis !== 'actual_payment') {
      if (from && to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?) AND TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(from, to);
      } else if (from) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?))');
        b1Args.push(from);
      } else if (to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(to);
      }
    }
  } else if (dateBasis === 'due_date') {
    if (includeOverdue) {
      if (from && to) {
        b1Where.push("((sch.status = 'paid' AND TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?) AND TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?)) OR (sch.status <> 'paid' AND (TRY_CONVERT(date, sch.due_date) IS NULL OR TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))))");
        b1Args.push(from, to, to);
      } else if (to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) IS NULL OR TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(to);
      }
    } else {
      if (from && to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?) AND TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(from, to);
      } else if (from) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) >= TRY_CONVERT(date, ?))');
        b1Args.push(from);
      } else if (to) {
        b1Where.push('(TRY_CONVERT(date, sch.due_date) <= TRY_CONVERT(date, ?))');
        b1Args.push(to);
      }
    }
  }

  // Build early-pushed predicates for Branch 2 (legacy/open sales without explicit schedules)
  const b2Where: string[] = [
    "s.status NOT IN ('cancelled', 'settled_early')",
    "(s.payment_method = 'installment' OR s.remaining >= 1.0)",
    'sss.sale_id IS NULL',
  ];
  const b2Args: any[] = [];
  if (salesRepId && salesRepId !== 'all') {
    b2Where.push('s.sales_rep_id = ?');
    b2Args.push(salesRepId);
  }
  if (hideSued) {
    b2Where.push('ISNULL(c.is_sued, 0) = 0');
  }
  if (search) {
    b2Where.push(
      "(s.customer_name LIKE ? OR s.invoice_number LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR COALESCE(c.national_id, N'') LIKE ? OR COALESCE(c.guarantors, N'') LIKE ?)"
    );
    b2Args.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  // Outer WHERE only needs the residual predicates that depend on computed effective_payment_date / Branch 2 status
  const outerWhereParts: string[] = [];
  const outerArgs: any[] = [];

  if (statusFilter === 'unpaid') {
    outerWhereParts.push("status NOT IN ('paid', 'settled_early')");
    outerWhereParts.push('remaining_amount >= 1.0');
    if (includeOverdue) {
      if (to) {
        outerWhereParts.push('(parsed_due_date IS NULL OR parsed_due_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(to);
      }
    } else {
      if (from && to) {
        outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?) AND parsed_due_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(from, to);
      } else if (from) {
        outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?))');
        outerArgs.push(from);
      } else if (to) {
        outerWhereParts.push('(parsed_due_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(to);
      }
    }
  } else if (statusFilter === 'paid') {
    outerWhereParts.push("(paid_amount > 0.01 OR status IN ('paid', 'partial', 'settled_early') OR remaining_amount < 1.0)");
    if (dateBasis === 'actual_payment') {
      if (from && to) {
        outerWhereParts.push('(effective_payment_date >= TRY_CONVERT(date, ?) AND effective_payment_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(from, to);
      } else if (from) {
        outerWhereParts.push('(effective_payment_date >= TRY_CONVERT(date, ?))');
        outerArgs.push(from);
      } else if (to) {
        outerWhereParts.push('(effective_payment_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(to);
      }
    } else {
      if (from && to) {
        outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?) AND parsed_due_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(from, to);
      } else if (from) {
        outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?))');
        outerArgs.push(from);
      } else if (to) {
        outerWhereParts.push('(parsed_due_date <= TRY_CONVERT(date, ?))');
        outerArgs.push(to);
      }
    }
  } else {
    if (dateBasis === 'due_date') {
      if (includeOverdue) {
        if (from && to) {
          outerWhereParts.push("((status = 'paid' AND parsed_due_date >= TRY_CONVERT(date, ?) AND parsed_due_date <= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND (parsed_due_date IS NULL OR parsed_due_date <= TRY_CONVERT(date, ?))))");
          outerArgs.push(from, to, to);
        } else if (to) {
          outerWhereParts.push('(parsed_due_date IS NULL OR parsed_due_date <= TRY_CONVERT(date, ?))');
          outerArgs.push(to);
        }
      } else {
        if (from && to) {
          outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?) AND parsed_due_date <= TRY_CONVERT(date, ?))');
          outerArgs.push(from, to);
        } else if (from) {
          outerWhereParts.push('(parsed_due_date >= TRY_CONVERT(date, ?))');
          outerArgs.push(from);
        } else if (to) {
          outerWhereParts.push('(parsed_due_date <= TRY_CONVERT(date, ?))');
          outerArgs.push(to);
        }
      }
    } else {
      if (includeOverdue) {
        if (from && to) {
          outerWhereParts.push("((status = 'paid' AND effective_payment_date >= TRY_CONVERT(date, ?) AND effective_payment_date <= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND (parsed_due_date IS NULL OR parsed_due_date <= TRY_CONVERT(date, ?))))");
          outerArgs.push(from, to, to);
        } else if (to) {
          outerWhereParts.push("((status = 'paid' AND effective_payment_date <= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND (parsed_due_date IS NULL OR parsed_due_date <= TRY_CONVERT(date, ?))))");
          outerArgs.push(to, to);
        }
      } else {
        if (from && to) {
          outerWhereParts.push("((status = 'paid' AND effective_payment_date >= TRY_CONVERT(date, ?) AND effective_payment_date <= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND parsed_due_date >= TRY_CONVERT(date, ?) AND parsed_due_date <= TRY_CONVERT(date, ?)))");
          outerArgs.push(from, to, from, to);
        } else if (from) {
          outerWhereParts.push("((status = 'paid' AND effective_payment_date >= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND parsed_due_date >= TRY_CONVERT(date, ?)))");
          outerArgs.push(from, from);
        } else if (to) {
          outerWhereParts.push("((status = 'paid' AND effective_payment_date <= TRY_CONVERT(date, ?)) OR (status <> 'paid' AND parsed_due_date <= TRY_CONVERT(date, ?)))");
          outerArgs.push(to, to);
        }
      }
    }
  }

  const cteArgs: any[] = [];
  const periodPayConds: string[] = [];
  if (useActualPeriodPayments) {
    if (from) {
      periodPayConds.push('TRY_CONVERT(date, date) >= TRY_CONVERT(date, ?)');
      cteArgs.push(from);
    }
    if (to) {
      periodPayConds.push('TRY_CONVERT(date, date) <= TRY_CONVERT(date, ?)');
      cteArgs.push(to);
    }
  }
  const periodPayWhereSql = periodPayConds.length > 0 ? ` AND ${periodPayConds.join(' AND ')}` : '';

  const paidAmountExpr = useActualPeriodPayments
    ? 'CASE WHEN p_inst_any.installment_id IS NOT NULL THEN COALESCE(p_inst_period.period_paid_amount, 0) ELSE sch.paid_amount END'
    : 'sch.paid_amount';
  const paidAtExpr = useActualPeriodPayments
    ? 'CASE WHEN p_inst_any.installment_id IS NOT NULL THEN CONVERT(varchar(10), p_inst_period.period_last_paid_date, 23) ELSE sch.paid_at END'
    : 'sch.paid_at';
  const effectivePayDateExpr = useActualPeriodPayments
    ? `CASE WHEN p_inst_any.installment_id IS NOT NULL THEN p_inst_period.period_last_paid_date ELSE COALESCE(
          TRY_CONVERT(date, sch.paid_at),
          TRY_CONVERT(date, p_sale.last_payment_by_sale),
          TRY_CONVERT(date, p_cust.last_payment_by_customer),
          TRY_CONVERT(date, sss.last_sch_paid_at),
          TRY_CONVERT(date, s.installment_start_date),
          TRY_CONVERT(date, s.date)
        ) END`
    : `COALESCE(
          TRY_CONVERT(date, sch.paid_at),
          TRY_CONVERT(date, p_sale.last_payment_by_sale),
          TRY_CONVERT(date, p_cust.last_payment_by_customer),
          TRY_CONVERT(date, sss.last_sch_paid_at),
          TRY_CONVERT(date, s.installment_start_date),
          TRY_CONVERT(date, s.date)
        )`;

  const periodPaymentCtes = useActualPeriodPayments
    ? `,
    PeriodPayAny AS (
      SELECT installment_id
      FROM payments WITH (NOLOCK)
      WHERE status = 'posted' AND type = 'in' AND COALESCE(affects_customer_balance, 1) = 1 AND installment_id IS NOT NULL
      GROUP BY installment_id
    ),
    PeriodPayWindow AS (
      SELECT installment_id, SUM(amount) AS period_paid_amount, MAX(TRY_CONVERT(date, date)) AS period_last_paid_date
      FROM payments WITH (NOLOCK)
      WHERE status = 'posted' AND type = 'in' AND COALESCE(affects_customer_balance, 1) = 1 AND installment_id IS NOT NULL${periodPayWhereSql}
      GROUP BY installment_id
    )`
    : '';

  const periodPaymentJoins = useActualPeriodPayments
    ? `
      LEFT JOIN PeriodPayAny p_inst_any ON p_inst_any.installment_id = sch.id
      LEFT JOIN PeriodPayWindow p_inst_period ON p_inst_period.installment_id = sch.id`
    : '';

  const query = `
    WITH SaleScheduleStats AS (
      SELECT
        sale_id,
        COUNT(*) AS total_installments,
        MAX(CASE WHEN status = 'paid' AND paid_at IS NOT NULL THEN paid_at END) AS last_sch_paid_at
      FROM installment_schedules WITH (NOLOCK)
      GROUP BY sale_id
    ),
    PayBySale AS (
      SELECT sale_id, MAX(date) AS last_payment_by_sale
      FROM payments WITH (NOLOCK)
      WHERE status = 'posted' AND type = 'in' AND sale_id IS NOT NULL
      GROUP BY sale_id
    ),
    PayByCust AS (
      SELECT customer_id, MAX(date) AS last_payment_by_customer
      FROM payments WITH (NOLOCK)
      WHERE status = 'posted' AND type = 'in' AND customer_id IS NOT NULL
      GROUP BY customer_id
    )${periodPaymentCtes},
    AllDues AS (
      -- 1. Explicit installment schedules (pre-filtered before joining large columns/sorting)
      SELECT
        s.id AS sale_id,
        s.invoice_number,
        s.customer_id,
        s.customer_name,
        c.phone AS customer_phone,
        c.address AS customer_address,
        c.customer_number,
        c.national_id AS customer_national_id,
        s.sales_rep_id,
        s.sales_rep_name,
        c.is_sued,
        c.guarantors,
        sch.id AS installment_id,
        sch.month_index,
        N'القسط ' + CAST(sch.month_index AS NVARCHAR(10)) AS installment_label,
        ISNULL(sss.total_installments, 0) AS total_installments,
        sch.due_date,
        TRY_CONVERT(date, sch.due_date) AS parsed_due_date,
        sch.amount AS installment_amount,
        ${paidAmountExpr} AS paid_amount,
        (sch.amount - sch.paid_amount) AS remaining_amount,
        sch.status,
        ${paidAtExpr} AS paid_at,
        sch.notes AS notes,
        s.collection_note AS invoice_note,
        ${effectivePayDateExpr} AS effective_payment_date,
        COALESCE(
          p_sale.last_payment_by_sale,
          p_cust.last_payment_by_customer,
          sss.last_sch_paid_at,
          sch.paid_at,
          CASE WHEN s.paid > 0 THEN COALESCE(s.installment_start_date, s.date, s.created_at) ELSE NULL END
        ) AS last_payment_date,
        TRY_CONVERT(date, COALESCE(
          p_sale.last_payment_by_sale,
          p_cust.last_payment_by_customer,
          sss.last_sch_paid_at,
          sch.paid_at,
          CASE WHEN s.paid > 0 THEN COALESCE(s.installment_start_date, s.date, s.created_at) ELSE NULL END
        )) AS parsed_last_payment_date,
        s.remaining AS total_invoice_remaining
      FROM installment_schedules sch WITH (NOLOCK)
      INNER JOIN sales s WITH (NOLOCK) ON s.id = sch.sale_id
      LEFT JOIN customers c WITH (NOLOCK) ON c.id = s.customer_id${periodPaymentJoins}
      LEFT JOIN SaleScheduleStats sss ON sss.sale_id = s.id
      LEFT JOIN PayBySale p_sale ON p_sale.sale_id = s.id
      LEFT JOIN PayByCust p_cust ON p_cust.customer_id = s.customer_id
      WHERE ${b1Where.join(' AND ')}

      UNION ALL

      -- 2. Open balance / sales with remaining > 0 without explicit installment schedules
      SELECT
        s.id AS sale_id,
        s.invoice_number,
        s.customer_id,
        s.customer_name,
        c.phone AS customer_phone,
        c.address AS customer_address,
        c.customer_number,
        c.national_id AS customer_national_id,
        s.sales_rep_id,
        s.sales_rep_name,
        c.is_sued,
        c.guarantors,
        s.id + N'-single' AS installment_id,
        1 AS month_index,
        N'القسط الشهري' AS installment_label,
        COALESCE(s.installment_months, 1) AS total_installments,
        COALESCE(s.installment_start_date, s.date, s.created_at) AS due_date,
        COALESCE(
          TRY_CONVERT(date, s.installment_start_date),
          TRY_CONVERT(date, s.date),
          TRY_CONVERT(date, s.created_at)
        ) AS parsed_due_date,
        COALESCE(s.monthly_installment_amount, s.total) AS installment_amount,
        CASE
          WHEN s.monthly_installment_amount > 0 AND s.paid > s.monthly_installment_amount THEN s.monthly_installment_amount
          ELSE s.paid
        END AS paid_amount,
        CASE
          WHEN s.monthly_installment_amount > 0 AND s.remaining < s.monthly_installment_amount THEN s.remaining
          WHEN s.monthly_installment_amount > 0 THEN s.monthly_installment_amount
          ELSE s.remaining
        END AS remaining_amount,
        CASE WHEN s.remaining < 1.0 THEN 'paid' WHEN s.paid > 0 THEN 'partial' ELSE 'unpaid' END AS status,
        NULL AS paid_at,
        NULL AS notes,
        s.collection_note AS invoice_note,
        COALESCE(
          TRY_CONVERT(date, p_sale.last_payment_by_sale),
          TRY_CONVERT(date, p_cust.last_payment_by_customer),
          TRY_CONVERT(date, s.date)
        ) AS effective_payment_date,
        COALESCE(
          p_sale.last_payment_by_sale,
          p_cust.last_payment_by_customer,
          CASE WHEN s.paid > 0 THEN COALESCE(s.installment_start_date, s.date, s.created_at) ELSE NULL END
        ) AS last_payment_date,
        TRY_CONVERT(date, COALESCE(
          p_sale.last_payment_by_sale,
          p_cust.last_payment_by_customer,
          CASE WHEN s.paid > 0 THEN COALESCE(s.installment_start_date, s.date, s.created_at) ELSE NULL END
        )) AS parsed_last_payment_date,
        s.remaining AS total_invoice_remaining
      FROM sales s WITH (NOLOCK)
      LEFT JOIN SaleScheduleStats sss ON sss.sale_id = s.id
      LEFT JOIN customers c WITH (NOLOCK) ON c.id = s.customer_id
      LEFT JOIN PayBySale p_sale ON p_sale.sale_id = s.id
      LEFT JOIN PayByCust p_cust ON p_cust.customer_id = s.customer_id
      WHERE ${b2Where.join(' AND ')}
    )
    SELECT *
    FROM AllDues
    ${outerWhereParts.length > 0 ? `WHERE ${outerWhereParts.join(' AND ')}` : ''}
    ORDER BY ${
      statusFilter === 'paid' && dateBasis === 'actual_payment'
        ? 'effective_payment_date DESC, customer_name ASC, month_index ASC'
        : 'parsed_due_date ASC, customer_name ASC, month_index ASC'
    }
    OPTION (RECOMPILE)
  `;

  const rows = await db.all<DueCollectionRow>(query, ...cteArgs, ...b1Args, ...b2Args, ...outerArgs);

  return rows.map((row) => {
    let parsedGuarantors: any[] = [null, null, null];
    if (row.guarantors) {
      try {
        parsedGuarantors = JSON.parse(row.guarantors);
      } catch (_) {}
    }

    const isoDueDate = row.parsed_due_date
      ? (row.parsed_due_date instanceof Date
          ? row.parsed_due_date.toISOString().slice(0, 10)
          : String(row.parsed_due_date).slice(0, 10))
      : formatDate(row.due_date);

    const isoLastPaymentDate = row.parsed_last_payment_date
      ? (row.parsed_last_payment_date instanceof Date
          ? row.parsed_last_payment_date.toISOString().slice(0, 10)
          : String(row.parsed_last_payment_date).slice(0, 10))
      : row.last_payment_date ? formatDate(row.last_payment_date) : undefined;

    const isoEffectivePaymentDate = row.effective_payment_date
      ? (row.effective_payment_date instanceof Date
          ? row.effective_payment_date.toISOString().slice(0, 10)
          : String(row.effective_payment_date).slice(0, 10))
      : undefined;

    return {
      saleId: row.sale_id,
      invoiceNumber: row.invoice_number,
      customerId: row.customer_id,
      customerName: row.customer_name,
      customerPhone: row.customer_phone || '-',
      customerAddress: row.customer_address || '-',
      customerNumber: row.customer_number || '',
      installmentId: row.installment_id,
      installmentLabel: row.installment_label,
      totalInstallments: Number(row.total_installments || 0),
      dueDate: isoDueDate,
      installmentAmount: Number(row.installment_amount),
      paidAmount: Number(row.paid_amount || (row.status === 'paid' ? row.installment_amount : (row.installment_amount - row.remaining_amount))),
      remainingAmount: Math.max(Number(row.remaining_amount), 0),
      status: row.status,
      paidAt: row.paid_at || isoEffectivePaymentDate || undefined,
      notes: row.notes || undefined,
      invoiceNote: row.invoice_note || undefined,
      guarantors: parsedGuarantors,
      salesRepId: row.sales_rep_id || undefined,
      salesRepName: row.sales_rep_name || undefined,
      isSued: row.is_sued === 1 || row.is_sued === true,
      lastPaymentDate: isoLastPaymentDate || undefined,
      totalInvoiceRemaining: Number(row.total_invoice_remaining || 0),
    };
  });
}

router.get('/', requireAnyPermission('payments:read', 'sales:read'), async (req, res) => {
  try {
    const data = await getCollectionDues({
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      salesRepId: typeof req.query.salesRepId === 'string' ? req.query.salesRepId : undefined,
      hideSued: String(req.query.hideSued) === 'true',
      includeOverdue: String(req.query.includeOverdue) === 'true',
      strictDate: String(req.query.strictDate) === 'true',
      statusFilter: typeof req.query.statusFilter === 'string' ? (req.query.statusFilter as CollectionStatusFilter) : undefined,
      dateBasis: typeof req.query.dateBasis === 'string' ? (req.query.dateBasis as CollectionDateBasis) : undefined,
    });
    return res.json(data);
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;

