import { Customer, Sale } from '../../types';
import { DB_KEYS, getStorage, setStorage, generateId } from './core';
import { api, isApiMode } from '../apiClient';

export function getCustomers(): Customer[] {
  return getStorage<Customer>(DB_KEYS.CUSTOMERS);
}

export async function syncCustomers(): Promise<void> {
  if (!isApiMode()) return;
  const data = await api.listCustomers();
  setStorage(DB_KEYS.CUSTOMERS, data);
}

export async function createCustomer(customer: Omit<Customer, 'id' | 'createdAt' | 'updatedAt' | 'balance'> & { balance?: number }): Promise<Customer> {
  const requiredFields = ['name', 'phone', 'address', 'city', 'governorate', 'region', 'nationalId'];
  const missing = requiredFields.filter((field) => !(field in customer) || !customer[field as keyof typeof customer]);
  if (missing.length > 0) {
    throw new Error(`الحقول المطلوبة مفقودة: ${missing.join(', ')}`);
  }

  if (isApiMode()) {
    const res = await api.createCustomer(customer);
    const newCustomer: Customer = {
      ...customer,
      id: res.id,
      balance: customer.balance || 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as Customer;
    const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
    customers.push(newCustomer);
    setStorage(DB_KEYS.CUSTOMERS, customers);
    return newCustomer;
  }

  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const newCustomer: Customer = {
    ...customer,
    id: generateId(),
    balance: customer.balance || 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as Customer;
  customers.push(newCustomer);
  setStorage(DB_KEYS.CUSTOMERS, customers);
  return newCustomer;
}

export interface LegalCaseDetails {
  caseNumber?: string | null;
  caseYear?: string | null;
  caseCourt?: string | null;
  caseNotes?: string | null;
}

export async function toggleCustomerSued(
  id: string,
  isSued: boolean,
  suedDate?: string,
  caseDetails?: LegalCaseDetails,
): Promise<Customer | null> {
  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const index = customers.findIndex(c => c.id === id);

  const now = new Date().toISOString();
  const finalSuedDate = isSued ? (suedDate || now) : undefined;
  const finalCase = isSued
    ? {
        caseNumber: caseDetails?.caseNumber?.trim() || undefined,
        caseYear: caseDetails?.caseYear?.trim() || undefined,
        caseCourt: caseDetails?.caseCourt?.trim() || undefined,
        caseNotes: caseDetails?.caseNotes?.trim() || undefined,
      }
    : {
        caseNumber: undefined,
        caseYear: undefined,
        caseCourt: undefined,
        caseNotes: undefined,
      };

  if (isApiMode()) {
    await api.toggleCustomerSued(id, isSued, finalSuedDate, caseDetails);
    if (index !== -1) {
      customers[index] = {
        ...customers[index],
        isSued,
        suedDate: finalSuedDate,
        ...finalCase,
        updatedAt: now,
      };
      setStorage(DB_KEYS.CUSTOMERS, customers);
      return customers[index];
    }
    return { id, isSued, suedDate: finalSuedDate, ...finalCase, updatedAt: now } as Customer;
  }

  if (index === -1) return null;

  customers[index] = {
    ...customers[index],
    isSued,
    suedDate: finalSuedDate,
    ...finalCase,
    updatedAt: now,
  };
  setStorage(DB_KEYS.CUSTOMERS, customers);
  return customers[index];
}

export async function updateCustomer(id: string, updates: Partial<Customer>): Promise<Customer | null> {
  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const index = customers.findIndex(c => c.id === id);

  // If this is a legal referral toggle only, delegate to toggleCustomerSued safely
  const updateKeys = Object.keys(updates);
  if (updateKeys.length > 0 && updateKeys.every(k => k === 'isSued' || k === 'suedDate')) {
    return toggleCustomerSued(id, !!updates.isSued, updates.suedDate);
  }

  if (index === -1 && !isApiMode()) {
    return null;
  }

  const requiredFields = ['name', 'phone', 'address', 'city', 'governorate', 'region', 'nationalId'];
  const baseCustomer = index !== -1 ? customers[index] : ({ id } as Customer);
  const merged = { ...baseCustomer, ...updates } as Customer;
  const missing = requiredFields.filter((field) => !(field in merged) || !merged[field as keyof typeof merged]);
  if (missing.length > 0) {
    throw new Error(`الحقول المطلوبة مفقودة في تعديل العميل: ${missing.join(', ')}`);
  }

  if (isApiMode()) {
    await api.updateCustomer(id, merged);
  }

  const updatedRecord: Customer = { ...merged, updatedAt: new Date().toISOString() };
  if (index !== -1) {
    customers[index] = updatedRecord;
  } else {
    customers.push(updatedRecord);
  }
  setStorage(DB_KEYS.CUSTOMERS, customers);
  return updatedRecord;
}

export async function deleteCustomer(id: string): Promise<boolean> {
  const customers = getStorage<Customer>(DB_KEYS.CUSTOMERS);
  const target = customers.find(c => c.id === id);
  const sales = getStorage<Sale>(DB_KEYS.SALES);
  const activeSales = sales.filter(s =>
    s.status !== 'cancelled' &&
    (s.customerId === id || (target && s.customerName?.trim() === target.name?.trim()))
  );
  if (activeSales.length > 0) {
    throw new Error(`لا يمكن حذف هذا العميل لوجود (${activeSales.length}) فاتورة/تعاقد ساري مسجل باسمه في النظام.`);
  }

  if (isApiMode()) {
    await api.deleteCustomer(id);
    const filtered = customers.filter(c => c.id !== id);
    if (filtered.length !== customers.length) {
      setStorage(DB_KEYS.CUSTOMERS, filtered);
      return true;
    }
    return false;
  }

  const filtered = customers.filter(c => c.id !== id);
  if (filtered.length !== customers.length) {
    setStorage(DB_KEYS.CUSTOMERS, filtered);
    return true;
  }
  return false;
}
