import { Customer, InstallmentCollectionTask, Payment, Purchase, RescheduleRequest, Sale, Supplier } from '../../types';
import { DB_KEYS, getStorage, setStorage, generateId, addMonths, buildInstallmentSchedule, syncSalePaymentStatus, createAuditLog } from './core';
import { getSettings } from './settings';
import { updateProductQuantity, syncProducts } from './products';
import { api, isApiMode } from '../apiClient';

type AtomicAutoPurchaseInput = {
  supplierId: string;
  supplierName: string;
  items: Array<{
    productId: string;
    productName: string;
    barcode?: string | null;
    quantity: number;
    unitPrice: number;
  }>;
  notes?: string;
};

type SaleDraft = Omit<Sale, 'id' | 'invoiceNumber' | 'createdAt'> & {
  paymentChannel?: string;
  paymentDate?: string;
  autoPurchases?: AtomicAutoPurchaseInput[];
  idempotencyKey?: string;
};

function computeMaxSaleInvoiceNum(sales: Sale[], prefix: string): number {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}-(\\d+)$`);
  let maxNum = 1000;
  for (const s of sales) {
    const match = String(s?.invoiceNumber || '').trim().match(pattern);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return maxNum;
}

export async function syncSales(): Promise<void> {
  if (!isApiMode()) return;
  const data = await api.listSales();
  setStorage(DB_KEYS.SALES, data);
  const settings = getSettings();
  const maxNum = computeMaxSaleInvoiceNum(data, settings.invoicePrefix || 'INV');
  localStorage.setItem(DB_KEYS.INVOICE_COUNTER, String(maxNum));
}

export function getSales(): Sale[] {
  const sales = getStorage<Sale>(DB_KEYS.SALES);
  if (isApiMode() || sales.length === 0) return sales;

  const payments = getStorage<Payment>(DB_KEYS.PAYMENTS);
  if (payments.length === 0) return sales;

  // O(N + M) pre-index upfront payments that do not affect customer balance
  const upfrontBySaleId = new Map<string, number>();
  for (let i = 0; i < payments.length; i++) {
    const p = payments[i];
    if (p.type === 'in' && p.status !== 'voided' && p.affectsCustomerBalance === false) {
      const amt = Number(p.amount || 0);
      if (amt <= 0) continue;
      if (p.saleId) upfrontBySaleId.set(p.saleId, (upfrontBySaleId.get(p.saleId) || 0) + amt);
      if (p.referenceId && p.referenceId !== p.saleId) {
        upfrontBySaleId.set(p.referenceId, (upfrontBySaleId.get(p.referenceId) || 0) + amt);
      }
    }
  }
  if (upfrontBySaleId.size === 0) return sales;

  let changed = false;

  const fixedSales = sales.map((sale) => {
    const duplicatedUpfront = upfrontBySaleId.get(sale.id) || 0;
    if (duplicatedUpfront <= 0) return sale;
    const schedulePaidTotal =
      sale.financing?.schedules?.reduce((sum, schedule) => sum + Number(schedule.paidAmount || 0), 0) || 0;
    const amountToFix = Math.min(duplicatedUpfront, schedulePaidTotal);

    if (amountToFix <= 0) return sale;

    const nextSale: Sale = {
      ...sale,
      paid: Number(Math.max(Number(sale.paid || 0) - amountToFix, 0).toFixed(2)),
      financing: sale.financing
        ? {
            ...sale.financing,
            schedules: sale.financing.schedules ? [...sale.financing.schedules] : sale.financing.schedules,
          }
        : sale.financing,
    };

    if (nextSale.financing?.schedules?.length) {
      let amountToRemove = amountToFix;
      nextSale.financing.schedules = nextSale.financing.schedules.map((schedule) => {
        if (amountToRemove <= 0 || Number(schedule.paidAmount || 0) <= 0) return schedule;

        const removed = Math.min(Number(schedule.paidAmount || 0), amountToRemove);
        amountToRemove = Number((amountToRemove - removed).toFixed(2));
        const paidAmount = Number(Math.max(Number(schedule.paidAmount || 0) - removed, 0).toFixed(2));

        return {
          ...schedule,
          paidAmount,
          paidAt: paidAmount > 0 ? schedule.paidAt : undefined,
          status: paidAmount <= 0 ? 'unpaid' : paidAmount >= schedule.amount ? 'paid' : 'partial',
        };
      });
    }

    nextSale.remaining = Number(Math.max(Number(nextSale.total || 0) - Number(nextSale.paid || 0), 0).toFixed(2));
    nextSale.status = nextSale.remaining <= 0 ? 'completed' : 'pending';
    changed = true;
    return nextSale;
  });

  if (changed) {
    setStorage(DB_KEYS.SALES, fixedSales);
  }

  return fixedSales;
}

export function getNextSaleInvoiceNumber(): string {
  const settings = getSettings();
  const prefix = settings.invoicePrefix || 'INV';
  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const maxFromSales = computeMaxSaleInvoiceNum(sales, prefix);
  if (isApiMode()) {
    return `${prefix}-${maxFromSales + 1}`;
  }
  const storedCounter = parseInt(localStorage.getItem(DB_KEYS.INVOICE_COUNTER) || '1000', 10);
  const base = Math.max(Number.isFinite(storedCounter) ? storedCounter : 1000, maxFromSales);
  return `${prefix}-${base + 1}`;
}

function nextSaleInvoiceNumber(): string {
  const invoiceCounter = parseInt(localStorage.getItem(DB_KEYS.INVOICE_COUNTER) || '1000', 10) + 1;
  localStorage.setItem(DB_KEYS.INVOICE_COUNTER, invoiceCounter.toString());

  const settings = getSettings();
  return `${settings.invoicePrefix}-${invoiceCounter}`;
}

function buildFinancing(sale: SaleDraft) {
  return sale.financing
    ? {
        ...sale.financing,
        schedules:
          sale.financing.paymentMethod === 'installment'
            ? buildInstallmentSchedule(
                sale.financing.installmentStartDate || addMonths(sale.date, 1),
                sale.remaining,
                sale.financing.installmentMonths || 1,
              )
            : sale.financing.schedules || [],
      }
    : undefined;
}
function buildSaleApiPayload(sale: SaleDraft, invoiceNumber: string | undefined, financing: ReturnType<typeof buildFinancing>) {
  return {
    customerId: sale.customerId,
    customerName: sale.customerName,
    ...(invoiceNumber ? { invoiceNumber } : {}),
    items: sale.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      barcode: item.barcode || null,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      unitCost: Number(item.unitCost || 0),
      discount: Number(item.discount || 0),
      tax: Number(item.tax || 0),
      total: Number(item.total),
      fulfillmentType: item.fulfillmentType || (item as any).sourceType,
      isVehicle: Boolean(item.isVehicle),
      chassisNumber: item.isVehicle ? (item.chassisNumber || null) : null,
      motorNumber: item.isVehicle ? (item.motorNumber || null) : null,
      modelYear: item.isVehicle ? (item.modelYear || null) : null,
      plateNumber: item.isVehicle ? (item.plateNumber || null) : null,
      vehicleNotes: item.isVehicle ? (item.vehicleNotes || null) : null,
      createOnDemandProduct: Boolean((item as any).createOnDemandProduct || String(item.productId || '').startsWith('temp_ondemand_')),
    })),
    subtotal: Number(sale.subtotal),
    discount: Number(sale.discount || 0),
    tax: Number(sale.tax || 0),
    total: Number(sale.total),
    paid: Number(sale.paid || 0),
    date: sale.date,
    paymentChannel: sale.paymentChannel || 'cash',
    paymentDate: sale.paymentDate || sale.date,
    notes: sale.notes || '',
    financing: financing || null,
    guarantors: sale.guarantors,
    ...(sale.autoPurchases && sale.autoPurchases.length > 0 ? { autoPurchases: sale.autoPurchases } : {}),
  };
}
export async function createSale(sale: SaleDraft): Promise<Sale & { autoPurchaseNumbers?: string[]; receiptNumber?: string | null }> {
  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const financing = buildFinancing(sale);

  if (isApiMode()) {
    // Omit client-guessed invoiceNumber so the backend generates a conflict-free sequential number atomically
    const res = await api.createSale(buildSaleApiPayload(sale, undefined, financing), sale.idempotencyKey);
    const resolvedInvoiceNumber = res.invoiceNumber || nextSaleInvoiceNumber();
    const newSale: Sale & { autoPurchaseNumbers?: string[]; receiptNumber?: string | null } = {
      ...sale,
      id: res.id,
      invoiceNumber: resolvedInvoiceNumber,
      createdAt: new Date().toISOString(),
      version: 1,
      locked: false,
      lastEditedBy: sale.createdBy,
      lastEditedAt: new Date().toISOString(),
      financing,
      autoPurchaseNumbers: res.autoPurchaseNumbers || [],
      receiptNumber: res.receiptNumber ?? null,
    };
    sales.push(syncSalePaymentStatus(newSale));
    setStorage(DB_KEYS.SALES, sales);
    const settings = getSettings();
    const maxNum = computeMaxSaleInvoiceNum(sales, settings.invoicePrefix || 'INV');
    localStorage.setItem(DB_KEYS.INVOICE_COUNTER, String(maxNum));
    await syncProducts();
    return newSale;
  }

  const invoiceNumber = nextSaleInvoiceNumber();

  const newSale: Sale = {
    ...sale,
    id: generateId(),
    invoiceNumber,
    createdAt: new Date().toISOString(),
    version: 1,
    locked: false,
    lastEditedBy: sale.createdBy,
    lastEditedAt: new Date().toISOString(),
    financing,
  };
  sales.push(syncSalePaymentStatus(newSale));
  setStorage(DB_KEYS.SALES, sales);

  sale.items.forEach((item) => {
    updateProductQuantity(item.productId, -item.quantity);
  });

  const localProds = getStorage<any>(DB_KEYS.PRODUCTS);
  const remainingProds = localProds.filter((p: any) => !(p.fulfillmentType === 'stocked' && p.quantity <= 0));
  setStorage(DB_KEYS.PRODUCTS, remainingProds);

  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const customerIndex = customers.findIndex((c) => c.id === sale.customerId);
  if (customerIndex !== -1) {
    customers[customerIndex].balance += sale.remaining;
    setStorage(DB_KEYS.CUSTOMERS, customers);
  }

  createAuditLog({
    action: 'sale.create',
    entityType: 'sale',
    entityId: newSale.id,
    payload: { invoiceNumber: newSale.invoiceNumber, total: newSale.total, remaining: newSale.remaining },
    createdBy: sale.createdBy || 'system',
  });

  return newSale;
}

export async function updateSale(saleId: string, updatedSaleData: SaleDraft): Promise<Sale> {
  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const saleIndex = sales.findIndex((s) => s.id === saleId);

  if (saleIndex === -1) {
    throw new Error('Sale was not found');
  }

  const oldSale = sales[saleIndex];
  if ((oldSale.paid || 0) > 0 || (oldSale.financing?.schedules?.some((s) => s.paidAmount > 0) ?? false)) {
    throw new Error('Cannot edit a sale that has payments.');
  }
  if (oldSale.locked) {
    throw new Error('Sale is locked and cannot be edited.');
  }

  if (!isApiMode()) {
    oldSale.items.forEach((item) => {
      updateProductQuantity(item.productId, item.quantity);
    });

    const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
    const oldCustomerIndex = customers.findIndex((c) => c.id === oldSale.customerId);
    if (oldCustomerIndex !== -1) {
      customers[oldCustomerIndex].balance -= oldSale.remaining;
    }

    const newCustomerIndex = customers.findIndex((c) => c.id === updatedSaleData.customerId);
    if (newCustomerIndex !== -1) {
      customers[newCustomerIndex].balance += updatedSaleData.remaining;
    }
    setStorage(DB_KEYS.CUSTOMERS, customers);

    updatedSaleData.items.forEach((item) => {
      updateProductQuantity(item.productId, -item.quantity);
    });
  }

  const financing = buildFinancing(updatedSaleData);
  const newSale: Sale = {
    ...oldSale,
    ...updatedSaleData,
    id: oldSale.id,
    invoiceNumber: oldSale.invoiceNumber,
    createdAt: oldSale.createdAt,
    version: (oldSale.version || 1) + 1,
    lastEditedBy: updatedSaleData.createdBy || oldSale.createdBy,
    lastEditedAt: new Date().toISOString(),
    financing,
  };

  const syncedSale = syncSalePaymentStatus(newSale);

  if (isApiMode()) {
    await api.updateSale(saleId, {
      ...buildSaleApiPayload(updatedSaleData, oldSale.invoiceNumber, financing),
      replaceAutoPurchases: Boolean((updatedSaleData as any).replaceAutoPurchases),
    });
  }

  sales[saleIndex] = syncedSale;
  setStorage(DB_KEYS.SALES, sales);

  createAuditLog({
    action: 'sale.update',
    entityType: 'sale',
    entityId: syncedSale.id,
    payload: { invoiceNumber: syncedSale.invoiceNumber, version: syncedSale.version, total: syncedSale.total, remaining: syncedSale.remaining },
    createdBy: updatedSaleData.createdBy || 'system',
  });

  return syncedSale;
}

export async function deleteSale(saleId: string, deletedBy = 'system'): Promise<boolean> {
  if (isApiMode()) {
    const sale = getStorage<Sale>(DB_KEYS.SALES).find((entry) => entry.id === saleId);
    await api.deleteSale(saleId);

    const [freshSales, freshCustomers, freshProducts, freshSuppliers, freshPurchases] = await Promise.all([
      api.listSales(),
      api.listCustomers(),
      api.listProducts(),
      api.listSuppliers(),
      api.listPurchases(),
    ]);

    setStorage(DB_KEYS.SALES, freshSales);
    setStorage(DB_KEYS.CUSTOMERS, freshCustomers);
    setStorage(DB_KEYS.PRODUCTS, freshProducts);
    setStorage(DB_KEYS.SUPPLIERS, freshSuppliers);
    setStorage(DB_KEYS.PURCHASES, freshPurchases);

    const payments = getStorage<Payment>(DB_KEYS.PAYMENTS);
    setStorage(
      DB_KEYS.PAYMENTS,
      payments.filter(
        (payment) =>
          payment.saleId !== saleId &&
          !(payment.referenceType === 'sale' && payment.referenceId === saleId) &&
          (!sale || payment.invoiceNumber !== sale.invoiceNumber),
      ),
    );
    const collectionTasks = getStorage<InstallmentCollectionTask>(DB_KEYS.COLLECTION_TASKS);
    setStorage(
      DB_KEYS.COLLECTION_TASKS,
      collectionTasks.filter((task) => task.saleId !== saleId),
    );
    const rescheduleRequests = getStorage<RescheduleRequest>(DB_KEYS.RESCHEDULE_REQUESTS);
    setStorage(
      DB_KEYS.RESCHEDULE_REQUESTS,
      rescheduleRequests.filter((request) => request.saleId !== saleId),
    );
    return true;
  }

  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const sale = sales.find((entry) => entry.id === saleId);
  if (!sale) return false;

  setStorage(
    DB_KEYS.SALES,
    sales.filter((entry) => entry.id !== saleId),
  );

  sale.items.forEach((item) => {
    updateProductQuantity(item.productId, item.quantity);
  });

  const purchases = getStorage<Purchase>(DB_KEYS.PURCHASES);
  const linkedPurchases = purchases.filter((purchase) => {
    const notes = purchase.notes || '';
    const isAutoPurchase = notes.includes('���� ������') || notes.includes('?�?�?�?? ??U�U�?�?�U?');
    const linkedByInvoice = notes.includes(sale.invoiceNumber);
    const likelySameContract =
      purchase.date === sale.date &&
      notes.includes(sale.customerName) &&
      purchase.items.every((purchaseItem) =>
        sale.items.some((saleItem) => saleItem.productId === purchaseItem.productId),
      );

    return isAutoPurchase && (linkedByInvoice || likelySameContract);
  });

  if (linkedPurchases.length > 0) {
    const linkedPurchaseIds = new Set(linkedPurchases.map((purchase) => purchase.id));
    setStorage(
      DB_KEYS.PURCHASES,
      purchases.filter((purchase) => !linkedPurchaseIds.has(purchase.id)),
    );

    linkedPurchases.forEach((purchase) => {
      purchase.items.forEach((item) => {
        updateProductQuantity(item.productId, -item.quantity);
      });
    });

    const suppliers = getStorage<Supplier>(DB_KEYS.SUPPLIERS);
    linkedPurchases.forEach((purchase) => {
      const supplierIndex = suppliers.findIndex((supplier) => supplier.id === purchase.supplierId);
      if (supplierIndex !== -1) {
        suppliers[supplierIndex].balance = Number(
          Math.max(Number(suppliers[supplierIndex].balance || 0) - Number(purchase.remaining || 0), 0).toFixed(2),
        );
      }
    });
    setStorage(DB_KEYS.SUPPLIERS, suppliers);
  }

  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const customerIndex = customers.findIndex((customer) => customer.id === sale.customerId);
  if (customerIndex !== -1) {
    customers[customerIndex].balance = Number(
      Math.max(Number(customers[customerIndex].balance || 0) - Number(sale.remaining || 0), 0).toFixed(2),
    );
    setStorage(DB_KEYS.CUSTOMERS, customers);
  }

  const payments = getStorage<Payment>(DB_KEYS.PAYMENTS);
  setStorage(
    DB_KEYS.PAYMENTS,
    payments.filter(
      (payment) =>
        payment.saleId !== saleId &&
        !(payment.referenceType === 'sale' && payment.referenceId === saleId) &&
        payment.invoiceNumber !== sale.invoiceNumber,
    ),
  );

  const collectionTasks = getStorage<InstallmentCollectionTask>(DB_KEYS.COLLECTION_TASKS);
  setStorage(
    DB_KEYS.COLLECTION_TASKS,
    collectionTasks.filter((task) => task.saleId !== saleId),
  );

  const rescheduleRequests = getStorage<RescheduleRequest>(DB_KEYS.RESCHEDULE_REQUESTS);
  setStorage(
    DB_KEYS.RESCHEDULE_REQUESTS,
    rescheduleRequests.filter((request) => request.saleId !== saleId),
  );

  createAuditLog({
    action: 'sale.delete',
    entityType: 'sale',
    entityId: sale.id,
    payload: {
      invoiceNumber: sale.invoiceNumber,
      customerId: sale.customerId,
      total: sale.total,
      remaining: sale.remaining,
      itemsCount: sale.items.length,
      deletedAutoPurchaseIds: linkedPurchases.map((purchase) => purchase.id),
    },
    createdBy: deletedBy,
  });

  return true;
}

export async function deferInstallment(saleId: string, payload: {
  installmentId: string;
  newDueDate: string;
  strategy: 'shift_subsequent' | 'merge_next';
  penaltyFee?: number;
  penaltyPaymentType?: 'add_to_debt' | 'collect_cash';
}): Promise<{ message: string; schedules: any[]; sale?: Sale }> {
  if (isApiMode()) {
    return api.deferInstallment(saleId, payload);
  }

  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const saleIndex = sales.findIndex((s) => s.id === saleId);
  if (saleIndex === -1) throw new Error('Contract not found');

  const sale = sales[saleIndex];
  const schedules = sale.financing?.schedules || [];
  const targetIndex = schedules.findIndex((s) => s.id === payload.installmentId);
  if (targetIndex === -1) throw new Error('Installment not found');

  const target = schedules[targetIndex];
  if (target.status === 'paid' || target.status === 'settled_early') {
    throw new Error('لا يمكن ترحيل قسط مسدد بالفعل أو مسوى');
  }

  const penalty = Number(payload.penaltyFee || 0);

  if (payload.strategy === 'shift_subsequent') {
    target.dueDate = payload.newDueDate;
    target.deferred = true;
    target.deferredAt = new Date().toISOString();
    target.notes = 'تم ترحيل القسط وتعديل تاريخ الاستحقاق';
    if (penalty > 0 && payload.penaltyPaymentType === 'add_to_debt') {
      target.amount = Number((target.amount + penalty).toFixed(2));
    }
    for (let i = targetIndex + 1; i < schedules.length; i++) {
      if (schedules[i].status !== 'paid' && schedules[i].status !== 'settled_early') {
        schedules[i].dueDate = addMonths(schedules[i].dueDate, 1);
      }
    }
  } else if (payload.strategy === 'merge_next') {
    const nextIndex = schedules.findIndex(
      (s, idx) => idx > targetIndex && s.status !== 'paid' && s.status !== 'settled_early',
    );
    if (nextIndex === -1) {
      throw new Error('لا يوجد قسط قادم لدمج هذا القسط معه. يرجى استخدام استراتيجية إزاحة الأقساط شهراً للأمام.');
    }
    const nextSch = schedules[nextIndex];
    const unpaidTarget = Number((target.amount - target.paidAmount).toFixed(2));
    const extraPenalty = payload.penaltyPaymentType === 'add_to_debt' && penalty > 0 ? penalty : 0;
    nextSch.amount = Number((nextSch.amount + unpaidTarget + extraPenalty).toFixed(2));
    nextSch.deferred = true;
    nextSch.deferredAt = new Date().toISOString();
    nextSch.notes = `مدمج مع القسط ${target.monthIndex}`;

    target.amount = target.paidAmount;
    target.status = target.paidAmount > 0 ? 'paid' : 'settled_early';
    target.deferred = true;
    target.deferredAt = new Date().toISOString();
    target.notes = `تم ترحيله ودمجه مع القسط ${nextSch.monthIndex}`;
  }

  if (penalty > 0) {
    if (payload.penaltyPaymentType === 'add_to_debt') {
      sale.total = Number((sale.total + penalty).toFixed(2));
      sale.remaining = Number((sale.remaining + penalty).toFixed(2));
      const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
      const custIndex = customers.findIndex((c) => c.id === sale.customerId);
      if (custIndex !== -1) {
        customers[custIndex].balance = Number((customers[custIndex].balance + penalty).toFixed(2));
        setStorage(DB_KEYS.CUSTOMERS, customers);
      }
    }
  }

  if (sale.financing) {
    sale.financing.schedules = schedules;
  }
  sales[saleIndex] = sale;
  setStorage(DB_KEYS.SALES, sales);

  return { message: 'تم ترحيل القسط بنجاح', schedules, sale };
}

export async function returnSale(
  saleId: string,
  payload: { reason?: string; returnDate?: string; refundAmount?: number } = {},
): Promise<{ message: string; refundAmount: number; refundReceipt?: string | null }> {
  if (isApiMode()) {
    const res = await api.returnSale(saleId, payload);
    const [freshSales, freshCustomers, freshProducts] = await Promise.all([
      api.listSales(),
      api.listCustomers(),
      api.listProducts(),
    ]);
    setStorage(DB_KEYS.SALES, freshSales);
    setStorage(DB_KEYS.CUSTOMERS, freshCustomers);
    setStorage(DB_KEYS.PRODUCTS, freshProducts);
    return res;
  }

  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const saleIndex = sales.findIndex((s) => s.id === saleId);
  if (saleIndex === -1) throw new Error('الفاتورة غير موجودة');

  const sale = sales[saleIndex];
  if (sale.status === 'cancelled') throw new Error('الفاتورة ملغاة بالفعل');

  const refundAmount = Math.min(
    Math.max(Number(payload.refundAmount ?? sale.paid ?? 0), 0),
    Number(sale.paid || 0),
  );

  sale.items.forEach((item) => {
    updateProductQuantity(item.productId, item.quantity);
  });

  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const cIdx = customers.findIndex((c) => c.id === sale.customerId);
  if (cIdx !== -1 && sale.remaining > 0) {
    customers[cIdx].balance = Number(Math.max(Number(customers[cIdx].balance || 0) - sale.remaining, 0).toFixed(2));
    setStorage(DB_KEYS.CUSTOMERS, customers);
  }

  if (refundAmount > 0) {
    const payments = getStorage<Payment>(DB_KEYS.PAYMENTS);
    const returnDate = payload.returnDate || new Date().toISOString().split('T')[0];
    payments.push({
      id: generateId(),
      type: 'out',
      amount: refundAmount,
      referenceId: sale.id,
      referenceType: 'sale_return' as any,
      description: `مرتجع / استرداد نقدية فاتورة ${sale.invoiceNumber}${payload.reason ? ` (${payload.reason})` : ''}`,
      date: returnDate,
      receiptNumber: `RET-${sale.id.slice(-6).toUpperCase()}`,
      status: 'posted',
      channel: 'cash',
      customerId: sale.customerId,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      affectsCustomerBalance: false,
      createdBy: 'system',
      createdAt: new Date().toISOString(),
    });
    setStorage(DB_KEYS.PAYMENTS, payments);
  }

  sales[saleIndex] = {
    ...sale,
    status: 'cancelled',
    remaining: 0,
    paid: Number((Number(sale.paid || 0) - refundAmount).toFixed(2)),
    locked: true,
    financing: sale.financing
      ? {
          ...sale.financing,
          schedules: (sale.financing.schedules || []).map((sch) =>
            sch.status === 'paid' || sch.status === 'settled_early'
              ? sch
              : { ...sch, amount: sch.paidAmount, status: 'settled_early', notes: 'ملغى بمرتجع فاتورة' }
          ),
        }
      : sale.financing,
  };
  setStorage(DB_KEYS.SALES, sales);

  createAuditLog({
    action: 'sale.return',
    entityType: 'sale',
    entityId: sale.id,
    payload: { invoiceNumber: sale.invoiceNumber, refundAmount, reason: payload.reason || '' },
    createdBy: 'system',
  });

  return { message: `تم تسجيل مرتجع الفاتورة ${sale.invoiceNumber} بنجاح`, refundAmount };
}