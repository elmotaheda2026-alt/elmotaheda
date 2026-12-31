import React, { useEffect, useMemo, useState } from 'react';
import { Gavel, X, FileText, Calendar, Building2, MessageSquare, User, Shield } from 'lucide-react';
import type { Customer } from '../types';

export interface LegalCaseFormValues {
  caseNumber: string;
  caseYear: string;
  caseCourt: string;
  caseNotes: string;
  partyType?: 'customer' | 'guarantor';
  defendantName?: string;
  defendantPhone?: string;
  customerId?: string | null;
  customerName?: string | null;
  status?: 'open' | 'verdict' | 'settled' | 'closed';
}

interface LegalReferralModalProps {
  open: boolean;
  customerName: string;
  isEditing?: boolean;
  allowPartySelection?: boolean;
  customers?: Customer[];
  initialValues?: Partial<LegalCaseFormValues>;
  isSubmitting?: boolean;
  onClose: () => void;
  onConfirm: (values: LegalCaseFormValues) => void | Promise<void>;
}

const COURT_SUGGESTIONS = [
  'جنح قسم أول كفر الشيخ',
  'جنح قسم ثاني كفر الشيخ',
  'جنح مركز كفر الشيخ',
];

const STATUS_OPTIONS: Array<{ value: 'open' | 'verdict' | 'settled' | 'closed'; label: string }> = [
  { value: 'open', label: 'متداولة' },
  { value: 'verdict', label: 'صدر حكم' },
  { value: 'settled', label: 'تم التصالح' },
  { value: 'closed', label: 'منتهية' },
];

export default function LegalReferralModal({
  open,
  customerName,
  isEditing = false,
  allowPartySelection = false,
  customers = [],
  initialValues,
  isSubmitting = false,
  onClose,
  onConfirm,
}: LegalReferralModalProps) {
  const currentYear = String(new Date().getFullYear());
  const [partyType, setPartyType] = useState<'customer' | 'guarantor'>('customer');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [customerSearch, setCustomerSearch] = useState('');
  const [showCustDropdown, setShowCustDropdown] = useState(false);
  const [defendantName, setDefendantName] = useState('');
  const [defendantPhone, setDefendantPhone] = useState('');
  const [caseNumber, setCaseNumber] = useState('');
  const [caseYear, setCaseYear] = useState(currentYear);
  const [caseCourt, setCaseCourt] = useState('');
  const [caseNotes, setCaseNotes] = useState('');
  const [status, setStatus] = useState<'open' | 'verdict' | 'settled' | 'closed'>('open');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setPartyType(initialValues?.partyType === 'guarantor' ? 'guarantor' : 'customer');
    setSelectedCustomerId(initialValues?.customerId || '');
    setCustomerSearch(initialValues?.customerName || '');
    setDefendantName(initialValues?.defendantName || customerName || '');
    setDefendantPhone(initialValues?.defendantPhone || '');
    setCaseNumber(initialValues?.caseNumber || '');
    setCaseYear(initialValues?.caseYear || currentYear);
    setCaseCourt(initialValues?.caseCourt || '');
    setCaseNotes(initialValues?.caseNotes || '');
    setStatus(initialValues?.status || 'open');
  }, [open, initialValues, customerName, currentYear]);

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === selectedCustomerId) || null,
    [customers, selectedCustomerId],
  );

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return customers.slice(0, 12);
    return customers
      .filter((c) => c.name.toLowerCase().includes(q) || (c.phone || '').includes(q) || (c.customerNumber || '').toLowerCase().includes(q))
      .slice(0, 12);
  }, [customers, customerSearch]);

  const linkedGuarantors = useMemo(
    () => (selectedCustomer?.guarantors || []).filter((g): g is NonNullable<typeof g> => Boolean(g && g.name)),
    [selectedCustomer],
  );

  if (!open) return null;

  const handleConfirm = () => {
    if (isSubmitting) return;
    if (allowPartySelection && !defendantName.trim()) {
      setFormError('يرجى إدخال اسم المدعى عليه');
      return;
    }
    if (!caseNumber.trim()) {
      setFormError('يرجى إدخال رقم القضية');
      return;
    }
    const cleanYear = caseYear.trim();
    if (!/^\d{4}$/.test(cleanYear) || Number(cleanYear) < 2000 || Number(cleanYear) > 2100) {
      setFormError('يرجى إدخال سنة قضية صحيحة (4 أرقام، مثل 2026)');
      return;
    }
    if (!caseCourt.trim()) {
      setFormError('يرجى إدخال المحكمة / القسم');
      return;
    }
    setFormError(null);
    void onConfirm({
      caseNumber: caseNumber.trim(),
      caseYear: cleanYear,
      caseCourt: caseCourt.trim(),
      caseNotes: caseNotes.trim(),
      partyType,
      defendantName: (defendantName || customerName).trim(),
      defendantPhone: defendantPhone.trim(),
      customerId: selectedCustomerId || null,
      customerName: selectedCustomer?.name || (customerSearch.trim() || null),
      status,
    });
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-900/55 backdrop-blur-[2px] flex items-center justify-center p-4"
      dir="rtl"
      onClick={() => !isSubmitting && onClose()}
    >
      <div
        className="w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150 max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="bg-gradient-to-l from-rose-600 to-rose-700 px-5 py-4 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <Gavel size={18} />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-black leading-tight">
                {isEditing ? 'تعديل بيانات القضية' : allowPartySelection ? 'إضافة قضية جديدة' : 'تحويل العميل للشئون القانونية'}
              </h3>
              {!allowPartySelection && (
                <p className="text-xs text-rose-100 font-semibold truncate mt-0.5">{customerName}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="w-8 h-8 rounded-lg hover:bg-white/15 flex items-center justify-center transition-colors cursor-pointer shrink-0"
            aria-label="إغلاق"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body (div instead of form to avoid nested-form collisions inside parent modals) */}
        <div
          className="p-5 space-y-4 overflow-y-auto"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.target as HTMLElement)?.tagName !== 'TEXTAREA') {
              e.preventDefault();
              handleConfirm();
            }
          }}
        >
          {formError && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
              {formError}
            </div>
          )}

          {allowPartySelection && (
            <>
              {/* Party Type Toggle: Customer vs Guarantor ONLY */}
              <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-slate-100 border border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    setPartyType('customer');
                    if (selectedCustomer) {
                      setDefendantName(selectedCustomer.name);
                      setDefendantPhone(selectedCustomer.phone || '');
                    }
                  }}
                  className={`py-2 rounded-lg text-xs font-black flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                    partyType === 'customer'
                      ? 'bg-white text-rose-700 shadow-xs border border-rose-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <User size={14} />
                  <span>عميل</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPartyType('guarantor');
                    if (selectedCustomer && defendantName === selectedCustomer.name) {
                      setDefendantName('');
                      setDefendantPhone('');
                    }
                  }}
                  className={`py-2 rounded-lg text-xs font-black flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                    partyType === 'guarantor'
                      ? 'bg-white text-amber-700 shadow-xs border border-amber-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Shield size={14} />
                  <span>ضامن</span>
                </button>
              </div>

              {/* Optional Customer Link Picker */}
              <div className="relative">
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  {partyType === 'guarantor' ? 'العميل المضمون (اختياري للربط)' : 'اختر العميل من السيستم (أو اكتب الاسم مباشرة بالأسفل)'}
                </label>
                <input
                  type="text"
                  value={customerSearch}
                  onChange={(e) => {
                    setCustomerSearch(e.target.value);
                    setShowCustDropdown(true);
                    if (!e.target.value.trim()) setSelectedCustomerId('');
                  }}
                  onFocus={() => setShowCustDropdown(true)}
                  onBlur={() => setTimeout(() => setShowCustDropdown(false), 180)}
                  placeholder="ابحث باسم العميل أو رقم الهاتف..."
                  className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-xs font-bold text-slate-900 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
                />
                {showCustDropdown && filteredCustomers.length > 0 && (
                  <div className="absolute right-0 left-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-30 max-h-44 overflow-y-auto divide-y divide-slate-100">
                    {filteredCustomers.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setSelectedCustomerId(c.id);
                          setCustomerSearch(c.name);
                          setShowCustDropdown(false);
                          if (partyType === 'customer') {
                            setDefendantName(c.name);
                            setDefendantPhone(c.phone || '');
                          }
                        }}
                        className="w-full text-right px-3 py-2 hover:bg-rose-50 text-xs font-bold text-slate-700 flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <span className="truncate">{c.name}</span>
                        <span className="text-[11px] font-mono text-slate-400 shrink-0">{c.customerNumber}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Quick-pick Guarantors if partyType === 'guarantor' and customer selected */}
              {partyType === 'guarantor' && linkedGuarantors.length > 0 && (
                <div>
                  <p className="text-[11px] font-bold text-slate-500 mb-1.5">ضامني هذا العميل (اختر بضغطة):</p>
                  <div className="flex flex-wrap gap-1.5">
                    {linkedGuarantors.map((g, i) => (
                      <button
                        key={`${g.name}-${i}`}
                        type="button"
                        onClick={() => {
                          setDefendantName(g.name);
                          setDefendantPhone(g.phone || '');
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                          defendantName === g.name
                            ? 'bg-amber-50 border-amber-300 text-amber-800'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {g.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Defendant Name & Phone */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    {partyType === 'guarantor' ? 'اسم الضامن (المدعى عليه) *' : 'اسم العميل (المدعى عليه) *'}
                  </label>
                  <input
                    type="text"
                    value={defendantName}
                    onChange={(e) => setDefendantName(e.target.value)}
                    placeholder="الاسم الكامل..."
                    className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">الهاتف (اختياري)</label>
                  <input
                    type="text"
                    value={defendantPhone}
                    onChange={(e) => setDefendantPhone(e.target.value)}
                    placeholder="01xxxxxxxxx"
                    className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-xs font-mono font-bold text-slate-900 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
                  />
                </div>
              </div>
            </>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1.5">
                <FileText size={13} className="text-rose-500" />
                <span>رقم القضية *</span>
              </label>
              <input
                type="text"
                value={caseNumber}
                onChange={(e) => setCaseNumber(e.target.value)}
                placeholder="مثال: 1571"
                autoFocus={!allowPartySelection}
                className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
              />
            </div>

            <div>
              <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1.5">
                <Calendar size={13} className="text-rose-500" />
                <span>لسنة *</span>
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={caseYear}
                onChange={(e) => setCaseYear(e.target.value)}
                placeholder="2026"
                className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-sm font-bold text-slate-900 text-center outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
              />
            </div>
          </div>

          <div>
            <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1.5">
              <Building2 size={13} className="text-rose-500" />
              <span>المحكمة / القسم / النيابة *</span>
            </label>
            <input
              type="text"
              value={caseCourt}
              onChange={(e) => setCaseCourt(e.target.value)}
              placeholder="مثال: جنح قسم أول كفر الشيخ"
              className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 text-sm font-bold text-slate-900 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition"
            />
            <div className="flex flex-wrap gap-1.5 mt-2">
              {COURT_SUGGESTIONS.map((court) => (
                <button
                  key={court}
                  type="button"
                  onClick={() => setCaseCourt(court)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                    caseCourt === court
                      ? 'bg-rose-50 border-rose-300 text-rose-700'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {court}
                </button>
              ))}
            </div>
          </div>

          {allowPartySelection && (
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">حالة القضية</label>
              <div className="grid grid-cols-4 gap-1.5">
                {STATUS_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setStatus(opt.value)}
                    className={`py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                      status === opt.value
                        ? 'bg-rose-50 border-rose-300 text-rose-700'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1.5">
              <MessageSquare size={13} className="text-slate-400" />
              <span>ملاحظات إضافية (اختياري)</span>
            </label>
            <textarea
              rows={2}
              value={caseNotes}
              onChange={(e) => setCaseNotes(e.target.value)}
              placeholder="اسم المحامي، تاريخ الجلسة، أو أي تفاصيل إضافية..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white px-3 py-2 text-xs font-semibold text-slate-800 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-100 transition resize-none"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="h-10 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
            >
              إلغاء
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleConfirm}
              className="h-10 px-5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black flex items-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60"
            >
              <Gavel size={14} />
              <span>{isSubmitting ? 'جارٍ الحفظ...' : isEditing ? 'حفظ بيانات القضية' : allowPartySelection ? 'إضافة القضية' : 'تأكيد التحويل للقضاء'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
