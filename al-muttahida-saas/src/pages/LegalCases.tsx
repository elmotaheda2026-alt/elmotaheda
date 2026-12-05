import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Gavel,
  Printer,
  RefreshCw,
  Search,
  Shield,
  User,
  Scale,
  Plus,
} from 'lucide-react';
import { Customer, LegalCase } from '../types';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { hasPermission } from '../lib/permissions';
import { api, isApiMode } from '../lib/apiClient';
import { getCustomers } from '../lib/storage';
import { formatDateDisplay } from '../lib/dateUtils';
import { useRealtimeSync } from '../lib/realtimeSync';
import LoadingState from '../components/LoadingState';
import LegalReferralModal, { type LegalCaseFormValues } from '../components/LegalReferralModal';

const normalizeArabic = (str: string): string => {
  if (!str) return '';
  return str
    .replace(/[أإآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىي]/g, 'ي')
    .trim()
    .toLowerCase();
};

export default function LegalCases() {
  const { settings, user } = useAuth();
  const { confirmDialog, showToast } = useDialog();

  const [legalCases, setLegalCases] = useState<LegalCase[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [partyFilter, setPartyFilter] = useState<'all' | 'customer' | 'guarantor'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'verdict' | 'settled' | 'closed'>('all');
  const [editingLegalCase, setEditingLegalCase] = useState<LegalCase | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const canWrite = hasPermission(user, 'sales:write');

  const loadData = async (silent = false) => {
    if (!silent) setIsLoading(true);
    try {
      if (isApiMode()) {
        const [casesData, customersData] = await Promise.all([
          api.listLegalCases(),
          api.listCustomers(),
        ]);
        setLegalCases(Array.isArray(casesData) ? casesData : []);
        setCustomers(Array.isArray(customersData) ? customersData : []);
      } else {
        setCustomers(getCustomers());
      }
    } catch (err: any) {
      console.error('Failed to load legal cases:', err);
      if (!silent) {
        showToast(err?.message || 'تعذر تحميل سجل القضايا', 'error');
      }
    } finally {
      if (!silent) setIsLoading(false);
    }
  };

  useEffect(() => {
    void loadData(false);
  }, []);

  useRealtimeSync(['legal_cases', 'customers'], () => {
    void loadData(true);
  });

  const stats = useMemo(() => {
    let customerCount = 0;
    let guarantorCount = 0;
    let openCount = 0;
    for (const lc of legalCases) {
      if (lc.partyType === 'guarantor') guarantorCount += 1;
      else customerCount += 1;
      if (!lc.status || lc.status === 'open') openCount += 1;
    }
    return {
      total: legalCases.length,
      customerCount,
      guarantorCount,
      openCount,
    };
  }, [legalCases]);

  const filteredLegalCases = useMemo(() => {
    const q = normalizeArabic(searchTerm);
    return legalCases.filter((lc) => {
      if (partyFilter !== 'all' && lc.partyType !== partyFilter) return false;
      if (statusFilter !== 'all' && (lc.status || 'open') !== statusFilter) return false;
      if (!q) return true;
      return (
        normalizeArabic(lc.defendantName || '').includes(q) ||
        normalizeArabic(lc.customerName || '').includes(q) ||
        (lc.caseNumber || '').toLowerCase().includes(q) ||
        (lc.caseYear || '').includes(q) ||
        normalizeArabic(lc.caseCourt || '').includes(q) ||
        (lc.defendantPhone || '').includes(q) ||
        normalizeArabic(lc.notes || '').includes(q)
      );
    });
  }, [legalCases, searchTerm, partyFilter, statusFilter]);

  const handleSave = async (vals: LegalCaseFormValues) => {
    setIsSaving(true);
    try {
      const payload = {
        customerId: vals.customerId || null,
        customerName: vals.customerName || null,
        partyType: vals.partyType || 'customer',
        defendantName: vals.defendantName || '',
        defendantPhone: vals.defendantPhone || '',
        caseNumber: vals.caseNumber,
        caseYear: vals.caseYear,
        caseCourt: vals.caseCourt,
        status: vals.status || 'open',
        notes: vals.caseNotes || '',
      };
      if (editingLegalCase) {
        await api.updateLegalCase(editingLegalCase.id, payload);
        showToast('تم تحديث بيانات القضية بنجاح', 'success');
      } else {
        await api.createLegalCase(payload);
        showToast('تمت إضافة القضية بنجاح', 'success');
      }
      setShowModal(false);
      setEditingLegalCase(null);
      await loadData(true);
    } catch (err: any) {
      showToast(err?.message || 'تعذر حفظ القضية.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (lc: LegalCase) => {
    const ok = await confirmDialog({
      title: 'حذف قضية من السجل',
      message: `هل أنت متأكد من حذف القضية رقم ${lc.caseNumber} لسنة ${lc.caseYear} (${lc.defendantName})؟`,
      confirmText: 'حذف القضية',
      type: 'danger',
    });
    if (!ok) return;
    try {
      await api.deleteLegalCase(lc.id);
      showToast('تم حذف القضية بنجاح', 'success');
      await loadData(true);
    } catch (err: any) {
      showToast(err?.message || 'تعذر حذف القضية.', 'error');
    }
  };

  const handlePrintLawyerReport = () => {
    setTimeout(async () => {
      const electronApi = (window as unknown as {
        electronAPI?: { printPreviewCurrent?: (payload?: { title?: string }) => Promise<unknown> };
      }).electronAPI;
      if (electronApi?.printPreviewCurrent) {
        await electronApi.printPreviewCurrent({ title: 'كشف المحامي - شركة المتحدة' });
      } else {
        window.print();
      }
    }, 150);
  };

  return (
    <>
      <div className="desktop-view-container print:hidden">
        {/* Tier 1: Action Bar */}
        <div className="erp-action-bar shrink-0">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-8 h-8 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-700">
                <Gavel size={17} />
              </div>
              <h2 className="text-lg font-black text-slate-900">الشئون القانونية</h2>
            </div>

            <div className="inline-flex h-9 items-center rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-xs font-bold shrink-0">
              {([
                { key: 'all', label: `الكل (${stats.total})` },
                { key: 'customer', label: `عملاء (${stats.customerCount})` },
                { key: 'guarantor', label: `ضامنين (${stats.guarantorCount})` },
              ] as const).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setPartyFilter(item.key)}
                  className={`h-full px-3 rounded-lg transition-all text-xs whitespace-nowrap cursor-pointer ${
                    partyFilter === item.key
                      ? 'bg-white text-rose-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 outline-none focus:border-rose-500 cursor-pointer"
            >
              <option value="all">كل الحالات</option>
              <option value="open">متداولة</option>
              <option value="verdict">صدر حكم</option>
              <option value="settled">تم التصالح</option>
              <option value="closed">منتهية</option>
            </select>

            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="بحث باسم المدعى عليه، رقم القضية، السنة، أو المحكمة..."
                className="w-full h-9 rounded-xl border border-slate-200 bg-white pr-9 pl-3 text-xs font-bold text-slate-800 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100"
              />
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              onClick={() => void loadData(false)}
              className="h-9 w-9 rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 flex items-center justify-center transition-colors cursor-pointer"
              title="تحديث"
            >
              <RefreshCw size={15} className={isLoading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={handlePrintLawyerReport}
              className="h-9 px-3.5 bg-slate-800 text-white rounded-xl hover:bg-slate-900 flex items-center justify-center gap-1.5 font-bold text-xs shadow-xs transition-all whitespace-nowrap cursor-pointer"
            >
              <Printer size={14} />
              <span>طباعة كشف المحامي</span>
            </button>
            {canWrite && (
              <button
                type="button"
                onClick={() => {
                  setEditingLegalCase(null);
                  setShowModal(true);
                }}
                className="h-9 px-4 bg-rose-600 text-white rounded-xl hover:bg-rose-700 flex items-center justify-center gap-1.5 font-bold text-xs shadow-xs transition-all whitespace-nowrap cursor-pointer"
              >
                <Plus size={15} />
                <span>إضافة قضية</span>
              </button>
            )}
          </div>
        </div>

        {/* Tier 2: KPI Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 shrink-0">
          <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-500 block truncate">إجمالي القضايا</span>
              <span className="text-xl font-black text-slate-900 tabular-nums">{stats.total}</span>
            </div>
            <div className="w-10 h-10 bg-rose-50 rounded-xl flex items-center justify-center text-rose-600 shrink-0 border border-rose-100">
              <Gavel size={20} />
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-500 block truncate">قضايا العملاء</span>
              <span className="text-xl font-black text-rose-700 tabular-nums">{stats.customerCount}</span>
            </div>
            <div className="w-10 h-10 bg-red-50 rounded-xl flex items-center justify-center text-red-600 shrink-0 border border-red-100">
              <User size={20} />
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-500 block truncate">قضايا الضامنين</span>
              <span className="text-xl font-black text-amber-700 tabular-nums">{stats.guarantorCount}</span>
            </div>
            <div className="w-10 h-10 bg-amber-50 rounded-xl flex items-center justify-center text-amber-600 shrink-0 border border-amber-100">
              <Shield size={20} />
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-500 block truncate">قضايا متداولة</span>
              <span className="text-xl font-black text-indigo-700 tabular-nums">{stats.openCount}</span>
            </div>
            <div className="w-10 h-10 bg-indigo-50 rounded-xl flex items-center justify-center text-indigo-600 shrink-0 border border-indigo-100">
              <Scale size={20} />
            </div>
          </div>
        </div>

        {/* Tier 3: Cases Table Card */}
        <div className="desktop-table-card">
          {isLoading ? (
            <div className="flex-1 flex items-center justify-center p-12">
              <LoadingState size="md" />
            </div>
          ) : (
            <>
              {/* Mobile Cards (< md) */}
              <div className="md:hidden flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5 custom-scrollbar">
                {filteredLegalCases.length === 0 ? (
                  <div className="py-12 px-4 text-center text-slate-400 flex flex-col items-center justify-center">
                    <CheckCircle2 size={36} className="text-slate-300 mb-3" />
                    <p className="font-bold text-sm text-slate-700">لا توجد قضايا مطابقة للبحث</p>
                  </div>
                ) : (
                  filteredLegalCases.map((lc, idx) => (
                    <div key={`mob-lc-${lc.id}`} className="bg-white border border-red-200/80 rounded-2xl p-3.5 shadow-2xs space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[11px] font-black text-slate-400">#{idx + 1}</span>
                            <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${lc.partyType === 'guarantor' ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800'}`}>
                              {lc.partyType === 'guarantor' ? 'ضامن' : 'عميل'}
                            </span>
                            <p className="font-black text-slate-900 text-sm">{lc.defendantName}</p>
                          </div>
                          {lc.partyType === 'guarantor' && lc.customerName && (
                            <p className="text-[11px] text-amber-700 font-semibold mt-0.5">ضامن للعميل: {lc.customerName}</p>
                          )}
                        </div>
                        <span className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-black shrink-0 tabular-nums">
                          {lc.caseNumber} / {lc.caseYear}
                        </span>
                      </div>
                      <p className="text-xs font-bold text-slate-700">{lc.caseCourt}</p>
                      {canWrite && (
                        <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-slate-100">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingLegalCase(lc);
                              setShowModal(true);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                          >
                            تعديل
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete(lc)}
                            className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold cursor-pointer"
                          >
                            حذف
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              {/* Desktop Table (>= md) */}
              <div className="hidden md:block desktop-table-scroll">
                <table className="w-full bg-white border-collapse">
                  <thead className="desktop-sticky-header">
                    <tr>
                      <th className="px-3 py-3 text-center w-12">#</th>
                      <th className="px-4 py-3 text-right">المدعى عليه</th>
                      <th className="px-3 py-3 text-center">الصفة</th>
                      <th className="px-4 py-3 text-center">رقم القضية</th>
                      <th className="px-4 py-3 text-right">المحكمة / القسم</th>
                      <th className="px-3 py-3 text-center">الحالة</th>
                      <th className="px-4 py-3 text-center">الإجراءات</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredLegalCases.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-5 py-16 text-center text-slate-400">
                          <div className="flex flex-col items-center justify-center min-h-[200px]">
                            <CheckCircle2 size={40} className="text-slate-300 mb-3" />
                            <p className="font-bold text-sm text-slate-700">لا توجد قضايا مسجلة مطابقة للبحث</p>
                          </div>
                        </td>
                      </tr>
                    ) : (
                      filteredLegalCases.map((lc, idx) => {
                        const statusBadge =
                          lc.status === 'verdict'
                            ? { label: 'صدر حكم', cls: 'bg-purple-50 text-purple-700 border-purple-200' }
                            : lc.status === 'settled'
                              ? { label: 'تم التصالح', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
                              : lc.status === 'closed'
                                ? { label: 'منتهية', cls: 'bg-slate-100 text-slate-600 border-slate-200' }
                                : { label: 'متداولة', cls: 'bg-rose-50 text-rose-700 border-rose-200' };
                        return (
                          <tr key={lc.id} className="hover:bg-red-50/40 transition-colors">
                            <td className="px-3 py-3 text-center text-xs font-black text-slate-400">{idx + 1}</td>
                            <td className="px-4 py-3">
                              <div className="flex flex-col">
                                <span className="font-bold text-slate-900 text-xs md:text-sm">{lc.defendantName}</span>
                                {lc.partyType === 'guarantor' && lc.customerName && (
                                  <span className="text-[11px] text-amber-700 font-semibold">ضامن للعميل: {lc.customerName}</span>
                                )}
                                {lc.notes && (
                                  <span className="text-[11px] text-slate-400 truncate max-w-[260px]" title={lc.notes}>{lc.notes}</span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3 text-center">
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-lg text-[11px] font-black border ${
                                  lc.partyType === 'guarantor'
                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                    : 'bg-rose-50 text-rose-800 border-rose-200'
                                }`}
                              >
                                {lc.partyType === 'guarantor' ? 'ضامن' : 'عميل'}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-center">
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-900 font-black text-xs tabular-nums">
                                {lc.caseNumber} لسنة {lc.caseYear}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-xs md:text-sm font-semibold text-slate-700">{lc.caseCourt}</td>
                            <td className="px-3 py-3 text-center">
                              <span className={`inline-flex px-2.5 py-0.5 rounded-lg text-[11px] font-bold border ${statusBadge.cls}`}>
                                {statusBadge.label}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-center">
                              {canWrite && (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLegalCase(lc);
                                      setShowModal(true);
                                    }}
                                    className="px-2.5 py-1.5 rounded-xl bg-slate-100 text-slate-700 hover:bg-slate-200 text-xs font-bold transition-colors cursor-pointer"
                                  >
                                    تعديل
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDelete(lc)}
                                    className="px-2.5 py-1.5 rounded-xl bg-rose-50 text-rose-700 hover:bg-rose-100 text-xs font-bold border border-rose-200 transition-colors cursor-pointer"
                                  >
                                    حذف
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              <div className="erp-status-bar shrink-0">
                <div className="font-bold text-slate-700">
                  إجمالي القضايا المعروضة: <span className="text-slate-900 font-black mx-1">{filteredLegalCases.length}</span>
                  <span className="text-xs text-slate-400 mr-2">
                    (عملاء: {filteredLegalCases.filter((c) => c.partyType === 'customer').length} • ضامنين:{' '}
                    {filteredLegalCases.filter((c) => c.partyType === 'guarantor').length})
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Add / Edit Legal Case Modal */}
      <LegalReferralModal
        open={showModal}
        customerName={editingLegalCase?.defendantName || ''}
        isEditing={Boolean(editingLegalCase)}
        allowPartySelection
        customers={customers}
        isSubmitting={isSaving}
        initialValues={
          editingLegalCase
            ? {
                partyType: editingLegalCase.partyType,
                defendantName: editingLegalCase.defendantName,
                defendantPhone: editingLegalCase.defendantPhone || '',
                customerId: editingLegalCase.customerId || '',
                customerName: editingLegalCase.customerName || '',
                caseNumber: editingLegalCase.caseNumber,
                caseYear: editingLegalCase.caseYear,
                caseCourt: editingLegalCase.caseCourt,
                caseNotes: editingLegalCase.notes || '',
                status: editingLegalCase.status,
              }
            : undefined
        }
        onClose={() => {
          if (!isSaving) {
            setShowModal(false);
            setEditingLegalCase(null);
          }
        }}
        onConfirm={(vals) => void handleSave(vals)}
      />

      {/* Printable Lawyer Report */}
      <div className="hidden print:block bg-white text-slate-900 w-full text-right" dir="rtl">
        <div className="flex justify-between items-start border-b-2 border-slate-900 pb-3 mb-4">
          <div>
            <h1 className="text-2xl font-black text-slate-900 mb-0.5">{settings.companyName}</h1>
            <p className="text-slate-600 text-xs">
              {settings.companyAddress} | {settings.companyPhone}
            </p>
          </div>
          <div className="text-left">
            <h2 className="text-xl font-bold text-red-800 border-b-2 border-red-700 pb-0.5 mb-1 inline-block">
              كشف سجل القضايا والشئون القانونية (كشف المحامي)
            </h2>
            <p className="text-slate-500 font-semibold text-[10px]">
              تاريخ الاستخراج والطباعة: {formatDateDisplay(new Date())}
            </p>
          </div>
        </div>

        <table className="w-full text-right border-collapse text-xs">
          <thead>
            <tr className="border-b-2 border-slate-800 bg-slate-100 text-slate-900 font-bold">
              <th className="p-2 w-10 text-center whitespace-nowrap">#</th>
              <th className="p-2 text-right">المدعى عليه</th>
              <th className="p-2 text-center w-16 whitespace-nowrap">الصفة</th>
              <th className="p-2 text-center w-28 whitespace-nowrap">رقم القضية</th>
              <th className="p-2 text-right">المحكمة / القسم</th>
              <th className="p-2 text-center w-20 whitespace-nowrap">الحالة</th>
              <th className="p-2 text-right w-36">الهاتف / ملاحظات</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-300">
            {filteredLegalCases.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-6 text-center text-slate-500 font-bold">
                  لا توجد قضايا مسجلة حالياً.
                </td>
              </tr>
            ) : (
              filteredLegalCases.map((lc, idx) => {
                const statusLabel =
                  lc.status === 'verdict'
                    ? 'صدر حكم'
                    : lc.status === 'settled'
                      ? 'تم التصالح'
                      : lc.status === 'closed'
                        ? 'منتهية'
                        : 'متداولة';
                return (
                  <tr key={lc.id} className="border-b border-slate-200 break-inside-avoid">
                    <td className="p-2 text-center font-bold text-slate-700 whitespace-nowrap">{idx + 1}</td>
                    <td className="p-2 font-bold text-slate-900">
                      <div>{lc.defendantName}</div>
                      {lc.partyType === 'guarantor' && lc.customerName && (
                        <div className="text-[10px] font-semibold text-slate-500">ضامن للعميل: {lc.customerName}</div>
                      )}
                    </td>
                    <td className="p-2 text-center font-bold text-slate-800 whitespace-nowrap">
                      {lc.partyType === 'guarantor' ? 'ضامن' : 'عميل'}
                    </td>
                    <td className="p-2 text-center font-black text-red-800 whitespace-nowrap tabular-nums">
                      {lc.caseNumber} لسنة {lc.caseYear}
                    </td>
                    <td className="p-2 font-semibold text-slate-800">{lc.caseCourt}</td>
                    <td className="p-2 text-center font-bold text-slate-700 whitespace-nowrap">{statusLabel}</td>
                    <td className="p-2 text-[11px] text-slate-600">
                      {lc.defendantPhone && <div className="font-mono font-bold text-slate-800">{lc.defendantPhone}</div>}
                      {lc.notes && <div>{lc.notes}</div>}
                      {!lc.defendantPhone && !lc.notes && '-'}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-900 bg-slate-50 font-bold">
              <td colSpan={4} className="p-2 text-right">
                إجمالي القضايا: {filteredLegalCases.length} قضية
              </td>
              <td colSpan={3} className="p-2 text-left text-xs font-bold text-slate-700">
                عملاء: {filteredLegalCases.filter((c) => c.partyType === 'customer').length} • ضامنين:{' '}
                {filteredLegalCases.filter((c) => c.partyType === 'guarantor').length}
              </td>
            </tr>
          </tfoot>
        </table>

        <div className="mt-8 pt-4 border-t border-slate-300 flex justify-between items-center text-xs text-slate-600">
          <div>توقيع واستلام المحامي: ................................................</div>
          <div>اعتماد الإدارة: ................................................</div>
        </div>
      </div>
    </>
  );
}
