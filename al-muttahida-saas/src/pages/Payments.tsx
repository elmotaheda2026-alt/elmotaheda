import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  Calculator,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Coins,
  CreditCard,
  Landmark,
  Lock,
  Plus,
  Printer,
  Search,
  Smartphone,
  CheckCircle2,
  RotateCcw,
  Pencil,
  X,
  Save,
  Trash2,
  AlertCircle,
  Zap,
} from 'lucide-react';
import { ClosingPeriod, Customer, Expense, InstallmentSchedule, Payment, Sale, Supplier } from '../types';
import { createPayment, reversePayment, getPayments, getCustomers, getSales, getSuppliers, getExpenses, syncCustomers, syncPayments, syncSales, syncSuppliers, syncExpenses, getClosingPeriods, isDateClosed, syncClosingPeriods, closePeriodApi, reopenPeriodApi, getOpeningBalances } from '../lib/storage';
import { api, isApiMode } from '../lib/apiClient';
import { useRealtimeSync } from '../lib/realtimeSync';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { hasPermission, isAdmin } from '../lib/permissions';
import { formatDateDisplay } from '../lib/dateUtils';
import { DatePicker } from '../components/DatePicker';
import MonthPickerPopover from '../components/MonthPickerPopover';
import { formatWholeCurrency } from '../lib/utils';
import { calculateTotalCashBalance } from '../lib/accounting';
import LoadingState from '../components/LoadingState';
import CurrencyText from '../components/CurrencyText';
import { printHtmlDocument } from '../lib/printHelper';
import PaymentChannelSelector from '../components/PaymentChannelSelector';
import { getDynamicPaymentChannels, getPaymentChannelMeta, normalizePaymentChannel, type TreasuryChannel } from '../lib/paymentChannels';
import { escapeHtml } from '../lib/htmlUtils';

type PaymentType = 'in' | 'out';
type IncomingSubmitMode = 'save' | 'save_print';

interface IncomingPaymentForm {
  customerId: string;
  saleId: string;
  installmentId: string;
  amount: number;
  date: string;
  description: string;
  channel: TreasuryChannel;
}

interface OutgoingPaymentForm {
  supplierId: string;
  amount: number;
  date: string;
  description: string;
  channel: TreasuryChannel;
}

const today = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

const normalizeArabic = (str?: string | null): string => {
  if (!str) return '';
  return str
    .replace(/[أإآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىي]/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .trim()
    .toLowerCase();
};

const displayArabic = (value?: string | null): string => {
  if (!value) return '';
  if (!/[طظ][\u0600-\u06FF\u00A0-\u00FF]/.test(value)) return value;

  try {
    const cp1256Decoder = new TextDecoder('windows-1256');
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    const cp1256Chars = cp1256Decoder.decode(Uint8Array.from({ length: 128 }, (_, index) => index + 128));
    const reverseMap = new Map<string, number>();

    Array.from(cp1256Chars).forEach((char, index) => {
      if (char !== '�') reverseMap.set(char, index + 128);
    });

    const bytes = Array.from(value, (char) => {
      const code = char.charCodeAt(0);
      if (code < 128) return code;
      const mapped = reverseMap.get(char);
      if (mapped === undefined) throw new Error('Unsupported character');
      return mapped;
    });

    const repaired = utf8Decoder.decode(Uint8Array.from(bytes));
    return /[\u0600-\u06FF]/.test(repaired) ? repaired : value;
  } catch {
    return value;
  }
};

export default function Payments() {
  const { settings, user } = useAuth();
  const { confirmDialog, showToast } = useDialog();
  const [payments, setPayments] = useState<Payment[]>([]);
  const [dailyPayments, setDailyPayments] = useState<Payment[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [loading, setLoading] = useState(true);
  const [sales, setSales] = useState<Sale[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [showModal, setShowModal] = useState(false);
  const [paymentType, setPaymentType] = useState<PaymentType>('in');
  const [closedPeriodDateFilter, setClosedPeriodDateFilter] = useState(today());
  const [incomingSubmitMode, setIncomingSubmitMode] = useState<IncomingSubmitMode>('save');
  const [outgoingSubmitMode, setOutgoingSubmitMode] = useState<IncomingSubmitMode>('save');
  const [paymentMode, setPaymentMode] = useState<'normal' | 'early_settlement'>('normal');
  const [settlementDiscountType, setSettlementDiscountType] = useState<'fixed' | 'percent'>('fixed');
  const [settlementDiscountValue, setSettlementDiscountValue] = useState<number>(0);
  const [reversingScheduleId, setReversingScheduleId] = useState<string | null>(null);
  const [reversingPaymentId, setReversingPaymentId] = useState<string | null>(null);
  const [autoSuggestedSaleId, setAutoSuggestedSaleId] = useState<string | null>(null);
  const [historyDateFilter, setHistoryDateFilter] = useState<string>(today());
  const [historyDateTo, setHistoryDateTo] = useState<string>('');
  const [isScanningReceipt, setIsScanningReceipt] = useState(false);
  const aiReceiptInputRef = React.useRef<HTMLInputElement | null>(null);

  const handleScanReceiptWithAi = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setIsScanningReceipt(true);
    try {
      const base64: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = () => resolve(String(reader.result || ''));
        reader.readAsDataURL(file);
      });
      const res = await api.aiExtractDocument({
        documentType: 'payment_receipt',
        imageBase64: base64,
        imageMimeType: file.type || 'image/jpeg',
      });
      const d = res?.data || {};
      const parsedAmount = Number(d.amount || 0);
      const parsedDate = typeof d.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date) ? d.date : '';
      const extraNote = [d.senderName ? `المرسل: ${d.senderName}` : '', d.reference ? `مرجع: ${d.reference}` : '', d.notes || '']
        .filter(Boolean)
        .join(' | ');
      setIncomingForm((prev) => ({
        ...prev,
        amount: parsedAmount > 0 ? parsedAmount : prev.amount,
        date: parsedDate || prev.date,
        channel: typeof d.channel === 'string' && d.channel ? d.channel : prev.channel,
        description: extraNote || prev.description,
      }));
      showToast('تمت قراءة الإيصال للمراجعة — راجع البيانات واضغط حفظ', 'success');
    } catch (err: any) {
      showToast(err?.message || 'تعذر قراءة صورة الإيصال', 'error');
    } finally {
      setIsScanningReceipt(false);
    }
  };
  const [channelFilter, setChannelFilter] = useState<TreasuryChannel | ''>('');
  const [showChannelsBreakdown, setShowChannelsBreakdown] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [debouncedHistorySearch, setDebouncedHistorySearch] = useState('');
  const [paymentPage, setPaymentPage] = useState(1);
  const [paymentTotalPages, setPaymentTotalPages] = useState(1);
  const [paymentTotalCount, setPaymentTotalCount] = useState(0);
  const [paymentSummary, setPaymentSummary] = useState<{
    totalCount: number;
    todayCount?: number;
    totalIn: number | null;
    totalOut: number | null;
    totalExpenses: number | null;
    netCash: number | null;
    todayIn: number;
    todayOut: number;
    todayExpenses: number;
    todayNet: number;
    channels?: Record<
      TreasuryChannel,
      { balance: number | null; totalIn: number | null; totalOut: number | null; todayIn: number; todayOut: number; todayNet: number }
    >;
    period?: {
      startDate: string;
      endDate: string;
      totalIn: number;
      totalOut: number;
      totalExpenses: number;
      count: number;
      net: number;
      closingBalance: number;
      channels?: Record<string, { totalIn: number; totalOut: number; net: number }>;
    } | null;
  } | null>(null);
  const [showVoidedPayments, setShowVoidedPayments] = useState(false);
  const [reopeningPeriodKey, setReopeningPeriodKey] = useState<string | null>(null);

  // Admin approval states for Early Settlement
  const [settlementAdminList, setSettlementAdminList] = useState<{ id: string; name: string; username: string }[]>([]);
  const [settlementAdminUsername, setSettlementAdminUsername] = useState('');
  const [settlementAdminPassword, setSettlementAdminPassword] = useState('');

  useEffect(() => {
    if (isApiMode() && paymentMode === 'early_settlement' && !hasPermission(user, 'payments:early_settlement')) {
      api.listAdmins().then((admins) => {
        setSettlementAdminList(admins);
        if (admins.length > 0 && !settlementAdminUsername) {
          setSettlementAdminUsername(admins[0].username);
        }
      }).catch(() => {});
    }
  }, [paymentMode, user]);

  // Daily Closing states
  const [showClosingModal, setShowClosingModal] = useState(false);
  const [closingDate, setClosingDate] = useState(today());
  const [closingNotes, setClosingNotes] = useState('');
  const [closedPeriods, setClosedPeriods] = useState<ClosingPeriod[]>([]);
  const [closingPeriodsLoaded, setClosingPeriodsLoaded] = useState(() => !isApiMode());

  // Direct Edit / Cancel Installment Modal state
  const [editingInstallmentModal, setEditingInstallmentModal] = useState<{
    schedule: InstallmentSchedule;
    payment: Payment;
    allPayments: Payment[];
    amount: number;
    date: string;
    description: string;
    confirmCancel: boolean;
    saving: boolean;
    error: string;
  } | null>(null);

  const [incomingForm, setIncomingForm] = useState<IncomingPaymentForm>({
    customerId: '',
    saleId: '',
    installmentId: '',
    amount: 0,
    date: today(),
    description: '',
    channel: 'cash',
  });

  // Autocomplete for customer payment selection
  const [customerSearchTerm, setCustomerSearchTerm] = useState('');
  const [showCustomerSuggestions, setShowCustomerSuggestions] = useState(false);

  const customerSuggestions = useMemo(() => {
    const term = normalizeArabic(customerSearchTerm);
    if (term.length < 1) return [];
    return customers.filter((c) => normalizeArabic(c.name).includes(term));
  }, [customers, customerSearchTerm]);

  useEffect(() => {
    if (!incomingForm.customerId) {
      if (!showCustomerSuggestions) {
        setCustomerSearchTerm('');
      }
      return;
    }
    const customer = customers.find((c) => c.id === incomingForm.customerId);
    if (customer && !showCustomerSuggestions) {
      setCustomerSearchTerm(customer.name);
    }
  }, [incomingForm.customerId, customers]);

  const [outgoingForm, setOutgoingForm] = useState<OutgoingPaymentForm>({
    supplierId: '',
    amount: 0,
    date: today(),
    description: '',
    channel: 'cash',
  });

  const setMessage = useCallback(
    (msg: { type: 'success' | 'error'; text: string } | null) => {
      if (msg?.text) {
        showToast(msg.text, msg.type, msg.type === 'error' ? 5000 : 4000);
      }
    },
    [showToast],
  );

  useEffect(() => {
    if (historySearch === debouncedHistorySearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedHistorySearch(historySearch);
      setPaymentPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [historySearch, debouncedHistorySearch]);

  const lastLocalSyncAtRef = React.useRef<number>(0);

  const loadPaymentsPage = async (
    targetPage = paymentPage,
    targetDate = toYYYYMMDD(historyDateFilter),
    targetSearch = debouncedHistorySearch,
    targetChannel = channelFilter,
    targetDateTo = toYYYYMMDD(historyDateTo),
  ) => {
    if (!isApiMode()) return;
    try {
      const isRange = Boolean(targetDate && targetDateTo);
      const [pagedRes, summaryRes] = await Promise.all([
        api.listPaymentsPaged({
          page: targetPage,
          limit: 150,
          date: isRange ? undefined : (targetDate || undefined),
          startDate: isRange ? targetDate : undefined,
          endDate: isRange ? targetDateTo : undefined,
          search: targetSearch || undefined,
          channel: targetChannel || undefined,
        }),
        api.getPaymentsSummary(
          targetDate || today(),
          isRange ? { startDate: targetDate, endDate: targetDateTo } : undefined
        ),
      ]);
      setPayments(pagedRes.payments || []);
      setDailyPayments(pagedRes.payments || []);
      setPaymentTotalPages(Math.max(1, pagedRes.totalPages || 1));
      setPaymentTotalCount(pagedRes.total || 0);
      setPaymentSummary(summaryRes || null);
    } catch (err: any) {
      console.error('[Payments] Page fetch failed:', err);
    }
  };

  const loadData = async (targetPage = paymentPage, silent = false) => {
    if (!silent) {
      setLoading(true);
    }
    const nextSales = getSales().slice().reverse();
    const nextCustomers = getCustomers();
    const nextSuppliers = getSuppliers();
    const nextExpenses = getExpenses();

    setSales(nextSales);
    setCustomers(nextCustomers);
    setSuppliers(nextSuppliers);
    setExpenses(nextExpenses);
    setClosedPeriods(getClosingPeriods());

    if (isApiMode()) {
      try {
        // Fetch paged payments + SQL summary directly from API to avoid large payloads & localStorage quota issues
        const startD = toYYYYMMDD(historyDateFilter);
        const endD = toYYYYMMDD(historyDateTo);
        const isRange = Boolean(startD && endD);
        const [pagedRes, summaryRes] = await Promise.all([
          api.listPaymentsPaged({
            page: targetPage,
            limit: 150,
            date: isRange ? undefined : (startD || undefined),
            startDate: isRange ? startD : undefined,
            endDate: isRange ? endD : undefined,
            search: debouncedHistorySearch || undefined,
            channel: channelFilter || undefined,
          }),
          api.getPaymentsSummary(
            startD || today(),
            isRange ? { startDate: startD, endDate: endD } : undefined
          ),
        ]);

        setPayments(pagedRes.payments || []);
        setDailyPayments(pagedRes.payments || []);
        setPaymentTotalPages(Math.max(1, pagedRes.totalPages || 1));
        setPaymentTotalCount(pagedRes.total || 0);
        setPaymentSummary(summaryRes || null);
        lastLocalSyncAtRef.current = Date.now();
        setLoading(false);

        // Sync supporting reference lists in background (non-blocking) so Treasury opens instantly (~50ms)
        void Promise.allSettled([
          syncCustomers(),
          syncSuppliers(),
          syncSales(),
          syncExpenses(),
          syncClosingPeriods(),
        ]).then(() => {
          try { localStorage.removeItem('almuttahida_payments'); } catch { /* ignore */ }
          setSales(getSales().slice().reverse());
          setCustomers(getCustomers());
          setSuppliers(getSuppliers());
          setExpenses(getExpenses());
          setClosedPeriods(getClosingPeriods());
          setClosingPeriodsLoaded(true);
        });
        return;
      } catch (err: any) {
        console.error('[Payments] Sync FAILED:', err);
        setMessage({ type: 'error', text: `فشل تحميل البيانات: ${err?.message || 'خطأ في الاتصال بالخادم'}` });
      }
    } else {
      // Local mode: load full history from localStorage (date filtering handled cleanly in view)
      const localPayments = getPayments().slice().reverse();
      setPayments(localPayments);
      setDailyPayments(localPayments);
      setClosingPeriodsLoaded(true);
    }
    setLoading(false);
  };

  const skipInitialPagedFetchRef = React.useRef(true);

  useEffect(() => {
    void loadData(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setPaymentPage(1);
  }, [historyDateFilter, historyDateTo, channelFilter]);

  useEffect(() => {
    if (!isApiMode()) return;
    if (skipInitialPagedFetchRef.current) {
      skipInitialPagedFetchRef.current = false;
      return;
    }
    void loadPaymentsPage(paymentPage, toYYYYMMDD(historyDateFilter), debouncedHistorySearch, channelFilter, toYYYYMMDD(historyDateTo));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentPage, historyDateFilter, historyDateTo, debouncedHistorySearch, channelFilter]);

  useRealtimeSync(['payments', 'sales', 'expenses', 'customers', 'suppliers'], () => {
    if (Date.now() - lastLocalSyncAtRef.current < 1800) return;
    void loadData(paymentPage, true);
  });

  useRealtimeSync(['closing'], () => {
    if (!isApiMode()) return;
    void syncClosingPeriods().then(() => {
      setClosedPeriods(getClosingPeriods());
      setClosingPeriodsLoaded(true);
    });
  });

  const toYYYYMMDD = (dateStr: string) => {
    if (!dateStr) return '';
    const str = dateStr.trim();
    // Check YYYY-MM-DD
    const ymd = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(str);
    if (ymd) {
      return `${ymd[1]}-${String(ymd[2]).padStart(2, '0')}-${String(ymd[3]).padStart(2, '0')}`;
    }
    // Check DD/MM/YYYY
    const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/.exec(str);
    if (dmy) {
      return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
    }
    const d = new Date(str);
    if (isNaN(d.getTime())) return '';
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const closingDateYYYYMMDD = toYYYYMMDD(closingDate);
  const [closingServerSummary, setClosingServerSummary] = useState<{
    date: string;
    totalIn: number;
    totalOut: number;
    net: number;
    closingBalance: number;
    channels?: Record<string, { totalIn: number; totalOut: number; net: number }>;
  } | null>(null);

  useEffect(() => {
    if (!isApiMode() || !showClosingModal || !closingDateYYYYMMDD) return;
    let cancelled = false;
    api
      .getPaymentsSummary(closingDateYYYYMMDD, { startDate: closingDateYYYYMMDD, endDate: closingDateYYYYMMDD })
      .then((res) => {
        if (!cancelled && res?.period) {
          setClosingServerSummary({
            date: closingDateYYYYMMDD,
            totalIn: res.period.totalIn,
            totalOut: res.period.totalOut,
            net: res.period.net,
            closingBalance: res.period.closingBalance,
            channels: res.period.channels,
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showClosingModal, closingDateYYYYMMDD]);

  const closingDatePayments = payments.filter((p) => toYYYYMMDD(p.date) === closingDateYYYYMMDD && p.status !== 'voided');
  const closingOperationalPayments = closingDatePayments.filter((p) => p.referenceType !== 'internal_transfer');
  const localClosingTotalIn = closingOperationalPayments.filter((p) => p.type === 'in').reduce((sum, p) => sum + p.amount, 0);
  const localClosingTotalOut = closingOperationalPayments.filter((p) => p.type === 'out').reduce((sum, p) => sum + p.amount, 0);
  const hasMatchingServerClosing = isApiMode() && closingServerSummary?.date === closingDateYYYYMMDD;
  const closingTotalIn = hasMatchingServerClosing ? closingServerSummary.totalIn : localClosingTotalIn;
  const closingTotalOut = hasMatchingServerClosing ? closingServerSummary.totalOut : localClosingTotalOut;
  const closingNet = hasMatchingServerClosing ? closingServerSummary.net : closingTotalIn - closingTotalOut;

  // Calculate cumulative treasury cash balance up to and including the closing date:
  // Formula: Starting Cash Balance + All Inflows up to closing date - (All Outflows + Standalone Expenses up to closing date)
  const calculateAccumulatedCashUpToDate = (targetDateStr: string) => {
    const ob = getOpeningBalances();
    const startingCash = Number(ob?.startingCashBalance || 0);

    const eligiblePayments = payments.filter(
      (pmt) => toYYYYMMDD(pmt.date) <= targetDateStr && pmt.status !== 'voided'
    );
    const inflowUpToDate = eligiblePayments
      .filter((pmt) => pmt.type === 'in')
      .reduce((sum, pmt) => sum + (Number(pmt.amount) || 0), 0);

    const paymentOutflowUpToDate = eligiblePayments
      .filter((pmt) => pmt.type === 'out')
      .reduce((sum, pmt) => sum + (Number(pmt.amount) || 0), 0);

    const standaloneExpensesUpToDate = expenses
      .filter(
        (exp) =>
          toYYYYMMDD(exp.date) <= targetDateStr &&
          !eligiblePayments.some((pmt) => pmt.referenceId === exp.id || (pmt.description && pmt.description.includes(exp.id)))
      )
      .reduce((sum, exp) => sum + (Number(exp.amount) || 0), 0);

    return Math.max(0, startingCash + inflowUpToDate - (paymentOutflowUpToDate + standaloneExpensesUpToDate));
  };

  const expectedTreasuryClosingBalance = hasMatchingServerClosing
    ? closingServerSummary.closingBalance
    : calculateAccumulatedCashUpToDate(closingDateYYYYMMDD);

  const [isClosingPeriod, setIsClosingPeriod] = useState(false);

  const handleClosePeriod = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isClosingPeriod) return;
    setIsClosingPeriod(true);
    try {
      let finalTotalIn = closingTotalIn;
      let finalTotalOut = closingTotalOut;
      let finalNet = closingNet;
      let closingDayCashBalance = expectedTreasuryClosingBalance;

      if (isApiMode() && closingDateYYYYMMDD) {
        const freshSummary = await api.getPaymentsSummary(closingDateYYYYMMDD, {
          startDate: closingDateYYYYMMDD,
          endDate: closingDateYYYYMMDD,
        });
        if (freshSummary?.period) {
          finalTotalIn = freshSummary.period.totalIn;
          finalTotalOut = freshSummary.period.totalOut;
          finalNet = freshSummary.period.net;
          closingDayCashBalance = freshSummary.period.closingBalance;
        }
      }

      await closePeriodApi('daily', closingDate, user?.name || 'مدير النظام', closingNotes, {
        totalIn: finalTotalIn,
        totalOut: finalTotalOut,
        netMovement: finalNet,
        closingBalance: closingDayCashBalance,
      });
      await loadData();
      setShowClosingModal(false);
      setClosingNotes('');
      setMessage({ type: 'success', text: 'تم إغلاق اليومية بنجاح.' });
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || 'حدث خطأ أثناء إغلاق اليومية.' });
    } finally {
      setIsClosingPeriod(false);
    }
  };

  const handleReopenPeriod = async (period: ClosingPeriod) => {
    const label = period.periodType === 'monthly' ? `شهر ${period.periodDate}` : `يوم ${formatDateDisplay(period.periodDate)}`;
    const confirmed = await confirmDialog({
      title: 'إعادة فتح الفترة المالية',
      message: `هل أنت متأكد من إعادة فتح ${label}؟ سيسمح ذلك بإضافة أو تعديل الحركات المالية في هذا التاريخ.`,
      type: 'warning',
      confirmText: 'نعم، إعادة الفتح',
    });
    if (!confirmed) {
      return;
    }
    const key = `${period.periodType}:${period.periodDate}`;
    setReopeningPeriodKey(key);
    try {
      await reopenPeriodApi(period.periodType, period.periodDate, user?.name || 'مدير النظام');
      await loadData();
      setMessage({ type: 'success', text: `تم إعادة فتح ${label} بنجاح.` });
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.message || 'حدث خطأ أثناء إعادة فتح الفترة.' });
    } finally {
      setReopeningPeriodKey(null);
    }
  };

  const prevDayBannerKey = `alm_dismissed_prev_day_close_${today()}`;
  const [dismissedPrevDayBanner, setDismissedPrevDayBanner] = useState<boolean>(() => {
    try {
      return localStorage.getItem(prevDayBannerKey) === '1';
    } catch {
      return false;
    }
  });

  // Compute previous day banner ONLY after server closing periods finish syncing (prevents mount flash/lag),
  // and skip days that were already auto-closed OR explicitly reopened by an admin.
  const unclosedYesterdayDate = useMemo(() => {
    if (loading || !closingPeriodsLoaded || !hasPermission(user, 'closing:write')) return null;
    const todayYmd = today();
    const dt = new Date(`${todayYmd}T12:00:00Z`);
    if (Number.isNaN(dt.getTime())) return null;
    dt.setUTCDate(dt.getUTCDate() - 1);
    const yesterdayStr = dt.toISOString().slice(0, 10);
    const hasRecordForYesterday = closedPeriods.some(
      (p) => p.periodType === 'daily' && toYYYYMMDD(p.periodDate) === yesterdayStr
    );
    return hasRecordForYesterday ? null : yesterdayStr;
  }, [loading, closingPeriodsLoaded, user, closedPeriods]);

  const formatCurrency = (amount: number) => formatWholeCurrency(amount, settings.currency);

  const formatDate = formatDateDisplay;

  const selectedCustomer = customers.find((customer) => customer.id === incomingForm.customerId) || null;

  const customerSales = useMemo(() => {
    if (!incomingForm.customerId) return [];
    const matched = sales.filter((sale) => {
      if (sale.status === 'cancelled') return false;
      const matchesCustomer =
        sale.customerId === incomingForm.customerId ||
        (selectedCustomer?.name && sale.customerName === selectedCustomer.name);
      if (!matchesCustomer) return false;
      return sale.remaining > 0 || (sale.financing?.schedules && sale.financing.schedules.length > 0) || sale.paid > 0;
    });
    return [...matched].sort((a, b) => {
      const aOpen = a.remaining > 1 ? 0 : 1;
      const bOpen = b.remaining > 1 ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return String(b.date || '').localeCompare(String(a.date || ''));
    });
  }, [incomingForm.customerId, sales, selectedCustomer]);

  const openCustomerSales = useMemo(
    () => customerSales.filter((s) => Number(s.remaining || 0) > 1),
    [customerSales],
  );

  useEffect(() => {
    if (!incomingForm.customerId || customerSales.length === 0) return;
    const isCurrentValid = customerSales.some((s) => s.id === incomingForm.saleId);
    if (isCurrentValid) return;

    // Only auto-select when there is a single open invoice (or a single invoice overall).
    // If the customer has multiple open invoices, keep saleId empty so the user explicitly chooses the right invoice.
    const autoTarget =
      openCustomerSales.length === 1
        ? openCustomerSales[0]
        : openCustomerSales.length === 0 && customerSales.length === 1
          ? customerSales[0]
          : null;

    if (autoTarget) {
      setIncomingForm((current) => ({
        ...current,
        saleId: autoTarget.id,
        installmentId: '',
        amount: 0,
        description: '',
      }));
    } else if (incomingForm.saleId) {
      setIncomingForm((current) => ({
        ...current,
        saleId: '',
        installmentId: '',
        amount: 0,
        description: '',
      }));
    }
  }, [incomingForm.customerId, incomingForm.saleId, customerSales, openCustomerSales]);

  const selectedSale = customerSales.find((sale) => sale.id === incomingForm.saleId) || null;

  const selectedSchedules = selectedSale?.financing?.schedules?.length
    ? selectedSale.financing.schedules
    : selectedSale
      ? [
          {
            id: `${selectedSale.id}-full`,
            monthIndex: 1,
            label: 'دفعة كاملة',
            dueDate: selectedSale.date,
            amount: selectedSale.total,
            paidAmount: selectedSale.paid,
            paidAt: selectedSale.paid > 0 ? selectedSale.date : undefined,
            status: (selectedSale.remaining <= 0 ? 'paid' : selectedSale.paid > 0 ? 'partial' : 'unpaid') as InstallmentSchedule['status'],
          },
        ]
      : [];

  const selectedInstallment =
    selectedSchedules.find((schedule) => schedule.id === incomingForm.installmentId) || null;

  const selectedInstallmentRemaining = selectedInstallment
    ? Number(Math.max(selectedInstallment.amount - selectedInstallment.paidAmount, 0).toFixed(2))
    : 0;

  const pendingSchedules = selectedSchedules.filter((schedule) => schedule.status !== 'paid' && schedule.status !== 'settled_early');

  const totalRemainingUnpaid = selectedSale ? Number(selectedSale.remaining || 0) : 0;

  // Calculate suggested early settlement discount based on unearned profit of FUTURE installments only (dueDate > settlement date)
  const earlySettlementMetrics = useMemo(() => {
    const settlementDate = toYYYYMMDD(incomingForm.date) || today();
    if (!selectedSale) {
      return {
        settlementDate,
        totalMonths: 0,
        paidMonths: 0,
        overdueMonths: 0,
        futureMonths: 0,
        remainingMonths: 0,
        totalProfit: 0,
        profitPerMonth: 0,
        suggestedDiscount: 0,
      };
    }

    const totalMonths = Math.max(
      1,
      Number(selectedSale.financing?.installmentMonths) || selectedSale.financing?.schedules?.length || 1
    );

    const schedules = selectedSale.financing?.schedules || [];
    const paidMonths = schedules.filter((s) => s.status === 'paid' || s.status === 'settled_early' || (s.amount > 0 && s.paidAmount >= s.amount - 0.01)).length;

    let overdueMonthsExact = 0;
    let futureMonthsExact = 0;
    if (schedules.length > 0) {
      for (const s of schedules) {
        if (s.status === 'paid' || s.status === 'settled_early') continue;
        const amt = Number(s.amount || 0);
        const rem = Math.max(0, amt - Number(s.paidAmount || 0));
        if (amt <= 0 || rem <= 0.01) continue;
        const fraction = Math.min(1, rem / amt);
        const dueIso = toYYYYMMDD(s.dueDate);
        if (dueIso && dueIso > settlementDate) {
          futureMonthsExact += fraction;
        } else {
          overdueMonthsExact += fraction;
        }
      }
    } else {
      futureMonthsExact = Math.max(0, totalMonths - paidMonths);
    }

    const overdueMonths = Number(overdueMonthsExact.toFixed(1));
    const futureMonths = Number(futureMonthsExact.toFixed(1));
    const remainingMonths = Number((overdueMonthsExact + futureMonthsExact).toFixed(1));

    const basePrice = Number(selectedSale.subtotal) || 0;
    const totalPrice = Number(selectedSale.total) || 0;
    let totalProfit = 0;

    if (totalPrice > basePrice && basePrice > 0) {
      totalProfit = totalPrice - basePrice;
    } else if (selectedSale.items && selectedSale.items.length > 0) {
      const cost = selectedSale.items.reduce(
        (sum, it) => sum + (it.quantity * (Number(it.unitCost) || Number(it.unitPrice) || 0)),
        0
      );
      if (totalPrice > cost && cost > 0) {
        totalProfit = totalPrice - cost;
      }
    }

    const exactProfitPerMonth = totalMonths > 0 ? totalProfit / totalMonths : 0;
    const profitPerMonth = Math.round(exactProfitPerMonth);
    // Unearned profit for FUTURE installments only (excluding already due / overdue installments)
    const rawSuggested = exactProfitPerMonth * futureMonthsExact;
    const maxDiscount = Number(selectedSale.remaining || 0);
    const suggestedDiscount = Number(Math.min(Math.max(0, Math.round(rawSuggested)), maxDiscount).toFixed(2));

    return {
      settlementDate,
      totalMonths,
      paidMonths,
      overdueMonths,
      futureMonths,
      remainingMonths,
      totalProfit,
      profitPerMonth,
      suggestedDiscount,
    };
  }, [selectedSale, incomingForm.date]);

  // Auto-populate the suggested discount when early settlement mode is enabled, sale changes, or settlement date changes
  useEffect(() => {
    if (paymentMode === 'early_settlement' && selectedSale) {
      const suggestionKey = `${selectedSale.id}|${earlySettlementMetrics.settlementDate}`;
      if (autoSuggestedSaleId !== suggestionKey) {
        setAutoSuggestedSaleId(suggestionKey);
        if (earlySettlementMetrics.suggestedDiscount > 0) {
          setSettlementDiscountType('fixed');
          setSettlementDiscountValue(earlySettlementMetrics.suggestedDiscount);
        } else {
          setSettlementDiscountValue(0);
        }
      }
    } else if (paymentMode !== 'early_settlement') {
      setAutoSuggestedSaleId(null);
    }
  }, [paymentMode, selectedSale?.id, earlySettlementMetrics.settlementDate, autoSuggestedSaleId, earlySettlementMetrics.suggestedDiscount]);

  const settlementDiscountAmount = useMemo(() => {
    if (paymentMode !== 'early_settlement' || !selectedSale) return 0;
    if (settlementDiscountType === 'percent') {
      const pct = Math.min(Math.max(settlementDiscountValue, 0), 100);
      return Number(((totalRemainingUnpaid * pct) / 100).toFixed(2));
    }
    return Number(Math.min(Math.max(settlementDiscountValue, 0), totalRemainingUnpaid).toFixed(2));
  }, [paymentMode, selectedSale, settlementDiscountType, settlementDiscountValue, totalRemainingUnpaid]);

  const netSettlementRequired = useMemo(() => {
    if (paymentMode !== 'early_settlement' || !selectedSale) return 0;
    return Math.max(0, Number((totalRemainingUnpaid - settlementDiscountAmount).toFixed(2)));
  }, [paymentMode, selectedSale, totalRemainingUnpaid, settlementDiscountAmount]);

  useEffect(() => {
    if (paymentMode === 'early_settlement' && selectedSale) {
      setIncomingForm((curr) => ({
        ...curr,
        amount: netSettlementRequired,
        installmentId: '',
        description: `تكييش وتصفية الفاتورة ${selectedSale.invoiceNumber}${settlementDiscountAmount > 0 ? ` - خصم تسوية ${formatCurrency(settlementDiscountAmount)}` : ''}`,
      }));
    }
  }, [paymentMode, selectedSale?.id, netSettlementRequired, settlementDiscountAmount]);


  const filteredClosedPeriods = closedPeriods.filter((period) => {
    if (period.status !== 'closed') return false;
    // Date filter: strictly match against the selected single date
    if (closedPeriodDateFilter) {
      const filterDate = toYYYYMMDD(closedPeriodDateFilter);
      const periodDate = toYYYYMMDD(period.periodDate);
      if (filterDate && periodDate && filterDate !== periodDate) return false;
    }
    return true;
  });

  const todayYYYYMMDD = today();
  const rangeStartYmd = toYYYYMMDD(historyDateFilter);
  const rangeEndYmd = toYYYYMMDD(historyDateTo);
  const isDateRangeActive = Boolean(rangeStartYmd && rangeEndYmd);
  const summaryDate = rangeStartYmd || todayYYYYMMDD;
  const summaryDayLabel = isDateRangeActive
    ? `الفترة (${formatDateDisplay(rangeStartYmd)} ← ${formatDateDisplay(rangeEndYmd)})`
    : summaryDate === todayYYYYMMDD
      ? 'اليوم'
      : formatDateDisplay(summaryDate);

  // Historical cumulative cash balance calculation (shown to admins only):
  const totalCashBalance = isApiMode() && paymentSummary
    ? Number(paymentSummary.netCash ?? 0)
    : calculateTotalCashBalance(payments, expenses);

  const matchesSummaryWindow = (dateVal?: string) => {
    const d = toYYYYMMDD(dateVal || '');
    if (!d) return false;
    if (isDateRangeActive) return d >= rangeStartYmd && d <= rangeEndYmd;
    return d === summaryDate;
  };

  // Selected day or range cash activity filtering:
  const todayPaymentsList = payments.filter(
    (p) => matchesSummaryWindow(p.date) && p.status !== 'voided'
  );
  const todayOperationalList = todayPaymentsList.filter((p) => p.referenceType !== 'internal_transfer');
  const activePeriodSummary =
    isApiMode() && isDateRangeActive && paymentSummary?.period && paymentSummary.period.startDate === rangeStartYmd && paymentSummary.period.endDate === rangeEndYmd
      ? paymentSummary.period
      : null;

  const todayInflow = activePeriodSummary
    ? activePeriodSummary.totalIn
    : isApiMode() && paymentSummary
      ? paymentSummary.todayIn
      : todayOperationalList
          .filter((p) => p.type === 'in')
          .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const todayPaymentOutflow = todayOperationalList
    .filter((p) => p.type === 'out')
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const todayExpenseOutflow = expenses
    .filter(
      (exp) =>
        matchesSummaryWindow(exp.date) &&
        !todayPaymentsList.some((p) => p.referenceId === exp.id || p.description?.includes(exp.id))
    )
    .reduce((sum, exp) => sum + (Number(exp.amount) || 0), 0);

  const todayOutflow = activePeriodSummary
    ? activePeriodSummary.totalOut
    : isApiMode() && paymentSummary
      ? paymentSummary.todayOut + paymentSummary.todayExpenses
      : todayPaymentOutflow + todayExpenseOutflow;
  const todayNetMovement = activePeriodSummary
    ? activePeriodSummary.net
    : isApiMode() && paymentSummary
      ? paymentSummary.todayNet
      : todayInflow - todayOutflow;
  const dayTransactionsCount = activePeriodSummary
    ? activePeriodSummary.count
    : isApiMode() && paymentSummary?.todayCount != null
      ? paymentSummary.todayCount
      : todayOperationalList.length;
  const todayPayments = todayPaymentsList;

  const configuredChannels = useMemo(
    () => getDynamicPaymentChannels(settings?.paymentChannels),
    [settings?.paymentChannels],
  );

  const channelStats = useMemo(() => {
    const empty = () => ({ todayIn: 0, todayOut: 0, todayNet: 0 });
    const stats: Record<TreasuryChannel, ReturnType<typeof empty>> = {};

    for (const ch of configuredChannels) {
      stats[ch.id] = empty();
    }

    if (activePeriodSummary?.channels) {
      for (const [key, s] of Object.entries(activePeriodSummary.channels)) {
        if (!s) continue;
        stats[key] = {
          todayIn: Number(s.totalIn || 0),
          todayOut: Number(s.totalOut || 0),
          todayNet: Number(s.net || 0),
        };
      }
      return stats;
    }

    if (isApiMode() && paymentSummary?.channels && !isDateRangeActive) {
      for (const [key, s] of Object.entries(paymentSummary.channels)) {
        if (!s) continue;
        stats[key] = {
          todayIn: Number(s.todayIn || 0),
          todayOut: Number(s.todayOut || 0),
          todayNet: Number(s.todayNet || 0),
        };
      }
      return stats;
    }

    for (const p of payments) {
      if (p.status === 'voided' || !matchesSummaryWindow(p.date)) continue;
      const key = normalizePaymentChannel(p.channel);
      if (!stats[key]) stats[key] = empty();
      const amt = Number(p.amount) || 0;
      if (p.type === 'in') {
        stats[key].todayIn += amt;
      } else {
        stats[key].todayOut += amt;
      }
    }

    for (const exp of expenses) {
      if (!matchesSummaryWindow(exp.date)) continue;
      if (exp.id && payments.some((p) => p.status !== 'voided' && (p.referenceId === exp.id || p.description?.includes(exp.id)))) {
        continue;
      }
      const key = normalizePaymentChannel(exp.channel);
      if (!stats[key]) stats[key] = empty();
      stats[key].todayOut += Number(exp.amount) || 0;
    }

    for (const s of Object.values(stats)) {
      s.todayIn = Number(s.todayIn.toFixed(2));
      s.todayOut = Number(s.todayOut.toFixed(2));
      s.todayNet = Number((s.todayIn - s.todayOut).toFixed(2));
    }

    return stats;
  }, [configuredChannels, paymentSummary, activePeriodSummary, isDateRangeActive, rangeStartYmd, rangeEndYmd, payments, expenses, summaryDate]);

  const displaySummaryChannels = useMemo(() => {
    const configuredIds = new Set(configuredChannels.map((c) => c.id));
    const extras = Object.entries(channelStats)
      .filter(([id, stat]) => !configuredIds.has(id) && (stat.todayIn !== 0 || stat.todayOut !== 0))
      .map(([id]) => getPaymentChannelMeta(id, settings?.paymentChannels));
    return [...configuredChannels, ...extras];
  }, [configuredChannels, channelStats, settings?.paymentChannels]);

  const closingChannelBreakdown = useMemo(() => {
    const map: Record<TreasuryChannel, { todayIn: number; todayOut: number; todayNet: number }> = {};
    for (const ch of configuredChannels) {
      map[ch.id] = { todayIn: 0, todayOut: 0, todayNet: 0 };
    }

    // Use exact server-side channel aggregation for closingDate instead of paginated table slice
    if (hasMatchingServerClosing && closingServerSummary?.channels) {
      for (const [key, s] of Object.entries(closingServerSummary.channels)) {
        if (!s) continue;
        map[key] = {
          todayIn: Number(s.totalIn || 0),
          todayOut: Number(s.totalOut || 0),
          todayNet: Number(s.net || 0),
        };
      }
      return map;
    }

    for (const p of closingOperationalPayments) {
      const key = normalizePaymentChannel(p.channel);
      if (!map[key]) map[key] = { todayIn: 0, todayOut: 0, todayNet: 0 };
      const amt = Number(p.amount) || 0;
      if (p.type === 'in') {
        map[key].todayIn += amt;
      } else {
        map[key].todayOut += amt;
      }
    }

    for (const exp of expenses) {
      if (toYYYYMMDD(exp.date) !== closingDateYYYYMMDD) continue;
      if (exp.id && closingDatePayments.some((p) => p.referenceId === exp.id || p.description?.includes(exp.id))) {
        continue;
      }
      const key = normalizePaymentChannel(exp.channel);
      if (!map[key]) map[key] = { todayIn: 0, todayOut: 0, todayNet: 0 };
      map[key].todayOut += Number(exp.amount) || 0;
    }

    for (const entry of Object.values(map)) {
      entry.todayIn = Number(entry.todayIn.toFixed(2));
      entry.todayOut = Number(entry.todayOut.toFixed(2));
      entry.todayNet = Number((entry.todayIn - entry.todayOut).toFixed(2));
    }
    return map;
  }, [configuredChannels, hasMatchingServerClosing, closingServerSummary, closingOperationalPayments, closingDatePayments, closingDateYYYYMMDD, expenses]);

  const displayClosingChannels = useMemo(() => {
    const configuredIds = new Set(configuredChannels.map((c) => c.id));
    const extras = Object.entries(closingChannelBreakdown)
      .filter(([id, stat]) => !configuredIds.has(id) && (stat.todayIn !== 0 || stat.todayOut !== 0))
      .map(([id]) => getPaymentChannelMeta(id, settings?.paymentChannels));
    return [...configuredChannels, ...extras];
  }, [configuredChannels, closingChannelBreakdown, settings?.paymentChannels]);

  const filteredPayments = useMemo(() => {
    const normSearch = normalizeArabic(historySearch.trim());
    const targetDate = toYYYYMMDD(historyDateFilter);
    const targetDateTo = toYYYYMMDD(historyDateTo);

    return payments.filter((payment) => {
      if (!showVoidedPayments && payment.status === 'voided') return false;
      if (targetDate && targetDateTo) {
        const pDate = toYYYYMMDD(payment.date);
        if (pDate < targetDate || pDate > targetDateTo) return false;
      } else if (targetDate && toYYYYMMDD(payment.date) !== targetDate) {
        return false;
      }
      if (channelFilter && normalizePaymentChannel(payment.channel) !== channelFilter) return false;
      if (!normSearch) return true;

      const customerName =
        customers.find((customer) => customer.id === (payment.customerId || payment.referenceId))?.name || '';
      const supplierName =
        suppliers.find((supplier) => supplier.id === (payment.supplierId || payment.referenceId))?.name || '';
      const channelLabel = getPaymentChannelMeta(payment.channel).label;
      const transferLabel = payment.referenceType === 'internal_transfer' ? 'تحويل داخلي بين الخزائن' : '';
      const haystack = normalizeArabic(
        `${customerName} ${supplierName} ${channelLabel} ${transferLabel} ${payment.invoiceNumber || ''} ${payment.receiptNumber || ''} ${payment.description || ''} ${payment.amount || ''}`
      );
      return haystack.includes(normSearch);
    });
  }, [payments, historySearch, historyDateFilter, historyDateTo, channelFilter, showVoidedPayments, customers, suppliers]);

  const openModal = (type: PaymentType) => {
    setPaymentType(type);
    setIncomingForm({
      customerId: '',
      saleId: '',
      installmentId: '',
      amount: 0,
      date: today(),
      description: '',
      channel: 'cash',
    });
    setCustomerSearchTerm('');
    setShowCustomerSuggestions(false);
    setOutgoingForm({
      supplierId: '',
      amount: 0,
      date: today(),
      description: '',
      channel: 'cash',
    });
    setShowModal(true);
    setPaymentMode('normal');
    setSettlementDiscountValue(0);
    setSettlementAdminPassword('');
    setIncomingSubmitMode('save');
    setMessage(null);
  };

  const closeModal = () => {
    setShowModal(false);
    setPaymentMode('normal');
    setSettlementDiscountValue(0);
  };

  const printInstallmentReceipt = (params: {
    payment: Payment;
    sale: Sale;
    installment: InstallmentSchedule | null;
    customerName: string;
    remainingInstallments: number;
  }) => {
    const { payment, sale, installment, customerName, remainingInstallments } = params;
    const receiptNo = payment.id.slice(-8).toUpperCase();
    const installmentLabel = installment?.label || 'القسط';
    const dueDate = installment?.dueDate || '-';
    const installmentAmount = installment?.amount ?? payment.amount;
    const contractDate = sale.date;
    const paymentDate = payment.date;
    const companyName = settings.companyName || 'شركة المتحدة';
    const companyPhone = settings.companyPhone || '';

    const html = `
      <!doctype html>
      <html lang="ar" dir="rtl">
      <head>
        <meta charset="utf-8" />
        <title>إيصال سداد قسط</title>
        <style>
          @page { size: 80mm 125mm; margin: 0; }
          * { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            max-width: 80mm;
            background: #fff;
            color: #000;
            font-family: Tahoma, Arial, sans-serif;
            font-size: 12px;
            line-height: 1.35;
            overflow-x: hidden;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .receipt {
            width: 100%;
            max-width: 74mm;
            margin: 0 auto;
            padding: 2mm 3mm 3mm;
          }
          .head {
            text-align: center;
            border: 1px solid #000;
            padding: 2.5mm 2mm 2mm;
            margin-bottom: 2.5mm;
          }
          .company { font-size: 14px; font-weight: 700; margin-bottom: 1mm; }
          .title { font-size: 13px; font-weight: 800; margin-bottom: 1mm; }
          .meta { font-size: 11px; margin-top: 1mm; }
          .box { border: 1px solid #000; padding: 0; }
          .row {
            display: grid;
            grid-template-columns: 24mm 1fr;
            align-items: center;
            min-height: 8mm;
            border-bottom: 1px solid #000;
          }
          .row:last-child { border-bottom: 0; }
          .label {
            border-left: 1px solid #000;
            font-weight: 700;
            padding: 1.2mm 1.6mm;
            font-size: 11.4px;
          }
          .value {
            padding: 1.2mm 1.6mm;
            font-weight: 600;
            font-size: 11.4px;
            overflow-wrap: anywhere;
          }
          .amount-row .value { font-size: 12.2px; font-weight: 800; }
          .note {
            margin-top: 2.5mm;
            border-top: 1px dashed #000;
            padding-top: 2mm;
            font-size: 10.4px;
            text-align: center;
          }
          .signatures {
            margin-top: 4.5mm;
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 2mm;
            font-size: 10.7px;
            font-weight: 700;
            text-align: center;
          }
          .sig {
            border-top: 1px solid #000;
            padding-top: 1.5mm;
            min-height: 9mm;
          }
          @media print {
            html, body { width: 100%; max-width: 80mm; }
            .receipt { width: 100%; max-width: 74mm; margin: 0 auto; }
          }
        </style>
      </head>
      <body>
        <main class="receipt">
          <header class="head">
            <div class="company">${escapeHtml(companyName)}</div>
            <div class="title">إيصال سداد قسط</div>
            <div class="meta">رقم الإيصال: ${escapeHtml(receiptNo)}</div>
            <div class="meta">تاريخ الإصدار: ${escapeHtml(formatDate(paymentDate))}</div>
            ${companyPhone ? `<div class="meta">هاتف الشركة: ${escapeHtml(companyPhone)}</div>` : ''}
          </header>

          <section class="box">
            <div class="row"><div class="label">اسم العميل</div><div class="value">${escapeHtml(customerName)}</div></div>
            <div class="row"><div class="label">رقم الفاتورة</div><div class="value">${escapeHtml(sale.invoiceNumber)}</div></div>
            <div class="row"><div class="label">رقم القسط</div><div class="value">${escapeHtml(installmentLabel)}</div></div>
            <div class="row amount-row"><div class="label">قيمة القسط</div><div class="value">${formatCurrency(installmentAmount)}</div></div>
            <div class="row"><div class="label">المبلغ المسدد</div><div class="value">${formatCurrency(payment.amount)}</div></div>
            <div class="row"><div class="label">طريقة الدفع</div><div class="value">${getPaymentChannelMeta(payment.channel).label}</div></div>
            <div class="row"><div class="label">الاستحقاق</div><div class="value">${formatDate(dueDate)}</div></div>
            <div class="row"><div class="label">تاريخ السداد</div><div class="value">${formatDate(paymentDate)}</div></div>
            <div class="row"><div class="label">تاريخ التعاقد</div><div class="value">${formatDate(contractDate)}</div></div>
            <div class="row"><div class="label">الأقساط الباقية</div><div class="value">${remainingInstallments} قسط</div></div>
          </section>

          <div class="note">تم استلام المبلغ المذكور من العميل أعلاه.</div>

          <section class="signatures">
            <div class="sig">توقيع المستلم</div>
            <div class="sig">توقيع واعتماد</div>
          </section>
        </main>
      </body>
      </html>
    `;

    void printHtmlDocument(html, {
      title: 'إيصال سداد قسط',
      width: 420,
      height: 760,
      paperSize: 'thermal-80mm',
    }).then((opened) => {
      if (!opened) {
        setMessage({ type: 'error', text: 'تعذر فتح نافذة الطباعة. تأكد من السماح بالنوافذ المنبثقة.' });
      }
    });
  };

  const printSettlementReceipt = (params: {
    payment: Payment | any;
    sale: Sale;
    customerName: string;
    customerPhone?: string;
    totalRemainingBefore: number;
    discountType: 'fixed' | 'percent';
    discountValue: number;
    discountAmount: number;
    paidAmount: number;
    approvedBy: string;
  }) => {
    const {
      payment,
      sale,
      customerName,
      customerPhone,
      totalRemainingBefore,
      discountType,
      discountValue,
      discountAmount,
      paidAmount,
      approvedBy,
    } = params;

    const receiptNo = payment?.receiptNumber || (payment?.id ? String(payment.id).slice(-8).toUpperCase() : 'SETTLE');
    const paymentDate = payment?.date || today();
    const contractDate = sale.date;
    const companyName = settings.companyName || 'شركة المتحدة للتجارة والتوزيع';
    const companyPhone = settings.companyPhone || '';

    const discountLabel = discountAmount > 0
      ? (discountType === 'percent' ? `${discountValue}% (${formatCurrency(discountAmount)})` : formatCurrency(discountAmount))
      : 'لا يوجد';

    const html = `
      <!doctype html>
      <html lang="ar" dir="rtl">
      <head>
        <meta charset="utf-8" />
        <title>إيصال مخالصة وتكييش نهائي - ${receiptNo}</title>
        <style>
          @page {
            size: A4 portrait;
            margin: 0;
          }
          * { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            background: #fff;
            color: #0f172a;
            font-family: 'Segoe UI', Tahoma, -apple-system, BlinkMacSystemFont, Arial, sans-serif;
            font-size: 13.5px;
            line-height: 1.5;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .receipt {
            width: 100%;
            max-width: 100%;
            margin: 0 auto;
            padding: 15mm 18mm;
          }
          .head {
            border: 2px solid #0f172a;
            border-radius: 8px;
            padding: 18px 24px 16px;
            margin-bottom: 22px;
            background: #f8fafc;
            text-align: center;
          }
          .company {
            font-size: 22px;
            font-weight: 800;
            color: #0f172a;
            margin-bottom: 6px;
            letter-spacing: -0.3px;
          }
          .title {
            font-size: 18px;
            font-weight: 800;
            color: #1e3a8a;
            margin-bottom: 10px;
          }
          .badge {
            display: inline-block;
            font-size: 13px;
            font-weight: 800;
            background: #ecfdf5;
            color: #065f46;
            border: 1.5px solid #059669;
            border-radius: 20px;
            padding: 4px 18px;
            margin-bottom: 12px;
          }
          .meta-grid {
            display: flex;
            justify-content: space-around;
            align-items: center;
            flex-wrap: wrap;
            gap: 12px 20px;
            font-size: 13px;
            color: #334155;
            border-top: 1px dashed #cbd5e1;
            padding-top: 12px;
            margin-top: 4px;
          }
          .table-box {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 22px;
            border: 1.5px solid #0f172a;
            border-radius: 8px;
            overflow: hidden;
          }
          .table-box tr {
            border-bottom: 1px solid #cbd5e1;
          }
          .table-box tr:last-child {
            border-bottom: none;
          }
          .table-box td {
            padding: 10.5px 16px;
            font-size: 13.5px;
          }
          .table-box .label {
            width: 30%;
            font-weight: 700;
            background: #f1f5f9;
            color: #1e293b;
            border-left: 1.5px solid #cbd5e1;
          }
          .table-box .value {
            width: 70%;
            font-weight: 600;
            color: #0f172a;
          }
          .amount-row .value {
            font-size: 16px;
            font-weight: 800;
            color: #047857;
          }
          .highlight-row {
            background: #f0fdf4 !important;
          }
          .zero-balance {
            font-size: 15px;
            font-weight: 800;
            color: #047857;
          }
          .signatures {
            margin-top: 48px;
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 48px;
            font-size: 14px;
            font-weight: 700;
            text-align: center;
          }
          .sig {
            border-top: 1.5px solid #0f172a;
            padding-top: 10px;
            min-height: 60px;
            color: #0f172a;
          }
          @media print {
            @page {
              size: A4 portrait;
              margin: 0;
            }
            html, body {
              width: 100% !important;
              max-width: 100% !important;
              margin: 0 !important;
              padding: 0 !important;
              background: #fff !important;
            }
            .receipt {
              width: 100% !important;
              max-width: 100% !important;
              margin: 0 !important;
              padding: 15mm 18mm !important;
            }
          }
        </style>
      </head>
      <body>
        <main class="receipt">
          <header class="head">
            <div class="company">${escapeHtml(companyName)}</div>
            <div class="title">إيصال تكييش وتسوية نهائية</div>
            <div class="badge">مخالصة مالية نهائية</div>
            <div class="meta-grid">
              <div>رقم السند: <strong>${escapeHtml(receiptNo)}</strong></div>
              <div>تاريخ السداد: <strong>${escapeHtml(formatDate(paymentDate))}</strong></div>
              ${companyPhone ? `<div>هاتف الشركة: <strong>${escapeHtml(companyPhone)}</strong></div>` : ''}
            </div>
          </header>

          <table class="table-box">
            <tbody>
              <tr><td class="label">اسم العميل</td><td class="value">${escapeHtml(customerName)}</td></tr>
              ${customerPhone ? `<tr><td class="label">هاتف العميل</td><td class="value">${escapeHtml(customerPhone)}</td></tr>` : ''}
              <tr><td class="label">رقم الفاتورة / العقد</td><td class="value">${escapeHtml(sale.invoiceNumber)}</td></tr>
              <tr><td class="label">تاريخ التعاقد</td><td class="value">${formatDate(contractDate)}</td></tr>
              <tr><td class="label">إجمالي قيمة الفاتورة</td><td class="value">${formatCurrency(sale.total)}</td></tr>
              <tr><td class="label">الرصيد المتبقي قبل التسوية</td><td class="value">${formatCurrency(totalRemainingBefore)}</td></tr>
              <tr><td class="label">خصم التعجيل / التكييش الممنوح</td><td class="value">${discountLabel}</td></tr>
              <tr class="amount-row highlight-row"><td class="label">المبلغ النقدي المسدد فعلياً</td><td class="value">${formatCurrency(paidAmount)}</td></tr>
              <tr><td class="label">طريقة السداد / الخزنة</td><td class="value">${getPaymentChannelMeta(payment?.channel || incomingForm.channel).label}</td></tr>
              <tr class="highlight-row"><td class="label">الرصيد المتبقي بعد التسوية</td><td class="value zero-balance">0.00 ج.م (خالص بالكامل)</td></tr>
              <tr><td class="label">المسؤول المعتمد للتسوية</td><td class="value">${escapeHtml(approvedBy)}</td></tr>
            </tbody>
          </table>

          <section class="signatures">
            <div class="sig">توقيع المستلم / المحاسب</div>
            <div class="sig">توقيع العميل / المستلم</div>
          </section>
        </main>
      </body>
      </html>
    `;

    void printHtmlDocument(html, {
      title: 'شهادة تسوية وتكييش حساب عميل',
      width: 900,
      height: 1000,
      paperSize: 'a4',
    }).then((opened) => {
      if (!opened) {
        setMessage({ type: 'error', text: 'تعذر فتح نافذة الطباعة. تأكد من السماح بالنوافذ المنبثقة.' });
      }
    });
  };

  const isValidInstallmentReceipt = (p: Payment) =>
    p.status === 'posted' &&
    p.type === 'in' &&
    (Boolean(p.installmentId) || p.affectsCustomerBalance !== false) &&
    !p.voidRef &&
    !String(p.description || '').startsWith('Reverse of') &&
    !String(p.description || '').includes('تكييش');

  const getPaymentForSchedule = (scheduleId: string) => {
    const targetSchedule = selectedSchedules.find((s) => s.id === scheduleId);

    // 1. Direct match by installmentId
    const byId = payments.find(
      (p) => isValidInstallmentReceipt(p) && p.installmentId && p.installmentId === scheduleId
    );
    if (byId) return byId;

    if (!selectedSale) return undefined;

    // 2. Match by saleId and schedule label in description
    if (targetSchedule?.label) {
      const byLabel = payments.find(
        (p) =>
          isValidInstallmentReceipt(p) &&
          p.saleId === selectedSale.id &&
          p.description?.includes(targetSchedule.label)
      );
      if (byLabel) return byLabel;
    }

    // 3. Only if a single schedule is paid on this sale, match by exact amount
    const paidSchedules = selectedSchedules.filter((s) => s.paidAmount > 0 || s.status === 'paid');
    if (paidSchedules.length === 1 && paidSchedules[0].id === scheduleId && targetSchedule) {
      return payments.find(
        (p) =>
          isValidInstallmentReceipt(p) &&
          p.saleId === selectedSale.id &&
          (Math.abs(Number(p.amount) - Number(targetSchedule.paidAmount)) < 0.01 ||
            Math.abs(Number(p.amount) - Number(targetSchedule.amount)) < 0.01)
      );
    }

    return undefined;
  };

  const openEditInstallmentModal = async (schedule: InstallmentSchedule) => {
    if (!isAdmin(user) && !hasPermission(user, 'payments:reverse')) {
      setMessage({ type: 'error', text: 'ليس لديك صلاحية تعديل أو إلغاء سداد الأقساط.' });
      return;
    }
    let matchedPayments: Payment[] = payments.filter(
      (p) => isValidInstallmentReceipt(p) && p.installmentId && p.installmentId === schedule.id
    );
    if (isApiMode() && selectedSale) {
      try {
        const fetched = await api.listPayments({ search: selectedSale.invoiceNumber, limit: 100 });
        const list: Payment[] = Array.isArray(fetched) ? fetched : (fetched as any)?.data || [];
        const byId = list.filter((p) => isValidInstallmentReceipt(p) && p.installmentId === schedule.id);
        if (byId.length > 0) {
          matchedPayments = byId;
        } else if (matchedPayments.length === 0) {
          const byLabel = list.filter(
            (p) => isValidInstallmentReceipt(p) && p.saleId === selectedSale.id && schedule.label && p.description?.includes(schedule.label)
          );
          if (byLabel.length > 0) matchedPayments = byLabel;
        }
      } catch {
        // fallback below
      }
    }
    if (matchedPayments.length === 0) {
      const fallback = getPaymentForSchedule(schedule.id);
      if (fallback) matchedPayments = [fallback];
    }
    const linkedPmt = matchedPayments[0];
    if (!linkedPmt) {
      setMessage({ type: 'error', text: 'لم يتم العثور على إيصال تحصيل فعلي مرتبط بهذا القسط.' });
      return;
    }
    if (user?.role !== 'admin' && isDateClosed(linkedPmt.date)) {
      setMessage({ type: 'error', text: 'لا يمكن تعديل أو إلغاء سداد في تاريخ مغلق مالياً.' });
      return;
    }
    setEditingInstallmentModal({
      schedule,
      payment: linkedPmt,
      allPayments: matchedPayments,
      amount: Number(linkedPmt.amount),
      date: toYYYYMMDD(linkedPmt.date) || today(),
      description: linkedPmt.description || '',
      confirmCancel: false,
      saving: false,
      error: '',
    });
  };

  const handleSaveInstallmentEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingInstallmentModal) return;
    if (!isAdmin(user)) {
      setEditingInstallmentModal((prev) => prev && { ...prev, error: 'تعديل تاريخ أو بيان الإيصال متاح لمدير النظام فقط.' });
      return;
    }
    const { schedule, payment, amount, date, description } = editingInstallmentModal;

    if (!Number.isFinite(amount) || amount <= 0) {
      setEditingInstallmentModal((prev) => prev && { ...prev, error: 'أدخل مبلغاً صحيحاً أكبر من الصفر.' });
      return;
    }
    if (user?.role !== 'admin' && (isDateClosed(payment.date) || isDateClosed(date))) {
      setEditingInstallmentModal((prev) => prev && { ...prev, error: 'التاريخ المختار أو تاريخ الإيصال الأصلي مغلق مالياً.' });
      return;
    }

    setEditingInstallmentModal((prev) => prev && { ...prev, saving: true, error: '' });
    try {
      if (isApiMode()) {
        await api.updatePayment(payment.id, {
          amount,
          date,
          description: description.trim() || payment.description,
        });
      } else {
        // Offline fallback: reverse and recreate cleanly
        reversePayment(payment, 'تعديل سداد قسط', user?.name || 'مدير النظام');
        createPayment({
          type: 'in',
          amount,
          saleId: payment.saleId,
          installmentId: payment.installmentId || schedule.id,
          customerId: payment.customerId,
          referenceId: payment.referenceId,
          referenceType: payment.referenceType || 'customer',
          description: description.trim() || payment.description,
          date,
          channel: payment.channel || 'cash',
          approvedBy: user?.name || 'مدير النظام',
          createdBy: user?.name || 'مدير النظام',
        });
      }

      await loadData();
      setEditingInstallmentModal(null);
      setMessage({
        type: 'success',
        text: `تم تعديل سداد ${schedule.label} إلى ${formatCurrency(amount)} بنجاح.`,
      });
    } catch (err: any) {
      setEditingInstallmentModal((prev) =>
        prev && { ...prev, saving: false, error: err?.message || 'تعذر حفظ التعديل.' }
      );
    }
  };

  const handleCancelInstallmentFromModal = async () => {
    if (!editingInstallmentModal) return;
    if (!isAdmin(user) && !hasPermission(user, 'payments:reverse')) {
      setEditingInstallmentModal((prev) => prev && { ...prev, error: 'ليس لديك صلاحية عكس وإلغاء الحركات المالية.' });
      return;
    }
    const { schedule, payment } = editingInstallmentModal;
    if (user?.role !== 'admin' && isDateClosed(payment.date)) {
      setEditingInstallmentModal((prev) => prev && { ...prev, error: 'لا يمكن إلغاء سداد في فترة مالية مغلقة.' });
      return;
    }

    setEditingInstallmentModal((prev) => prev && { ...prev, saving: true, error: '' });
    setReversingScheduleId(schedule.id);
    try {
      if (isApiMode()) {
        await api.reversePayment(payment.id);
      } else {
        reversePayment(payment, 'إلغاء سداد قسط لإعادة تعديله', user?.name || 'مدير النظام');
      }

      await loadData();
      setEditingInstallmentModal(null);
      setIncomingForm((curr) => ({
        ...curr,
        installmentId: schedule.id,
        amount: schedule.amount,
        description: selectedSale ? `سداد ${schedule.label} من الفاتورة ${selectedSale.invoiceNumber}` : '',
      }));
      setMessage({
        type: 'success',
        text: `تم إلغاء سداد ${schedule.label} وإعادة فتحه كقسط غير مدفوع.`,
      });
    } catch (err: any) {
      setEditingInstallmentModal((prev) =>
        prev && { ...prev, saving: false, error: err?.message || 'فشل إلغاء سداد القسط.' }
      );
    } finally {
      setReversingScheduleId(null);
    }
  };

  const getReverseIneligibilityReason = (payment: Payment): string | null => {
    if (payment.status === 'voided' || payment.voidRef || String(payment.description || '').startsWith('Reverse of ')) {
      return 'هذه الحركة معكوسة أو ملغاة بالفعل.';
    }
    if (payment.referenceType === 'sale_return') {
      return 'لا يمكن عكس إيصال استرداد مرتجع مباشرة من الخزينة.';
    }
    if (payment.referenceType === 'purchase_downpayment') {
      return 'لا يمكن عكس دفعة شراء مقدمة من الخزينة؛ يرجى تعديل أو حذف فاتورة الشراء.';
    }
    if (String(payment.receiptNumber || '').toUpperCase().startsWith('RCPT-SH-')) {
      return 'لا يمكن عكس حركة شريك من الخزينة؛ يرجى إدارتها من شاشة الشركاء.';
    }
    if (payment.saleId) {
      const linkedSale = sales.find((s) => s.id === payment.saleId);
      if (linkedSale?.status === 'cancelled') {
        return 'لا يمكن عكس إيصال مرتبط بفاتورة ملغاة أو مرتجعة.';
      }
      if (linkedSale && String(linkedSale.notes || '').includes('تم التنازل عن المتبقي')) {
        return 'لا يمكن عكس دفعة على عقد تم التنازل عنه لعميل آخر.';
      }
      if (payment.type === 'in' && payment.affectsCustomerBalance === false) {
        return String(payment.description || '').includes('غرامة')
          ? 'لا يمكن عكس غرامة الترحيل من الخزينة؛ استخدم التراجع عن الترحيل في تفاصيل التعاقد.'
          : 'لا يمكن عكس الدفعة المقدمة أو البيع النقدي من الخزينة؛ استخدم مرتجع الفاتورة من سجل التعاقدات.';
      }
    }
    return null;
  };

  const handleReversePayment = async (paymentId: string) => {
    const payment = payments.find((p) => p.id === paymentId);
    if (!payment) return;

    const ineligibilityReason = getReverseIneligibilityReason(payment);
    if (ineligibilityReason) {
      showToast(ineligibilityReason, 'warning');
      return;
    }

    if (user?.role !== 'admin' && isDateClosed(payment.date)) {
      showToast('لا يمكن عكس حركة مالية في تاريخ مغلق مالياً.', 'warning');
      return;
    }

    const ok = await confirmDialog({
      title: 'عكس وإلغاء حركة مالية',
      message: `هل أنت متأكد من عكس وإلغاء هذا الإيصال (${payment.receiptNumber || payment.id}) بمبلغ (${formatCurrency(payment.amount)})؟`,
      subMessage: 'سيتم إعادة فتح القسط/الفاتورة المرتبطة به تلقائياً وتحديث أرصدة الحسابات.',
      type: 'danger',
      confirmText: 'نعم، عكس الحركة',
    });
    if (!ok) return;

    setReversingPaymentId(paymentId);
    try {
      if (isApiMode()) {
        await api.reversePayment(payment.id);
      } else {
        reversePayment(payment, 'عكس الحركة يدوياً من جدول الخزينة', user?.name || 'مدير النظام');
      }

      await loadData();
      setMessage({
        type: 'success',
        text: `تم عكس الإيصال (${payment.receiptNumber || payment.id}) بنجاح وإعادة فتح القسط/الفاتورة.`,
      });
    } catch (err: any) {
      console.error('Failed to reverse payment:', err);
      showToast(`فشل عكس الحركة: ${err?.message || 'خطأ غير معروف'}`, 'error');
    } finally {
      setReversingPaymentId(null);
    }
  };

  const printCashVoucherReceipt = (params: {
    payment: Payment;
    partyName: string;
    isSupplier: boolean;
    supplierBalanceAfter?: number;
  }) => {
    const { payment, partyName, isSupplier, supplierBalanceAfter } = params;
    const receiptNo = payment.receiptNumber || payment.id.slice(-8).toUpperCase();
    const isOutflow = payment.type === 'out';
    const docTitle = isSupplier
      ? isOutflow
        ? 'سند صرف دفعة لمورد'
        : 'سند استرداد من مورد'
      : isOutflow
        ? 'سند صرف نقدي'
        : 'سند قبض نقدي';
    const companyName = settings.companyName || 'شركة المتحدة';
    const companyPhone = settings.companyPhone || '';

    const html = `
      <!doctype html>
      <html lang="ar" dir="rtl">
      <head>
        <meta charset="utf-8" />
        <title>${docTitle}</title>
        <style>
          @page { size: 80mm 125mm; margin: 0; }
          * { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            width: 100%;
            max-width: 80mm;
            background: #fff;
            color: #000;
            font-family: Tahoma, Arial, sans-serif;
            font-size: 12px;
            line-height: 1.4;
            overflow-x: hidden;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .receipt { width: 100%; max-width: 74mm; margin: 0 auto; padding: 2mm 3mm 3mm; }
          .head { text-align: center; border: 1.5px solid #000; padding: 2.5mm 2mm 2mm; margin-bottom: 2.5mm; }
          .company { font-size: 14px; font-weight: 700; margin-bottom: 1mm; }
          .title { font-size: 13px; font-weight: 700; border-top: 1px dashed #000; padding-top: 1.5mm; margin-top: 1mm; }
          .meta { font-size: 10.5px; margin-top: 1mm; color: #222; }
          .box { border: 1px solid #000; padding: 2mm 2.5mm; margin-bottom: 2.5mm; }
          .row { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; padding: 1.4mm 0; border-bottom: 1px dotted #999; font-size: 11.5px; }
          .row:last-child { border-bottom: none; }
          .label { font-weight: 700; color: #333; white-space: nowrap; }
          .value { font-weight: 700; text-align: left; word-break: break-word; }
          .amount-row { background: #f3f4f6; border: 1px solid #000 !important; padding: 2mm !important; margin: 1.5mm 0; font-size: 13px; }
          .note { font-size: 10.5px; text-align: center; margin: 2mm 0 3mm; color: #222; }
          .signatures { display: flex; justify-content: space-between; gap: 10px; margin-top: 5mm; padding-top: 2mm; }
          .sig { width: 46%; text-align: center; border-top: 1px solid #000; padding-top: 1.5mm; font-size: 10.5px; font-weight: 700; }
        </style>
      </head>
      <body>
        <main class="receipt">
          <header class="head">
            <div class="company">${escapeHtml(companyName)}</div>
            ${companyPhone ? `<div class="meta">هاتف: ${escapeHtml(companyPhone)}</div>` : ''}
            <div class="title">${escapeHtml(docTitle)}</div>
            <div class="meta">رقم السند: ${escapeHtml(receiptNo)}</div>
          </header>

          <section class="box">
            <div class="row"><div class="label">${isSupplier ? 'اسم المورد' : 'الطرف المستفيد'}</div><div class="value">${escapeHtml(partyName)}</div></div>
            <div class="row"><div class="label">تاريخ الحركة</div><div class="value">${escapeHtml(formatDate(payment.date))}</div></div>
            <div class="row"><div class="label">الخزنة / القناة</div><div class="value">${escapeHtml(getPaymentChannelMeta(payment.channel).label)}</div></div>
            <div class="row amount-row"><div class="label">المبلغ ${isOutflow ? 'المنصرف' : 'المستلم'}</div><div class="value">${escapeHtml(formatCurrency(payment.amount))}</div></div>
            ${isSupplier && typeof supplierBalanceAfter === 'number' ? `<div class="row"><div class="label">${supplierBalanceAfter < 0 ? 'رصيد دائن لنا عند المورد' : 'الرصيد المتبقي للمورد'}</div><div class="value">${escapeHtml(formatCurrency(Math.abs(supplierBalanceAfter)))}</div></div>` : ''}
            <div class="row"><div class="label">البيان</div><div class="value">${escapeHtml(payment.description || '-')}</div></div>
            <div class="row"><div class="label">المسؤول</div><div class="value">${escapeHtml(payment.createdBy || '-')}</div></div>
          </section>

          <div class="note">${isOutflow ? 'تم صرف المبلغ المذكور نقداً من الخزينة.' : 'تم استلام المبلغ المذكور نقداً في الخزينة.'}</div>

          <section class="signatures">
            <div class="sig">توقيع المستلم</div>
            <div class="sig">اعتماد الخزينة</div>
          </section>
        </main>
      </body>
      </html>
    `;

    void printHtmlDocument(html, {
      title: docTitle,
      width: 420,
      height: 680,
      paperSize: 'thermal-80mm',
    }).then((opened) => {
      if (!opened) {
        setMessage({ type: 'error', text: 'تعذر فتح نافذة الطباعة. تأكد من السماح بالنوافذ المنبثقة.' });
      }
    });
  };

  const handlePrintPayment = (payment: Payment) => {
    const sale = payment.saleId ? sales.find((s) => s.id === payment.saleId) : null;
    const installment = sale?.financing?.schedules?.find((sch) => sch.id === payment.installmentId) || null;
    const customer = customers.find((c) => c.id === (payment.customerId || payment.referenceId));
    const supplier = suppliers.find((s) => s.id === (payment.supplierId || payment.referenceId));
    const customerName = customer?.name || (sale ? sale.customerName : 'عميل نقدي');

    if (sale) {
      const descStr = String(payment.description || '');
      const isEarlySettlementPmt =
        !payment.installmentId &&
        payment.type === 'in' &&
        (descStr.includes('تكييش') || descStr.includes('تصفية') || descStr.includes('سداد مبكر'));

      if (isEarlySettlementPmt) {
        const discountMatch = descStr.match(/خصم\s+(?:تسوية|تعجيل)?\s*([\d,]+(?:\.\d+)?)/);
        const parsedDiscount = discountMatch
          ? Number(discountMatch[1].replace(/,/g, ''))
          : Number(sale.discount || 0);
        const safeDiscount = Number.isFinite(parsedDiscount) ? parsedDiscount : 0;
        const paidAmt = Number(payment.amount || 0);
        printSettlementReceipt({
          payment,
          sale,
          customerName,
          customerPhone: customer?.phone || (sale as any).customerPhone,
          totalRemainingBefore: Number((paidAmt + safeDiscount).toFixed(2)),
          discountType: 'fixed',
          discountValue: safeDiscount,
          discountAmount: safeDiscount,
          paidAmount: paidAmt,
          approvedBy: payment.approvedBy || payment.createdBy || 'مدير النظام',
        });
        return;
      }

      const remainingSchedules = sale.financing?.schedules?.filter((s) => s.status !== 'paid' && s.status !== 'settled_early').length || 0;
      printInstallmentReceipt({
        payment,
        sale,
        customerName,
        installment,
        remainingInstallments: remainingSchedules,
      });
    } else if (payment.referenceType === 'internal_transfer') {
      printCashVoucherReceipt({
        payment,
        partyName: 'تحويل داخلي بين الخزائن',
        isSupplier: false,
      });
    } else {
      const isSupplierPayment = Boolean(supplier || payment.supplierId || payment.referenceType === 'supplier');
      const partyName = supplier?.name || customer?.name || (payment.type === 'out' ? 'مورد / مصروف' : 'عميل');
      printCashVoucherReceipt({
        payment,
        partyName,
        isSupplier: isSupplierPayment,
        supplierBalanceAfter: supplier ? Number(supplier.balance || 0) : undefined,
      });
    }
  };

  const paymentSubmitLockRef = React.useRef(false);
  const [isSubmittingIncoming, setIsSubmittingIncoming] = useState(false);
  const [isSubmittingOutgoing, setIsSubmittingOutgoing] = useState(false);

  const handleIncomingSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (paymentSubmitLockRef.current) return;
    paymentSubmitLockRef.current = true;
    setIsSubmittingIncoming(true);
    try {
      await handleIncomingSubmitInner();
    } finally {
      paymentSubmitLockRef.current = false;
      setIsSubmittingIncoming(false);
    }
  };

  const handleIncomingSubmitInner = async () => {

    if (user?.role !== 'admin' && isDateClosed(incomingForm.date)) {
      setMessage({ type: 'error', text: 'لا يمكن إجراء حركة مالية في تاريخ مغلق ماليًا.' });
      return;
    }

    if (paymentMode === 'early_settlement') {
      if (!incomingForm.customerId || !incomingForm.saleId) {
        setMessage({ type: 'error', text: 'اختر العميل والفاتورة المطلوب تصفيتها وتكييشها.' });
        return;
      }
      if (!selectedSale) {
        setMessage({ type: 'error', text: 'تعذر تحديد بيانات الفاتورة المختارة.' });
        return;
      }
      if (totalRemainingUnpaid <= 0.01) {
        setMessage({ type: 'error', text: 'هذه الفاتورة مسددة بالكامل بالفعل ولا يوجد رصيد متبقٍ لتكييشه.' });
        return;
      }
      if (incomingForm.amount <= 0 && netSettlementRequired > 0) {
        setMessage({ type: 'error', text: 'أدخل مبلغ التسوية الصحيح.' });
        return;
      }
      if (Math.abs(Number(incomingForm.amount) - netSettlementRequired) > 0.01) {
        setMessage({
          type: 'error',
          text: `المبلغ المدفوع يجب أن يساوي صافي التسوية المطلوب (${netSettlementRequired.toLocaleString('en-US', { maximumFractionDigits: 2 })} جنيه). لتغيير المبلغ، عدّل قيمة الخصم.`,
        });
        return;
      }

      if (isApiMode()) {
        const canSettleDirectly = hasPermission(user, 'payments:early_settlement');
        if (!canSettleDirectly) {
          if (!settlementAdminUsername || !settlementAdminPassword) {
            setMessage({ type: 'error', text: 'يرجى اختيار الآدمن وإدخال كلمة المرور للموافقة على التسوية المبكرة.' });
            return;
          }
        }

        try {
          const created = await api.createPayment({
            type: 'in',
            amount: incomingForm.amount,
            saleId: selectedSale.id,
            installmentId: null,
            customerId: incomingForm.customerId,
            description:
              incomingForm.description.trim() ||
              `تكييش وتصفية الفاتورة ${selectedSale.invoiceNumber}${settlementDiscountAmount > 0 ? ` (خصم تسوية ${formatCurrency(settlementDiscountAmount)})` : ''}`,
            date: incomingForm.date,
            channel: incomingForm.channel,
            invoiceNumber: selectedSale.invoiceNumber,
            isEarlySettlement: true,
            settlementDiscount: settlementDiscountAmount,
            ...(!hasPermission(user, 'payments:early_settlement') ? { adminUsername: settlementAdminUsername, adminPassword: settlementAdminPassword } : {}),
          });

          await loadData();
          closeModal();

          if (incomingSubmitMode === 'save_print') {
            printSettlementReceipt({
              payment: { ...created, channel: incomingForm.channel },
              sale: selectedSale,
              customerName: selectedCustomer?.name || selectedSale.customerName,
              customerPhone: selectedCustomer?.phone || (selectedSale as any).customerPhone,
              totalRemainingBefore: totalRemainingUnpaid,
              discountType: settlementDiscountType,
              discountValue: settlementDiscountValue,
              discountAmount: settlementDiscountAmount,
              paidAmount: incomingForm.amount,
              approvedBy: settlementAdminUsername || user?.name || 'مدير النظام',
            });
          }

          setIncomingForm({
            customerId: '',
            saleId: '',
            installmentId: '',
            amount: 0,
            date: today(),
            description: '',
            channel: 'cash',
          });
          setCustomerSearchTerm('');
          setPaymentMode('normal');
          setSettlementDiscountValue(0);
          setSettlementAdminPassword('');
          setIncomingSubmitMode('save');
          setMessage({ type: 'success', text: `تم تكييش وتصفية العقد بنجاح برقم إيصال ${created.receiptNumber || created.id}.` });
        } catch (err: any) {
          setMessage({
            type: 'error',
            text: err.message || 'فشلت عملية تكييش العقد. يرجى التحقق من صحة كلمة مرور المدير وبيانات التسوية.',
          });
        }
        return;
      }

      const createdPayment = createPayment({
        type: 'in',
        amount: incomingForm.amount,
        referenceId: selectedSale.id,
        referenceType: 'sale',
        description:
          incomingForm.description.trim() ||
          `تكييش وتصفية الفاتورة ${selectedSale.invoiceNumber}${settlementDiscountAmount > 0 ? ` (خصم تسوية ${formatCurrency(settlementDiscountAmount)})` : ''}`,
        date: incomingForm.date,
        createdBy: user?.name || 'مدير النظام',
        customerId: incomingForm.customerId,
        saleId: selectedSale.id,
        installmentId: undefined,
        invoiceNumber: selectedSale.invoiceNumber,
        affectsCustomerBalance: true,
        channel: incomingForm.channel,
        isEarlySettlement: true,
        settlementDiscount: settlementDiscountAmount,
      });

      loadData();
      closeModal();

      if (incomingSubmitMode === 'save_print') {
        printSettlementReceipt({
          payment: createdPayment,
          sale: selectedSale,
          customerName: selectedCustomer?.name || selectedSale.customerName,
          customerPhone: selectedCustomer?.phone || (selectedSale as any).customerPhone,
          totalRemainingBefore: totalRemainingUnpaid,
          discountType: settlementDiscountType,
          discountValue: settlementDiscountValue,
          discountAmount: settlementDiscountAmount,
          paidAmount: incomingForm.amount,
          approvedBy: user?.name || 'مدير النظام',
        });
      }

      setIncomingForm({
        customerId: '',
        saleId: '',
        installmentId: '',
        amount: 0,
        date: today(),
        description: '',
        channel: 'cash',
      });
      setCustomerSearchTerm('');
      setPaymentMode('normal');
      setSettlementDiscountValue(0);
      setIncomingSubmitMode('save');
      setMessage({ type: 'success', text: `تم تكييش وتصفية العقد ${selectedSale.invoiceNumber} بنجاح.` });
      return;
    }

    if (!incomingForm.customerId || !incomingForm.saleId || !incomingForm.installmentId) {
      setMessage({ type: 'error', text: 'اختر العميل والفاتورة والقسط المطلوب سداده.' });
      return;
    }

    if (incomingForm.amount <= 0) {
      setMessage({ type: 'error', text: 'أدخل مبلغًا صحيحًا للسداد.' });
      return;
    }

    if (!selectedSale || !selectedInstallment) {
      setMessage({ type: 'error', text: 'تعذر تحديد بيانات القسط المختار.' });
      return;
    }

    const maxAllowedOnSale = Math.max(Number(selectedSale.remaining || 0), selectedInstallmentRemaining);
    if (incomingForm.amount > maxAllowedOnSale + 0.01) {
      setMessage({
        type: 'error',
        text: `المبلغ أكبر من إجمالي المتبقي على الفاتورة (${formatCurrency(maxAllowedOnSale)}).`,
      });
      return;
    }

    if (isApiMode()) {
      try {
        const created = await api.createPayment({
          type: 'in',
          amount: incomingForm.amount,
          saleId: selectedSale.id,
          installmentId: selectedInstallment.id,
          invoiceNumber: selectedSale.invoiceNumber,
          description:
            incomingForm.description.trim() ||
            `سداد ${selectedInstallment.label} من الفاتورة ${selectedSale.invoiceNumber}`,
          date: incomingForm.date,
          channel: incomingForm.channel,
        });

        const orderedOpenSchedules = (selectedSale.financing?.schedules || [])
          .filter((schedule) => schedule.status !== 'paid' && schedule.monthIndex >= selectedInstallment.monthIndex)
          .sort((a, b) => a.monthIndex - b.monthIndex);
        let remainingToAllocate = Number(incomingForm.amount || 0);
        let newlyClosedCount = 0;
        for (const sch of orderedOpenSchedules) {
          if (remainingToAllocate <= 0.01) break;
          const schRem = Math.max(0, Number((sch.amount - sch.paidAmount).toFixed(2)));
          if (remainingToAllocate >= schRem - 0.01) {
            newlyClosedCount += 1;
            remainingToAllocate = Number((remainingToAllocate - schRem).toFixed(2));
          } else {
            remainingToAllocate = 0;
          }
        }
        const currentUnpaidCount =
          selectedSale.financing?.schedules?.filter((schedule) => schedule.status !== 'paid').length || 0;
        const remainingInstallments = Math.max(0, currentUnpaidCount - newlyClosedCount);

        await loadData();
        closeModal();

        if (incomingSubmitMode === 'save_print') {
          printInstallmentReceipt({
            payment: {
              id: created.id,
              receiptNumber: created.receiptNumber,
              type: 'in',
              amount: incomingForm.amount,
              referenceId: selectedSale.id,
              referenceType: 'sale',
              description:
                incomingForm.description.trim() ||
                `سداد ${selectedInstallment.label} من الفاتورة ${selectedSale.invoiceNumber}`,
              date: incomingForm.date,
              channel: incomingForm.channel,
              createdBy: user?.name || 'مدير النظام',
              customerId: incomingForm.customerId,
              saleId: selectedSale.id,
              installmentId: selectedInstallment.id,
              invoiceNumber: selectedSale.invoiceNumber,
              createdAt: new Date().toISOString(),
            },
            sale: selectedSale,
            installment: selectedInstallment,
            customerName: selectedCustomer?.name || selectedSale.customerName,
            remainingInstallments,
          });
        }

        setIncomingForm({
          customerId: '',
          saleId: '',
          installmentId: '',
          amount: 0,
          date: today(),
          description: '',
          channel: 'cash',
        });
        setCustomerSearchTerm('');
        setIncomingSubmitMode('save');
        setMessage({ type: 'success', text: `تم تسجيل السداد برقم إيصال ${created.receiptNumber}.` });
      } catch (err: any) {
        setMessage({
          type: 'error',
          text: err?.message || 'تعذر تسجيل السداد. يرجى التحقق من البيانات والمحاولة مرة أخرى.',
        });
      }
      return;
    }

    const createdPayment = createPayment({
      type: 'in',
      amount: incomingForm.amount,
      referenceId: selectedSale.id,
      referenceType: 'sale',
      description:
        incomingForm.description.trim() ||
        `سداد ${selectedInstallment.label} من الفاتورة ${selectedSale.invoiceNumber}`,
      date: incomingForm.date,
      createdBy: user?.name || 'مدير النظام',
      customerId: incomingForm.customerId,
      saleId: selectedSale.id,
      installmentId: selectedInstallment.id,
      invoiceNumber: selectedSale.invoiceNumber,
      affectsCustomerBalance: true,
      channel: incomingForm.channel,
    });

    const updatedSale = getSales().find((sale) => sale.id === selectedSale.id) || selectedSale;
    const updatedInstallment =
      updatedSale.financing?.schedules?.find((schedule) => schedule.id === selectedInstallment.id) || null;
    const remainingInstallments =
      updatedSale.financing?.schedules?.filter((schedule) => schedule.status !== 'paid').length || 0;

    loadData();
    closeModal();

    setIncomingForm({
      customerId: '',
      saleId: '',
      installmentId: '',
      amount: 0,
      date: today(),
      description: '',
      channel: 'cash',
    });
    setCustomerSearchTerm('');

    if (incomingSubmitMode === 'save_print') {
      printInstallmentReceipt({
        payment: createdPayment,
        sale: updatedSale,
        installment: updatedInstallment,
        customerName: selectedCustomer?.name || selectedSale.customerName,
        remainingInstallments,
      });
    }

    setIncomingSubmitMode('save');
    setMessage({
      type: 'success',
      text: `تم تسجيل سداد ${selectedInstallment.label} وربطه بالفاتورة ${selectedSale.invoiceNumber}.`,
    });
  };

  const handleOutgoingSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (paymentSubmitLockRef.current) return;
    paymentSubmitLockRef.current = true;
    setIsSubmittingOutgoing(true);
    try {
      await handleOutgoingSubmitInner();
    } finally {
      paymentSubmitLockRef.current = false;
      setIsSubmittingOutgoing(false);
    }
  };

  const handleOutgoingSubmitInner = async () => {

    if (user?.role !== 'admin' && isDateClosed(outgoingForm.date)) {
      setMessage({ type: 'error', text: 'لا يمكن إجراء حركة مالية في تاريخ مغلق ماليًا.' });
      return;
    }

    if (!outgoingForm.supplierId || outgoingForm.amount <= 0) {
      setMessage({ type: 'error', text: 'اختر المورد وأدخل مبلغًا صحيحًا.' });
      return;
    }

    const targetSupplier = suppliers.find((s) => s.id === outgoingForm.supplierId);
    const expectedBalanceAfter = targetSupplier
      ? Number((Number(targetSupplier.balance || 0) - outgoingForm.amount).toFixed(2))
      : undefined;

    if (isApiMode()) {
      try {
        const created = await api.createPayment({
          type: 'out',
          supplierId: outgoingForm.supplierId,
          amount: outgoingForm.amount,
          description: outgoingForm.description.trim() || 'دفعة للمورد',
          date: outgoingForm.date,
          channel: outgoingForm.channel,
        });

        await loadData();
        closeModal();

        if (outgoingSubmitMode === 'save_print') {
          printCashVoucherReceipt({
            payment: {
              id: created.id,
              receiptNumber: created.receiptNumber,
              type: 'out',
              amount: outgoingForm.amount,
              referenceId: outgoingForm.supplierId,
              referenceType: 'supplier',
              description: outgoingForm.description.trim() || 'دفعة للمورد',
              date: outgoingForm.date,
              channel: outgoingForm.channel,
              createdBy: user?.name || 'مدير النظام',
              supplierId: outgoingForm.supplierId,
              createdAt: new Date().toISOString(),
            },
            partyName: targetSupplier?.name || 'مورد',
            isSupplier: true,
            supplierBalanceAfter: expectedBalanceAfter,
          });
        }

        setOutgoingForm({
          supplierId: '',
          amount: 0,
          date: today(),
          description: '',
          channel: 'cash',
        });
        setOutgoingSubmitMode('save');
        setMessage({
          type: 'success',
          text:
            expectedBalanceAfter !== undefined && expectedBalanceAfter < 0
              ? `تم حفظ دفعة المورد بنجاح وإضافة الزيادة (${formatCurrency(Math.abs(expectedBalanceAfter))}) كرصيد دائن لصالح الشركة في حساب المورد.`
              : 'تم حفظ دفعة المورد بنجاح.',
        });
      } catch (err: any) {
        setMessage({
          type: 'error',
          text: err?.message || 'تعذر حفظ دفعة المورد. يرجى التحقق من البيانات والمحاولة مرة أخرى.',
        });
      }
      return;
    }

    const createdPayment = createPayment({
      type: 'out',
      amount: outgoingForm.amount,
      referenceId: outgoingForm.supplierId,
      referenceType: 'supplier',
      description: outgoingForm.description.trim() || 'دفعة للمورد',
      date: outgoingForm.date,
      createdBy: user?.name || 'مدير النظام',
      supplierId: outgoingForm.supplierId,
      channel: outgoingForm.channel,
    });

    loadData();
    closeModal();

    if (outgoingSubmitMode === 'save_print') {
      printCashVoucherReceipt({
        payment: createdPayment,
        partyName: targetSupplier?.name || 'مورد',
        isSupplier: true,
        supplierBalanceAfter: expectedBalanceAfter,
      });
    }

    setOutgoingForm((current) => ({
      supplierId: current.supplierId,
      amount: 0,
      date: today(),
      description: '',
      channel: 'cash',
    }));
    setOutgoingSubmitMode('save');

    setMessage({
      type: 'success',
      text:
        expectedBalanceAfter !== undefined && expectedBalanceAfter < 0
          ? `تم حفظ دفعة المورد بنجاح وإضافة الزيادة (${formatCurrency(Math.abs(expectedBalanceAfter))}) كرصيد دائن لصالح الشركة في حساب المورد.`
          : 'تم حفظ دفعة المورد بنجاح.',
    });
  };

  return (
    <div className="desktop-view-container">
      {/* Unified Compact Header Strip */}
      <div className="erp-action-bar shrink-0">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-black text-slate-900 shrink-0">الخزينة والتحصيل</h2>
          <span className="text-xs bg-slate-100 px-2.5 py-1 rounded-md font-bold text-slate-600">
            حركة {summaryDayLabel}: {dayTransactionsCount} معاملة
          </span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {hasPermission(user, 'payments:write') && (
            <>
              <button
                onClick={() => openModal('in')}
                className="flex items-center gap-1.5 bg-emerald-600 text-white px-3.5 py-1.5 rounded-lg hover:bg-emerald-700 transition-colors text-xs font-bold shadow-xs cursor-pointer"
              >
                <Plus size={15} />
                <span>سداد عميل</span>
              </button>
              <button
                onClick={() => openModal('out')}
                className="flex items-center gap-1.5 bg-rose-600 text-white px-3.5 py-1.5 rounded-lg hover:bg-rose-700 transition-colors text-xs font-bold shadow-xs cursor-pointer"
              >
                <Plus size={15} />
                <span>دفعة مورد</span>
              </button>
            </>
          )}
          {hasPermission(user, 'closing:write') && (
            <button
              onClick={() => {
                setClosingDate(today());
                setClosedPeriodDateFilter(today());
                setClosingNotes('');
                setShowClosingModal(true);
              }}
              className="flex items-center gap-1.5 bg-slate-800 text-white px-3.5 py-1.5 rounded-lg hover:bg-slate-900 transition-colors text-xs font-bold shadow-xs cursor-pointer"
            >
              <Lock size={15} />
              <span>إغلاق اليومية</span>
            </button>
          )}
        </div>
      </div>

      {/* Explicit Previous-Day Closing Prompt (replaces silent auto-close on mount) */}
      {unclosedYesterdayDate && !dismissedPrevDayBanner && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/90 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 text-amber-900 font-bold">
            <Lock size={14} className="text-amber-600 shrink-0" />
            <span>
              يومية أمس ({formatDateDisplay(unclosedYesterdayDate)}) لم تُغلق بعد. يمكنك مراجعتها وإغلاقها يدوياً متى شئت.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setClosingDate(unclosedYesterdayDate);
                setClosedPeriodDateFilter(unclosedYesterdayDate);
                setClosingNotes('');
                setShowClosingModal(true);
              }}
              className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold transition-colors cursor-pointer shadow-2xs"
            >
              مراجعة وإغلاق يومية أمس
            </button>
            <button
              type="button"
              onClick={() => {
                setDismissedPrevDayBanner(true);
                try { localStorage.setItem(prevDayBannerKey, '1'); } catch { /* ignore */ }
              }}
              className="p-1 rounded-lg text-amber-700 hover:bg-amber-100 cursor-pointer"
              title="إخفاء التنبيه"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Tier 2: Fixed Height KPI Cards Bar */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(220px,1fr))] shrink-0">
        {isAdmin(user) ? (
          <StatCard
            icon={<Banknote size={20} className="text-indigo-600" />}
            label="إجمالي النقدية بالخزينة (الرصيد الكلي)"
            value={formatCurrency(totalCashBalance)}
            tone="indigo"
          />
        ) : (
          <StatCard
            icon={<Banknote size={20} className="text-indigo-600" />}
            label={`عدد حركات (${summaryDayLabel})`}
            value={`${dayTransactionsCount} معاملة`}
            tone="indigo"
          />
        )}
        <StatCard
          icon={<ArrowDownLeft size={20} className="text-emerald-600" />}
          label={`إجمالي الوارد (${summaryDayLabel})`}
          value={formatCurrency(todayInflow)}
          tone="emerald"
        />
        <StatCard
          icon={<ArrowUpRight size={20} className="text-rose-600" />}
          label={`إجمالي الصادر (${summaryDayLabel})`}
          value={formatCurrency(todayOutflow)}
          tone="rose"
        />
        <StatCard
          icon={<CreditCard size={20} className="text-sky-600" />}
          label={`صافي حركة ${summaryDayLabel}`}
          value={formatCurrency(todayNetMovement)}
          tone={todayNetMovement >= 0 ? 'sky' : 'rose'}
        />
      </div>

      {/* Collapsible Live Daily Treasury Channel Breakdown Strip */}
      <div className="space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-extrabold text-slate-600 truncate">
              توزيعة حركة ({summaryDayLabel}) حسب الخزنة ووسائل الدفع
            </span>
            {channelFilter && !showChannelsBreakdown && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-900 text-white shrink-0">
                مُصفّى: {getPaymentChannelMeta(channelFilter).label}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowChannelsBreakdown((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition-colors cursor-pointer shadow-2xs shrink-0"
          >
            {showChannelsBreakdown ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            <span>
              {showChannelsBreakdown ? 'إخفاء وسائل الدفع' : `عرض وسائل الدفع (${displaySummaryChannels.length})`}
            </span>
          </button>
        </div>
        {showChannelsBreakdown && (
          <div
            className={`grid gap-2.5 ${
              displaySummaryChannels.length === 1
                ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
                : displaySummaryChannels.length === 2
                  ? 'grid-cols-1 sm:grid-cols-2'
                  : displaySummaryChannels.length === 3
                    ? 'grid-cols-1 sm:grid-cols-3'
                    : 'grid-cols-2 lg:grid-cols-4'
            }`}
          >
            {displaySummaryChannels.map((ch) => {
              const stat = channelStats[ch.id] || { todayIn: 0, todayOut: 0, todayNet: 0 };
              const isSelected = channelFilter === ch.id;
              const icon =
                ch.icon === 'cash' ? (
                  <Banknote size={17} className={ch.iconColorClass} />
                ) : ch.icon === 'bank' ? (
                  <Landmark size={17} className={ch.iconColorClass} />
                ) : ch.icon === 'instapay' ? (
                  <Zap size={17} className={ch.iconColorClass} />
                ) : ch.icon === 'card' ? (
                  <CreditCard size={17} className={ch.iconColorClass} />
                ) : (
                  <Smartphone size={17} className={ch.iconColorClass} />
                );

              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => setChannelFilter((prev) => (prev === ch.id ? '' : ch.id))}
                  title="اضغط لتصفية الحركات حسب هذه القناة"
                  className={`text-right rounded-xl border px-3.5 py-2.5 transition-all cursor-pointer flex items-center justify-between gap-2.5 shadow-2xs ${
                    isSelected
                      ? ch.activeCardClass
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/80'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${ch.iconBgClass}`}>
                      {icon}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-extrabold text-slate-800 truncate">{ch.label}</span>
                        {isSelected && (
                          <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-slate-900 text-white">
                            مُصفّى
                          </span>
                        )}
                      </div>
                      <p
                        className={`text-sm font-black tabular-nums truncate ${
                          stat.todayNet > 0
                            ? 'text-emerald-700'
                            : stat.todayNet < 0
                              ? 'text-rose-700'
                              : 'text-slate-900'
                        }`}
                      >
                        {stat.todayNet > 0 ? `+${formatCurrency(stat.todayNet)}` : formatCurrency(stat.todayNet)}
                      </p>
                    </div>
                  </div>
                  <div className="text-left shrink-0 space-y-0.5 text-[10px] font-bold tabular-nums">
                    <div className="text-emerald-700">+{formatCurrency(stat.todayIn)}</div>
                    <div className="text-rose-600">-{formatCurrency(stat.todayOut)}</div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Tier 3: Flexible & Scrollable Data Table Card */}
      <div className="desktop-table-card">
        {/* Search & Date History Filter Bar */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-100 bg-slate-50/70 px-3.5 py-2.5 shrink-0">
          <div className="relative flex-1 min-w-[200px]">
            <Search size={15} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="بحث بالعميل / المورد / رقم الفاتورة / الإيصال..."
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-9 pl-3 text-xs font-medium text-slate-700 outline-none focus:border-blue-500"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <MonthPickerPopover
              fromDate={historyDateFilter}
              toDate={historyDateTo || historyDateFilter}
              allowClear
              onSelectRange={(from, to) => {
                setHistoryDateFilter(from);
                setHistoryDateTo(to);
              }}
              onClear={() => {
                setHistoryDateFilter('');
                setHistoryDateTo('');
              }}
            />
            <DatePicker
              value={historyDateFilter}
              onChange={(date) => {
                setHistoryDateFilter(date);
                if (!date) setHistoryDateTo('');
              }}
              placeholder="من تاريخ"
              className="w-36 border-slate-200 bg-white px-2.5 py-1 text-xs"
            />
            {historyDateTo && (
              <>
                <span className="text-[11px] font-bold text-slate-400">←</span>
                <DatePicker
                  value={historyDateTo}
                  onChange={(date) => setHistoryDateTo(date)}
                  placeholder="إلى تاريخ"
                  className="w-36 border-slate-200 bg-white px-2.5 py-1 text-xs"
                />
              </>
            )}
            {(historyDateFilter !== today() || historyDateTo) && (
              <button
                type="button"
                onClick={() => {
                  setHistoryDateFilter(today());
                  setHistoryDateTo('');
                }}
                className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-100 cursor-pointer"
              >
                اليوم
              </button>
            )}
            {(historyDateFilter || historyDateTo) && (
              <button
                type="button"
                onClick={() => {
                  setHistoryDateFilter('');
                  setHistoryDateTo('');
                }}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                كل الأيام
              </button>
            )}
          </div>
          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showVoidedPayments}
              onChange={(e) => setShowVoidedPayments(e.target.checked)}
              className="rounded border-slate-300 text-blue-600"
            />
            <span>عرض الملغاة</span>
          </label>
          {channelFilter && (
            <button
              type="button"
              onClick={() => setChannelFilter('')}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 cursor-pointer"
            >
              <span>الخزنة: {getPaymentChannelMeta(channelFilter).label}</span>
              <X size={13} />
            </button>
          )}
        </div>

        {/* Mobile Cards View (< md) */}
        <div className="md:hidden flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5 custom-scrollbar">
          {loading ? (
            <div className="py-10 text-center text-slate-400 text-xs font-bold">جاري التحميل...</div>
          ) : filteredPayments.length === 0 ? (
            <div className="py-12 px-4 text-center text-slate-400 flex flex-col items-center gap-2">
              <Banknote size={28} className="text-slate-300" />
              <p className="text-sm font-bold text-slate-700">
                {historyDateFilter || historySearch ? 'لا توجد معاملات مطابقة للفلتر المحدد' : 'لا توجد معاملات مضافة بعد'}
              </p>
            </div>
          ) : (
            filteredPayments.map((payment) => {
              const customerName =
                customers.find((customer) => customer.id === (payment.customerId || payment.referenceId))?.name || '-';
              const supplierName =
                suppliers.find((supplier) => supplier.id === (payment.supplierId || payment.referenceId))?.name || '-';
              const linkedSchedule = payment.saleId
                ? sales
                    .find((sale) => sale.id === payment.saleId)
                    ?.financing?.schedules?.find((schedule) => schedule.id === payment.installmentId)
                : null;
              const isTransfer = payment.referenceType === 'internal_transfer';
              const channelMeta = getPaymentChannelMeta(payment.channel);
              const partyDisplay = isTransfer
                ? 'تحويل بين الخزائن'
                : payment.type === 'in'
                  ? customerName
                  : supplierName;

              return (
                <div key={`mob-pay-${payment.id}`} className="bg-white border border-slate-200 rounded-2xl p-3.5 shadow-2xs space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap mb-1">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-bold border ${
                            isTransfer
                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                              : payment.type === 'in'
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : 'bg-rose-50 text-rose-700 border-rose-200'
                          }`}
                        >
                          {isTransfer
                            ? payment.type === 'in'
                              ? 'تحويل وارد'
                              : 'تحويل صادر'
                            : payment.type === 'in'
                              ? 'قبض وارد'
                              : 'صرف صادرات'}
                        </span>
                        <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold border ${channelMeta.badgeClass}`}>
                          {channelMeta.label}
                        </span>
                        {payment.invoiceNumber && (
                          <span className="text-[11px] font-mono font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">
                            {payment.invoiceNumber}
                          </span>
                        )}
                      </div>
                      <p className="font-black text-slate-900 text-sm break-words">
                        {displayArabic(partyDisplay)}
                      </p>
                      {linkedSchedule?.label && (
                        <p className="text-[11px] text-slate-500 font-semibold">{displayArabic(linkedSchedule.label)}</p>
                      )}
                    </div>
                    <span className={`font-black text-sm shrink-0 ${payment.type === 'in' ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {payment.type === 'in' ? '+' : '-'} {formatCurrency(payment.amount)}
                    </span>
                  </div>

                  {payment.description && (
                    <p className="text-xs text-slate-600 break-words">{displayArabic(payment.description)}</p>
                  )}

                  <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs">
                    <span className="text-slate-500 font-mono">{formatDateDisplay(payment.date)}</span>
                    <div className="flex items-center gap-1.5">
                      {payment.status !== 'voided' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handlePrintPayment(payment)}
                            className="p-1.5 rounded-lg text-slate-600 bg-slate-100"
                            title="طباعة إيصال السداد"
                          >
                            <Printer size={14} />
                          </button>
                          {hasPermission(user, 'payments:reverse') && (() => {
                            const reverseBlockedReason = getReverseIneligibilityReason(payment);
                            return (
                              <button
                                type="button"
                                onClick={() => !reverseBlockedReason && handleReversePayment(payment.id)}
                                disabled={Boolean(reverseBlockedReason) || reversingPaymentId === payment.id}
                                className={`p-1.5 rounded-lg ${reverseBlockedReason ? 'text-slate-300 bg-slate-50 cursor-not-allowed' : 'text-rose-600 bg-rose-50'}`}
                                title={reverseBlockedReason || 'عكس / إلغاء الإيصال'}
                              >
                                <RotateCcw size={14} className={reversingPaymentId === payment.id ? 'animate-spin' : ''} />
                              </button>
                            );
                          })()}
                        </>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-400 line-through">
                          معكوس
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="hidden md:block desktop-table-scroll">
          <table className="w-full min-w-[850px] border-collapse">
            <thead className="desktop-sticky-header">
              <tr>
                <th className="py-2.5 px-4 text-right">نوع الحركة</th>
                <th className="py-2.5 px-4 text-right">الخزنة</th>
                <th className="py-2.5 px-4 text-right">اسم الطرف الآخر</th>
                <th className="py-2.5 px-4 text-right">رقم الفاتورة / القسط</th>
                <th className="py-2.5 px-4 text-right">البيان / الوصف</th>
                <th className="py-2.5 px-4 text-right">التاريخ</th>
                <th className="py-2.5 px-4 text-right">المبلغ</th>
                <th className="py-2.5 px-4 text-center">الإجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <LoadingState variant="table" colSpan={8} />
              ) : filteredPayments.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-16 px-4 text-center text-slate-400">
                    <div className="flex flex-col items-center justify-center gap-2.5 min-h-[220px]">
                      <div className="w-12 h-12 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-400">
                        <Banknote size={24} />
                      </div>
                      <p className="text-sm font-bold text-slate-700">
                        {historyDateFilter || historySearch || channelFilter ? 'لا توجد معاملات مطابقة للفلتر المحدد' : 'لا توجد معاملات مضافة بعد'}
                      </p>
                      <p className="text-xs text-slate-400">سجل سداد عميل جديد أو اختر «كل الأيام» لاستعراض السجل الكامل</p>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredPayments.map((payment) => {
                  const customerName =
                  customers.find((customer) => customer.id === (payment.customerId || payment.referenceId))?.name || '-';
                const supplierName =
                  suppliers.find((supplier) => supplier.id === (payment.supplierId || payment.referenceId))?.name || '-';

                const linkedSchedule = payment.saleId
                  ? sales
                      .find((sale) => sale.id === payment.saleId)
                      ?.financing?.schedules?.find((schedule) => schedule.id === payment.installmentId)
                  : null;
                const isTransfer = payment.referenceType === 'internal_transfer';
                const channelMeta = getPaymentChannelMeta(payment.channel);
                const partyDisplay = isTransfer
                  ? 'تحويل بين الخزائن'
                  : payment.type === 'in'
                    ? customerName
                    : supplierName;

                return (
                  <tr key={payment.id} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2.5 px-4">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-bold border ${
                          isTransfer
                            ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            : payment.type === 'in'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-rose-50 text-rose-700 border-rose-200'
                        }`}
                      >
                        {isTransfer
                          ? payment.type === 'in'
                            ? 'تحويل وارد'
                            : 'تحويل صادر'
                          : payment.type === 'in'
                            ? 'قبض وارد'
                            : 'صرف صادرات'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold border ${channelMeta.badgeClass}`}>
                        {channelMeta.label}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-bold text-slate-800 text-xs md:text-sm">
                      {displayArabic(partyDisplay)}
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-1.5 text-xs font-mono">
                        <span className="font-bold text-slate-700">{payment.invoiceNumber || '-'}</span>
                        {linkedSchedule?.label && <span className="text-slate-500 font-sans">({displayArabic(linkedSchedule.label)})</span>}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-xs md:text-sm text-slate-600 truncate max-w-[200px]">{displayArabic(payment.description)}</td>
                    <td className="py-2.5 px-4 text-xs text-slate-500 font-mono">{formatDateDisplay(payment.date)}</td>
                    <td className="py-2.5 px-4">
                      <span className={`font-bold text-xs md:text-sm ${payment.type === 'in' ? 'text-emerald-700' : 'text-rose-700'}`}>
                        {payment.type === 'in' ? '+' : '-'} {formatCurrency(payment.amount)}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-center">
                      <div className="flex items-center justify-center gap-1">
                        {payment.status !== 'voided' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handlePrintPayment(payment)}
                              className="p-1 rounded-md text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition-colors cursor-pointer"
                              title="طباعة إيصال السداد"
                            >
                              <Printer size={15} />
                            </button>
                            {hasPermission(user, 'payments:reverse') && (() => {
                              const reverseBlockedReason = getReverseIneligibilityReason(payment);
                              return (
                                <button
                                  type="button"
                                  onClick={() => !reverseBlockedReason && handleReversePayment(payment.id)}
                                  disabled={Boolean(reverseBlockedReason) || reversingPaymentId === payment.id}
                                  className={`p-1 rounded-md transition-colors ${
                                    reverseBlockedReason
                                      ? 'text-slate-300 cursor-not-allowed'
                                      : 'text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer'
                                  }`}
                                  title={reverseBlockedReason || 'عكس / إلغاء الإيصال وإعادة فتح القسط'}
                                >
                                  <RotateCcw size={15} className={reversingPaymentId === payment.id ? 'animate-spin' : ''} />
                                </button>
                              );
                            })()}
                          </>
                        ) : (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-400 line-through">
                            معكوس
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
        <div className="erp-status-bar shrink-0">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-bold text-slate-700">
              المعاملات المعروضة: <span className="text-blue-700 font-extrabold">{filteredPayments.length}</span>
              {isApiMode() && paymentTotalCount > 0 && (
                <span className="text-slate-500 text-xs mx-1">(الإجمالي: {paymentTotalCount})</span>
              )}
              <span className="text-slate-400 mx-1.5">|</span>
              حركة اليوم: <span className="text-slate-800 font-extrabold">{todayPayments.length}</span>
            </span>
            {isApiMode() && paymentTotalPages > 1 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={paymentPage <= 1}
                  onClick={() => setPaymentPage((p) => Math.max(1, p - 1))}
                  className="px-2 py-0.5 rounded border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  السابق
                </button>
                <span className="text-xs font-bold text-slate-600 tabular-nums">
                  صفحة {paymentPage} من {paymentTotalPages}
                </span>
                <button
                  type="button"
                  disabled={paymentPage >= paymentTotalPages}
                  onClick={() => setPaymentPage((p) => Math.min(paymentTotalPages, p + 1))}
                  className="px-2 py-0.5 rounded border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  التالي
                </button>
              </div>
            )}
          </div>
          <span className="font-bold text-slate-700">صافي الحركة اليومية: <span className="text-emerald-700 font-extrabold">{formatCurrency(todayNetMovement)}</span></span>
        </div>
      </div>

      {showModal && (
        <div className="fixed inset-0 z-50 bg-black/45 p-3 sm:p-5">
          <div className="flex min-h-full items-center justify-center">
            <div className={`flex w-full max-w-5xl flex-col overflow-hidden rounded-[30px] bg-white shadow-2xl ${paymentType === 'in' ? 'h-[88vh] max-h-[760px]' : 'max-h-[92vh]'}`}>
              <div className={`px-6 py-5 text-white flex flex-wrap items-center justify-between gap-3 ${paymentType === 'in' ? 'bg-emerald-600' : 'bg-rose-600'}`}>
                <div>
                  <h3 className="text-xl font-bold">{paymentType === 'in' ? 'تسجيل سداد عميل' : 'تسجيل دفعة مورد'}</h3>
                  <p className="mt-1 text-sm text-white/85">
                    {paymentType === 'in'
                      ? 'اختر العميل والفاتورة والقسط، ثم احفظ السداد مع ربطه بالشهر الصحيح.'
                      : 'سجل دفعة المورد بسرعة مع تفاصيل أساسية فقط.'}
                  </p>
                </div>
                {paymentType === 'in' && isAdmin(user) && Boolean(settings?.aiEnabled && settings?.aiHasKey) && (
                  <>
                    <input
                      ref={aiReceiptInputRef}
                      type="file"
                      accept="image/*"
                      onChange={(e) => void handleScanReceiptWithAi(e)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      disabled={isScanningReceipt}
                      onClick={() => aiReceiptInputRef.current?.click()}
                      className="px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 border border-white/30 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
                      title="قراءة إيصال إنستاباي أو فودافون كاش (للمراجعة قبل الحفظ)"
                    >
                      {isScanningReceipt ? 'جاري قراءة الإيصال...' : '📎 قراءة إيصال تحويل (رشيد)'}
                    </button>
                  </>
                )}
              </div>

              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                {paymentType === 'in' ? (
                  <form onSubmit={handleIncomingSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                    <div className="flex-1 min-h-0 overflow-y-auto space-y-6 p-6">
                    {/* ─── Payment Mode Toggle ─────────────────── */}
                    {hasPermission(user, 'payments:write') && (
                      <div className="rounded-2xl border border-slate-200 bg-slate-50 p-1 flex gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setPaymentMode('normal');
                            setSettlementDiscountValue(0);
                          }}
                          className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold transition-all ${
                            paymentMode === 'normal'
                              ? 'bg-white text-emerald-700 shadow-sm border border-emerald-200'
                              : 'text-slate-500 hover:text-slate-700'
                          }`}
                        >
                          سداد قسط عادي
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setPaymentMode('early_settlement');
                            setIncomingForm((curr) => ({ ...curr, installmentId: '', amount: 0, description: '' }));
                          }}
                          className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold transition-all ${
                            paymentMode === 'early_settlement'
                              ? 'bg-amber-500 text-white shadow-sm'
                              : 'text-slate-500 hover:text-slate-700'
                          }`}
                        >
                          تكييش وتصفية الفاتورة/العقد
                        </button>
                      </div>
                    )}
                    {paymentMode === 'early_settlement' && (
                      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3">
                        <div className="flex items-center gap-2">
                          <span className="text-amber-800 font-black text-sm flex items-center gap-1.5">
                            <Coins size={17} /> وضع التكييش والتسوية المبكرة
                          </span>
                        </div>
                        {selectedSale && selectedSale.remaining <= 0 && (
                          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-bold text-blue-800 flex items-center gap-2">
                            <span>ℹ️</span>
                            <span>هذه الفاتورة ({selectedSale.invoiceNumber}) مسددة بالكامل بالفعل ومتبقيها 0 جنيه. لا توجد أقساط متبقية لتكييشها.</span>
                          </div>
                        )}
                        <div className="grid gap-3 md:grid-cols-3">
                          <div>
                            <label className="block text-xs font-bold text-slate-700 mb-1">إجمالي المتبقي</label>
                            <div className="input-ui bg-white font-bold text-rose-700">
                              {totalRemainingUnpaid.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} جنيه
                            </div>
                          </div>
                          <div>
                            <label className="block text-xs font-bold text-slate-700 mb-1">نوع خصم التعجيل</label>
                            <select
                              value={settlementDiscountType}
                              onChange={(e) => {
                                setSettlementDiscountType(e.target.value as 'fixed' | 'percent');
                                setSettlementDiscountValue(0);
                              }}
                              className="input-ui"
                            >
                              <option value="fixed">مبلغ ثابت (جنيه)</option>
                              <option value="percent">نسبة مئوية (%)</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-bold text-slate-700 mb-1">
                              {settlementDiscountType === 'percent' ? 'نسبة الخصم (%)' : 'مبلغ الخصم'}
                            </label>
                            <input
                              type="number"
                              min="0"
                              max={settlementDiscountType === 'percent' ? 100 : totalRemainingUnpaid}
                              step="0.01"
                              value={settlementDiscountValue === 0 ? '' : settlementDiscountValue}
                              onChange={(e) => setSettlementDiscountValue(Number(e.target.value) || 0)}
                              className="input-ui"
                              placeholder="0"
                              onKeyDown={(e) => ['e', 'E', '+', '-'].includes(e.key) && e.preventDefault()}
                            />
                          </div>
                        </div>

                        {selectedSale && earlySettlementMetrics.totalMonths > 0 && (
                          <div className="rounded-xl border border-amber-200 bg-white/80 p-3 text-xs text-slate-700 space-y-2">
                            <div className="flex items-center justify-between font-bold text-amber-900 flex-wrap gap-2">
                              <span className="flex items-center gap-1">
                                <Calculator size={14} className="text-amber-700" />
                                <span>الحسبة المقترحة للتكييش (إسقاط أرباح الأقساط المستقبلية فقط):</span>
                              </span>
                              {earlySettlementMetrics.suggestedDiscount > 0 && settlementDiscountValue !== earlySettlementMetrics.suggestedDiscount && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSettlementDiscountType('fixed');
                                    setSettlementDiscountValue(earlySettlementMetrics.suggestedDiscount);
                                  }}
                                  className="text-[11px] font-extrabold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded px-2 py-0.5 transition-colors cursor-pointer"
                                  title="استعادة قيمة الخصم المقترحة تلقائياً"
                                >
                                  ↺ استعادة المقترح التلقائي ({formatCurrency(earlySettlementMetrics.suggestedDiscount)})
                                </button>
                              )}
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-slate-600 font-medium pt-0.5">
                              <div className="bg-slate-50 rounded-lg p-2 border border-slate-100">
                                <span className="text-[11px] text-slate-500 block">مدة العقد</span>
                                <strong className="text-slate-800 text-xs">{earlySettlementMetrics.totalMonths} شهر</strong>
                              </div>
                              <div className="bg-slate-50 rounded-lg p-2 border border-slate-100">
                                <span className="text-[11px] text-slate-500 block">الأقساط المسددة</span>
                                <strong className="text-emerald-700 text-xs">{earlySettlementMetrics.paidMonths} شهر</strong>
                              </div>
                              <div className="bg-slate-50 rounded-lg p-2 border border-slate-100">
                                <span className="text-[11px] text-slate-500 block">مستحق / متأخر</span>
                                <strong className={earlySettlementMetrics.overdueMonths > 0 ? 'text-rose-700 text-xs' : 'text-slate-500 text-xs'}>
                                  {earlySettlementMetrics.overdueMonths} شهر
                                </strong>
                              </div>
                              <div className="bg-slate-50 rounded-lg p-2 border border-slate-100">
                                <span className="text-[11px] text-slate-500 block">مستقبلي (للخصم)</span>
                                <strong className="text-amber-700 text-xs">{earlySettlementMetrics.futureMonths} شهر</strong>
                              </div>
                              <div className="bg-slate-50 rounded-lg p-2 border border-slate-100">
                                <span className="text-[11px] text-slate-500 block">ربح التقسيط / شهر</span>
                                <strong className="text-slate-800 text-xs">{formatCurrency(earlySettlementMetrics.profitPerMonth)}</strong>
                              </div>
                            </div>
                            {earlySettlementMetrics.suggestedDiscount > 0 ? (
                              <p className="text-[11px] text-amber-900 border-t border-amber-100 pt-1.5 leading-relaxed">
                                إجمالي أرباح التقسيط للعقد: <strong>{formatCurrency(earlySettlementMetrics.totalProfit)}</strong> — تم اقتراح إسقاط أرباح الـ <strong>{earlySettlementMetrics.futureMonths} شهر</strong> المستقبلية (بعد {formatDateDisplay(earlySettlementMetrics.settlementDate)}) بقيمة <strong>{formatCurrency(earlySettlementMetrics.suggestedDiscount)}</strong>
                                {earlySettlementMetrics.overdueMonths > 0 ? (
                                  <> مع استبعاد <strong>{earlySettlementMetrics.overdueMonths} شهر</strong> مستحق/متأخر من الخصم</>
                                ) : null}
                                ، ويمكنك تعديل الخصم بحرية في الحقل أعلاه.
                              </p>
                            ) : earlySettlementMetrics.totalProfit > 0 && earlySettlementMetrics.futureMonths === 0 && earlySettlementMetrics.overdueMonths > 0 ? (
                              <p className="text-[11px] text-rose-800 border-t border-amber-100 pt-1.5 leading-relaxed">
                                جميع الأقساط المتبقية (<strong>{earlySettlementMetrics.overdueMonths} شهر</strong>) قد حلّ تاريخ استحقاقها بالفعل حتى {formatDateDisplay(earlySettlementMetrics.settlementDate)}، لذا لا يوجد خصم تعجيل مقترح تلقائياً (ويمكنك إدخال خصم يدوياً إن أردت).
                              </p>
                            ) : (
                              <p className="text-[11px] text-slate-500 border-t border-amber-100 pt-1.5">
                                لم يتم العثور على فارق أرباح تقسيط مسجل بالفاتورة. يمكنك كتابة قيمة خصم التعجيل بحرية في الحقل أعلاه.
                              </p>
                            )}
                          </div>
                        )}

                        {settlementDiscountAmount > 0 && (
                          <div className="flex items-center justify-between rounded-xl bg-white border border-amber-200 px-4 py-2.5">
                            <span className="text-sm font-bold text-slate-700">صافي التسوية المطلوب</span>
                            <span className="text-lg font-black text-emerald-700">
                              {netSettlementRequired.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} جنيه
                            </span>
                          </div>
                        )}
                        {isApiMode() && !hasPermission(user, 'payments:early_settlement') && (
                          <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-4 space-y-3">
                            <div className="flex items-center gap-2 text-amber-900 font-bold text-sm">
                              <Lock size={16} />
                              <span>الموافقة الإدارية للتسوية المبكرة</span>
                            </div>
                            <div className="grid gap-3 md:grid-cols-2">
                              <div>
                                <label className="block text-xs font-bold text-slate-700 mb-1">المدير الموافق</label>
                                <select
                                  value={settlementAdminUsername}
                                  onChange={(e) => setSettlementAdminUsername(e.target.value)}
                                  className="input-ui bg-white"
                                >
                                  {settlementAdminList.map((adm) => (
                                    <option key={adm.id} value={adm.username}>
                                      {adm.name} ({adm.username})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="block text-xs font-bold text-slate-700 mb-1">كلمة مرور المدير</label>
                                <input
                                  type="password"
                                  value={settlementAdminPassword}
                                  onChange={(e) => setSettlementAdminPassword(e.target.value)}
                                  placeholder="أدخل كلمة المرور للتأكيد"
                                  className="input-ui bg-white"
                                />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="grid gap-6 xl:grid-cols-[1.2fr_0.8fr]">
                      <section className="space-y-5">
                        <div className="grid gap-4 md:grid-cols-2">
                          <Field label="العميل">
                            <div className="relative w-full">
                              <input
                                value={customerSearchTerm}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setCustomerSearchTerm(val);
                                  setShowCustomerSuggestions(true);
                                  if (val.trim() === '') {
                                    setIncomingForm((current) => ({
                                      ...current,
                                      customerId: '',
                                      saleId: '',
                                      installmentId: '',
                                      amount: 0,
                                      description: '',
                                    }));
                                  } else {
                                    const exact = customers.find(
                                      (c) => normalizeArabic(c.name) === normalizeArabic(val)
                                    );
                                    if (exact) {
                                      if (exact.id !== incomingForm.customerId) {
                                        setIncomingForm((current) => ({
                                          ...current,
                                          customerId: exact.id,
                                          saleId: '',
                                          installmentId: '',
                                        }));
                                      }
                                    } else if (incomingForm.customerId) {
                                      setIncomingForm((current) => ({
                                        ...current,
                                        customerId: '',
                                        saleId: '',
                                        installmentId: '',
                                      }));
                                    }
                                  }
                                }}
                                onFocus={() => setShowCustomerSuggestions(true)}
                                onBlur={() => setTimeout(() => setShowCustomerSuggestions(false), 180)}
                                className="input-ui w-full"
                                placeholder="اكتب اسم العميل للبحث..."
                              />
                              {showCustomerSuggestions && customerSuggestions.length > 0 && (
                                <div className="absolute right-0 left-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-50 max-h-60 overflow-y-auto divide-y divide-slate-100">
                                  {customerSuggestions.map((c) => (
                                    <button
                                      key={c.id}
                                      type="button"
                                      onMouseDown={(e) => {
                                        e.preventDefault();
                                        setIncomingForm((current) => ({
                                          ...current,
                                          customerId: c.id,
                                          saleId: '',
                                          installmentId: '',
                                          amount: 0,
                                          description: '',
                                        }));
                                        setCustomerSearchTerm(c.name);
                                        setShowCustomerSuggestions(false);
                                      }}
                                      className="w-full text-right px-4 py-2.5 text-sm text-slate-700 hover:bg-sky-50 hover:text-sky-700 font-medium transition-colors"
                                    >
                                      <span>{c.name}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          </Field>

                          <Field label={openCustomerSales.length > 1 ? `الفاتورة (${openCustomerSales.length} فواتير مفتوحة)` : 'الفاتورة'}>
                            <select
                              value={incomingForm.saleId}
                              disabled={!incomingForm.customerId}
                              onChange={(event) =>
                                setIncomingForm((current) => ({
                                  ...current,
                                  saleId: event.target.value,
                                  installmentId: '',
                                  amount: 0,
                                  description: '',
                                }))
                              }
                              className={`input-ui disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed ${
                                openCustomerSales.length > 1 && !incomingForm.saleId
                                  ? 'border-amber-400 bg-amber-50/60 text-amber-900 ring-2 ring-amber-200/70 font-bold'
                                  : ''
                              }`}
                            >
                              {(!incomingForm.customerId || customerSales.length === 0 || (openCustomerSales.length > 1 && !incomingForm.saleId)) && (
                                <option value="">
                                  {!incomingForm.customerId
                                    ? 'اختر العميل أولاً...'
                                    : customerSales.length === 0
                                      ? 'لا توجد فواتير لهذا العميل'
                                      : `اختر الفاتورة (لدى العميل ${openCustomerSales.length} فواتير مفتوحة)...`}
                                </option>
                              )}
                              {customerSales.map((sale) => (
                                <option key={sale.id} value={sale.id}>
                                  {sale.invoiceNumber} {sale.remaining <= 0 ? '(مسددة بالكامل - للمراجعة أو التعديل)' : `- المتبقي ${formatCurrency(sale.remaining)}`}
                                </option>
                              ))}
                            </select>
                            {openCustomerSales.length > 1 && !incomingForm.saleId && (
                              <p className="mt-1 text-[11px] font-bold text-amber-700">
                                تنبيه: العميل لديه {openCustomerSales.length} فواتير مفتوحة، اختر الفاتورة المطلوبة أولاً.
                              </p>
                            )}
                          </Field>

                          {paymentMode === 'normal' && (
                          <Field label="الشهر / القسط">
                            <select
                              value={incomingForm.installmentId}
                              onChange={(event) => {
                                const installment = selectedSchedules.find((schedule) => schedule.id === event.target.value);
                                const remainingAmount = installment
                                  ? Number(Math.max(installment.amount - installment.paidAmount, 0).toFixed(2))
                                  : 0;

                                setIncomingForm((current) => ({
                                  ...current,
                                  installmentId: event.target.value,
                                  amount: remainingAmount,
                                  description:
                                    installment && selectedSale
                                      ? `سداد ${installment.label} من الفاتورة ${selectedSale.invoiceNumber}`
                                      : '',
                                }));
                              }}
                              className="input-ui"
                            >
                              <option value="">اختر الشهر</option>
                              {pendingSchedules.map((schedule) => (
                                <option key={schedule.id} value={schedule.id}>
                                  {schedule.label} - {formatDateDisplay(schedule.dueDate)} - المتبقي{' '}
                                  {formatCurrency(Math.max(schedule.amount - schedule.paidAmount, 0))}
                                </option>
                              ))}
                              {selectedSale && pendingSchedules.length === 0 && selectedSchedules.length > 0 && (
                                <option value="" disabled>
                                  جميع الأقساط مسددة بالكامل (يمكن التراجع وتعديل أي قسط من الجدول أدناه)
                                </option>
                              )}
                            </select>
                          </Field>
                          )}

                          <Field label="تاريخ السداد">
                            <DatePicker
                              value={incomingForm.date}
                              onChange={(date) => setIncomingForm((current) => ({ ...current, date }))}
                              className="w-full border-slate-200 px-4 py-2"
                            />
                          </Field>

                          <Field label="المبلغ المدفوع">
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={incomingForm.amount === 0 ? '' : incomingForm.amount}
                              onChange={(event) => {
                                const rawVal = Number(event.target.value) || 0;
                                if (paymentMode === 'early_settlement' && selectedSale) {
                                  const clamped = Math.min(Math.max(0, rawVal), totalRemainingUnpaid);
                                  const impliedDiscount = Number(Math.max(0, totalRemainingUnpaid - clamped).toFixed(2));
                                  setSettlementDiscountType('fixed');
                                  setSettlementDiscountValue(impliedDiscount);
                                  setIncomingForm((current) => ({ ...current, amount: clamped }));
                                } else {
                                  setIncomingForm((current) => ({ ...current, amount: rawVal }));
                                }
                              }}
                              className="input-ui"
                              onKeyDown={(e) => ['e', 'E', '+', '-'].includes(e.key) && e.preventDefault()}
                            />
                            {paymentMode === 'early_settlement' && selectedSale && (
                              <p className="mt-1 text-[11px] text-amber-800">
                                تعديل المبلغ المدفوع يضبط «مبلغ الخصم» تلقائياً ليبقى (المدفوع + الخصم = المتبقي).
                              </p>
                            )}
                            {selectedInstallment &&
                              selectedSale &&
                              incomingForm.amount > selectedInstallmentRemaining + 0.01 &&
                              incomingForm.amount <= Math.max(Number(selectedSale.remaining || 0), selectedInstallmentRemaining) + 0.01 && (
                                <p className="mt-1.5 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 leading-snug">
                                  سيتم تغطية باقي {selectedInstallment.label} ({formatCurrency(selectedInstallmentRemaining)}) وترحيل الفائض ({formatCurrency(incomingForm.amount - selectedInstallmentRemaining)}) تلقائياً على الأقساط التالية.
                                </p>
                              )}
                          </Field>

                          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                            <div className="flex items-center gap-2 text-slate-700">
                              <CalendarDays size={16} />
                              <span className="text-sm font-bold">مؤشر سريع</span>
                            </div>
                            <div className="mt-3 space-y-2 text-sm">
                              <QuickInfo label="الأقساط المفتوحة" value={String(pendingSchedules.length)} />
                              <QuickInfo
                                label="إجمالي المتبقي"
                                value={selectedSale ? formatCurrency(selectedSale.remaining) : '-'}
                              />
                            </div>
                          </div>
                        </div>

                        <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5">
                          <PaymentChannelSelector
                            compact
                            label="طريقة التحصيل / الخزنة المستلمة"
                            value={incomingForm.channel}
                            onChange={(channel) => setIncomingForm((current) => ({ ...current, channel }))}
                          />
                        </div>

                        <Field label="الوصف">
                          <input
                            type="text"
                            value={incomingForm.description}
                            onChange={(event) => setIncomingForm((current) => ({ ...current, description: event.target.value }))}
                            className="input-ui"
                            placeholder="سيُنشأ وصف مناسب تلقائيًا ويمكن تعديله"
                          />
                        </Field>
                      </section>

                      <aside className="space-y-4">
                        <div className="rounded-[24px] border border-slate-200 bg-slate-50 p-4">
                          <div className="flex items-center gap-2 text-slate-800">
                            <CreditCard size={16} />
                            <h4 className="font-bold">ملخص السداد</h4>
                          </div>
                          <div className="mt-4 space-y-2">
                            <QuickInfo label="العميل" value={selectedCustomer?.name || '-'} />
                            <QuickInfo label="الفاتورة" value={selectedSale?.invoiceNumber || '-'} />
                            {paymentMode === 'early_settlement' ? (
                              <>
                                <QuickInfo
                                  label="إجمالي العقد"
                                  value={selectedSale ? formatCurrency(selectedSale.total) : '-'}
                                />
                                <QuickInfo
                                  label="المتبقي قبل التكييش"
                                  value={selectedSale ? `${totalRemainingUnpaid.toLocaleString('en-US', { maximumFractionDigits: 2 })} جنيه` : '-'}
                                />
                                <QuickInfo
                                  label="خصم التكييش"
                                  value={selectedSale ? `${settlementDiscountAmount.toLocaleString('en-US', { maximumFractionDigits: 2 })} جنيه` : '-'}
                                />
                                <QuickInfo
                                  label="صافي التسوية المطلوب"
                                  value={selectedSale ? `${netSettlementRequired.toLocaleString('en-US', { maximumFractionDigits: 2 })} جنيه` : '-'}
                                />
                              </>
                            ) : (
                              <>
                                <QuickInfo label="القسط" value={selectedInstallment?.label || '-'} />
                                <QuickInfo label="تاريخ الاستحقاق" value={formatDateDisplay(selectedInstallment?.dueDate)} />
                                <QuickInfo
                                  label="المدفوع سابقًا"
                                  value={selectedInstallment ? formatCurrency(selectedInstallment.paidAmount) : '-'}
                                />
                                <QuickInfo
                                  label="المتبقي لهذا الشهر"
                                  value={selectedInstallment ? formatCurrency(selectedInstallmentRemaining) : '-'}
                                />
                              </>
                            )}
                          </div>
                        </div>

                        <div className="rounded-[24px] border border-slate-200 bg-white p-4">
                          <div className="mb-3">
                            <h4 className="font-bold text-slate-800">حالة الأقساط</h4>
                            <p className="text-xs text-slate-500">عرض مختصر لتوفير المساحة داخل نافذة السداد.</p>
                          </div>

                          {selectedSchedules.length > 0 ? (
                            <div className="max-h-[320px] overflow-y-auto rounded-2xl border border-slate-100">
                              <table className="w-full text-sm">
                                <thead className="sticky top-0 bg-slate-50 text-slate-600">
                                  <tr>
                                    <th className="px-3 py-3 text-right font-bold">القسط</th>
                                    <th className="px-3 py-3 text-right font-bold">الاستحقاق</th>
                                    <th className="px-3 py-3 text-right font-bold">المتبقي</th>
                                    <th className="px-3 py-3 text-right font-bold">الحالة</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {selectedSchedules.map((schedule) => (
                                    <tr
                                      key={schedule.id}
                                      className={incomingForm.installmentId === schedule.id ? 'bg-emerald-50/70' : 'bg-white'}
                                    >
                                      <td className="px-3 py-2.5 font-semibold text-slate-800 whitespace-nowrap">
                                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                                          <span>{schedule.label}</span>
                                          {(schedule.deferred || schedule.notes?.includes('مرحّل') || schedule.notes?.includes('مدمج')) && (
                                            <span className="inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                                              مرحّل
                                            </span>
                                          )}
                                        </div>
                                        {schedule.notes && (
                                          <p className="text-[10px] text-slate-500 font-normal mt-0.5 whitespace-normal">{schedule.notes}</p>
                                        )}
                                      </td>
                                      <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">{formatDateDisplay(schedule.dueDate)}</td>
                                      <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap font-semibold">
                                        {formatCurrency(Math.max(schedule.amount - schedule.paidAmount, 0))}
                                      </td>
                                      <td className="px-3 py-2.5 whitespace-nowrap">
                                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                                          <StatusBadge
                                            status={
                                              (schedule.status as string) === 'settled_early'
                                                ? 'paid'
                                                : schedule.paidAmount > 0 && schedule.amount - schedule.paidAmount > 1
                                                  ? 'partial'
                                                  : schedule.status
                                            }
                                          />
                                          {(isAdmin(user) || hasPermission(user, 'payments:reverse')) && selectedSale?.status !== 'settled_early' && (schedule.paidAmount > 0 || schedule.status === 'paid') && (isApiMode() || getPaymentForSchedule(schedule.id)) && (
                                            <button
                                              type="button"
                                              onClick={() => openEditInstallmentModal(schedule)}
                                              disabled={reversingScheduleId === schedule.id}
                                              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-300 transition-colors cursor-pointer whitespace-nowrap"
                                              title={isAdmin(user) ? 'تعديل تاريخ/بيان السداد أو إلغاء السداد' : 'إلغاء السداد وإعادة فتح القسط'}
                                            >
                                              <Pencil size={11} />
                                              <span>{isAdmin(user) ? 'تعديل / تراجع' : 'تراجع / إلغاء'}</span>
                                            </button>
                                          )}
                                        </div>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            <p className="text-sm text-slate-500">اختر فاتورة لعرض جدول الأشهر الخاصة بها.</p>
                          )}
                        </div>
                      </aside>
                    </div>
                    </div>

                    <div className="shrink-0 flex flex-col-reverse gap-3 border-t border-slate-100 bg-white px-6 py-4 sm:flex-row">
                      <button
                        type="button"
                        onClick={closeModal}
                        className="rounded-2xl border border-slate-300 px-4 py-3 text-slate-700 hover:bg-slate-50 sm:w-48 font-bold transition-colors"
                      >
                        إلغاء
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingIncoming || (paymentMode === 'early_settlement' && (!selectedSale || totalRemainingUnpaid <= 0.01))}
                        onClick={() => setIncomingSubmitMode('save')}
                        className={`rounded-2xl px-4 py-3 font-bold text-white transition-all shadow-xs active:scale-95 sm:w-56 disabled:opacity-60 disabled:cursor-not-allowed ${
                          paymentMode === 'early_settlement'
                            ? 'bg-amber-600 hover:bg-amber-700'
                            : 'bg-emerald-600 hover:bg-emerald-700'
                        }`}
                      >
                        {isSubmittingIncoming
                          ? 'جاري الحفظ...'
                          : paymentMode === 'early_settlement'
                            ? 'حفظ التكييش والتسوية'
                            : 'حفظ السداد'}
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingIncoming || (paymentMode === 'early_settlement' && (!selectedSale || totalRemainingUnpaid <= 0.01))}
                        onClick={() => setIncomingSubmitMode('save_print')}
                        className={`inline-flex items-center justify-center gap-2 rounded-2xl px-4 py-3 font-bold text-white transition-all shadow-xs active:scale-95 sm:w-56 disabled:opacity-60 disabled:cursor-not-allowed ${
                          paymentMode === 'early_settlement'
                            ? 'bg-[#1e40af] hover:bg-[#1d4ed8]'
                            : 'bg-[#1e40af] hover:bg-[#1d4ed8]'
                        }`}
                      >
                        <Printer size={17} />
                        <span>
                          {isSubmittingIncoming
                            ? 'جاري الحفظ...'
                            : paymentMode === 'early_settlement'
                              ? 'حفظ وطباعة المخالصة'
                              : 'حفظ وطباعة'}
                        </span>
                      </button>
                    </div>
                  </form>
                ) : (
                  <form onSubmit={handleOutgoingSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                    <div className="flex-1 min-h-0 overflow-y-auto space-y-6 p-6">
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="المورد">
                        <select
                          value={outgoingForm.supplierId}
                          onChange={(event) => setOutgoingForm((current) => ({ ...current, supplierId: event.target.value }))}
                          className="input-ui"
                        >
                          <option value="">اختر المورد</option>
                          {suppliers.map((supplier) => {
                            const bal = Number(supplier.balance || 0);
                            const balTag =
                              bal > 0
                                ? `مستحق له: ${formatCurrency(bal)}`
                                : bal < 0
                                  ? `رصيد لنا: ${formatCurrency(Math.abs(bal))}`
                                  : 'مصفى';
                            return (
                              <option key={supplier.id} value={supplier.id}>
                                {supplier.name} ({balTag})
                              </option>
                            );
                          })}
                        </select>
                      </Field>
                      <Field label="تاريخ الدفع">
                        <DatePicker
                          value={outgoingForm.date}
                          onChange={(date) => setOutgoingForm((current) => ({ ...current, date }))}
                          className="w-full border-slate-200 px-4 py-2"
                        />
                      </Field>
                      <Field label="المبلغ">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={outgoingForm.amount === 0 ? '' : outgoingForm.amount}
                          onChange={(event) => setOutgoingForm((current) => ({ ...current, amount: Number(event.target.value) || 0 }))}
                          className="input-ui"
                          onKeyDown={(e) => ['e', 'E', '+', '-'].includes(e.key) && e.preventDefault()}
                        />
                      </Field>
                      <Field label="الوصف">
                        <input
                          type="text"
                          value={outgoingForm.description}
                          onChange={(event) => setOutgoingForm((current) => ({ ...current, description: event.target.value }))}
                          className="input-ui"
                          placeholder="مثال: دفعة توريد أو سداد فاتورة شراء"
                        />
                      </Field>
                    </div>

                    <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5">
                      <PaymentChannelSelector
                        compact
                        label="الخزنة المصروف منها"
                        value={outgoingForm.channel}
                        onChange={(channel) => setOutgoingForm((current) => ({ ...current, channel }))}
                      />
                    </div>

                    {(() => {
                      const selectedSup = suppliers.find((s) => s.id === outgoingForm.supplierId);
                      if (!selectedSup) return null;
                      const currentBal = Number(selectedSup.balance || 0);
                      const dues = Math.max(0, currentBal);
                      const isOverpaying = outgoingForm.amount > dues && outgoingForm.amount > 0;
                      const excess = Number((outgoingForm.amount - dues).toFixed(2));
                      return (
                        <div className="space-y-2.5">
                          <div className={`rounded-xl border px-3.5 py-2.5 text-xs font-bold flex items-center justify-between ${
                            currentBal > 0
                              ? 'bg-slate-50 border-slate-200 text-slate-700'
                              : currentBal < 0
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-slate-50 border-slate-200 text-slate-600'
                          }`}>
                            <span>
                              {currentBal > 0
                                ? 'المستحق الحالي للمورد:'
                                : currentBal < 0
                                  ? 'رصيد دائن حالي لنا عند المورد (دفعة مقدمة):'
                                  : 'رصيد المورد الحالي:'}
                            </span>
                            <span className="font-mono font-black">
                              {currentBal < 0 ? formatCurrency(Math.abs(currentBal)) : formatCurrency(currentBal)}
                            </span>
                          </div>
                          {isOverpaying && (
                            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 flex items-start gap-2.5">
                              <AlertCircle size={18} className="text-amber-600 shrink-0 mt-0.5" />
                              <div className="leading-relaxed">
                                <strong className="font-black block">
                                  تنبيه: أنت تدفع للمورد مبلغاً أكبر من مستحقاته الحالية!
                                </strong>
                                <span>
                                  المبلغ المدفوع (<strong>{formatCurrency(outgoingForm.amount)}</strong>) يزيد عن المستحق الحالي (
                                  <strong>{formatCurrency(dues)}</strong>) بمقدار{' '}
                                  <strong className="text-emerald-700 font-black">{formatCurrency(excess)}</strong>.
                                  سيتم إضافة الزيادة تلقائياً إلى حساب المورد كـ <strong>رصيد دائن لنا (دفعة مقدمة)</strong> وتُخصم من أي فواتير شراء قادمة.
                                </span>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                    </div>

                    <div className="shrink-0 flex flex-col-reverse gap-3 border-t border-slate-100 bg-white px-6 py-4 sm:flex-row">
                      <button
                        type="button"
                        onClick={closeModal}
                        className="rounded-2xl border border-slate-300 px-4 py-3 text-slate-700 hover:bg-slate-50 sm:w-48"
                      >
                        إلغاء
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingOutgoing}
                        onClick={() => setOutgoingSubmitMode('save')}
                        className="rounded-2xl bg-rose-600 px-4 py-3 font-bold text-white hover:bg-rose-700 sm:w-56 transition-all shadow-xs active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {isSubmittingOutgoing ? 'جاري الحفظ...' : 'حفظ الدفعة'}
                      </button>
                      <button
                        type="submit"
                        disabled={isSubmittingOutgoing}
                        onClick={() => setOutgoingSubmitMode('save_print')}
                        className="inline-flex items-center justify-center gap-2 rounded-2xl bg-[#1e40af] hover:bg-[#1d4ed8] px-4 py-3 font-bold text-white transition-all shadow-xs active:scale-95 sm:w-56 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Printer size={17} />
                        <span>{isSubmittingOutgoing ? 'جاري الحفظ...' : 'حفظ وطباعة'}</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {showClosingModal && (
        <div className="fixed inset-0 z-50 bg-black/45 p-3 sm:p-5">
          <div className="flex min-h-full items-center justify-center">
            <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-[30px] bg-white shadow-2xl">
              <div className="bg-slate-800 px-6 py-5 text-white">
                <h3 className="text-xl font-bold flex items-center gap-2">
                  <Lock size={20} />
                  إغلاق الخزينة اليومية
                </h3>
                <p className="mt-1 text-sm text-white/85">
                  قم بتسوية وإغلاق المعاملات المالية ليوم محدد. لن يُسمح بأي تعديلات بعد الإغلاق.
                </p>
              </div>

              <div className="overflow-y-auto p-6 space-y-6">
                <form onSubmit={handleClosePeriod} className="space-y-6">
                  <div className="grid gap-6 md:grid-cols-2">
                    <Field label="تاريخ الإغلاق">
                      <DatePicker
                        value={closingDate}
                        onChange={(date) => setClosingDate(date)}
                        className="w-full border-slate-200 px-4 py-2"
                      />
                    </Field>
                    
                    <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-4 text-sm text-amber-800 flex items-start gap-2">
                      <Lock size={18} className="mt-0.5 shrink-0 text-amber-600" />
                      <div>
                        <p className="font-bold">تنبيه هام</p>
                        <p className="mt-1">
                          إغلاق اليومية يمنع إضافة، تعديل، سداد، أو عكس أي حركات مالية في التاريخ المحدد نهائيًا.
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${isAdmin(user) ? 'md:grid-cols-4' : 'md:grid-cols-3'}`}>
                    <div className="rounded-2xl border border-emerald-100 bg-emerald-50/40 p-4">
                      <p className="text-xs text-slate-500 font-bold">إجمالي الوارد (مقبوضات اليوم)</p>
                      <p className="mt-1 text-lg font-extrabold text-emerald-600">{formatCurrency(closingTotalIn)}</p>
                    </div>
                    <div className="rounded-2xl border border-rose-100 bg-rose-50/40 p-4">
                      <p className="text-xs text-slate-500 font-bold">إجمالي الصادر (مدفوعات اليوم)</p>
                      <p className="mt-1 text-lg font-extrabold text-rose-600">{formatCurrency(closingTotalOut)}</p>
                    </div>
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <p className="text-xs text-slate-500 font-bold">صافي حركة اليوم</p>
                      <p className="mt-1 text-lg font-extrabold text-slate-800">{formatCurrency(closingNet)}</p>
                    </div>
                    {isAdmin(user) && (
                      <div className="rounded-2xl border border-sky-200 bg-sky-50/50 p-4">
                        <p className="text-xs text-sky-800 font-bold">إجمالي النقدية المتوقعة بالخزينة</p>
                        <p className="mt-1 text-lg font-black text-sky-700">{formatCurrency(expectedTreasuryClosingBalance)}</p>
                      </div>
                    )}
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 space-y-2.5">
                    <p className="text-xs font-black text-slate-700">توزيعة فلوس اليوم حسب الخزنة</p>
                    <div
                      className={`grid gap-2.5 ${
                        displayClosingChannels.length <= 2
                          ? 'grid-cols-1 sm:grid-cols-2'
                          : displayClosingChannels.length === 3
                            ? 'grid-cols-1 sm:grid-cols-3'
                            : 'grid-cols-2 md:grid-cols-4'
                      }`}
                    >
                      {displayClosingChannels.map((ch) => {
                        const chStat = closingChannelBreakdown[ch.id] || { todayIn: 0, todayOut: 0, todayNet: 0 };
                        return (
                          <div key={ch.id} className="rounded-xl border border-slate-200 bg-white p-3">
                            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-bold border ${ch.badgeClass}`}>
                              {ch.label}
                            </span>
                            <p
                              className={`mt-1.5 text-sm font-black tabular-nums ${
                                chStat.todayNet > 0
                                  ? 'text-emerald-700'
                                  : chStat.todayNet < 0
                                    ? 'text-rose-700'
                                    : 'text-slate-800'
                              }`}
                            >
                              {chStat.todayNet > 0 ? `+${formatCurrency(chStat.todayNet)}` : formatCurrency(chStat.todayNet)}
                            </p>
                            <div className="mt-1 flex items-center justify-between text-[10px] font-bold tabular-nums text-slate-500">
                              <span className="text-emerald-700">+{formatCurrency(chStat.todayIn)}</span>
                              <span className="text-rose-600">-{formatCurrency(chStat.todayOut)}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <Field label="ملاحظات وتفاصيل الإغلاق">
                    <textarea
                      value={closingNotes}
                      onChange={(e) => setClosingNotes(e.target.value)}
                      className="input-ui min-h-[80px] w-full"
                      placeholder="اكتب أي ملاحظات حول تسوية اليومية أو فروق العجز والزيادة إن وجدت..."
                    />
                  </Field>

                  <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-4 sm:flex-row">
                    <button
                      type="button"
                      onClick={() => setShowClosingModal(false)}
                      className="rounded-2xl border border-slate-300 px-4 py-3 text-slate-700 hover:bg-slate-50 sm:w-48"
                    >
                      إلغاء
                    </button>
                    <button
                      type="submit"
                      disabled={isClosingPeriod}
                      className="rounded-2xl bg-slate-800 px-4 py-3 font-bold text-white hover:bg-slate-900 sm:w-56 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {isClosingPeriod ? 'جاري الإغلاق...' : 'تأكيد إغلاق اليومية'}
                    </button>
                  </div>
                </form>

                <div className="border-t border-slate-100 pt-6">
                  <div className="mb-4">
                    <h4 className="font-bold text-slate-800 flex items-center gap-1.5 mb-3">
                      <CheckCircle2 size={16} className="text-slate-600" />
                      السجلات المغلقة مؤخرًا
                    </h4>
                    <div className="flex flex-col sm:flex-row items-end gap-3">
                      {/* Date filter */}
                      <div className="flex-1 min-w-0 w-full">
                        <label className="block text-xs font-bold text-slate-600 mb-1">التاريخ</label>
                        <DatePicker
                          value={closedPeriodDateFilter}
                          onChange={(date) => setClosedPeriodDateFilter(date)}
                          placeholder="يوم/شهر/سنة"
                          className="w-full border-slate-200 px-3 py-1.5"
                        />
                      </div>
                      {/* Reset filter */}
                      {closedPeriodDateFilter && (
                        <div className="flex items-end">
                          <button
                            type="button"
                            onClick={() => setClosedPeriodDateFilter('')}
                            className="h-10 px-4 text-xs font-bold text-slate-500 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors whitespace-nowrap"
                          >
                            عرض كل السجلات
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  {closedPeriods.length === 0 ? (
                    <p className="text-sm text-slate-500">لا توجد فترات مغلقة مسبقًا.</p>
                  ) : filteredClosedPeriods.length === 0 ? (
                    <p className="text-sm text-slate-500">لا توجد سجلات مغلقة مطابقة للبحث.</p>
                  ) : (
                    <div className="max-h-[200px] overflow-y-auto rounded-2xl border border-slate-100">
                      <table className="w-full text-sm">
                        <thead className="sticky top-0 bg-slate-50 text-slate-700 text-xs">
                          <tr>
                            <th className="px-3 py-2.5 text-right font-bold">التاريخ</th>
                            <th className="px-3 py-2.5 text-center font-bold text-emerald-700">إجمالي الوارد</th>
                            <th className="px-3 py-2.5 text-center font-bold text-rose-700">إجمالي المنصرف</th>
                            <th className="px-3 py-2.5 text-center font-bold text-slate-800">صافي اليومية</th>
                            {isAdmin(user) && <th className="px-3 py-2.5 text-center font-bold text-sky-800">رصيد الإغلاق</th>}
                            <th className="px-3 py-2.5 text-right font-bold">بواسطة</th>
                            <th className="px-3 py-2.5 text-right font-bold">الملاحظات</th>
                            {hasPermission(user, 'closing:write') && <th className="px-3 py-2.5 text-center font-bold">إجراء</th>}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-slate-700 text-xs">
                          {filteredClosedPeriods.slice(0, 30).map((period) => {
                            // Compute dynamic fallback if period record did not save stored totals
                            const pDate = toYYYYMMDD(period.periodDate);
                            const dayPayments = payments.filter(p => toYYYYMMDD(p.date) === pDate && p.status !== 'voided');
                            const computedIn = period.totalIn ?? dayPayments.filter(p => p.type === 'in').reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
                            const computedOut = period.totalOut ?? dayPayments.filter(p => p.type === 'out').reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
                            const computedNet = period.netMovement ?? (computedIn - computedOut);
                            const computedBalance = period.closingBalance != null ? period.closingBalance : calculateAccumulatedCashUpToDate(pDate);
                            const reopenKey = `${period.periodType}:${period.periodDate}`;

                            return (
                              <tr key={period.id} className="hover:bg-slate-50/50 transition-colors">
                                <td className="px-3 py-2.5 font-bold text-slate-900 whitespace-nowrap">{formatDateDisplay(period.periodDate)}</td>
                                <td className="px-3 py-2.5 text-center font-bold text-emerald-600 font-mono">{formatCurrency(computedIn)}</td>
                                <td className="px-3 py-2.5 text-center font-bold text-rose-600 font-mono">{formatCurrency(computedOut)}</td>
                                <td className="px-3 py-2.5 text-center font-black font-mono text-slate-800">{formatCurrency(computedNet)}</td>
                                {isAdmin(user) && (
                                  <td className="px-3 py-2.5 text-center font-extrabold font-mono text-sky-700">
                                    {computedBalance !== undefined ? formatCurrency(computedBalance) : '-'}
                                  </td>
                                )}
                                <td className="px-3 py-2.5 text-slate-600 font-medium whitespace-nowrap">{period.closedBy || 'مدير النظام'}</td>
                                <td className="px-3 py-2.5 text-xs text-slate-500 max-w-[180px] truncate">{period.notes || '-'}</td>
                                {hasPermission(user, 'closing:write') && (
                                  <td className="px-3 py-2.5 text-center whitespace-nowrap">
                                    <button
                                      type="button"
                                      onClick={() => handleReopenPeriod(period)}
                                      disabled={reopeningPeriodKey === reopenKey}
                                      className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50 cursor-pointer"
                                    >
                                      {reopeningPeriodKey === reopenKey ? 'جاري الفتح...' : 'إعادة فتح'}
                                    </button>
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Direct Edit / Cancel Installment Payment Modal */}
      {editingInstallmentModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between px-5 py-4 bg-gradient-to-l from-slate-900 via-[#1e40af] to-[#1d4ed8] text-white">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center">
                  <Pencil size={18} className="text-blue-200" />
                </div>
                <div>
                  <h3 className="text-sm font-black">{isAdmin(user) ? 'تعديل أو إلغاء سداد' : 'إلغاء سداد'} {editingInstallmentModal.schedule.label}</h3>
                  <p className="text-[11px] text-blue-200 font-mono">
                    إيصال: {editingInstallmentModal.payment.receiptNumber || editingInstallmentModal.payment.id.slice(-8)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingInstallmentModal(null)}
                disabled={editingInstallmentModal.saving}
                className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveInstallmentEdit} className="p-5 space-y-4">
              {editingInstallmentModal.error && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
                  {editingInstallmentModal.error}
                </div>
              )}

              {editingInstallmentModal.allPayments.length > 1 && (
                <div className="space-y-1.5">
                  <span className="block text-[11px] font-bold text-slate-600">
                    اختر الإيصال المراد تعديله أو إلغاؤه ({editingInstallmentModal.allPayments.length} إيصالات على هذا القسط):
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {editingInstallmentModal.allPayments.map((pmt) => {
                      const isActive = pmt.id === editingInstallmentModal.payment.id;
                      return (
                        <button
                          key={pmt.id}
                          type="button"
                          onClick={() =>
                            setEditingInstallmentModal((prev) =>
                              prev && {
                                ...prev,
                                payment: pmt,
                                amount: Number(pmt.amount),
                                date: toYYYYMMDD(pmt.date) || today(),
                                description: pmt.description || '',
                                confirmCancel: false,
                                error: '',
                              }
                            )
                          }
                          className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors cursor-pointer ${
                            isActive
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          {formatCurrency(pmt.amount)} • {formatDateDisplay(pmt.date)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs">
                <div>
                  <span className="text-slate-500 block">قيمة القسط الأصلي</span>
                  <span className="font-black text-slate-900">{formatCurrency(editingInstallmentModal.schedule.amount)}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">المسدد الحالي</span>
                  <span className="font-black text-emerald-700">{formatCurrency(editingInstallmentModal.payment.amount)}</span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">المبلغ المدفوع (مقفل حفاظاً على الخزينة)</label>
                  <input
                    type="number"
                    readOnly
                    disabled
                    value={editingInstallmentModal.amount || ''}
                    className="w-full h-10 rounded-xl border border-slate-200 bg-slate-100 px-3 text-sm font-bold text-slate-500 cursor-not-allowed"
                  />
                  <p className="mt-1 text-[10px] text-slate-500">لتغيير المبلغ، قم بإلغاء السداد وتسجيل إيصال جديد.</p>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">تاريخ السداد</label>
                  {isAdmin(user) ? (
                    <DatePicker
                      value={editingInstallmentModal.date}
                      onChange={(val) =>
                        setEditingInstallmentModal((prev) => prev && { ...prev, date: val, error: '' })
                      }
                      className="w-full"
                    />
                  ) : (
                    <input
                      type="text"
                      readOnly
                      disabled
                      value={formatDateDisplay(editingInstallmentModal.date)}
                      className="w-full h-10 rounded-xl border border-slate-200 bg-slate-100 px-3 text-sm font-bold text-slate-500 cursor-not-allowed"
                    />
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">البيان / الملاحظة</label>
                <input
                  type="text"
                  readOnly={!isAdmin(user)}
                  disabled={!isAdmin(user)}
                  value={editingInstallmentModal.description}
                  onChange={(e) =>
                    setEditingInstallmentModal((prev) =>
                      prev && { ...prev, description: e.target.value }
                    )
                  }
                  className={
                    isAdmin(user)
                      ? 'w-full h-10 rounded-xl border border-slate-300 px-3 text-sm text-slate-800 focus:border-blue-600 focus:outline-none'
                      : 'w-full h-10 rounded-xl border border-slate-200 bg-slate-100 px-3 text-sm text-slate-500 cursor-not-allowed'
                  }
                />
                {!isAdmin(user) && (
                  <p className="mt-1 text-[10px] text-slate-500">
                    تعديل تاريخ أو بيان الإيصال متاح لمدير النظام فقط؛ يمكنك إلغاء السداد وإعادة فتح القسط أدناه.
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2 pt-2 border-t border-slate-100">
                {isAdmin(user) && (
                  <button
                    type="submit"
                    disabled={editingInstallmentModal.saving}
                    className="w-full h-10 rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <Save size={15} />
                    <span>{editingInstallmentModal.saving ? 'جاري الحفظ...' : 'حفظ تعديل التاريخ والبيان (للمدير)'}</span>
                  </button>
                )}

                {hasPermission(user, 'payments:reverse') && (!editingInstallmentModal.confirmCancel ? (
                  <button
                    type="button"
                    disabled={editingInstallmentModal.saving}
                    onClick={() =>
                      setEditingInstallmentModal((prev) => prev && { ...prev, confirmCancel: true })
                    }
                    className="w-full h-9 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Trash2 size={14} />
                    <span>إلغاء السداد بالكامل وإعادة فتح القسط</span>
                  </button>
                ) : (
                  <div className="rounded-xl border border-rose-300 bg-rose-50 p-3 space-y-2">
                    <p className="text-xs font-bold text-rose-800 text-center">
                      تأكيد إلغاء الإيصال وإعادة القسط إلى قائمة الأقساط المفتوحة؟
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={editingInstallmentModal.saving}
                        onClick={handleCancelInstallmentFromModal}
                        className="flex-1 h-8 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
                      >
                        نعم، إلغاء السداد
                      </button>
                      <button
                        type="button"
                        disabled={editingInstallmentModal.saving}
                        onClick={() =>
                          setEditingInstallmentModal((prev) => prev && { ...prev, confirmCancel: false })
                        }
                        className="flex-1 h-8 rounded-lg bg-white border border-slate-300 text-slate-700 text-xs font-bold cursor-pointer"
                      >
                        تراجع
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function StatCard({
  icon,
  label,
  value,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone: 'emerald' | 'rose' | 'sky' | 'indigo';
}) {
  const toneClass = {
    emerald: 'border-emerald-100 bg-emerald-50/70',
    rose: 'border-rose-100 bg-rose-50/70',
    sky: 'border-sky-100 bg-sky-50/70',
    indigo: 'border-indigo-100 bg-indigo-50/70',
  }[tone];

  return (
    <div className={`rounded-xl border p-3.5 ${toneClass} shadow-xs h-20 flex items-center`}>
      <div className="flex items-center gap-3 w-full">
        <div className="rounded-lg bg-white p-2.5 shadow-none shrink-0 border border-slate-100">{icon}</div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold text-slate-500 truncate">{label}</p>
          <p className="mt-0.5 text-lg font-black text-slate-900 tabular-nums"><CurrencyText value={value} /></p>
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-2 block text-sm font-bold text-slate-700">{label}</span>
      {children}
    </label>
  );
}

function QuickInfo({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-white px-3 py-2">
      <span className="text-slate-500">{label}</span>
      <span className="text-left font-semibold text-slate-800">{value}</span>
    </div>
  );
}

function StatusBadge({ status }: { status: InstallmentSchedule['status'] | string }) {
  const toneMap: Record<string, string> = {
    paid: 'bg-emerald-100 text-emerald-700',
    settled_early: 'bg-amber-100 text-amber-800',
    partial: 'bg-amber-100 text-amber-700',
    unpaid: 'bg-rose-100 text-rose-700',
    pending: 'bg-rose-100 text-rose-700',
  };

  const labelMap: Record<string, string> = {
    paid: 'مدفوع',
    settled_early: 'تكييش مبكر',
    partial: 'جزئي',
    unpaid: 'غير مدفوع',
    pending: 'غير مدفوع',
  };

  const toneClass = toneMap[status] || 'bg-slate-100 text-slate-700';
  const label = labelMap[status] || status;

  return <span className={`inline-flex rounded-full px-3 py-1 text-xs font-bold ${toneClass}`}>{label}</span>;
}










