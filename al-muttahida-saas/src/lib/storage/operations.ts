import { ClosingPeriod, InstallmentCollectionTask, RescheduleRequest } from '../../types';
import { DB_KEYS, createAuditLog, generateId, getStorage, setStorage } from './core';
import { api, isApiMode } from '../apiClient';

export function getCollectionTasks(): InstallmentCollectionTask[] {
  return getStorage<InstallmentCollectionTask>(DB_KEYS.COLLECTION_TASKS);
}

export function createCollectionTask(
  task: Omit<InstallmentCollectionTask, 'id' | 'createdAt' | 'updatedAt'>,
  createdBy: string,
): InstallmentCollectionTask {
  const tasks = getCollectionTasks();
  const newTask: InstallmentCollectionTask = {
    ...task,
    id: generateId(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  tasks.push(newTask);
  setStorage(DB_KEYS.COLLECTION_TASKS, tasks);
  createAuditLog({ action: 'collection_task.create', entityType: 'collection_task', entityId: newTask.id, payload: newTask, createdBy });
  return newTask;
}

export function getRescheduleRequests(): RescheduleRequest[] {
  return getStorage<RescheduleRequest>(DB_KEYS.RESCHEDULE_REQUESTS);
}

export function createRescheduleRequest(
  req: Omit<RescheduleRequest, 'id' | 'requestedAt' | 'status'>,
): RescheduleRequest {
  const requests = getRescheduleRequests();
  const newReq: RescheduleRequest = {
    ...req,
    id: generateId(),
    requestedAt: new Date().toISOString(),
    status: 'pending',
  };
  requests.push(newReq);
  setStorage(DB_KEYS.RESCHEDULE_REQUESTS, requests);
  createAuditLog({ action: 'reschedule.request', entityType: 'reschedule_request', entityId: newReq.id, payload: newReq, createdBy: req.requestedBy });
  return newReq;
}

export function updateRescheduleRequestStatus(id: string, status: 'approved' | 'rejected', reviewedBy: string): RescheduleRequest {
  const requests = getRescheduleRequests();
  const index = requests.findIndex((r) => r.id === id);
  if (index === -1) throw new Error('طلب إعادة الجدولة غير موجود');
  requests[index] = { ...requests[index], status, reviewedBy, reviewedAt: new Date().toISOString() };
  setStorage(DB_KEYS.RESCHEDULE_REQUESTS, requests);
  createAuditLog({ action: 'reschedule.review', entityType: 'reschedule_request', entityId: id, payload: { status }, createdBy: reviewedBy });
  return requests[index];
}

export function getClosingPeriods(): ClosingPeriod[] {
  return getStorage<ClosingPeriod>(DB_KEYS.CLOSING_PERIODS);
}

export function closePeriod(periodType: 'daily' | 'monthly', periodDate: string, closedBy: string, notes?: string, totals?: { totalIn?: number; totalOut?: number; netMovement?: number; closingBalance?: number }): ClosingPeriod {
  const periods = getClosingPeriods();
  const index = periods.findIndex((p) => p.periodType === periodType && p.periodDate === periodDate);
  if (index !== -1 && periods[index].status === 'closed') return periods[index];

  const period: ClosingPeriod = index === -1
    ? { id: generateId(), periodType, periodDate, status: 'closed', closedBy, closedAt: new Date().toISOString(), notes, ...(totals || {}) }
    : { ...periods[index], status: 'closed', closedBy, closedAt: new Date().toISOString(), notes, ...(totals || {}) };

  if (index === -1) periods.push(period);
  else periods[index] = period;
  setStorage(DB_KEYS.CLOSING_PERIODS, periods);
  createAuditLog({ action: 'period.close', entityType: 'closing_period', entityId: period.id, payload: { periodType, periodDate }, createdBy: closedBy });
  return period;
}

export function isDateClosed(date: string): boolean {
  if (!date) return false;
  const raw = String(date).trim();
  let normalized = raw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const dmy = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (dmy) {
      normalized = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    } else {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        normalized = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
      }
    }
  }
  const periods = getClosingPeriods();
  const month = normalized.slice(0, 7);
  return periods.some((p) => p.status === 'closed' && ((p.periodType === 'daily' && p.periodDate === normalized) || (p.periodType === 'monthly' && p.periodDate === month)));
}

export async function syncClosingPeriods(): Promise<void> {
  if (!isApiMode()) return;
  try {
    const rows = await api.listClosingPeriods();
    const mapped: ClosingPeriod[] = rows.map((r: any) => ({
      id: r.id,
      periodType: r.period_type,
      periodDate: r.period_date,
      status: r.status,
      closedBy: r.closed_by,
      closedAt: r.closed_at,
      notes: r.notes,
      totalIn: r.total_in != null ? Number(r.total_in) : (r.totalIn != null ? Number(r.totalIn) : undefined),
      totalOut: r.total_out != null ? Number(r.total_out) : (r.totalOut != null ? Number(r.totalOut) : undefined),
      netMovement: r.net_movement != null ? Number(r.net_movement) : (r.netMovement != null ? Number(r.netMovement) : undefined),
      closingBalance: r.closing_balance != null ? Number(r.closing_balance) : (r.closingBalance != null ? Number(r.closingBalance) : undefined),
    }));
    setStorage(DB_KEYS.CLOSING_PERIODS, mapped);
  } catch {
    // silently fail sync
  }
}

export async function closePeriodApi(periodType: 'daily' | 'monthly', periodDate: string, closedBy: string, notes?: string, totals?: { totalIn?: number; totalOut?: number; netMovement?: number; closingBalance?: number }): Promise<ClosingPeriod> {
  if (isApiMode()) {
    await api.closePeriod({ periodType, periodDate, notes });
    await syncClosingPeriods();
    const periods = getClosingPeriods();
    return periods.find((p) => p.periodType === periodType && p.periodDate === periodDate) || closePeriod(periodType, periodDate, closedBy, notes, totals);
  }
  return closePeriod(periodType, periodDate, closedBy, notes, totals);
}

export async function reopenPeriodApi(periodType: 'daily' | 'monthly', periodDate: string, reopenedBy: string): Promise<void> {
  if (isApiMode()) {
    await api.reopenPeriod({ periodType, periodDate });
    await syncClosingPeriods();
    return;
  }

  const periods = getClosingPeriods();
  const nextPeriods = periods.map((p) =>
    p.periodType === periodType && p.periodDate === periodDate
      ? { ...p, status: 'reopened' as const }
      : p
  );
  setStorage(DB_KEYS.CLOSING_PERIODS, nextPeriods);
  createAuditLog({ action: 'period.reopen', entityType: 'closing_period', entityId: periodDate, payload: { periodType, periodDate }, createdBy: reopenedBy });
}
