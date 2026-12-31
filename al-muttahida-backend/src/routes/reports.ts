import { Router } from 'express';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAuth, requirePermission } from '../middleware/auth.js';
import { computeUnifiedProfitLedger } from '../financialEngine.js';
import { sendRouteError } from '../utils.js';

const router = Router();
router.use(requireAuth, requirePermission('reports:read'));

const dayMs = 86400000;

const cairoToday = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

router.get('/aging', async (req, res, next) => {
  try {
    const rawRefDate = String(req.query.date || cairoToday()).slice(0, 10);
    let referenceTime = new Date(`${rawRefDate}T12:00:00Z`).getTime();
    if (Number.isNaN(referenceTime)) {
      referenceTime = new Date(`${cairoToday()}T12:00:00Z`).getTime();
    }
    const db = await dbPromise;
    const schedules = await db.all<{
      sale_id: string;
      invoice_number: string;
      customer_name: string;
      due_date: string;
      amount: number;
      paid_amount: number;
    }>(
      `SELECT s.id as sale_id, s.invoice_number, s.customer_name, sch.due_date, sch.amount, sch.paid_amount
     FROM installment_schedules sch
     JOIN sales s ON s.id = sch.sale_id
     WHERE s.status NOT IN ('cancelled', 'completed', 'settled_early')
       AND sch.status NOT IN ('paid', 'settled_early')
       AND (sch.amount - sch.paid_amount) > 0`,
    );

    const scheduledRows = schedules
      .map((row) => {
        const dueTime = new Date(row.due_date).getTime();
        if (Number.isNaN(dueTime) || dueTime > referenceTime) return null;
        const dpd = Math.floor((referenceTime - dueTime) / dayMs);
        const bucket = dpd <= 30 ? '0-30' : dpd <= 60 ? '31-60' : dpd <= 90 ? '61-90' : '90+';
        return {
          saleId: row.sale_id,
          invoiceNumber: row.invoice_number,
          customerName: row.customer_name,
          remaining: Number((Number(row.amount || 0) - Number(row.paid_amount || 0)).toFixed(2)),
          dpd,
          bucket,
          dueDate: row.due_date,
        };
      })
      .filter(Boolean);

    const unscheduled = await db.all<{
      id: string;
      invoice_number: string;
      customer_name: string;
      remaining: number;
      date: string;
    }>(
      `SELECT s.id, s.invoice_number, s.customer_name, s.remaining, s.date
     FROM sales s
     WHERE s.remaining > 0
       AND s.status NOT IN ('cancelled', 'completed', 'settled_early')
       AND NOT EXISTS (SELECT 1 FROM installment_schedules sch WHERE sch.sale_id = s.id)`,
    );

    const unscheduledRows = unscheduled
      .map((row) => {
        const dueTime = new Date(row.date).getTime();
        if (Number.isNaN(dueTime) || dueTime > referenceTime) return null;
        const dpd = Math.floor((referenceTime - dueTime) / dayMs);
        const bucket = dpd <= 30 ? '0-30' : dpd <= 60 ? '31-60' : dpd <= 90 ? '61-90' : '90+';
        return {
          saleId: row.id,
          invoiceNumber: row.invoice_number,
          customerName: row.customer_name,
          remaining: Number(row.remaining || 0),
          dpd,
          bucket,
          dueDate: row.date,
        };
      })
      .filter(Boolean);

    return res.json([...scheduledRows, ...unscheduledRows]);
  } catch (err) {
    return next(err);
  }
});

router.get('/collection-rate', async (req, res, next) => {
  try {
    const startDate = req.query.startDate ? String(req.query.startDate) : null;
    const endDate = req.query.endDate ? String(req.query.endDate) : null;
    const db = await dbPromise;
    const saleFilter = buildDateFilter('date', startDate, endDate);
    const payFilter = buildDateFilter('p.date', startDate, endDate);
    const billed = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(CASE WHEN status = 'settled_early' THEN paid ELSE total END),0) as total FROM sales WHERE status <> 'cancelled'${saleFilter.clause}`,
      ...saleFilter.args,
    );
    const collected = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(p.amount),0) as total
     FROM payments p
     LEFT JOIN sales s ON s.id = p.sale_id
     WHERE p.type='in'
       AND p.status='posted'
       AND COALESCE(s.status, '') <> 'cancelled'
       AND NOT (COALESCE(p.affects_customer_balance, 1) = 0 AND p.description LIKE N'تحصيل غرامة%')
       AND (p.sale_id IS NOT NULL OR p.reference_type='sale' OR p.invoice_number IS NOT NULL)
       ${payFilter.clause}`,
      ...payFilter.args,
    );
    const billedValue = billed?.total || 0;
    const collectedValue = collected?.total || 0;
    return res.json({
      billed: billedValue,
      collected: collectedValue,
      rate: billedValue > 0 ? Number(((collectedValue / billedValue) * 100).toFixed(2)) : 0,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/daily-cash', async (req, res, next) => {
  try {
    const date = String(req.query.date || cairoToday()).slice(0, 10);
    const db = await dbPromise;
    const dateExpr = normalizedSqlDate('date');
    const incoming = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(amount),0) as total FROM payments WHERE type='in' AND status='posted' AND COALESCE(created_by, '') != 'import' AND COALESCE(reference_type, '') != 'internal_transfer' AND ${dateExpr} = TRY_CONVERT(DATE, ?)`,
      date,
    );
    const outgoing = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(amount),0) as total FROM payments WHERE type='out' AND status='posted' AND COALESCE(created_by, '') != 'import' AND COALESCE(reference_type, '') != 'internal_transfer' AND ${dateExpr} = TRY_CONVERT(DATE, ?)`,
      date,
    );
    const standaloneExp = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(e.amount),0) as total
       FROM expenses e
       WHERE COALESCE(e.created_by, '') != 'import'
         AND ${normalizedSqlDate('e.date')} = TRY_CONVERT(DATE, ?)
         AND NOT EXISTS (
           SELECT 1 FROM payments p
           WHERE p.type = 'out' AND p.status = 'posted'
             AND p.reference_type = 'expense' AND p.reference_id = e.id
         )`,
      date,
    );
    const cashIn = incoming?.total || 0;
    const cashOut = (outgoing?.total || 0) + (standaloneExp?.total || 0);
    return res.json({ date, cashIn, cashOut, net: cashIn - cashOut });
  } catch (err) {
    return next(err);
  }
});


type MetricRow = { total: number };

const money = (value: unknown) => Number(Number(value || 0).toFixed(2));

function normalizedSqlDate(column: string) {
  return `(CASE WHEN ${column} LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]%' THEN TRY_CONVERT(DATE, LEFT(${column}, 10)) ELSE TRY_CONVERT(DATE, ${column}) END)`;
}

function buildDateFilter(column: string, startDate: string | null, endDate: string | null) {
  const filters: string[] = [];
  const args: string[] = [];
  const expr = normalizedSqlDate(column);
  if (startDate) {
    filters.push(`${expr} >= TRY_CONVERT(DATE, ?)`);
    args.push(startDate.slice(0, 10));
  }
  if (endDate) {
    filters.push(`${expr} <= TRY_CONVERT(DATE, ?)`);
    args.push(endDate.slice(0, 10));
  }
  return { clause: filters.length ? ` AND ${filters.join(' AND ')}` : '', args };
}

function calculateMonthSpan(startDate: string | null, endDate: string | null) {
  if (!startDate || !endDate) return 12;
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 1;
  const inclusiveDays = Math.floor((end.getTime() - start.getTime()) / dayMs) + 1;
  return Math.max(1, inclusiveDays / 30.44);
}

async function buildUnifiedDashboardMetrics(db: Awaited<typeof dbPromise>, startDate: string | null, endDate: string | null) {
  const cleanStart = startDate ? startDate.slice(0, 10) : null;
  const cleanEnd = endDate ? endDate.slice(0, 10) : null;
  const salesPeriod = buildDateFilter('s.date', cleanStart, cleanEnd);
  const paymentPeriod = buildDateFilter('p.date', cleanStart, cleanEnd);

  const [
    unified,
    settings,
    cashIn,
    cashOut,
    inventory,
    customers,
    suppliers,
    subscribedCapital,
    capitalDeposits,
    capitalWithdrawals,
    profitWithdrawals,
    standaloneExpenses,
    allTimeCashPenalties,
    allTimeCancelledRetainedFees,
    periodCashPenalties,
    periodCancelledRetainedFees,
    countsRow,
  ] = await Promise.all([
    computeUnifiedProfitLedger(db, cleanStart, cleanEnd),
    db.get<{
      baseline_capital: number;
      starting_cash_balance: number;
      starting_receivables: number;
      starting_payables: number;
      starting_inventory_value: number;
    }>('SELECT TOP 1 baseline_capital, starting_cash_balance, starting_receivables, starting_payables, starting_inventory_value FROM settings'),
    db.get<MetricRow>("SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE type = 'in' AND status = 'posted' AND COALESCE(created_by, '') != 'import' AND COALESCE(reference_type, '') != 'internal_transfer'"),
    db.get<MetricRow>("SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE type = 'out' AND status = 'posted' AND COALESCE(created_by, '') != 'import' AND COALESCE(reference_type, '') != 'internal_transfer'"),
    db.get<MetricRow>('SELECT COALESCE(SUM(quantity * purchase_price),0) AS total FROM products'),
    db.get<MetricRow>('SELECT COALESCE(SUM(balance),0) AS total FROM customers'),
    db.get<MetricRow>('SELECT COALESCE(SUM(balance),0) AS total FROM suppliers'),
    db.get<MetricRow>('SELECT COALESCE(SUM(capital),0) AS total FROM shareholders'),
    db.get<MetricRow>("SELECT COALESCE(SUM(amount),0) AS total FROM shareholder_transactions WHERE type = 'capital_deposit'"),
    db.get<MetricRow>("SELECT COALESCE(SUM(amount),0) AS total FROM shareholder_transactions WHERE type = 'capital_withdrawal'"),
    db.get<MetricRow>("SELECT COALESCE(SUM(amount),0) AS total FROM shareholder_transactions WHERE type = 'profit_withdrawal'"),
    db.get<MetricRow>(`
      SELECT COALESCE(SUM(e.amount), 0) AS total
      FROM expenses e
      WHERE COALESCE(e.created_by, '') != 'import'
        AND NOT EXISTS (
          SELECT 1 FROM payments p
          WHERE p.type = 'out' AND p.status = 'posted'
            AND p.reference_type = 'expense' AND p.reference_id = e.id
        )
    `),
    db.get<MetricRow>(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM payments
      WHERE type = 'in' AND status = 'posted'
        AND affects_customer_balance = 0
        AND reference_type = 'sale'
        AND description LIKE N'تحصيل غرامة%'
    `),
    db.get<MetricRow>(`
      SELECT COALESCE(SUM(paid), 0) AS total
      FROM sales
      WHERE status = 'cancelled' AND paid > 0
    `),
    db.get<MetricRow>(
      `SELECT COALESCE(SUM(p.amount), 0) AS total
       FROM payments p
       WHERE p.type = 'in' AND p.status = 'posted'
         AND p.affects_customer_balance = 0
         AND p.reference_type = 'sale'
         AND p.description LIKE N'تحصيل غرامة%'${paymentPeriod.clause}`,
      ...paymentPeriod.args,
    ),
    db.get<MetricRow>(
      `SELECT COALESCE(SUM(s.paid), 0) AS total
       FROM sales s
       WHERE s.status = 'cancelled' AND s.paid > 0${salesPeriod.clause}`,
      ...salesPeriod.args,
    ),
    db.get<{
      total_customers: number;
      total_products: number;
      total_suppliers: number;
      pending_installments: number;
      overdue_installments: number;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM customers) AS total_customers,
        (SELECT COUNT(*) FROM products) AS total_products,
        (SELECT COUNT(*) FROM suppliers) AS total_suppliers,
        (SELECT COUNT(*) FROM installment_schedules WHERE status NOT IN ('paid', 'settled_early')) AS pending_installments,
        (SELECT COUNT(*) FROM installment_schedules WHERE status NOT IN ('paid', 'settled_early') AND TRY_CONVERT(DATE, due_date) < CAST(GETDATE() AS DATE)) AS overdue_installments
    `),
  ]);

  const subscribedCapitalValue = money(subscribedCapital?.total);
  const postedCapitalValue = money((capitalDeposits?.total || 0) - (capitalWithdrawals?.total || 0));
  const baselineCapital = money(settings?.baseline_capital ?? 0);
  const startingCashBalance = money(settings?.starting_cash_balance ?? 0);
  const startingReceivables = money(settings?.starting_receivables ?? 0);
  const startingPayables = money(settings?.starting_payables ?? 0);
  const startingInventoryValue = money(settings?.starting_inventory_value ?? 0);
  const shareholdersCapital = subscribedCapitalValue > 0 ? subscribedCapitalValue : postedCapitalValue;
  const paidInCapital = money(baselineCapital + shareholdersCapital);
  const capitalSource =
    shareholdersCapital > 0 && baselineCapital > 0
      ? 'baseline_and_shareholders'
      : subscribedCapitalValue > 0
        ? 'shareholders'
        : postedCapitalValue > 0
          ? 'posted_capital_transactions'
          : 'system_baseline';
  const allTimeOtherOperatingIncome = money((allTimeCashPenalties?.total || 0) + (allTimeCancelledRetainedFees?.total || 0));
  const periodOtherOperatingIncome = money((periodCashPenalties?.total || 0) + (periodCancelledRetainedFees?.total || 0));
  const allTimeNetProfit = money(unified.allTimeEffectiveRevenue + allTimeOtherOperatingIncome - unified.allTimeCogs - unified.allTimeExpenses);
  const retainedEarnings = money(allTimeNetProfit - (profitWithdrawals?.total || 0));
  const shareholdersEquity = money(paidInCapital + retainedEarnings);
  const cashInSafe = money(startingCashBalance + (cashIn?.total || 0) - (cashOut?.total || 0) - (standaloneExpenses?.total || 0));
  const inventoryValue = money(startingInventoryValue + (inventory?.total || 0));
  const totalCustomersBalance = money(startingReceivables + (customers?.total || 0));
  const totalSuppliersBalance = money(startingPayables + (suppliers?.total || 0));
  const totalAssets = money(cashInSafe + inventoryValue + totalCustomersBalance);
  const totalLiabilities = totalSuppliersBalance;
  const totalEquity = shareholdersEquity;
  const accountingVariance = money(totalAssets - (totalLiabilities + totalEquity));
  const monthSpan = calculateMonthSpan(cleanStart, cleanEnd);

  const periodOperatingNetProfit = money(unified.accrualGrossProfit + periodOtherOperatingIncome - unified.totalExpenses);

  return {
    metrics: {
      capital: paidInCapital,
      capitalSource,
      baselineCapital,
      cashInSafe,
      inventoryValue,
      totalCustomersBalance,
      totalSuppliersBalance,
      openingBalances: {
        startingCashBalance,
        startingReceivables,
        startingPayables,
        startingInventoryValue,
        baselineCapital,
      },
      retainedEarnings,
      allTimeNetProfit,
      shareholdersEquity,
      totalAssets,
      totalLiabilities,
      totalEquity,
      accountingVariance,
      isBalanced: Math.abs(accountingVariance) <= 0.01,
      trace: Math.abs(accountingVariance) <= 0.01 ? [] : [
        { account: 'cash_in_safe', expectedDriver: 'starting cash + posted payments + shareholder cash movements', amount: cashInSafe },
        { account: 'inventory_at_cost', expectedDriver: 'starting inventory + products.quantity * products.purchase_price', amount: inventoryValue },
        { account: 'receivables', expectedDriver: 'starting receivables + customers.balance', amount: totalCustomersBalance },
        { account: 'payables', expectedDriver: 'starting payables + suppliers.balance', amount: totalSuppliersBalance },
        { account: 'paid_in_capital', expectedDriver: capitalSource, amount: paidInCapital },
        { account: 'retained_earnings', expectedDriver: 'all-time effective sales - COGS - expenses', amount: retainedEarnings },
      ],
      periodGrossSales: unified.totalContractGrossRevenue,
      periodEarlySettlementDiscounts: unified.totalEarlySettlementDiscounts,
      periodSales: unified.totalEffectiveRevenue,
      periodCostOfGoodsSold: unified.totalCogs,
      periodGrossProfit: unified.accrualGrossProfit,
      periodWarehouseProfit: unified.accrualWarehouseProfit,
      periodFinancingProfit: unified.accrualFinancingProfit,
      periodOperatingNetProfit,
      periodExpenses: unified.totalExpenses,
      financingExpenses: unified.financingExpenses,
      warehouseExpenses: unified.warehouseExpenses,
      allTimeExpenses: unified.allTimeExpenses,
      monthlyAverageExpenses: money(unified.totalExpenses / monthSpan),
      expenseMonthSpan: Number(monthSpan.toFixed(4)),
      realizedCashCollections: unified.periodCashCollections,
      realizedSaleMargin: unified.realizedGrossProfit,
      realizedFinancingProfit: unified.realizedFinancingProfit,
      realizedWarehouseProfit: unified.realizedWarehouseProfit,
      financingNetProfit: unified.financingNetProfit,
      warehouseNetProfit: unified.warehouseNetProfit,
      realizedProfits: unified.realizedNetProfit,
      deferredProfits: unified.deferredProfits,
      warehouseProfit: unified.accrualWarehouseProfit,
      totalCustomers: Number(countsRow?.total_customers || 0),
      totalProducts: Number(countsRow?.total_products || 0),
      totalSuppliers: Number(countsRow?.total_suppliers || 0),
      pendingInstallments: Number(countsRow?.pending_installments || 0),
      overdueInstallments: Number(countsRow?.overdue_installments || 0),
    },
    rawCacheFields: {
      cashIn: money(cashIn?.total || 0),
      cashOut: money((cashOut?.total || 0) + (standaloneExpenses?.total || 0)),
      inventory: money(inventory?.total || 0),
      receivables: money(customers?.total || 0),
      payables: money(suppliers?.total || 0),
      subscribedCapital: subscribedCapitalValue,
      capitalDeposits: money(capitalDeposits?.total || 0),
      capitalWithdrawals: money(capitalWithdrawals?.total || 0),
      allTimeSales: unified.allTimeEffectiveRevenue,
      allTimeCogs: unified.allTimeCogs,
      allTimeExpenses: unified.allTimeExpenses,
      realizedCashTotal: unified.periodCashCollections,
      warehouseProfit: unified.allTimeAccrualWarehouseProfit,
      totalCustomers: Number(countsRow?.total_customers || 0),
      totalProducts: Number(countsRow?.total_products || 0),
      totalSuppliers: Number(countsRow?.total_suppliers || 0),
      pendingInstallments: Number(countsRow?.pending_installments || 0),
      overdueInstallments: Number(countsRow?.overdue_installments || 0),
    },
  };
}

async function syncDashboardMetricsCache(db: Awaited<typeof dbPromise>, raw: Awaited<ReturnType<typeof buildUnifiedDashboardMetrics>>['rawCacheFields']) {
  try {
    await db.run(
      `MERGE dashboard_metrics_cache AS target
       USING (SELECT 1 AS id) AS source ON target.id = source.id
       WHEN MATCHED THEN UPDATE SET
         cash_in_total = ?,
         cash_out_total = ?,
         inventory_value = ?,
         customer_receivables = ?,
         supplier_payables = ?,
         subscribed_capital = ?,
         capital_deposits = ?,
         capital_withdrawals = ?,
         all_time_sales = ?,
         all_time_cogs = ?,
         all_time_expenses = ?,
         realized_cash_total = ?,
         warehouse_profit = ?,
         total_customers = ?,
         total_products = ?,
         total_suppliers = ?,
         pending_installments = ?,
         overdue_installments = ?,
         last_refreshed_at = GETUTCDATE()
       WHEN NOT MATCHED THEN INSERT (
         id, cash_in_total, cash_out_total, inventory_value,
         customer_receivables, supplier_payables, subscribed_capital,
         capital_deposits, capital_withdrawals, all_time_sales,
         all_time_cogs, all_time_expenses, realized_cash_total, warehouse_profit,
         total_customers, total_products, total_suppliers,
         pending_installments, overdue_installments, last_refreshed_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, GETUTCDATE());`,
      raw.cashIn, raw.cashOut, raw.inventory, raw.receivables, raw.payables,
      raw.subscribedCapital, raw.capitalDeposits, raw.capitalWithdrawals,
      raw.allTimeSales, raw.allTimeCogs, raw.allTimeExpenses, raw.realizedCashTotal, raw.warehouseProfit,
      raw.totalCustomers, raw.totalProducts, raw.totalSuppliers, raw.pendingInstallments, raw.overdueInstallments,
      raw.cashIn, raw.cashOut, raw.inventory, raw.receivables, raw.payables,
      raw.subscribedCapital, raw.capitalDeposits, raw.capitalWithdrawals,
      raw.allTimeSales, raw.allTimeCogs, raw.allTimeExpenses, raw.realizedCashTotal, raw.warehouseProfit,
      raw.totalCustomers, raw.totalProducts, raw.totalSuppliers, raw.pendingInstallments, raw.overdueInstallments,
    );
  } catch {
    // Non-fatal cache sync error
  }
}

router.get('/dashboard/metrics', async (req, res, next) => {
  try {
    const startDate = req.query.startDate ? String(req.query.startDate) : null;
    const endDate = req.query.endDate ? String(req.query.endDate) : null;
    const db = await dbPromise;
    const { metrics, rawCacheFields } = await buildUnifiedDashboardMetrics(db, startDate, endDate);
    if (!startDate && !endDate) {
      void syncDashboardMetricsCache(db, rawCacheFields);
    }
    return res.json(metrics);
  } catch (err) {
    return next(err);
  }
});

// ── Dashboard Metrics (Unified — refreshes cache row so stale zeros can never be served) ──
router.get('/dashboard/metrics-cached', async (_req, res) => {
  try {
    const db = await dbPromise;
    const { metrics, rawCacheFields } = await buildUnifiedDashboardMetrics(db, null, null);
    await syncDashboardMetricsCache(db, rawCacheFields);
    return res.json({
      ...metrics,
      lastRefreshedAt: new Date().toISOString(),
      isCached: false,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /reports/dashboard/refresh-cache — Refresh cache from unified engine
router.post('/dashboard/refresh-cache', requireAdmin, async (_req, res) => {
  try {
    const db = await dbPromise;
    const { rawCacheFields } = await buildUnifiedDashboardMetrics(db, null, null);
    await syncDashboardMetricsCache(db, rawCacheFields);
    const cache = await db.get<any>('SELECT last_refreshed_at FROM dashboard_metrics_cache WHERE id = 1');
    return res.json({ message: 'Cache refreshed', lastRefreshedAt: cache?.last_refreshed_at || new Date().toISOString() });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;
