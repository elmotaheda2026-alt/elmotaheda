/**
 * Single Unified Financial & Profit Realization Engine
 * Consumed by BOTH `/reports/dashboard/metrics` (including `/metrics-cached`)
 * and `/shareholders/live-trading` (and settlements / auto-capitalization)
 * to guarantee 0.00 EGP variance and 0.00 EGP rounding drift across the ERP.
 *
 * Business Rule (Warehouse vs. Financing Isolation):
 * - Warehouse profits AND warehouse expenses belong 100% exclusively to Founders
 *   and must NEVER affect Financing Investors.
 * - financingNetProfit  = realizedFinancingGross - financingExpenses
 * - warehouseNetProfit  = realizedWarehouseGross - warehouseExpenses
 * - totalRealizedNetProfit = financingNetProfit + warehouseNetProfit
 */

export const roundMoney = (val: unknown): number => Number(Number(val || 0).toFixed(2));

export function toDatePart(dateVal?: string | Date | null): string {
  if (!dateVal) return new Date().toISOString().slice(0, 10);
  if (dateVal instanceof Date) return dateVal.toISOString().slice(0, 10);
  const str = String(dateVal).trim();
  const ymd = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(str);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  }
  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/.exec(str);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return str.slice(0, 10);
}

export function isWithinRange(dateStr: string, from: string | null, to: string | null): boolean {
  const d = toDatePart(dateStr);
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
}

export function isWarehouseExpense(row: {
  cost_center?: string | null;
  costCenter?: string | null;
  category?: string | null;
}): boolean {
  const scope = String(row.cost_center ?? row.costCenter ?? '').trim().toLowerCase();
  if (scope === 'warehouse') return true;
  if (scope === 'financing') return false;
  const normCat = String(row.category || '').trim().toLowerCase();
  return (
    normCat === 'مصاريف مخزن' ||
    normCat === 'مصاريف المخزن' ||
    normCat === 'مخزن' ||
    normCat === 'warehouse'
  );
}

export interface UnifiedProfitEvent {
  date: string;
  saleDate: string;
  accrualProfit: number;
  accrualFinancingProfit: number;
  accrualWarehouseProfit: number;
  realizedProfit: number;
  realizedFinancingProfit: number;
  realizedWarehouseProfit: number;
  cashAmount: number;
  fromPeriodSale: boolean;
}

export interface UnifiedExpenseEvent {
  id: string;
  date: string;
  amount: number;
  costCenter: 'financing' | 'warehouse';
  isWarehouseExpense: boolean;
}

export interface UnifiedFinancialRawData {
  salesRows: any[];
  saleItemsRows: any[];
  salePaymentsRows: any[];
  rescheduleRows: any[];
  expensesRows: any[];
}

export async function fetchUnifiedFinancialData(db: any): Promise<UnifiedFinancialRawData> {
  const [salesRows, saleItemsRows, salePaymentsRows, rescheduleRows, expensesRows] = await Promise.all([
    db.all(
      `SELECT id, invoice_number, date, subtotal, discount, tax, total, paid, remaining, status, payment_method, upfront_amount
       FROM sales
       WHERE status <> 'cancelled'`,
    ),
    db.all(
      `SELECT si.sale_id, si.quantity, si.unit_price, si.discount, si.fulfillment_type,
              COALESCE(NULLIF(si.unit_cost, 0), pr.purchase_price, 0) AS unit_cost, s.date AS sale_date
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       LEFT JOIN products pr ON pr.id = si.product_id
       WHERE s.status <> 'cancelled'`,
    ),
    db.all(
      `SELECT p.id, p.sale_id, p.invoice_number, p.type, p.amount, p.date, p.status, p.void_ref, p.description, p.affects_customer_balance
       FROM payments p
       LEFT JOIN sales s ON s.id = p.sale_id
       WHERE p.status IN ('posted', 'voided')
         AND COALESCE(s.status, '') <> 'cancelled'
         AND NOT (COALESCE(p.affects_customer_balance, 1) = 0 AND p.description LIKE N'تحصيل غرامة%')
         AND (p.sale_id IS NOT NULL OR p.reference_type = 'sale' OR p.invoice_number IS NOT NULL)`,
    ),
    db
      .all(
        `SELECT sale_id, paid_before_reschedule, extra_interest_amount, requested_at
         FROM reschedule_requests
         WHERE status = 'approved' AND COALESCE(extra_interest_amount, 0) > 0
         ORDER BY requested_at ASC, id ASC`,
      )
      .catch(() => []),
    db.all(`SELECT id, date, amount, category, description, COALESCE(cost_center, 'financing') AS cost_center FROM expenses`),
  ]);

  return {
    salesRows,
    saleItemsRows,
    salePaymentsRows,
    rescheduleRows,
    expensesRows,
  };
}

export interface UnifiedProfitSummary {
  isFilteredPeriod: boolean;
  // Period sales & COGS (accrual basis, non-cancelled sales in range)
  totalContractGrossRevenue: number;
  totalEarlySettlementDiscounts: number;
  totalEffectiveRevenue: number;
  totalCogs: number;
  totalCogsFromItems: number;
  totalCogsFromSubtotalFallback: number;
  costedByItemsCount: number;
  costedBySubtotalFallbackCount: number;
  totalCollectedOnSales: number;
  totalDeferredReceivables: number;
  // Accrual gross profit split
  accrualGrossProfit: number;
  accrualWarehouseProfit: number;
  accrualFinancingProfit: number;
  // Realized cash collections & gross profit split (strictly from period cash collections)
  periodCashCollections: number;
  realizedGrossProfit: number;
  realizedFinancingProfit: number;
  realizedWarehouseProfit: number;
  realizedFromPeriodSales: number;
  realizedFromPriorSales: number;
  deferredOnPeriodSales: number;
  deferredProfits: number;
  // Expenses strictly isolated by cost center
  financingExpenses: number;
  warehouseExpenses: number;
  totalExpenses: number;
  // Net profits (exact sums, 0.00 rounding drift)
  financingNetProfit: number;
  warehouseNetProfit: number;
  realizedNetProfit: number;
  accrualFinancingNetProfit: number;
  accrualWarehouseNetProfit: number;
  accrualNetProfit: number;
  // All-time totals (independent of periodFrom/periodTo, for Balance Sheet retained earnings)
  allTimeEffectiveRevenue: number;
  allTimeCogs: number;
  allTimeAccrualGrossProfit: number;
  allTimeAccrualWarehouseProfit: number;
  allTimeAccrualFinancingProfit: number;
  allTimeFinancingExpenses: number;
  allTimeWarehouseExpenses: number;
  allTimeExpenses: number;
  // Event arrays for chronological capital-tranche distribution in shareholders engine
  allProfitEvents: UnifiedProfitEvent[];
  allExpenseEvents: UnifiedExpenseEvent[];
}

export async function computeUnifiedProfitLedger(
  db: any,
  periodFrom: string | null,
  periodTo: string | null,
  preloaded?: UnifiedFinancialRawData,
): Promise<UnifiedProfitSummary> {
  const { salesRows, saleItemsRows, salePaymentsRows, rescheduleRows, expensesRows } =
    preloaded || (await fetchUnifiedFinancialData(db));

  const reschedulesBySaleId = new Map<string, Array<{ paidBefore: number; extraInterest: number }>>();
  for (const r of rescheduleRows as any[]) {
    const sid = String(r.sale_id || '').trim();
    const extraInterest = roundMoney(r.extra_interest_amount);
    if (!sid || extraInterest <= 0) continue;
    const list = reschedulesBySaleId.get(sid) || [];
    list.push({
      paidBefore: roundMoney(r.paid_before_reschedule),
      extraInterest,
    });
    reschedulesBySaleId.set(sid, list);
  }

  const saleIdByInvoiceNumber = new Map<string, string>();
  const validSaleIds = new Set<string>();
  for (const s of salesRows) {
    validSaleIds.add(s.id);
    if (s.invoice_number) {
      saleIdByInvoiceNumber.set(String(s.invoice_number).trim(), s.id);
    }
  }

  // Pre-group COGS and Cash Selling Base by sale_id
  const cogsBySaleId = new Map<string, number>();
  const cashBaseBySaleId = new Map<string, number>();
  const itemCountBySaleId = new Map<string, number>();
  for (const item of saleItemsRows) {
    const qty = Number(item.quantity || 0);
    const cost = qty * Number(item.unit_cost || 0);
    const discPct = Math.max(0, Math.min(100, Number(item.discount || 0)));
    const itemCashBase = qty * Number(item.unit_price || 0) * (1 - discPct / 100);
    cogsBySaleId.set(item.sale_id, (cogsBySaleId.get(item.sale_id) || 0) + cost);
    cashBaseBySaleId.set(item.sale_id, (cashBaseBySaleId.get(item.sale_id) || 0) + itemCashBase);
    itemCountBySaleId.set(item.sale_id, (itemCountBySaleId.get(item.sale_id) || 0) + 1);
  }

  // Group posted sale payments by active (non-cancelled) sale_id, ignoring voided/reversal rows & cash penalties
  const voidedPaymentIds = new Set<string>();
  for (const p of salePaymentsRows) {
    if (p.status === 'voided' && p.id) {
      voidedPaymentIds.add(String(p.id));
    }
  }

  const paymentsBySaleId = new Map<string, Array<{ date: string; signedAmount: number }>>();
  for (const p of salePaymentsRows) {
    if (p.status !== 'posted') continue;
    const isVoidReversalOut =
      p.type === 'out' &&
      ((p.void_ref && voidedPaymentIds.has(String(p.void_ref))) ||
        String(p.description || '').startsWith('Reverse of '));
    if (isVoidReversalOut) continue;
    const isCashPenalty =
      (p.affects_customer_balance === 0 || p.affects_customer_balance === false) &&
      String(p.description || '').startsWith('تحصيل غرامة');
    if (isCashPenalty) continue;

    const targetSaleId =
      p.sale_id ||
      (p.invoice_number ? saleIdByInvoiceNumber.get(String(p.invoice_number).trim()) : null);
    if (!targetSaleId || !validSaleIds.has(targetSaleId)) continue;

    const list = paymentsBySaleId.get(targetSaleId) || [];
    const amt = Number(p.amount || 0);
    list.push({
      date: toDatePart(p.date),
      signedAmount: p.type === 'in' ? amt : -amt,
    });
    paymentsBySaleId.set(targetSaleId, list);
  }

  const allProfitEvents: UnifiedProfitEvent[] = [];
  let totalContractGrossRevenue = 0;
  let totalEarlySettlementDiscounts = 0;
  let totalEffectiveRevenue = 0;
  let totalCogsFromItems = 0;
  let totalCogsFromSubtotalFallback = 0;
  let costedByItemsCount = 0;
  let costedBySubtotalFallbackCount = 0;
  let totalCollectedOnSales = 0;
  let totalDeferredReceivables = 0;
  let periodAccrualGrossProfit = 0;
  let periodAccrualWarehouseProfit = 0;
  let periodAccrualFinancingProfit = 0;

  let allTimeEffectiveRevenue = 0;
  let allTimeCogs = 0;
  let allTimeAccrualGrossProfit = 0;
  let allTimeAccrualWarehouseProfit = 0;
  let allTimeAccrualFinancingProfit = 0;

  for (const s of salesRows) {
    const saleDate = toDatePart(s.date);
    const inSalePeriod = isWithinRange(saleDate, periodFrom, periodTo);
    const rawTotal = roundMoney(s.total);
    const paidAmt = Math.max(0, roundMoney(s.paid));
    const isSettledEarly = s.status === 'settled_early';
    const effectiveTotal = isSettledEarly ? paidAmt : rawTotal;
    const earlyDiscount = isSettledEarly ? Math.max(0, roundMoney(rawTotal - effectiveTotal)) : 0;

    const itemCogs = roundMoney(cogsBySaleId.get(s.id) || 0);
    const itemsCountForSale = itemCountBySaleId.get(s.id) || 0;
    let effectiveCost = 0;
    if (itemCogs > 0) {
      effectiveCost = itemCogs;
      if (inSalePeriod) {
        totalCogsFromItems = roundMoney(totalCogsFromItems + effectiveCost);
        costedByItemsCount++;
      }
    } else {
      const sub = Number(s.subtotal || 0);
      const disc = Number(s.discount || 0);
      const tax = Number(s.tax || 0);
      const lineDiscMatchesTotal = disc > 0 && Math.abs(sub - disc + tax - rawTotal) <= 1;
      const principal = Math.max(0, lineDiscMatchesTotal ? sub - disc : sub);
      effectiveCost = principal > 0 ? roundMoney(principal) : effectiveTotal;
      if (inSalePeriod) {
        totalCogsFromSubtotalFallback = roundMoney(totalCogsFromSubtotalFallback + effectiveCost);
        costedBySubtotalFallbackCount++;
      }
    }

    const contractProfit = roundMoney(effectiveTotal - effectiveCost);
    const collectedCash = Math.min(effectiveTotal, paidAmt);

    // Split contractProfit into Warehouse Margin (cash selling base - COGS) + Financing Margin (installment interest)
    const rawCashBase =
      itemsCountForSale > 0
        ? Math.min(rawTotal, roundMoney(cashBaseBySaleId.get(s.id) || 0))
        : effectiveCost;
    const warehouseProfit = Math.max(
      0,
      Math.min(Math.max(0, contractProfit), roundMoney(rawCashBase - effectiveCost)),
    );
    const financingProfit = roundMoney(contractProfit - warehouseProfit);
    const effectiveCashBase = Math.min(effectiveTotal, roundMoney(effectiveCost + warehouseProfit));

    const rawUpfront =
      s.upfront_amount !== null && s.upfront_amount !== undefined ? roundMoney(s.upfront_amount) : 0;
    const contractUpfront = rawUpfront > 0 ? Math.min(effectiveTotal, effectiveCashBase, rawUpfront) : 0;
    const installmentTotal = Math.max(0, roundMoney(effectiveTotal - contractUpfront));

    const warehouseRatioOnCashBase = effectiveCashBase > 0 ? warehouseProfit / effectiveCashBase : 0;
    const warehouseOnFullUpfront = roundMoney(contractUpfront * warehouseRatioOnCashBase);
    const warehouseInInstallments = roundMoney(warehouseProfit - warehouseOnFullUpfront);
    const finRatioPerInst = installmentTotal > 0 ? financingProfit / installmentTotal : 0;
    const whRatioPerInst = installmentTotal > 0 ? warehouseInInstallments / installmentTotal : 0;

    allTimeEffectiveRevenue = roundMoney(allTimeEffectiveRevenue + effectiveTotal);
    allTimeCogs = roundMoney(allTimeCogs + effectiveCost);
    allTimeAccrualGrossProfit = roundMoney(allTimeAccrualGrossProfit + contractProfit);
    allTimeAccrualWarehouseProfit = roundMoney(allTimeAccrualWarehouseProfit + warehouseProfit);
    allTimeAccrualFinancingProfit = roundMoney(allTimeAccrualFinancingProfit + financingProfit);

    if (inSalePeriod) {
      totalContractGrossRevenue = roundMoney(totalContractGrossRevenue + rawTotal);
      totalEarlySettlementDiscounts = roundMoney(totalEarlySettlementDiscounts + earlyDiscount);
      totalEffectiveRevenue = roundMoney(totalEffectiveRevenue + effectiveTotal);
      totalCollectedOnSales = roundMoney(totalCollectedOnSales + collectedCash);
      totalDeferredReceivables = roundMoney(totalDeferredReceivables + Math.max(0, effectiveTotal - collectedCash));
      periodAccrualGrossProfit = roundMoney(periodAccrualGrossProfit + contractProfit);
      periodAccrualWarehouseProfit = roundMoney(periodAccrualWarehouseProfit + warehouseProfit);
      periodAccrualFinancingProfit = roundMoney(periodAccrualFinancingProfit + financingProfit);
    }

    // Accrual event on sale date
    allProfitEvents.push({
      date: saleDate,
      saleDate,
      accrualProfit: contractProfit,
      accrualFinancingProfit: financingProfit,
      accrualWarehouseProfit: warehouseProfit,
      realizedProfit: 0,
      realizedFinancingProfit: 0,
      realizedWarehouseProfit: 0,
      cashAmount: 0,
      fromPeriodSale: inSalePeriod,
    });

    const saleReschedules = reschedulesBySaleId.get(s.id) || [];
    const instSegments: Array<{ start: number; end: number; finRate: number; whRate: number }> = [];

    if (saleReschedules.length === 0) {
      instSegments.push({
        start: contractUpfront,
        end: Math.max(contractUpfront, effectiveTotal),
        finRate: finRatioPerInst,
        whRate: whRatioPerInst,
      });
    } else {
      const totalExtraInterest = roundMoney(saleReschedules.reduce((sum, r) => sum + r.extraInterest, 0));
      const origRawTotal = roundMoney(Math.max(effectiveCashBase, rawTotal - totalExtraInterest));
      const rawFinancingBeforeReschedules = roundMoney(Math.max(0, origRawTotal - effectiveCost - warehouseProfit));

      let segStart = contractUpfront;
      let currTotal = origRawTotal;
      let remFin = rawFinancingBeforeReschedules;
      let remWh = warehouseInInstallments;
      let finRealizedPrior = 0;
      let whRealizedPrior = 0;

      for (const r of saleReschedules) {
        let cut = Math.max(segStart, Math.min(currTotal, r.paidBefore));
        if (isSettledEarly) {
          cut = Math.min(cut, effectiveTotal);
        }
        const remCash = Math.max(0, roundMoney(currTotal - segStart));
        const finRate = remCash > 0 ? remFin / remCash : 0;
        const whRate = remCash > 0 ? remWh / remCash : 0;

        if (cut > segStart) {
          instSegments.push({ start: segStart, end: cut, finRate, whRate });
        }

        const segLen = Math.max(0, cut - segStart);
        const segFin = segLen * finRate;
        const segWh = segLen * whRate;
        finRealizedPrior += segFin;
        whRealizedPrior += segWh;

        remFin = remFin - segFin + r.extraInterest;
        remWh = remWh - segWh;
        currTotal = roundMoney(currTotal + r.extraInterest);
        segStart = cut;
      }

      const finalEnd = Math.max(segStart, effectiveTotal);
      const finalRemCash = Math.max(0, roundMoney(finalEnd - segStart));
      const finalRemFin = isSettledEarly ? roundMoney(financingProfit - finRealizedPrior) : remFin;
      const finalRemWh = isSettledEarly ? roundMoney(warehouseInInstallments - whRealizedPrior) : remWh;
      instSegments.push({
        start: segStart,
        end: finalEnd,
        finRate: finalRemCash > 0 ? finalRemFin / finalRemCash : 0,
        whRate: finalRemCash > 0 ? finalRemWh / finalRemCash : 0,
      });
    }

    const calcSegmentTotals = (fromCum: number, toCum: number) => {
      let fin = 0;
      let wh = 0;
      for (const seg of instSegments) {
        const overlap = Math.max(0, Math.min(seg.end, toCum) - Math.max(seg.start, fromCum));
        if (overlap > 0) {
          fin += overlap * seg.finRate;
          wh += overlap * seg.whRate;
        }
      }
      return { fin, wh };
    };

    const realizeSlice = (cashDelta: number, cumulativeBefore: number) => {
      if (cashDelta >= 0) {
        const nextCum = cumulativeBefore + cashDelta;
        const downPart = Math.max(0, Math.min(contractUpfront, nextCum) - Math.min(contractUpfront, cumulativeBefore));
        const { fin, wh } = calcSegmentTotals(Math.max(contractUpfront, cumulativeBefore), nextCum);
        const rFin = roundMoney(fin);
        const rWh = roundMoney(downPart * warehouseRatioOnCashBase + wh);
        return {
          realizedFinancingProfit: rFin,
          realizedWarehouseProfit: rWh,
          realizedProfit: roundMoney(rFin + rWh),
          nextCum,
        };
      } else {
        const prevCum = Math.max(0, cumulativeBefore + cashDelta);
        const downRev = Math.max(0, Math.min(contractUpfront, cumulativeBefore) - Math.min(contractUpfront, prevCum));
        const { fin, wh } = calcSegmentTotals(Math.max(contractUpfront, prevCum), cumulativeBefore);
        const rFin = -roundMoney(fin);
        const rWh = -roundMoney(downRev * warehouseRatioOnCashBase + wh);
        return {
          realizedFinancingProfit: rFin,
          realizedWarehouseProfit: rWh,
          realizedProfit: roundMoney(rFin + rWh),
          nextCum: prevCum,
        };
      }
    };

    const linked = (paymentsBySaleId.get(s.id) || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    const sumLinkedNet = roundMoney(linked.reduce((acc, p) => acc + p.signedAmount, 0));
    const linkedClamped = Math.min(collectedCash, Math.max(0, sumLinkedNet));
    const upfrontCash = roundMoney(Math.max(0, collectedCash - linkedClamped));

    const saleRealizedEvents: UnifiedProfitEvent[] = [];
    let cumPaid = 0;

    if (upfrontCash > 0.001) {
      const sliced = realizeSlice(upfrontCash, cumPaid);
      cumPaid = sliced.nextCum;
      saleRealizedEvents.push({
        date: saleDate,
        saleDate,
        accrualProfit: 0,
        accrualFinancingProfit: 0,
        accrualWarehouseProfit: 0,
        realizedProfit: sliced.realizedProfit,
        realizedFinancingProfit: sliced.realizedFinancingProfit,
        realizedWarehouseProfit: sliced.realizedWarehouseProfit,
        cashAmount: upfrontCash,
        fromPeriodSale: inSalePeriod,
      });
    }

    if (linked.length > 0 && Math.abs(sumLinkedNet) > 0.001) {
      const scale = sumLinkedNet > 0 ? linkedClamped / sumLinkedNet : 1;
      for (const p of linked) {
        const cashPart = roundMoney(p.signedAmount * scale);
        const sliced = realizeSlice(cashPart, cumPaid);
        cumPaid = sliced.nextCum;
        saleRealizedEvents.push({
          date: p.date,
          saleDate,
          accrualProfit: 0,
          accrualFinancingProfit: 0,
          accrualWarehouseProfit: 0,
          realizedProfit: sliced.realizedProfit,
          realizedFinancingProfit: sliced.realizedFinancingProfit,
          realizedWarehouseProfit: sliced.realizedWarehouseProfit,
          cashAmount: cashPart,
          fromPeriodSale: inSalePeriod,
        });
      }
    } else if ((contractProfit !== 0 || collectedCash > 0) && upfrontCash === 0 && collectedCash > 0) {
      const sliced = realizeSlice(collectedCash, cumPaid);
      cumPaid = sliced.nextCum;
      saleRealizedEvents.push({
        date: saleDate,
        saleDate,
        accrualProfit: 0,
        accrualFinancingProfit: 0,
        accrualWarehouseProfit: 0,
        realizedProfit: sliced.realizedProfit,
        realizedFinancingProfit: sliced.realizedFinancingProfit,
        realizedWarehouseProfit: sliced.realizedWarehouseProfit,
        cashAmount: collectedCash,
        fromPeriodSale: inSalePeriod,
      });
    }

    // Reconcile any +/-0.01 multi-installment rounding cent when a contract is 100% paid
    if (effectiveTotal > 0 && Math.abs(collectedCash - effectiveTotal) < 0.01 && saleRealizedEvents.length > 0) {
      const sumFin = roundMoney(saleRealizedEvents.reduce((acc, ev) => acc + ev.realizedFinancingProfit, 0));
      const sumWh = roundMoney(saleRealizedEvents.reduce((acc, ev) => acc + ev.realizedWarehouseProfit, 0));
      const diffFin = roundMoney(financingProfit - sumFin);
      const diffWh = roundMoney(warehouseProfit - sumWh);
      if (Math.abs(diffFin) > 0 || Math.abs(diffWh) > 0) {
        const lastEv = saleRealizedEvents[saleRealizedEvents.length - 1];
        lastEv.realizedFinancingProfit = roundMoney(lastEv.realizedFinancingProfit + diffFin);
        lastEv.realizedWarehouseProfit = roundMoney(lastEv.realizedWarehouseProfit + diffWh);
        lastEv.realizedProfit = roundMoney(lastEv.realizedFinancingProfit + lastEv.realizedWarehouseProfit);
      }
    }

    for (const ev of saleRealizedEvents) {
      allProfitEvents.push(ev);
    }
  }

  const periodCashProfitEvents = allProfitEvents.filter((ev) => isWithinRange(ev.date, periodFrom, periodTo));
  const realizedFinancingProfit = roundMoney(
    periodCashProfitEvents.reduce((sum, ev) => sum + ev.realizedFinancingProfit, 0),
  );
  const realizedWarehouseProfit = roundMoney(
    periodCashProfitEvents.reduce((sum, ev) => sum + ev.realizedWarehouseProfit, 0),
  );
  const realizedGrossProfit = roundMoney(realizedFinancingProfit + realizedWarehouseProfit);
  const periodCashCollections = roundMoney(
    periodCashProfitEvents.reduce((sum, ev) => sum + Number(ev.cashAmount || 0), 0),
  );
  const realizedFromPeriodSales = roundMoney(
    periodCashProfitEvents.filter((ev) => ev.fromPeriodSale).reduce((sum, ev) => sum + ev.realizedProfit, 0),
  );
  const realizedFromPriorSales = roundMoney(
    periodCashProfitEvents.filter((ev) => !ev.fromPeriodSale).reduce((sum, ev) => sum + ev.realizedProfit, 0),
  );

  // Expenses strictly isolated by cost_center ('warehouse' vs 'financing')
  const allExpenseEvents: UnifiedExpenseEvent[] = expensesRows.map((e: any) => {
    const isWh = isWarehouseExpense(e);
    return {
      id: String(e.id || ''),
      date: toDatePart(e.date),
      amount: roundMoney(e.amount),
      costCenter: isWh ? 'warehouse' : 'financing',
      isWarehouseExpense: isWh,
    };
  });

  const periodExpensesEvents = allExpenseEvents.filter((e) => isWithinRange(e.date, periodFrom, periodTo));
  const financingExpenses = roundMoney(
    periodExpensesEvents.filter((e) => !e.isWarehouseExpense).reduce((sum, e) => sum + e.amount, 0),
  );
  const warehouseExpenses = roundMoney(
    periodExpensesEvents.filter((e) => e.isWarehouseExpense).reduce((sum, e) => sum + e.amount, 0),
  );
  const totalExpenses = roundMoney(financingExpenses + warehouseExpenses);

  const allTimeFinancingExpenses = roundMoney(
    allExpenseEvents.filter((e) => !e.isWarehouseExpense).reduce((sum, e) => sum + e.amount, 0),
  );
  const allTimeWarehouseExpenses = roundMoney(
    allExpenseEvents.filter((e) => e.isWarehouseExpense).reduce((sum, e) => sum + e.amount, 0),
  );
  const allTimeExpenses = roundMoney(allTimeFinancingExpenses + allTimeWarehouseExpenses);

  // Exact User-Specified Cost-Center Net Profits (0.00 rounding drift guaranteed)
  const financingNetProfit = roundMoney(realizedFinancingProfit - financingExpenses);
  const warehouseNetProfit = roundMoney(realizedWarehouseProfit - warehouseExpenses);
  const realizedNetProfit = roundMoney(financingNetProfit + warehouseNetProfit);

  const accrualFinancingNetProfit = roundMoney(periodAccrualFinancingProfit - financingExpenses);
  const accrualWarehouseNetProfit = roundMoney(periodAccrualWarehouseProfit - warehouseExpenses);
  const accrualNetProfit = roundMoney(accrualFinancingNetProfit + accrualWarehouseNetProfit);

  const isFilteredPeriod = Boolean(periodFrom || periodTo);
  const totalCogs = roundMoney(totalCogsFromItems + totalCogsFromSubtotalFallback);
  const deferredOnPeriodSales = roundMoney(periodAccrualGrossProfit - realizedFromPeriodSales);
  const deferredProfits = isFilteredPeriod
    ? deferredOnPeriodSales
    : roundMoney(periodAccrualGrossProfit - realizedGrossProfit);

  return {
    isFilteredPeriod,
    totalContractGrossRevenue,
    totalEarlySettlementDiscounts,
    totalEffectiveRevenue,
    totalCogs,
    totalCogsFromItems,
    totalCogsFromSubtotalFallback,
    costedByItemsCount,
    costedBySubtotalFallbackCount,
    totalCollectedOnSales,
    totalDeferredReceivables,
    accrualGrossProfit: periodAccrualGrossProfit,
    accrualWarehouseProfit: periodAccrualWarehouseProfit,
    accrualFinancingProfit: periodAccrualFinancingProfit,
    periodCashCollections,
    realizedGrossProfit,
    realizedFinancingProfit,
    realizedWarehouseProfit,
    realizedFromPeriodSales,
    realizedFromPriorSales,
    deferredOnPeriodSales,
    deferredProfits,
    financingExpenses,
    warehouseExpenses,
    totalExpenses,
    financingNetProfit,
    warehouseNetProfit,
    realizedNetProfit,
    accrualFinancingNetProfit,
    accrualWarehouseNetProfit,
    accrualNetProfit,
    allTimeEffectiveRevenue,
    allTimeCogs,
    allTimeAccrualGrossProfit,
    allTimeAccrualWarehouseProfit,
    allTimeAccrualFinancingProfit,
    allTimeFinancingExpenses,
    allTimeWarehouseExpenses,
    allTimeExpenses,
    allProfitEvents,
    allExpenseEvents,
  };
}
