import React, { useEffect, useMemo, useState } from 'react';
import { Calendar, CalendarCheck, CalendarRange, CheckCircle2, Clock3, Search, UserRound, Wallet, LayoutList, FileText, Printer, User, Phone, MapPin, Briefcase, Shield, AlertTriangle, Gavel, ChevronDown, ChevronUp, ChevronRight, ChevronLeft, RefreshCw, Eye, X, Package, Maximize2, Minimize2, MessageSquare, Trash2, Save, Pin } from 'lucide-react';
import { Customer, Guarantor, InstallmentSchedule, Sale, Setting, SalesRep } from '../types';
import { getCustomers, getSales, getSalesReps, toggleCustomerSued } from '../lib/storage';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { hasPermission } from '../lib/permissions';
import { DatePicker } from '../components/DatePicker';
import { formatDateDisplay } from '../lib/dateUtils';
import { formatWholeCurrency } from '../lib/utils';
import { api, isApiMode } from '../lib/apiClient';
import LoadingState from '../components/LoadingState';
import CurrencyText from '../components/CurrencyText';
import { useRealtimeSync } from '../lib/realtimeSync';

interface CollectionInvoiceView {
  saleId: string;
  customerId: string;
  invoiceNumber: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  saleDate: string;
  total: number;
  downPayment?: number;
  discount?: number;
  status?: string;
  paid: number;
  remaining: number;
  paymentMethod: string;
  salesRepId?: string;
  salesRepName?: string;
  schedules: InstallmentSchedule[];
  guarantors: (Guarantor | null)[];
  isSued?: boolean;
  lastPaymentDate?: string;
  totalInvoiceRemaining?: number;
}

interface DueCustomerRow {
  saleId: string;
  customerId?: string;
  invoiceNumber: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  customerNumber: string;
  installmentId?: string;
  installmentLabel: string;
  totalInstallments?: number;
  dueDate: string;
  installmentAmount: number;
  paidAmount?: number;
  remainingAmount: number;
  status: InstallmentSchedule['status'];
  paidAt?: string;
  notes?: string;
  invoiceNote?: string;
  guarantors: (Guarantor | null)[];
  salesRepId?: string;
  salesRepName?: string;
  isSued?: boolean;
  lastPaymentDate?: string;
  totalInvoiceRemaining?: number;
}

const pad = (value: number) => String(value).padStart(2, '0');

const formatLocalDate = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const toISODateOnly = (dateStr: string | Date | null | undefined): string => {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const getCurrentMonthRange = () => {
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);

  return {
    from: formatLocalDate(firstDay),
    to: formatLocalDate(lastDay),
  };
};

const getDefaultDueRange = () => {
  return getCurrentMonthRange();
};

const normalizeArabic = (str: string): string => {
  if (!str) return '';
  return str
    .replace(/[أإآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىي]/g, 'ي')
    .trim()
    .toLowerCase();
};

export default function CollectionStatement() {
  const { settings, user } = useAuth();
  const { confirmDialog, showToast } = useDialog();
  const currentMonthRange = useMemo(() => getCurrentMonthRange(), []);
  const defaultDueRange = useMemo(() => getDefaultDueRange(), []);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [invoiceSales, setInvoiceSales] = useState<Sale[]>([]);
  const [isInvoiceLoading, setIsInvoiceLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<'due' | 'invoices' | 'legal'>('due');

  const [invoiceSearchTerm, setInvoiceSearchTerm] = useState('');
  const [dueSearchTerm, setDueSearchTerm] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('all');
  const [showOnlyDue, setShowOnlyDue] = useState(false);
  const [hideSuedCustomers, setHideSuedCustomers] = useState(false);
  const [includeOverdue, setIncludeOverdue] = useState(false);

  const [dueFromDate, setDueFromDate] = useState(defaultDueRange.from);
  const [dueToDate, setDueToDate] = useState(defaultDueRange.to);
  const [showMonthPicker, setShowMonthPicker] = useState(false);
  const [monthPickerYear, setMonthPickerYear] = useState(() => Number((defaultDueRange.from || '').slice(0, 4)) || new Date().getFullYear());
  const monthPickerRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showMonthPicker) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (monthPickerRef.current && !monthPickerRef.current.contains(e.target as Node)) {
        setShowMonthPicker(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowMonthPicker(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showMonthPicker]);

  const handleSelectMonth = (year: number, monthIndex: number) => {
    const mm = String(monthIndex + 1).padStart(2, '0');
    const lastDay = String(new Date(year, monthIndex + 1, 0).getDate()).padStart(2, '0');
    setDueFromDate(`${year}-${mm}-01`);
    setDueToDate(`${year}-${mm}-${lastDay}`);
    setDueCurrentPage(1);
    setExpandedCustomerSaleId(null);
    setShowMonthPicker(false);
  };

  const handleResetCurrentMonth = () => {
    setDueFromDate(currentMonthRange.from);
    setDueToDate(currentMonthRange.to);
    setMonthPickerYear(Number((currentMonthRange.from || '').slice(0, 4)) || new Date().getFullYear());
    setDueCurrentPage(1);
    setExpandedCustomerSaleId(null);
    setShowMonthPicker(false);
  };
  const [selectedSalesRepId, setSelectedSalesRepId] = useState('all');
  const [salesReps, setSalesReps] = useState<SalesRep[]>([]);
  const [printingInvoice, setPrintingInvoice] = useState<CollectionInvoiceView | null>(null);
  const [printingLegalReport, setPrintingLegalReport] = useState(false);
  // Status & Date Basis filters: 'unpaid' | 'paid' | 'all'
  const [dueStatusFilter, setDueStatusFilter] = useState<'unpaid' | 'paid' | 'all'>('unpaid');
  const [dueDateBasis, setDueDateBasis] = useState<'actual_payment' | 'due_date'>('actual_payment');
  const [paidSortBy, setPaidSortBy] = useState<'payment_date' | 'due_date'>('payment_date');
  // Modal & pagination states for "due" tab
  const [selectedCustomerModal, setSelectedCustomerModal] = useState<DueCustomerRow[] | null>(null);
  const [expandedCustomerSaleId, setExpandedCustomerSaleId] = useState<string | null>(null);
  const [userPageSizePreference, setUserPageSizePreference] = useState<'auto' | number>('auto');
  const [dueCurrentPage, setDueCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(8);
  const tableContainerRef = React.useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [filtersCollapsed, setFiltersCollapsed] = useState(false);
  const [noteModalRow, setNoteModalRow] = useState<DueCustomerRow | null>(null);
  const [noteScope, setNoteScope] = useState<'installment' | 'invoice'>('installment');
  const [noteDraft, setNoteDraft] = useState('');
  const [isSavingNote, setIsSavingNote] = useState(false);

  const handleOpenNoteModal = (e: React.MouseEvent, row: DueCustomerRow, preferredScope?: 'installment' | 'invoice') => {
    e.stopPropagation();
    const initialScope = preferredScope || (row.invoiceNote && !row.notes ? 'invoice' : 'installment');
    setNoteModalRow(row);
    setNoteScope(initialScope);
    setNoteDraft(initialScope === 'invoice' ? (row.invoiceNote || '') : (row.notes || ''));
  };

  const handleSaveInstallmentNote = async (nextNoteText: string) => {
    if (!noteModalRow) return;
    const trimmed = nextNoteText.trim();

    if (noteScope === 'invoice') {
      setIsSavingNote(true);
      try {
        const res = await api.updateSaleCollectionNote(noteModalRow.saleId, trimmed);
        setApiDues((prev) =>
          prev.map((item) =>
            item.saleId === noteModalRow.saleId
              ? { ...item, invoiceNote: res.invoiceNote || undefined }
              : item
          )
        );
        showToast(trimmed ? 'تم تثبيت الملاحظة على الفاتورة حتى الانتهاء' : 'تم مسح الملاحظة المثبتة', 'success');
        setNoteModalRow(null);
      } catch (err: any) {
        showToast(err?.message || 'حدث خطأ أثناء حفظ الملاحظة على الفاتورة', 'error');
      } finally {
        setIsSavingNote(false);
      }
      return;
    }

    if (!noteModalRow.installmentId || noteModalRow.installmentId.endsWith('-single')) {
      showToast('هذا السجل لا يملك جدول أقساط منفصل؛ يمكنك اختيار "تثبيت على الفاتورة".', 'error');
      return;
    }
    setIsSavingNote(true);
    try {
      const res = await api.updateInstallmentNote(noteModalRow.installmentId, trimmed);
      setApiDues((prev) =>
        prev.map((item) =>
          item.installmentId === noteModalRow.installmentId
            ? { ...item, notes: res.notes || undefined }
            : item
        )
      );
      showToast(trimmed ? 'تم حفظ الملاحظة على القسط بنجاح' : 'تم مسح الملاحظة', 'success');
      setNoteModalRow(null);
    } catch (err: any) {
      showToast(err?.message || 'حدث خطأ أثناء حفظ الملاحظة', 'error');
    } finally {
      setIsSavingNote(false);
    }
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen]);

  // Dedicated API state for dues
  const [apiDues, setApiDues] = useState<DueCustomerRow[]>([]);
  const [isDueLoading, setIsDueLoading] = useState(false);
  const [dueError, setDueError] = useState<string | null>(null);
  const [duesRefreshTick, setDuesRefreshTick] = useState(0);
  const [debouncedDueSearchTerm, setDebouncedDueSearchTerm] = useState(dueSearchTerm);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedDueSearchTerm(dueSearchTerm), 250);
    return () => window.clearTimeout(t);
  }, [dueSearchTerm]);

  useEffect(() => {
    if (!isApiMode()) return;
    let isCancelled = false;

    const fetchDues = async (silent = false) => {
      if (!silent) {
        setIsDueLoading(true);
        setDueError(null);
      }
      try {
        const data = await api.listCollectionDue({
          from: dueFromDate,
          to: dueToDate,
          search: debouncedDueSearchTerm,
          salesRepId: selectedSalesRepId,
          hideSued: hideSuedCustomers,
          includeOverdue: dueStatusFilter === 'all' ? false : includeOverdue,
          strictDate: dueStatusFilter === 'all' ? true : !includeOverdue,
          statusFilter: dueStatusFilter,
          dateBasis: dueStatusFilter === 'paid' ? dueDateBasis : 'due_date',
        });
        if (!isCancelled) {
          setApiDues(data);
        }
      } catch (err: any) {
        if (!isCancelled) {
          console.error('Failed to load due collection data:', err);
          if (!silent) {
            setDueError(err.message || 'تعذر تحميل بيانات المستحقات');
          }
        }
      } finally {
        if (!isCancelled && !silent) {
          setIsDueLoading(false);
        }
      }
    };

    void fetchDues(false);

    const handleSilentRefresh = () => {
      if (document.visibilityState === 'visible' && activeTab === 'due') {
        void fetchDues(true);
      }
    };

    window.addEventListener('focus', handleSilentRefresh);
    document.addEventListener('visibilitychange', handleSilentRefresh);
    const pollInterval = window.setInterval(handleSilentRefresh, 20000);

    return () => {
      isCancelled = true;
      window.removeEventListener('focus', handleSilentRefresh);
      document.removeEventListener('visibilitychange', handleSilentRefresh);
      window.clearInterval(pollInterval);
    };
  }, [dueFromDate, dueToDate, debouncedDueSearchTerm, selectedSalesRepId, hideSuedCustomers, includeOverdue, dueStatusFilter, dueDateBasis, activeTab, duesRefreshTick]);

  // Dynamic screen-fitting page size
  useEffect(() => {
    const calculateExactPageSize = () => {
      if (userPageSizePreference !== 'auto') {
        setPageSize(userPageSizePreference);
        return;
      }

      let availableHeight = 0;
      const stableRowHeight = 66;
      if (tableContainerRef.current) {
        const containerHeight = tableContainerRef.current.clientHeight;
        const theadEl = tableContainerRef.current.querySelector('thead');
        const headerHeight = theadEl ? theadEl.getBoundingClientRect().height : 42;
        if (containerHeight > 80) {
          availableHeight = containerHeight - headerHeight - 4;
        }
      }

      if (!availableHeight || availableHeight < 100) {
        // Fallback calculation from window.innerHeight
        availableHeight = Math.max(150, window.innerHeight - 380);
      }

      const computedRows = Math.max(3, Math.floor(availableHeight / stableRowHeight));
      setPageSize((prev) => (prev === computedRows ? prev : computedRows));
    };

    calculateExactPageSize();
    const rafId = requestAnimationFrame(calculateExactPageSize);

    const handleResize = () => calculateExactPageSize();
    window.addEventListener('resize', handleResize);

    let observer: ResizeObserver | null = null;
    if (tableContainerRef.current && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        calculateExactPageSize();
      });
      observer.observe(tableContainerRef.current);
    }

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [userPageSizePreference, activeTab, isFullscreen, filtersCollapsed, apiDues.length]);

  // Reset pagination when filters change (do NOT reset on auto pageSize recalculation)
  useEffect(() => {
    setDueCurrentPage(1);
}, [dueSearchTerm, dueFromDate, dueToDate, selectedSalesRepId, hideSuedCustomers, includeOverdue, dueStatusFilter, dueDateBasis]);
const [showSuggestions, setShowSuggestions] = useState(false);

const suggestions = useMemo(() => {
  const term = normalizeArabic(invoiceSearchTerm);
  if (term.length < 1) return [];
  return customers.filter(
    (c) =>
      normalizeArabic(c.name).includes(term) ||
      (c.phone && c.phone.includes(term)) ||
      (c.nationalId && c.nationalId.includes(term)) ||
      (c.guarantors || []).some((g) => g && (
        normalizeArabic(g.name || '').includes(term) ||
        (g.phone && g.phone.includes(term))
      ))
  );
}, [customers, invoiceSearchTerm]);

const hasLoadedFullCollectionRef = React.useRef(false);

const loadSalesRepsOnly = async () => {
  if (isApiMode()) {
    try {
      const apiSalesReps = await api.listSalesReps();
      setSalesReps(apiSalesReps);
    } catch {
      // ignore
    }
    return;
  }
  setSalesReps(getSalesReps());
};

const loadCollectionData = async () => {
  if (isApiMode()) {
    const [apiCustomers, apiSales, apiSalesReps] = await Promise.all([
      api.listCustomers(),
      api.listSalesForCollection(),
      api.listSalesReps(),
    ]);
    hasLoadedFullCollectionRef.current = true;
    setCustomers(apiCustomers);
    setSales(apiSales.filter((sale) => sale.status !== 'cancelled').slice().reverse());
    setSalesReps(apiSalesReps);
    return;
  }

  hasLoadedFullCollectionRef.current = true;
  setCustomers(getCustomers());
  setSales(getSales().filter((sale) => sale.status !== 'cancelled').slice().reverse());
  setSalesReps(getSalesReps());
};

useRealtimeSync(['sales', 'payments', 'customers'], () => {
  setDuesRefreshTick((t) => t + 1);
  if (activeTab !== 'due' || hasLoadedFullCollectionRef.current) {
    void loadCollectionData();
  }
});

useEffect(() => {
  if (activeTab === 'due') {
    void loadSalesRepsOnly();
  } else {
    void loadCollectionData();
  }
}, [activeTab]);

useEffect(() => {
  // Reload when user comes back to this tab/page (only load heavy sales list if not on lightweight 'due' tab)
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible' && activeTab !== 'due') {
      void loadCollectionData();
    }
  };

  // Reload when localStorage changes (e.g. payment saved in another tab/component)
  const handleStorageChange = (e: StorageEvent) => {
    if (e.key === null || e.key?.includes('sales') || e.key?.includes('payments')) {
      setDuesRefreshTick((t) => t + 1);
      if (activeTab !== 'due') {
        void loadCollectionData();
      }
    }
  };

  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('storage', handleStorageChange);

  return () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('storage', handleStorageChange);
  };
}, [activeTab]);

const handleToggleLegalCustomer = async (customerId: string, nextIsSued: boolean) => {
  const customer = customers.find(c => c.id === customerId);
  if (!customer) return;
  const isConfirmed = await confirmDialog({
    title: nextIsSued ? 'تحويل للشئون القانونية' : 'إلغاء الإحالة القضائية',
    message: nextIsSued
      ? `هل أنت متأكد من تحويل العميل "${customer.name}" للشئون القانونية (النزاعات)؟`
      : `هل أنت متأكد من إلغاء تحويل العميل "${customer.name}" من الشئون القانونية؟`,
    confirmText: nextIsSued ? 'تحويل للقضاء' : 'إلغاء النزاع',
    type: nextIsSued ? 'warning' : 'info',
  });
  if (!isConfirmed) return;

  // Optimistic update: reflect change in UI immediately
  const now = new Date().toISOString();
  setCustomers(prev => prev.map(c =>
    c.id === customerId
      ? { ...c, isSued: nextIsSued, suedDate: nextIsSued ? (c.suedDate || now) : undefined, updatedAt: now }
      : c
  ));

  try {
    if (isApiMode()) {
      // Call the dedicated PATCH endpoint directly for speed and reliability
      await api.toggleCustomerSued(customerId, nextIsSued, nextIsSued ? now : undefined);
      // Re-fetch to sync with server truth
      const apiCustomers = await api.listCustomers();
      setCustomers(apiCustomers);
      setDuesRefreshTick((t) => t + 1);
    } else {
      await toggleCustomerSued(customerId, nextIsSued, nextIsSued ? now : undefined);
      // Re-read from storage after write
      setCustomers([...getCustomers()]);
    }
  } catch (err: any) {
    // Rollback optimistic update on failure
    setCustomers(prev => prev.map(c =>
      c.id === customerId
        ? { ...c, isSued: customer.isSued, suedDate: customer.suedDate, updatedAt: customer.updatedAt }
        : c
    ));
    showToast(err.message || 'حدث خطأ أثناء تحديث حالة الشئون القانونية.', 'error');
  }
};

const invoiceLookupTerm = invoiceSearchTerm.trim();
const hasInvoiceLookup = selectedCustomerId !== 'all' || invoiceLookupTerm.length >= 3;

useEffect(() => {
  if (!isApiMode() || activeTab !== 'invoices') return;

  if (!hasInvoiceLookup) {
    setInvoiceSales([]);
    return;
  }

  let cancelled = false;
  const loadInvoiceSales = async () => {
    setIsInvoiceLoading(true);
    try {
      const apiSales = await api.listSalesForCollection({
        customerId: selectedCustomerId !== 'all' ? selectedCustomerId : undefined,
        search: selectedCustomerId === 'all' ? invoiceLookupTerm : undefined,
      });
      if (!cancelled) {
        setInvoiceSales(apiSales.filter((sale) => sale.status !== 'cancelled').slice().reverse());
      }
    } finally {
      if (!cancelled) setIsInvoiceLoading(false);
    }
  };

  void loadInvoiceSales();
  return () => {
    cancelled = true;
  };
}, [activeTab, hasInvoiceLookup, invoiceLookupTerm, selectedCustomerId]);
const customerMap = useMemo(() => {
  return new Map(customers.map((customer) => [customer.id, customer]));
}, [customers]);

const salesRepMap = useMemo(() => {
  return new Map(salesReps.map((rep) => [rep.id, rep.name]));
}, [salesReps]);

const rows = useMemo<CollectionInvoiceView[]>(
  () =>
    sales.map((sale) => {
      const customer = customerMap.get(sale.customerId);
      const salesRepId = sale.financing?.salesRepId;
      const salesRepName = sale.financing?.salesRepName || (salesRepId ? salesRepMap.get(salesRepId) : undefined);

      const schedules = sale.financing?.schedules?.length
        ? sale.financing.schedules
        : [
          {
            id: `${sale.id}-single`,
            monthIndex: 1,
            label: 'دفعة واحدة',
            dueDate: toISODateOnly(sale.date),
            amount: sale.total,
            paidAmount: sale.paid,
            paidAt: sale.paid > 0 ? sale.date : undefined,
            status: (sale.remaining <= 0 ? 'paid' : sale.paid > 0 ? 'partial' : 'unpaid') as InstallmentSchedule['status'],
          },
        ];

      const customerAddress = customer?.address || '-';

      const isInstallment = sale.financing?.paymentMethod === 'installment' ||
        Boolean(sale.financing?.installmentMonths && sale.financing.installmentMonths > 1) ||
        Boolean(sale.financing?.schedules && sale.financing.schedules.length > 1);
      const schedulesSum = schedules.reduce((sum, s) => sum + Number(s.amount || 0), 0);
      const explicitDownPayment = Number(sale.financing?.upfrontAmount || 0);
      const downPayment = explicitDownPayment > 0
        ? explicitDownPayment
        : (isInstallment && sale.total - schedulesSum > 1 ? Math.round(sale.total - schedulesSum) : 0);

      return {
        saleId: sale.id,
        customerId: sale.customerId,
        invoiceNumber: sale.invoiceNumber,
        customerName: sale.customerName,
        customerPhone: customer?.phone || '-',
        customerAddress,
        saleDate: sale.date,
        total: sale.total,
        downPayment,
        discount: Number(sale.discount || 0),
        status: sale.status,
        paid: sale.paid,
        remaining: sale.remaining,
        paymentMethod: isInstallment ? 'installment' : (sale.financing?.paymentMethod || 'cash'),
        salesRepId,
        salesRepName,
        schedules,
        guarantors: (sale.guarantors && sale.guarantors.some(Boolean)) ? sale.guarantors : (customer?.guarantors || []),
        lastPaymentDate: schedules
          .filter((s) => s.paidAt)
          .reduce((latest, s) => (!latest || s.paidAt! > latest ? s.paidAt : latest), undefined as string | undefined),
        isSued: customer?.isSued || false,
      };
    }),
  [customerMap, sales, salesRepMap],
);

const invoiceRows = useMemo<CollectionInvoiceView[]>(() => {
  if (!hasInvoiceLookup) return [];
  if (!isApiMode()) return rows;

  return invoiceSales.map((sale) => {
    const customer = customerMap.get(sale.customerId);
    const salesRepId = sale.financing?.salesRepId;
    const salesRepName = sale.financing?.salesRepName || (salesRepId ? salesRepMap.get(salesRepId) : undefined);
    const schedules = sale.financing?.schedules?.length
      ? sale.financing.schedules
      : [
        {
          id: `${sale.id}-single`,
          monthIndex: 1,
          label: 'دفعة واحدة',
          dueDate: toISODateOnly(sale.date),
          amount: sale.total,
          paidAmount: sale.paid,
          paidAt: sale.paid > 0 ? sale.date : undefined,
          status: (sale.remaining <= 0 ? 'paid' : sale.paid > 0 ? 'partial' : 'unpaid') as InstallmentSchedule['status'],
        },
      ];

    const isInstallment = sale.financing?.paymentMethod === 'installment' ||
      Boolean(sale.financing?.installmentMonths && sale.financing.installmentMonths > 1) ||
      Boolean(sale.financing?.schedules && sale.financing.schedules.length > 1);
    const schedulesSum = schedules.reduce((sum, s) => sum + Number(s.amount || 0), 0);
    const explicitDownPayment = Number(sale.financing?.upfrontAmount || 0);
    const downPayment = explicitDownPayment > 0
      ? explicitDownPayment
      : (isInstallment && sale.total - schedulesSum > 1 ? Math.round(sale.total - schedulesSum) : 0);

    return {
      saleId: sale.id,
      customerId: sale.customerId,
      invoiceNumber: sale.invoiceNumber,
      customerName: sale.customerName,
      customerPhone: customer?.phone || '-',
      customerAddress: customer?.address || '-',
      saleDate: sale.date,
      total: sale.total,
      downPayment,
      discount: Number(sale.discount || 0),
      status: sale.status,
      paid: sale.paid,
      remaining: sale.remaining,
      paymentMethod: isInstallment ? 'installment' : (sale.financing?.paymentMethod || 'cash'),
      salesRepId,
      salesRepName,
      schedules,
      guarantors: (sale.guarantors && sale.guarantors.some(Boolean)) ? sale.guarantors : (customer?.guarantors || []),
      lastPaymentDate: schedules
        .filter((s) => s.paidAt)
        .reduce((latest, s) => (!latest || s.paidAt! > latest ? s.paidAt : latest), undefined as string | undefined),
      isSued: customer?.isSued || false,
    };
  });
}, [customerMap, hasInvoiceLookup, invoiceSales, rows, salesRepMap]);
const filteredRows = useMemo(() => {
  const matched = invoiceRows.filter((row) => {
    if (selectedCustomerId !== 'all' && row.customerId !== selectedCustomerId) return false;
    if (hideSuedCustomers && row.isSued) return false;

    // Filter by sales rep removed from here as per user request to keep it only for Due tab

    if (showOnlyDue && row.remaining <= 0) return false;

    const search = invoiceSearchTerm.trim().toLowerCase();
    if (!search) return true;

    const customer = customerMap.get(row.customerId);
    return (
      row.customerName.toLowerCase().includes(search) ||
      row.invoiceNumber.toLowerCase().includes(search) ||
      row.customerPhone.includes(search) ||
      row.customerAddress.toLowerCase().includes(search) ||
      (customer?.nationalId || '').includes(search) ||
      (row.guarantors || []).some((g) => g && (
        (g.name || '').toLowerCase().includes(search) ||
        (g.phone || '').includes(search)
      ))
    );
  });

  // Prioritize active/open invoices first, then closed/settled invoices (newest first within each group)
  const isRowOpen = (r: CollectionInvoiceView) =>
    r.remaining > 1 && r.status !== 'settled_early' && r.status !== 'completed' && r.status !== 'cancelled';

  return [...matched].sort((a, b) => {
    const aOpen = isRowOpen(a) ? 0 : 1;
    const bOpen = isRowOpen(b) ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    const dateCmp = String(b.saleDate || '').localeCompare(String(a.saleDate || ''));
    if (dateCmp !== 0) return dateCmp;
    return String(b.invoiceNumber || '').localeCompare(String(a.invoiceNumber || ''), undefined, { numeric: true });
  });
}, [invoiceRows, invoiceSearchTerm, selectedCustomerId, showOnlyDue, hideSuedCustomers, customerMap]);

const dueRows = useMemo<DueCustomerRow[]>(() => {
  if (isApiMode()) {
    return apiDues;
  }

  if (!dueFromDate || !dueToDate || dueFromDate > dueToDate) return [];

  const result: DueCustomerRow[] = [];

  rows.forEach((row) => {
    if (hideSuedCustomers && row.isSued) return;
    if (dueStatusFilter === 'unpaid' && row.remaining <= 0.01) return;

    row.schedules.forEach((schedule) => {
      const isPaid = schedule.status === 'paid' || (schedule.paidAmount >= schedule.amount);
      const hasCollected = isPaid || Number(schedule.paidAmount || 0) > 0.01;
      if (dueStatusFilter === 'unpaid' && isPaid) return;
      if (dueStatusFilter === 'paid' && !hasCollected) return;

      const remaining = Math.max(schedule.amount - schedule.paidAmount, 0);
      if (dueStatusFilter === 'unpaid' && remaining <= 0.01) return;

      const normalizedDueDate = toISODateOnly(schedule.dueDate);
      const normalizedPaidDate = schedule.paidAt ? toISODateOnly(schedule.paidAt) : null;

      if (dueStatusFilter === 'unpaid') {
        if (includeOverdue) {
          if (normalizedDueDate && dueToDate && normalizedDueDate > dueToDate) return;
        } else {
          if (!normalizedDueDate || (dueFromDate && normalizedDueDate < dueFromDate) || (dueToDate && normalizedDueDate > dueToDate)) return;
        }
      } else if (dueStatusFilter === 'paid') {
        const dateToCheck = dueDateBasis === 'actual_payment' ? (normalizedPaidDate || normalizedDueDate) : normalizedDueDate;
        if (!dateToCheck || (dueFromDate && dateToCheck < dueFromDate) || (dueToDate && dateToCheck > dueToDate)) return;
      } else {
        // 'all' tab: strictly filter by due date within the selected period
        if (!normalizedDueDate || (dueFromDate && normalizedDueDate < dueFromDate) || (dueToDate && normalizedDueDate > dueToDate)) return;
      }

      result.push({
        saleId: row.saleId,
        invoiceNumber: row.invoiceNumber,
        customerName: row.customerName,
        customerPhone: row.customerPhone,
        customerAddress: row.customerAddress,
        customerNumber: customerMap.get(row.customerId)?.customerNumber || '',
        installmentLabel: schedule.label,
        totalInstallments: row.schedules.length,
        dueDate: toISODateOnly(schedule.dueDate),
        installmentAmount: schedule.amount,
        paidAmount: schedule.paidAmount,
        remainingAmount: remaining,
        status: schedule.status,
        paidAt: schedule.paidAt,
        lastPaymentDate: row.lastPaymentDate,
        guarantors: customerMap.get(row.customerId)?.guarantors || [],
        salesRepId: row.salesRepId,
        salesRepName: row.salesRepName,
        isSued: customerMap.get(row.customerId)?.isSued || false,
        totalInvoiceRemaining: row.remaining,
      });
    });
  });

  let finalResult = result.sort((a, b) => (a.dueDate > b.dueDate ? 1 : -1));
  const search = dueSearchTerm.trim().toLowerCase();
  if (search) {
    finalResult = finalResult.filter((row) =>
      row.customerName.toLowerCase().includes(search) ||
      row.invoiceNumber.toLowerCase().includes(search) ||
      row.customerPhone.includes(search) ||
      row.customerAddress.toLowerCase().includes(search) ||
      row.installmentLabel.toLowerCase().includes(search),
    );
  }

  if (selectedSalesRepId !== 'all') {
    finalResult = finalResult.filter(r => r.salesRepId === selectedSalesRepId);
  }

  return finalResult;
}, [apiDues, dueFromDate, dueToDate, dueSearchTerm, rows, selectedSalesRepId, customerMap, hideSuedCustomers, includeOverdue, dueStatusFilter, dueDateBasis]);

const groupedDueRows = useMemo(() => {
  const groupsMap = new Map<string, DueCustomerRow[]>();
  dueRows.forEach((row) => {
    const key = row.saleId; // Group by Invoice
    if (!groupsMap.has(key)) groupsMap.set(key, []);
    groupsMap.get(key)!.push(row);
  });
  const groups = Array.from(groupsMap.values());

  if (dueStatusFilter === 'paid') {
    const getPayDate = (r: DueCustomerRow) => toISODateOnly(r.paidAt || r.lastPaymentDate || '') || '';
    const getDueDate = (r: DueCustomerRow) => toISODateOnly(r.dueDate || '') || '';

    groups.forEach((g) => {
      if (paidSortBy === 'payment_date') {
        g.sort((a, b) => getPayDate(b).localeCompare(getPayDate(a)) || getDueDate(a).localeCompare(getDueDate(b)));
      } else {
        g.sort((a, b) => getDueDate(a).localeCompare(getDueDate(b)) || getPayDate(b).localeCompare(getPayDate(a)));
      }
    });

    groups.sort((ga, gb) => {
      if (paidSortBy === 'payment_date') {
        const cmp = getPayDate(gb[0]).localeCompare(getPayDate(ga[0]));
        if (cmp !== 0) return cmp;
        return (ga[0].customerName || '').localeCompare(gb[0].customerName || '', 'ar');
      }
      const cmp = getDueDate(ga[0]).localeCompare(getDueDate(gb[0]));
      if (cmp !== 0) return cmp;
      return (ga[0].customerName || '').localeCompare(gb[0].customerName || '', 'ar');
    });
  }

  return groups;
}, [dueRows, dueStatusFilter, paidSortBy]);

const totalDuePages = Math.ceil(groupedDueRows.length / pageSize);

const paginatedGroupedDueRows = useMemo(() => {
  const startIndex = (dueCurrentPage - 1) * pageSize;
  return groupedDueRows.slice(startIndex, startIndex + pageSize);
}, [groupedDueRows, dueCurrentPage, pageSize]);

// Generate pagination list with ellipses (...)
const getPaginatedPages = () => {
  const pages: (number | string)[] = [];
  const range = 1; // Show current page +/- 1

  for (let i = 1; i <= totalDuePages; i++) {
    if (
      i === 1 ||
      i === totalDuePages ||
      (i >= dueCurrentPage - range && i <= dueCurrentPage + range)
    ) {
      pages.push(i);
    } else if (pages[pages.length - 1] !== '...') {
      pages.push('...');
    }
  }
  return pages;
};

const suedCustomersList = useMemo(() => {
  return customers.filter(c => c.isSued).map(c => {
    const customerInvoices = rows.filter(r => r.customerId === c.id);
    const totalDebt = customerInvoices.reduce((sum, r) => sum + r.remaining, 0);
    return {
      ...c,
      totalDebt,
      invoicesCount: customerInvoices.length
    };
  }).sort((a, b) => b.totalDebt - a.totalDebt);
}, [customers, rows]);

const totalDue = filteredRows.reduce((sum, row) => sum + row.remaining, 0);
const dueInvoices = filteredRows.filter((row) => row.remaining > 0).length;
const overdueMonths = filteredRows.reduce(
  (sum, row) => sum + row.schedules.filter((schedule) => schedule.status !== 'paid').length,
  0,
);

const {
  totalInstallmentsAmount,
  totalPaidAmount,
  totalRemainingAmount,
  collectionRate,
  paidInstallmentsCount,
  partialInstallmentsCount,
  unpaidInstallmentsCount,
} = useMemo(() => {
  let instTotal = 0;
  let paidTotal = 0;
  let remTotal = 0;
  let paidCnt = 0;
  let partialCnt = 0;
  let unpaidCnt = 0;
  dueRows.forEach((r) => {
    const amt = Number(r.installmentAmount || 0);
    const rem = Math.max(0, Number(r.remainingAmount || 0));
    const paid = r.paidAmount != null ? Math.max(0, Number(r.paidAmount)) : (r.status === 'paid' ? amt : Math.max(0, amt - rem));
    instTotal += amt;
    paidTotal += paid;
    remTotal += rem;
    if (r.status === 'paid' || rem < 1) {
      paidCnt += 1;
    } else if (paid > 0.01) {
      partialCnt += 1;
    } else {
      unpaidCnt += 1;
    }
  });
  const rate = instTotal > 0 ? Math.round((paidTotal / instTotal) * 100) : 0;
  return {
    totalInstallmentsAmount: instTotal,
    totalPaidAmount: paidTotal,
    totalRemainingAmount: remTotal,
    collectionRate: rate,
    paidInstallmentsCount: paidCnt,
    partialInstallmentsCount: partialCnt,
    unpaidInstallmentsCount: unpaidCnt,
  };
}, [dueRows]);

const dueTotalInPeriod = dueStatusFilter === 'paid' ? totalPaidAmount : totalRemainingAmount;

const formatCurrency = (amount: number) => formatWholeCurrency(amount, settings.currency);

useEffect(() => {
  const handleAfterPrint = () => {
    setPrintingInvoice(null);
  };
  window.addEventListener('afterprint', handleAfterPrint);
  return () => window.removeEventListener('afterprint', handleAfterPrint);
}, []);

const handlePrint = (invoice: CollectionInvoiceView) => {
  setPrintingInvoice(invoice);
  setTimeout(() => window.print(), 150);
};

return (
  <>
    <style>{`
      @media print {
        /* Completely hide dashboard UI components, navigation, buttons, cards in print mode */
        .desktop-view-container,
        .desktop-table-card,
        .no-print,
        .print\\:hidden,
        nav,
        aside,
        header,
        button,
        input,
        select {
          display: none !important;
          visibility: hidden !important;
          height: 0 !important;
          margin: 0 !important;
          padding: 0 !important;
        }

        html, body, #root, main {
          height: auto !important;
          min-height: 0 !important;
          max-height: none !important;
          overflow: visible !important;
          background: white !important;
          padding: 0 !important;
          margin: 0 !important;
        }

        /* Isolate the printable statement templates */
        .invoice-page,
        .due-print-page {
          display: block !important;
          visibility: visible !important;
          width: 100% !important;
          max-width: 100% !important;
          margin: 0 auto !important;
          padding: 0 !important;
          background: white !important;
        }

        .invoice-page *,
        .due-print-page * {
          visibility: visible !important;
        }

        table {
          min-width: 0 !important;
          width: 100% !important;
          table-layout: fixed !important;
          border-collapse: collapse !important;
        }

        tr {
          page-break-inside: avoid !important;
          break-inside: avoid !important;
        }

        th, td {
          padding: 6px 8px !important;
          font-size: 11px !important;
          word-break: normal !important;
          overflow-wrap: break-word !important;
        }
      }
    `}</style>
    <div className={`${isFullscreen ? 'fixed inset-0 z-50 bg-slate-50 p-3 flex flex-col gap-2.5 overflow-hidden' : 'desktop-view-container'} print:hidden`}>
      {/* Header/Tabs & Filters Bar */}
      <div className={`bg-white border border-slate-200/90 rounded-2xl px-3.5 sm:px-4 ${filtersCollapsed ? 'py-2.5' : 'py-3 space-y-2.5'} shrink-0 print:hidden shadow-xs transition-all`}>
        {/* Top Row: Segmented Tabs + View Controls */}
        <div className={`flex flex-wrap items-center justify-between gap-2.5 ${filtersCollapsed ? '' : 'border-b border-slate-100 pb-2.5'}`}>
          <div className="inline-flex items-center bg-slate-100/90 p-1 rounded-xl border border-slate-200/70 gap-0.5 overflow-x-auto max-w-full">
            <button
              type="button"
              onClick={() => setActiveTab('due')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer ${activeTab === 'due'
                  ? 'bg-white text-[#1e40af] shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
                }`}
            >
              <LayoutList size={14} className={activeTab === 'due' ? 'text-blue-600' : ''} />
              <span>العملاء المستحقون (فترة)</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('invoices')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer ${activeTab === 'invoices'
                  ? 'bg-white text-[#1e40af] shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
                }`}
            >
              <FileText size={14} className={activeTab === 'invoices' ? 'text-blue-600' : ''} />
              <span>سجل فواتير العملاء</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('legal')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer ${activeTab === 'legal'
                  ? 'bg-white text-rose-700 shadow-xs'
                  : 'text-slate-500 hover:text-rose-600'
                }`}
            >
              <Gavel size={14} />
              <span>الشئون القانونية (النزاعات)</span>
            </button>
          </div>

          {/* View Controls */}
          <div className="flex items-center gap-1.5 shrink-0 mr-auto sm:mr-0">
            {activeTab !== 'legal' && (
              <button
                type="button"
                onClick={() => setFiltersCollapsed(!filtersCollapsed)}
                className={`h-8 px-2.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${filtersCollapsed
                    ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100/70'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                title={filtersCollapsed ? 'إظهار شريط الفلاتر والبحث' : 'طي شريط الفلاتر لتوسيع الجدول'}
              >
                {filtersCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                <span>{filtersCollapsed ? 'إظهار الفلاتر' : 'طي الفلاتر'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsFullscreen(!isFullscreen)}
              className={`h-8 px-2.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${isFullscreen
                  ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100/70'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              title={isFullscreen ? 'تصغير والرجوع للوضع العادي (Esc)' : 'تكبير الجدول لملء الشاشة بالكامل'}
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              <span>{isFullscreen ? 'تصغير (Esc)' : 'ملء الشاشة'}</span>
            </button>
          </div>
        </div>

        {/* Render filters inside this card based on activeTab */}
        {!filtersCollapsed && activeTab === 'due' && (
          <div className="space-y-2.5 pt-0.5">
            {/* Row 1: Status Capsule + Wide Search + Print Action */}
            <div className="flex flex-col md:flex-row md:items-center gap-2.5">
              {/* Main Status Segmented Capsule */}
              <div className="inline-flex h-9 w-full md:w-auto items-center rounded-xl border border-slate-200/90 bg-slate-100/80 p-0.5 text-xs font-bold shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setDueStatusFilter('unpaid');
                    setDueCurrentPage(1);
                    setExpandedCustomerSaleId(null);
                    setIncludeOverdue(false);
                  }}
                  className={`h-full flex-1 md:flex-initial justify-center px-3 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${dueStatusFilter === 'unpaid'
                      ? 'bg-white text-rose-700 shadow-2xs font-bold'
                      : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${dueStatusFilter === 'unpaid' ? 'bg-rose-500 ring-2 ring-rose-200' : 'bg-slate-300'}`} />
                  <span>غير محصل</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDueStatusFilter('paid');
                    setDueCurrentPage(1);
                    setExpandedCustomerSaleId(null);
                    setIncludeOverdue(false);
                  }}
                  className={`h-full flex-1 md:flex-initial justify-center px-3 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${dueStatusFilter === 'paid'
                      ? 'bg-white text-emerald-700 shadow-2xs font-bold'
                      : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${dueStatusFilter === 'paid' ? 'bg-emerald-500 ring-2 ring-emerald-200' : 'bg-slate-300'}`} />
                  <span>تم تحصيله</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDueStatusFilter('all');
                    setDueDateBasis('due_date');
                    setDueCurrentPage(1);
                    setExpandedCustomerSaleId(null);
                    setIncludeOverdue(false);
                  }}
                  className={`h-full flex-1 md:flex-initial justify-center px-3 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${dueStatusFilter === 'all'
                      ? 'bg-white text-[#1e40af] shadow-2xs font-bold'
                      : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${dueStatusFilter === 'all' ? 'bg-blue-600 ring-2 ring-blue-200' : 'bg-slate-300'}`} />
                  <span>الكل</span>
                </button>
              </div>

              {/* Search Input (fills middle space cleanly) */}
              <div className="relative flex-1 min-w-0">
                <Search size={15} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  value={dueSearchTerm}
                  onChange={(e) => { setDueSearchTerm(e.target.value); setDueCurrentPage(1); setExpandedCustomerSaleId(null); }}
                  className="w-full h-9 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white focus:bg-white pr-10 pl-8 text-xs font-medium outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 transition placeholder:text-slate-400"
                  placeholder="بحث سريع باسم العميل، الهاتف، أو رقم الفاتورة..."
                />
                {dueSearchTerm && (
                  <button
                    type="button"
                    onClick={() => { setDueSearchTerm(''); setDueCurrentPage(1); }}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-sm font-bold w-4 h-4 flex items-center justify-center rounded-full hover:bg-slate-200 cursor-pointer"
                  >
                    ×
                  </button>
                )}
              </div>

              {/* Print Button */}
              <button
                type="button"
                onClick={() => window.print()}
                className="h-9 px-4 bg-[#1e40af] hover:bg-[#1d4ed8] text-white rounded-xl flex items-center justify-center gap-1.5 font-bold text-xs shadow-xs transition-all whitespace-nowrap shrink-0 cursor-pointer active:scale-[0.98]"
                title="طباعة كشف التحصيل الحالي"
              >
                <Printer size={14} />
                <span>طباعة</span>
              </button>
            </div>

            {/* Row 2: Secondary Refinements (Date Range, Date Logic, Sales Rep, Toggles) */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100">
              {/* Right: Date Range + Attached Date Basis (only in Paid tab) + Sales Rep */}
              <div className="flex items-center gap-2 flex-wrap">
                {/* Date Range Group */}
                <div ref={monthPickerRef} className="relative flex h-9 w-full sm:w-auto items-center justify-between sm:justify-start gap-1.5 bg-slate-50/70 border border-slate-200/90 rounded-xl px-2 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      if (!showMonthPicker) {
                        const parsedYear = Number((dueFromDate || '').slice(0, 4));
                        if (parsedYear >= 2000 && parsedYear <= 2100) {
                          setMonthPickerYear(parsedYear);
                        }
                      }
                      setShowMonthPicker((prev) => !prev);
                    }}
                    className={`flex items-center gap-1 shrink-0 rounded-lg px-1.5 py-1 transition-colors cursor-pointer ${showMonthPicker
                        ? 'bg-blue-50 text-[#1e40af]'
                        : 'text-slate-600 hover:bg-blue-50/70 hover:text-[#1e40af]'
                      }`}
                    title="اضغط لاختيار شهر محدد تلقائياً"
                  >
                    <Calendar size={13} className="shrink-0" />
                    <span className="text-[11px] font-bold">الفترة:</span>
                    <ChevronDown size={11} className={`transition-transform duration-150 ${showMonthPicker ? 'rotate-180' : ''}`} />
                  </button>
                  <DatePicker value={dueFromDate} onChange={(d) => { setDueFromDate(d); setDueCurrentPage(1); }} className="h-7 w-[108px] sm:w-[112px] rounded-lg border border-slate-200/70 bg-white text-xs font-bold text-slate-700 text-center" />
                  <span className="text-[11px] text-slate-400 font-bold">←</span>
                  <DatePicker value={dueToDate} onChange={(d) => { setDueToDate(d); setDueCurrentPage(1); }} className="h-7 w-[108px] sm:w-[112px] rounded-lg border border-slate-200/70 bg-white text-xs font-bold text-slate-700 text-center" />

                  {/* Month Picker Popover */}
                  {showMonthPicker && (
                    <div className="absolute top-full right-0 mt-1.5 z-50 w-64 bg-white border border-slate-200 rounded-2xl shadow-xl p-3 animate-in fade-in zoom-in-95 duration-150">
                      <div className="flex items-center justify-between mb-2.5 pb-2 border-b border-slate-100">
                        <button
                          type="button"
                          onClick={() => setMonthPickerYear((y) => y - 1)}
                          className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors cursor-pointer"
                          title="السنة السابقة"
                        >
                          <ChevronRight size={15} />
                        </button>
                        <span className="text-sm font-black text-slate-800 tabular-nums">{monthPickerYear}</span>
                        <button
                          type="button"
                          onClick={() => setMonthPickerYear((y) => y + 1)}
                          className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors cursor-pointer"
                          title="السنة التالية"
                        >
                          <ChevronLeft size={15} />
                        </button>
                      </div>

                      <div className="grid grid-cols-3 gap-1.5">
                        {['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'].map((monthName, idx) => {
                          const mm = String(idx + 1).padStart(2, '0');
                          const lastDay = String(new Date(monthPickerYear, idx + 1, 0).getDate()).padStart(2, '0');
                          const monthStart = `${monthPickerYear}-${mm}-01`;
                          const monthEnd = `${monthPickerYear}-${mm}-${lastDay}`;
                          const isSelected = dueFromDate === monthStart && dueToDate === monthEnd;
                          const isCurrent = currentMonthRange.from === monthStart && currentMonthRange.to === monthEnd;
                          return (
                            <button
                              key={monthName}
                              type="button"
                              onClick={() => handleSelectMonth(monthPickerYear, idx)}
                              className={`py-2 px-1 rounded-xl text-[11px] font-bold transition-all cursor-pointer flex flex-col items-center justify-center leading-tight ${isSelected
                                  ? 'bg-[#1e40af] text-white shadow-xs'
                                  : isCurrent
                                    ? 'bg-blue-50 text-[#1e40af] border border-blue-200 hover:bg-blue-100'
                                    : 'bg-slate-50/80 text-slate-700 hover:bg-slate-100 border border-transparent'
                                }`}
                            >
                              <span>{monthName}</span>
                              <span className={`text-[9px] tabular-nums mt-0.5 ${isSelected ? 'text-blue-100' : 'text-slate-400'}`}>{mm}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={handleResetCurrentMonth}
                          className="flex-1 py-1.5 px-2.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-[#1e40af] text-[11px] font-bold transition-colors cursor-pointer text-center"
                        >
                          الشهر الحالي
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowMonthPicker(false)}
                          className="py-1.5 px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-[11px] font-bold transition-colors cursor-pointer"
                        >
                          إغلاق
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Date Basis Switcher: Only shown in 'paid' tab */}
                {dueStatusFilter === 'paid' && (
                  <div className="inline-flex h-9 items-center rounded-xl border border-slate-200/90 bg-slate-100/80 p-0.5 text-xs font-bold animate-in fade-in duration-200">
                    <button
                      type="button"
                      onClick={() => { setDueDateBasis('actual_payment'); setDueCurrentPage(1); setExpandedCustomerSaleId(null); }}
                      className={`h-full px-2.5 rounded-lg transition-all text-[11px] flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${dueDateBasis === 'actual_payment'
                          ? 'bg-white text-emerald-700 shadow-2xs font-bold'
                          : 'text-slate-500 hover:text-slate-800'
                        }`}
                      title="فلترة بحسب تاريخ السداد والتحصيل الفعلي بالخزينة"
                    >
                      <CheckCircle2 size={12} className={dueDateBasis === 'actual_payment' ? 'text-emerald-600' : 'text-slate-400'} />
                      <span>تاريخ الدفع الفعلي</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => { setDueDateBasis('due_date'); setDueCurrentPage(1); setExpandedCustomerSaleId(null); }}
                      className={`h-full px-2.5 rounded-lg transition-all text-[11px] flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${dueDateBasis === 'due_date'
                          ? 'bg-white text-[#1e40af] shadow-2xs font-bold'
                          : 'text-slate-500 hover:text-slate-800'
                        }`}
                      title="فلترة بحسب موعد استحقاق القسط الأصلي في الجدول"
                    >
                      <Clock3 size={12} className={dueDateBasis === 'due_date' ? 'text-blue-600' : 'text-slate-400'} />
                      <span>موعد القسط الأصلي</span>
                    </button>
                  </div>
                )}

                {/* Paid Tab Sort Switcher (Default: Payment Date) */}
                {dueStatusFilter === 'paid' && (
                  <div className="inline-flex h-9 items-center rounded-xl border border-slate-200/90 bg-slate-100/80 p-0.5 text-xs font-bold animate-in fade-in duration-200">
                    <span className="px-2 text-[10px] text-slate-400 font-bold whitespace-nowrap">الترتيب:</span>
                    <button
                      type="button"
                      onClick={() => { setPaidSortBy('payment_date'); setDueCurrentPage(1); }}
                      className={`h-full px-2.5 rounded-lg transition-all text-[11px] flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                        paidSortBy === 'payment_date'
                          ? 'bg-white text-emerald-700 shadow-2xs font-bold'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                      title="ترتيب حسب تاريخ الدفع (الأحدث أولاً)"
                    >
                      <span>تاريخ الدفع</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => { setPaidSortBy('due_date'); setDueCurrentPage(1); }}
                      className={`h-full px-2.5 rounded-lg transition-all text-[11px] flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                        paidSortBy === 'due_date'
                          ? 'bg-white text-[#1e40af] shadow-2xs font-bold'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                      title="ترتيب حسب تاريخ الاستحقاق"
                    >
                      <span>تاريخ الاستحقاق</span>
                    </button>
                  </div>
                )}

                {/* Sales Rep Selector */}
                <select
                  value={selectedSalesRepId}
                  onChange={(e) => { setSelectedSalesRepId(e.target.value); setDueCurrentPage(1); setExpandedCustomerSaleId(null); }}
                  className="h-9 rounded-xl border border-slate-200/90 bg-slate-50/70 hover:bg-white focus:bg-white px-3 text-xs text-slate-700 font-bold outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 transition min-w-[130px] cursor-pointer"
                >
                  <option value="all">كل المناديب</option>
                  {salesReps.map((rep) => (
                    <option key={rep.id} value={rep.id}>
                      {rep.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Left: Clean Filter Toggles */}
              <div className="flex items-center gap-2 flex-wrap">
                {/* Include Overdue Toggle */}
                {dueStatusFilter === 'unpaid' && (
                  <button
                    type="button"
                    onClick={() => {
                      setIncludeOverdue(!includeOverdue);
                      setDueCurrentPage(1);
                      setExpandedCustomerSaleId(null);
                    }}
                    className={`flex items-center gap-1.5 px-3 h-9 rounded-xl border text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${includeOverdue
                        ? 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100/70'
                        : 'border-slate-200/90 bg-white hover:bg-slate-50 text-slate-600'
                      }`}
                    title={includeOverdue ? 'إلغاء المتأخرات والاكتفاء بأقساط الشهر المحدد فقط' : 'إدراج كافة الأقساط المتأخرة غير المسددة من الأشهر السابقة'}
                  >
                    <Clock3 size={13} className={includeOverdue ? 'text-blue-600' : 'text-slate-400'} />
                    <span>شامل المتأخرات</span>
                    <span className={`w-1.5 h-1.5 rounded-full ${includeOverdue ? 'bg-blue-600' : 'bg-slate-300'}`} />
                  </button>
                )}

                {/* Hide Lawsuits Toggle */}
                <button
                  type="button"
                  onClick={() => {
                    setHideSuedCustomers(!hideSuedCustomers);
                    setDueCurrentPage(1);
                    setExpandedCustomerSaleId(null);
                  }}
                  className={`flex items-center gap-1.5 px-3 h-9 rounded-xl border text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${hideSuedCustomers
                      ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100/70'
                      : 'border-slate-200/90 bg-white hover:bg-slate-50 text-slate-600'
                    }`}
                  title={hideSuedCustomers ? 'إلغاء إخفاء القضايا' : 'إخفاء العملاء المحالين للشئون القانونية (القضاء)'}
                >
                  <AlertTriangle size={13} className={hideSuedCustomers ? 'text-rose-500' : 'text-slate-400'} />
                  <span>إخفاء القضايا</span>
                  <span className={`w-1.5 h-1.5 rounded-full ${hideSuedCustomers ? 'bg-rose-500' : 'bg-slate-300'}`} />
                </button>
              </div>
            </div>
          </div>
        )}

        {!filtersCollapsed && activeTab === 'invoices' && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-0.5">
            <div className="relative flex-1 min-w-0">
              <Search size={15} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                value={invoiceSearchTerm}
                onChange={(e) => {
                  setInvoiceSearchTerm(e.target.value);
                  setShowSuggestions(true);
                  if (e.target.value.trim() === '') {
                    setSelectedCustomerId('all');
                  }
                }}
                onFocus={() => setShowSuggestions(true)}
                onBlur={() => setTimeout(() => setShowSuggestions(false), 200)}
                className="w-full h-9 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white focus:bg-white pr-10 pl-3 text-xs font-medium outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 transition placeholder:text-slate-400"
                placeholder="ابحث باسم العميل، الهاتف، الرقم القومي، الضامن أو رقم الفاتورة (3 أحرف على الأقل)..."
              />
              {invoiceLookupTerm.length > 0 && invoiceLookupTerm.length < 3 && selectedCustomerId === 'all' && (
                <p className="mt-1 text-[11px] font-bold text-amber-700">اكتب 3 أحرف على الأقل أو اختر العميل من القائمة لعرض النتائج.</p>
              )}
              {showSuggestions && suggestions.length > 0 && (
                <div className="absolute right-0 left-0 mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-20 max-h-60 overflow-y-auto divide-y divide-slate-100 text-right">
                  {suggestions.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setSelectedCustomerId(c.id);
                        setInvoiceSearchTerm(c.name);
                        setShowSuggestions(false);
                      }}
                      className="w-full text-right px-4 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-bold transition-colors cursor-pointer"
                    >
                      <span>{c.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <button
                type="button"
                onClick={() => setHideSuedCustomers(!hideSuedCustomers)}
                className={`flex items-center gap-1.5 px-3 h-9 rounded-xl border text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${hideSuedCustomers
                    ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100/70'
                    : 'border-slate-200/90 bg-white hover:bg-slate-50 text-slate-600'
                  }`}
              >
                <AlertTriangle size={13} className={hideSuedCustomers ? 'text-rose-500' : 'text-slate-400'} />
                <span>إخفاء القضايا</span>
                <span className={`w-1.5 h-1.5 rounded-full ${hideSuedCustomers ? 'bg-rose-500' : 'bg-slate-300'}`} />
              </button>

              <button
                type="button"
                onClick={() => setShowOnlyDue(!showOnlyDue)}
                className={`flex items-center gap-1.5 px-3 h-9 rounded-xl border text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${showOnlyDue
                    ? 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100/70'
                    : 'border-slate-200/90 bg-white hover:bg-slate-50 text-slate-600'
                  }`}
              >
                <FileText size={13} className={showOnlyDue ? 'text-blue-600' : 'text-slate-400'} />
                <span>إظهار المتبقي فقط</span>
                <span className={`w-1.5 h-1.5 rounded-full ${showOnlyDue ? 'bg-blue-600' : 'bg-slate-300'}`} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* TAB CONTENT: DUE */}
      {activeTab === 'due' && (
        <div className="desktop-table-card animate-in fade-in slide-in-from-bottom-2 duration-300 print:hidden">
          {dueFromDate > dueToDate && (
            <div className="border-b border-red-200 bg-red-50 px-5 py-2.5 text-sm text-red-700 shrink-0">
              تاريخ البداية يجب أن يكون قبل تاريخ النهاية.
            </div>
          )}

          {/* Comprehensive Monthly Due Summary Strip (for 'all' tab by due date) */}
          {dueStatusFilter === 'all' && (
            <div className="shrink-0 border-b border-slate-200 bg-slate-50/90 px-3 sm:px-5 py-2.5">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                <div className="rounded-xl bg-white border border-slate-200/80 px-3 py-2 shadow-2xs">
                  <div className="text-[11px] font-bold text-slate-500">إجمالي مستحق الفترة (بتاريخ الاستحقاق)</div>
                  <div className="text-base sm:text-lg font-black text-slate-900 tabular-nums mt-0.5">
                    {formatCurrency(totalInstallmentsAmount)}
                  </div>
                  <div className="text-[10px] font-semibold text-slate-500 mt-0.5">
                    {dueRows.length} قسط • {groupedDueRows.length} عميل
                  </div>
                </div>

                <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/80 px-3 py-2 shadow-2xs">
                  <div className="text-[11px] font-bold text-emerald-800">تم تحصيله من المستحق</div>
                  <div className="text-base sm:text-lg font-black text-emerald-700 tabular-nums mt-0.5">
                    {formatCurrency(totalPaidAmount)}
                  </div>
                  <div className="text-[10px] font-semibold text-emerald-700/80 mt-0.5">
                    {paidInstallmentsCount} مسدد بالكامل{partialInstallmentsCount > 0 ? ` • ${partialInstallmentsCount} جزئي` : ''}
                  </div>
                </div>

                <div className="rounded-xl bg-rose-50/70 border border-rose-200/80 px-3 py-2 shadow-2xs">
                  <div className="text-[11px] font-bold text-rose-800">المتبقي غير المحصّل</div>
                  <div className="text-base sm:text-lg font-black text-rose-700 tabular-nums mt-0.5">
                    {formatCurrency(totalRemainingAmount)}
                  </div>
                  <div className="text-[10px] font-semibold text-rose-700/80 mt-0.5">
                    {unpaidInstallmentsCount} غير مسدد{partialInstallmentsCount > 0 ? ` • ${partialInstallmentsCount} متبقي جزئي` : ''}
                  </div>
                </div>

                <div className="rounded-xl bg-blue-50/70 border border-blue-200/80 px-3 py-2 shadow-2xs flex flex-col justify-between">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-blue-900">نسبة تحصيل الفترة</span>
                    <span className="text-base sm:text-lg font-black text-blue-700 tabular-nums">{collectionRate}%</span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-blue-100 overflow-hidden mt-1.5">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${Math.min(100, Math.max(0, collectionRate))}%` }}
                    />
                  </div>
                  <div className="text-[10px] font-semibold text-blue-700/80 mt-1">
                    من {formatDateDisplay(dueFromDate)} إلى {formatDateDisplay(dueToDate)}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Mobile Cards View (< md) */}
          <div className="md:hidden flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5 custom-scrollbar">
            {isDueLoading ? (
              <div className="py-10 text-center text-slate-400 text-xs font-bold">جاري التحميل...</div>
            ) : dueError ? (
              <div className="py-8 px-4 text-center text-red-600 font-bold flex flex-col items-center gap-1">
                <AlertTriangle size={28} className="text-red-500 mb-1" />
                <p className="text-xs">{dueError}</p>
              </div>
            ) : groupedDueRows.length === 0 ? (
              <div className="py-10 px-4 text-center text-slate-400 font-bold flex flex-col items-center">
                <CheckCircle2 size={32} className="text-slate-300 mb-2" />
                <p className="text-sm font-bold text-slate-600 mb-1">
                  {dueStatusFilter === 'paid' ? 'لا توجد أقساط مسددة في هذه الفترة' : 'لا توجد أقساط مستحقة للفترة المحددة'}
                </p>
                <p className="text-xs text-slate-400 font-normal">
                  {dueStatusFilter === 'paid' ? 'يمكنك تبديل خيار تاريخ الفلترة أو توسيع نطاق التاريخ.' : 'يمكنك تفعيل خيار "شامل المتأخرات" بالأعلى لعرض كافة المستحقات السابقة.'}
                </p>
              </div>
            ) : (
              paginatedGroupedDueRows.map((group) => {
                const totalRemaining = group.reduce((sum, r) => sum + r.remainingAmount, 0);
                const totalPaidInGroup = group.reduce((sum, r) => sum + (r.paidAmount != null ? Number(r.paidAmount) : (r.status === 'paid' ? r.installmentAmount : (r.installmentAmount - r.remainingAmount))), 0);
                const isAllPaid = group.every((r) => r.status === 'paid' || r.remainingAmount <= 1);
                const isPartial = !isAllPaid && group.some((r) => (r.paidAmount && r.paidAmount > 0) || r.status === 'paid');
                const actualPaidDate = group[0].paidAt || group[0].lastPaymentDate;

                return (
                  <div
                    key={`mob-${group[0].saleId}`}
                    onClick={() => setSelectedCustomerModal(group)}
                    className="bg-white border border-slate-200 rounded-2xl p-3.5 shadow-2xs active:scale-[0.99] transition-transform cursor-pointer space-y-2.5"
                  >
                    {/* Top Row: Customer Name & Amount */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 mt-0.5 ${group[0].isSued ? 'bg-red-50 text-red-500' : (isAllPaid ? 'bg-emerald-50 text-emerald-600' : 'bg-sky-50 text-sky-600')}`}>
                          {group[0].isSued ? <Gavel size={14} /> : (isAllPaid ? <CheckCircle2 size={15} /> : <User size={14} />)}
                        </div>
                        <div className="min-w-0">
                          <p className={`font-black text-slate-900 text-sm leading-snug break-words ${group[0].isSued ? 'text-red-500 line-through' : ''}`}>
                            {group[0].customerName}
                          </p>
                          {group[0].isSued && (
                            <span className="text-[11px] text-red-500 font-bold inline-flex items-center gap-0.5 mt-0.5">
                              <AlertTriangle size={10} /> محال للقضاء
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="text-left shrink-0">
                        {isAllPaid ? (
                          <>
                            <p className="text-emerald-700 text-sm font-black">{formatCurrency(totalPaidInGroup)}</p>
                            <p className="text-[10px] text-emerald-600 font-bold">تم السداد</p>
                          </>
                        ) : isPartial ? (
                          dueStatusFilter === 'paid' ? (
                            <>
                              <p className="text-amber-700 text-sm font-black">{formatCurrency(totalPaidInGroup)}</p>
                              <p className="text-[10px] text-amber-600 font-bold">سداد جزئي (متبقي: {formatCurrency(totalRemaining)})</p>
                            </>
                          ) : (
                            <>
                              <p className="text-amber-700 text-sm font-black">{formatCurrency(totalRemaining)}</p>
                              <p className="text-[10px] text-amber-600 font-bold">سُدد: {formatCurrency(totalPaidInGroup)}</p>
                            </>
                          )
                        ) : (
                          <>
                            <p className="text-red-600 text-sm font-black">{formatCurrency(totalRemaining)}</p>
                            {group[0].totalInvoiceRemaining !== undefined && group[0].totalInvoiceRemaining > totalRemaining && (
                              <p className="text-[10px] text-slate-400 font-bold">العقد: {formatCurrency(group[0].totalInvoiceRemaining)}</p>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Middle Row: Direct Phone Call, Sales Rep, Date */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
                      <div className="flex items-center gap-2 flex-wrap">
                        {group[0].customerPhone && (
                          <a
                            href={`tel:${group[0].customerPhone}`}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 font-mono font-bold text-xs transition-colors"
                            title="اتصال مباشر بالعميل"
                          >
                            <Phone size={12} className="text-emerald-600 shrink-0" />
                            <span dir="ltr">{group[0].customerPhone}</span>
                          </a>
                        )}
                        <span className="inline-flex items-center gap-1 text-slate-600 font-semibold text-xs">
                          <Briefcase size={12} className="text-slate-400 shrink-0" />
                          <span>{group[0].salesRepName || '---'}</span>
                        </span>
                      </div>

                      {isAllPaid ? (
                        <span className="font-bold text-emerald-800 text-[11px] bg-emerald-50 border border-emerald-200/80 px-2 py-0.5 rounded-md inline-flex items-center gap-1">
                          <CheckCircle2 size={11} className="text-emerald-600" />
                          {actualPaidDate ? formatDateDisplay(actualPaidDate) : 'تم التحصيل'}
                        </span>
                      ) : (
                        <span className="font-bold text-slate-700 text-[11px] bg-slate-100 border border-slate-200/70 px-2 py-0.5 rounded-md inline-flex items-center gap-1">
                          <Calendar size={11} className="text-slate-500" />
                          {formatDateDisplay(group[0].dueDate)}
                        </span>
                      )}
                    </div>

                    {/* Bottom Row: Notes (if unpaid) */}
                    {!isAllPaid && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {group[0].invoiceNote && (
                          <button
                            type="button"
                            onClick={(e) => handleOpenNoteModal(e, group[0], 'invoice')}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-blue-50 text-blue-800 border border-blue-200/80 text-xs font-bold max-w-full"
                          >
                            <Pin size={11} className="text-blue-600 shrink-0" />
                            <span className="truncate">{group[0].invoiceNote}</span>
                          </button>
                        )}
                        {group[0].notes && (
                          <button
                            type="button"
                            onClick={(e) => handleOpenNoteModal(e, group[0], 'installment')}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-50 text-amber-800 border border-amber-200/80 text-xs font-bold max-w-full"
                          >
                            <MessageSquare size={11} className="text-amber-600 shrink-0" />
                            <span className="truncate">{group[0].notes}</span>
                          </button>
                        )}
                        {hasPermission(user, 'sales:write') && !group[0].notes && !group[0].invoiceNote && (
                          <button
                            type="button"
                            onClick={(e) => handleOpenNoteModal(e, group[0])}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 border border-slate-200 text-xs font-bold"
                          >
                            <MessageSquare size={11} />
                            <span>+ إضافة ملاحظة</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Scrollable Desktop Table Body (>= md) */}
          <div
            ref={tableContainerRef}
            className={`hidden md:block desktop-table-scroll ${userPageSizePreference === 'auto' ? 'overflow-y-hidden overflow-x-auto' : 'overflow-auto'}`}
          >
            <table className="w-full text-right text-xs border-collapse">
              <thead className="desktop-sticky-header">
                <tr>
                  <th className="px-5 py-2.5 text-right">العميل</th>
                  <th className="px-4 py-2.5 text-right">الهاتف</th>
                  <th className="px-4 py-2.5 text-right">المندوب</th>
                  <th className="px-4 py-2.5 text-center">
                    {dueStatusFilter === 'paid' ? 'تاريخ التحصيل' : (dueStatusFilter === 'all' ? 'تاريخ الاستحقاق / السداد' : 'تاريخ الاستحقاق')}
                  </th>
                  <th className="px-4 py-2.5 text-center">
                    {dueStatusFilter === 'paid' ? 'المبلغ المحصل' : (dueStatusFilter === 'all' ? 'القسط / المحصل' : 'القسط الشهري المستحق')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {isDueLoading ? (
                  <LoadingState variant="table" colSpan={5} />
                ) : dueError ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center text-red-600 font-bold">
                      <div className="flex flex-col items-center justify-center gap-1">
                        <AlertTriangle size={28} className="text-red-500 mb-1" />
                        <p>{dueError}</p>
                      </div>
                    </td>
                  </tr>
                ) : groupedDueRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-12 text-center text-slate-400 font-bold">
                      <div className="flex flex-col items-center justify-center">
                        <CheckCircle2 size={36} className="text-slate-300 mb-2" />
                        <p className="text-sm font-bold text-slate-600 mb-1">
                          {dueStatusFilter === 'paid' ? 'لا توجد أقساط مسددة في هذه الفترة' : 'لا توجد أقساط مستحقة للفترة المحددة'}
                        </p>
                        <p className="text-xs text-slate-400 font-normal">
                          {dueStatusFilter === 'paid' ? 'يمكنك تبديل خيار تاريخ الفلترة أو توسيع نطاق التاريخ.' : 'يمكنك تفعيل خيار "شامل المتأخرات" بالأعلى لعرض كافة المستحقات السابقة، أو تعديل نطاق التاريخ.'}
                        </p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  paginatedGroupedDueRows.map((group) => {
                    const totalRemaining = group.reduce((sum, r) => sum + r.remainingAmount, 0);
                    const totalPaidInGroup = group.reduce((sum, r) => sum + (r.paidAmount != null ? Number(r.paidAmount) : (r.status === 'paid' ? r.installmentAmount : (r.installmentAmount - r.remainingAmount))), 0);
                    const isAllPaid = group.every((r) => r.status === 'paid' || r.remainingAmount <= 1);
                    const isPartial = !isAllPaid && group.some((r) => (r.paidAmount && r.paidAmount > 0) || r.status === 'paid');
                    const actualPaidDate = group[0].paidAt || group[0].lastPaymentDate;

                    return (
                      <tr
                        key={group[0].saleId}
                        onClick={() => setSelectedCustomerModal(group)}
                        className="hover:bg-sky-50/70 transition-colors cursor-pointer select-none group"
                        title="اضغط على أي عميل لعرض كافة بياناته والضامنين وجدول الأقساط"
                      >
                        <td className="px-4 py-2.5 sm:py-3">
                          <div className="flex items-center gap-2.5">
                            <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${group[0].isSued ? 'bg-red-50 text-red-500' : (isAllPaid ? 'bg-emerald-50 text-emerald-600' : 'bg-sky-50 text-sky-500 group-hover:bg-sky-100 group-hover:text-sky-600')}`}>
                              {group[0].isSued ? <Gavel size={14} /> : (isAllPaid ? <CheckCircle2 size={15} /> : <User size={14} />)}
                            </div>
                            <div className="flex flex-col min-w-0">
                              <div className="flex items-center gap-2 flex-nowrap">
                                <span className={`font-bold text-slate-800 text-sm sm:text-[15px] group-hover:text-sky-600 transition-colors whitespace-nowrap ${group[0].isSued ? 'text-red-500 line-through' : ''}`}>
                                  {group[0].customerName}
                                </span>
                                {!isAllPaid && group[0].invoiceNote && (
                                  <button
                                    type="button"
                                    onClick={(e) => handleOpenNoteModal(e, group[0], 'invoice')}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-800 border border-blue-200/80 text-xs font-bold transition-colors cursor-pointer max-w-[210px] shrink-0"
                                    title={`ملاحظة مثبتة على الفاتورة: ${group[0].invoiceNote}`}
                                  >
                                    <Pin size={11} className="text-blue-600 shrink-0" />
                                    <span className="truncate">{group[0].invoiceNote}</span>
                                  </button>
                                )}
                                {!isAllPaid && group[0].notes && (
                                  <button
                                    type="button"
                                    onClick={(e) => handleOpenNoteModal(e, group[0], 'installment')}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200/80 text-xs font-bold transition-colors cursor-pointer max-w-[210px] shrink-0"
                                    title={`ملاحظة القسط: ${group[0].notes}`}
                                  >
                                    <MessageSquare size={11} className="text-amber-600 shrink-0" />
                                    <span className="truncate">{group[0].notes}</span>
                                  </button>
                                )}
                                {!isAllPaid && !group[0].notes && !group[0].invoiceNote && (
                                  <button
                                    type="button"
                                    onClick={(e) => handleOpenNoteModal(e, group[0])}
                                    className="opacity-70 group-hover:opacity-100 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 hover:bg-amber-50 text-slate-500 hover:text-amber-700 border border-slate-200 hover:border-amber-200 text-[11px] font-bold transition-all cursor-pointer shrink-0"
                                    title="إضافة ملاحظة متابعة لهذا القسط أو الفاتورة"
                                  >
                                    <MessageSquare size={11} />
                                    <span>+ ملاحظة</span>
                                  </button>
                                )}
                              </div>
                              {group[0].isSued && (
                                <span className="text-[11px] text-red-500 font-bold flex items-center gap-0.5 mt-0.5">
                                  <AlertTriangle size={10} /> محال للقضاء
                                </span>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 sm:py-3 text-slate-700 font-semibold font-mono text-sm">{group[0].customerPhone}</td>
                        <td className="px-4 py-2.5 sm:py-3">
                          <div className="flex items-center gap-1.5 text-slate-700">
                            <Briefcase size={13} className="text-slate-400 shrink-0" />
                            <span className="font-semibold text-sm">{group[0].salesRepName || '---'}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 sm:py-3 text-center">
                          {dueStatusFilter === 'all' ? (
                            <div className="inline-flex flex-col items-center gap-0.5">
                              <span className="font-bold text-slate-800 text-xs sm:text-[13px] bg-slate-100/90 px-2.5 py-1 rounded-md border border-slate-200/70 inline-flex items-center gap-1 shadow-2xs">
                                <Calendar size={12} className="text-slate-500" />
                                {formatDateDisplay(group[0].dueDate)}
                              </span>
                              {(isAllPaid || isPartial) && actualPaidDate && (
                                <span className="text-[10px] font-bold text-emerald-700">
                                  سُدد: {formatDateDisplay(actualPaidDate)}
                                </span>
                              )}
                            </div>
                          ) : dueStatusFilter === 'paid' ? (
                            paidSortBy === 'due_date' ? (
                              <div className="inline-flex flex-col items-center gap-0.5">
                                <span className="font-bold text-slate-800 text-xs sm:text-[13px] bg-slate-100/90 px-2.5 py-1 rounded-md border border-slate-200/70 inline-flex items-center gap-1 shadow-2xs">
                                  <Calendar size={12} className="text-slate-500" />
                                  {formatDateDisplay(group[0].dueDate)}
                                </span>
                                {actualPaidDate && (
                                  <span className="text-[10px] font-bold text-emerald-700">
                                    دفع: {formatDateDisplay(actualPaidDate)}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <div className="inline-flex flex-col items-center gap-0.5">
                                <span className={`font-bold text-xs sm:text-[13px] px-2.5 py-1 rounded-md border inline-flex items-center gap-1 shadow-2xs ${
                                  isAllPaid
                                    ? 'text-emerald-800 bg-emerald-50 border-emerald-200/80'
                                    : 'text-amber-800 bg-amber-50 border-amber-200/80'
                                }`}>
                                  <CheckCircle2 size={12} className={isAllPaid ? 'text-emerald-600' : 'text-amber-600'} />
                                  {actualPaidDate ? formatDateDisplay(actualPaidDate) : 'تم التحصيل'}
                                </span>
                                {group[0].dueDate && (
                                  <span className="text-[10px] font-semibold text-slate-400">
                                    استحقاق: {formatDateDisplay(group[0].dueDate)}
                                  </span>
                                )}
                              </div>
                            )
                          ) : isAllPaid ? (
                            <span className="font-bold text-emerald-800 text-xs sm:text-[13px] bg-emerald-50 border border-emerald-200/80 px-2.5 py-1 rounded-md inline-flex items-center gap-1 shadow-2xs">
                              <CheckCircle2 size={12} className="text-emerald-600" />
                              {actualPaidDate ? formatDateDisplay(actualPaidDate) : 'تم التحصيل'}
                            </span>
                          ) : (
                            <span className="font-bold text-slate-800 text-xs sm:text-[13px] bg-slate-100/90 px-2.5 py-1 rounded-md border border-slate-200/70 inline-flex items-center gap-1 shadow-2xs">
                              <Calendar size={12} className="text-slate-500" />
                              {formatDateDisplay(group[0].dueDate)}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 sm:py-3 text-center">
                          <div className="flex flex-col items-center">
                            {isAllPaid ? (
                              <>
                                <span className="text-emerald-700 text-sm sm:text-base font-black flex items-center gap-1.5">
                                  <span className="text-[10px] bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded font-bold">تم السداد</span>
                                  {formatCurrency(totalPaidInGroup)}
                                </span>
                                <span className="text-[11px] text-emerald-600 font-medium whitespace-nowrap">
                                  مسدد بالكامل
                                </span>
                              </>
                            ) : isPartial ? (
                              dueStatusFilter === 'paid' ? (
                                <>
                                  <span className="text-amber-700 text-sm sm:text-base font-black flex items-center gap-1.5">
                                    <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-bold">سداد جزئي</span>
                                    {formatCurrency(totalPaidInGroup)}
                                  </span>
                                  <span className="text-[11px] text-amber-600 font-medium whitespace-nowrap">
                                    متبقي: {formatCurrency(totalRemaining)}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="text-amber-700 text-sm sm:text-base font-black">
                                    {formatCurrency(totalRemaining)}
                                  </span>
                                  <span className="text-[11px] text-amber-600 font-medium whitespace-nowrap">
                                    متبقي (سُدد: {formatCurrency(totalPaidInGroup)})
                                  </span>
                                </>
                              )
                            ) : (
                              <>
                                <span className="text-red-600 text-sm sm:text-base font-black">{formatCurrency(totalRemaining)}</span>
                                {group[0].totalInvoiceRemaining !== undefined && group[0].totalInvoiceRemaining > totalRemaining && (
                                  <span className="text-[11px] text-slate-400 font-medium whitespace-nowrap">
                                    متبقي العقد: {formatCurrency(group[0].totalInvoiceRemaining)}
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Locked Bottom Footer — responsive on mobile, rigid 3-column grid on desktop */}
          <div className="bg-white border-t border-slate-200 px-3 sm:px-5 py-2.5 sm:py-3 shrink-0 z-10 relative select-none print:hidden">
            <div className="flex flex-col gap-2 md:grid md:grid-cols-3 md:items-center md:gap-4">
              {/* Right: Statistics */}
              <div className="flex flex-wrap items-center justify-center md:justify-start gap-x-3 gap-y-1 text-xs font-bold text-slate-600">
                {dueStatusFilter === 'unpaid' && (
                  <>
                    <span>أقساط مستحقة: <span className="text-slate-900 font-black">{dueRows.length}</span></span>
                    <span className="w-px h-4 bg-slate-200"></span>
                    <span>عملاء: <span className="text-slate-900 font-black">{groupedDueRows.length}</span></span>
                    <span className="w-px h-4 bg-slate-200"></span>
                    <span>إجمالي المستحق: <span className="text-red-600 font-black">{formatCurrency(dueTotalInPeriod)}</span></span>
                  </>
                )}
                {dueStatusFilter === 'paid' && (
                  <>
                    <span>أقساط محصلة: <span className="text-slate-900 font-black">{dueRows.length}</span></span>
                    <span className="w-px h-4 bg-slate-200"></span>
                    <span>عملاء: <span className="text-slate-900 font-black">{groupedDueRows.length}</span></span>
                    <span className="w-px h-4 bg-slate-200"></span>
                    <span>إجمالي المحصل: <span className="text-emerald-600 font-black">{formatCurrency(totalPaidAmount)}</span></span>
                  </>
                )}
                {dueStatusFilter === 'all' && (
                  <span className="text-slate-500">
                    إجمالي العملاء في الفترة: <span className="text-slate-900 font-black">{groupedDueRows.length}</span>
                  </span>
                )}
              </div>

              {/* Center: Pagination — fixed-width so Prev/Next buttons never shift */}
              <div className="flex items-center justify-center">
                {totalDuePages > 1 ? (
                  <nav className="inline-flex items-center gap-1.5" aria-label="Pagination">
                    <button
                      type="button"
                      disabled={dueCurrentPage === 1}
                      onClick={() => setDueCurrentPage((prev) => Math.max(prev - 1, 1))}
                      className="h-7 w-14 shrink-0 rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-bold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    >
                      السابق
                    </button>
                    <div className="w-auto sm:w-[232px] flex items-center justify-center gap-1 shrink-0">
                      {getPaginatedPages().map((page, idx) => {
                        if (page === '...') {
                          return (
                            <span key={`dots-${idx}`} className="h-7 w-7 flex items-center justify-center text-slate-400 text-[11px] font-bold">
                              ...
                            </span>
                          );
                        }
                        return (
                          <button
                            type="button"
                            key={`page-${page}`}
                            onClick={() => setDueCurrentPage(page as number)}
                            className={`h-7 w-7 shrink-0 rounded-md text-[11px] font-bold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${dueCurrentPage === page
                                ? 'bg-[#1e40af] text-white shadow-2xs'
                                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                          >
                            {page}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      disabled={dueCurrentPage === totalDuePages}
                      onClick={() => setDueCurrentPage((prev) => Math.min(prev + 1, totalDuePages))}
                      className="h-7 w-14 shrink-0 rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-bold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    >
                      التالي
                    </button>
                  </nav>
                ) : (
                  <span></span>
                )}
              </div>

              {/* Left: Range indicator & Page size selector */}
              <div className="flex items-center justify-between md:justify-end gap-2.5">
                <div className="flex items-center gap-1">
                  <span className="text-[10px] text-slate-400 font-bold">العدد:</span>
                  <select
                    value={userPageSizePreference}
                    onChange={(e) => {
                      const val = e.target.value === 'auto' ? 'auto' : Number(e.target.value);
                      setUserPageSizePreference(val);
                      setDueCurrentPage(1);
                    }}
                    className="h-6 px-1.5 rounded border border-slate-200 bg-white text-[10px] font-bold text-slate-700 outline-none cursor-pointer hover:border-slate-300 shadow-2xs"
                    title="تحديد عدد العملاء المعروضين بالصفحة ليناسب شاشتك"
                  >
                    <option value="auto">ملء الشاشة تلقائياً</option>
                    <option value="6">6 عملاء</option>
                    <option value="8">8 عملاء</option>
                    <option value="10">10 عملاء</option>
                    <option value="12">12 عميل</option>
                    <option value="15">15 عميل</option>
                    <option value="20">20 عميل</option>
                  </select>
                </div>
                <p className="text-[11px] text-slate-500 font-bold whitespace-nowrap">
                  عرض <span className="text-slate-900">{(dueCurrentPage - 1) * pageSize + 1}</span> - <span className="text-slate-900">{Math.min(groupedDueRows.length, dueCurrentPage * pageSize)}</span> من <span className="text-slate-900">{groupedDueRows.length}</span>
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB CONTENT: INVOICES */}
      {activeTab === 'invoices' && (
        <div className="desktop-table-card p-3 flex flex-col flex-1 min-h-0 overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-300 print:hidden">
          {/* Invoice Cards Container */}
          <div className={`flex-1 min-h-0 ${filteredRows.length > 1 ? 'overflow-y-auto space-y-4 pr-1 block' : 'flex flex-col'}`}>
            {!hasInvoiceLookup ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-gradient-to-b from-slate-50 to-white p-16 text-center shadow-sm">
                <div className="w-16 h-16 rounded-2xl bg-sky-50 flex items-center justify-center mx-auto mb-5">
                  <Search size={32} className="text-sky-400" />
                </div>
                <h3 className="text-lg font-bold text-slate-800 mb-2">ابحث عن عميل لعرض فواتيره</h3>
                <p className="text-slate-500 text-sm max-w-md mx-auto">اكتب اسم العميل أو رقم الفاتورة في خانة البحث بالأعلى، أو اختر عميل من القائمة لعرض كشف حسابه وحالة أقساطه.</p>
              </div>
            ) : isInvoiceLoading ? (
              <LoadingState size="md" minHeight="200px" />
            ) : filteredRows.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-16 text-center shadow-sm">
                <Search size={40} className="text-slate-300 mx-auto mb-4" />
                <p className="text-slate-500 font-medium">لا توجد نتائج مطابقة للبحث الحالي.</p>
              </div>
            ) : filteredRows.map((row) => {
              const isSingle = filteredRows.length === 1;
              // Calculate installment metrics with 1 EGP rounding tolerance
              const isSettledEarly = row.status === 'settled_early';
              const settlementDiscount = isSettledEarly ? Math.max(Number(row.discount || 0), Math.max(row.total - row.paid - row.remaining, 0)) : 0;
              const totalInstallments = row.schedules.length;
              const paidInstallments = isSettledEarly
                ? totalInstallments
                : row.schedules.filter((s) => s.status === 'paid' || (s.status as string) === 'settled_early' || Math.max(s.amount - s.paidAmount, 0) <= 1).length;
              const partialInstallments = isSettledEarly
                ? 0
                : row.schedules.filter((s) => s.status === 'partial' && Math.max(s.amount - s.paidAmount, 0) > 1).length;
              const unpaidInstallments = isSettledEarly
                ? 0
                : row.schedules.filter((s) => (s.status === 'unpaid' || s.paidAmount <= 0) && (s.status as string) !== 'settled_early' && Math.max(s.amount - s.paidAmount, 0) > 1).length;
              const downPayment = Number(row.downPayment || 0);
              const installmentsTotalAmount = row.schedules.reduce((sum, s) => sum + Number(s.amount || 0), 0);
              const installmentsPaidAmount = row.schedules.reduce(
                (sum, s) => sum + (Math.max(s.amount - s.paidAmount, 0) <= 1 ? Number(s.amount || 0) : Number(s.paidAmount || 0)),
                0,
              );
              const financedTotal = row.paymentMethod === 'installment'
                ? (installmentsTotalAmount > 0 ? installmentsTotalAmount : Math.max(row.total - downPayment, 0))
                : row.total;
              const financedPaid = row.paymentMethod === 'installment'
                ? (installmentsTotalAmount > 0 ? installmentsPaidAmount : Math.max(row.paid - downPayment, 0))
                : row.paid;
              const paymentProgress = isSettledEarly
                ? 100
                : (financedTotal > 0 ? Math.min((financedPaid / financedTotal) * 100, 100) : 0);

              return (
                <section
                  key={row.saleId}
                  className={`${isSingle ? 'flex-1 min-h-0' : 'shrink-0'} flex flex-col rounded-xl border border-slate-200 bg-white p-3 shadow-2xs overflow-hidden`}
                >
                  {/* Compact Top Header Bar */}
                  <div className="shrink-0 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between border-b border-slate-100 pb-2.5">
                    {/* Right side: Customer Name & Meta */}
                    <div className="flex items-center gap-2.5">
                      <div className={`rounded-lg p-2 shrink-0 ${row.isSued ? 'bg-red-50 text-red-600' : 'bg-sky-50 text-sky-600'}`}>
                        {row.isSued ? <Gavel size={16} /> : <UserRound size={16} />}
                      </div>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className={`font-black text-base md:text-lg ${row.isSued ? 'text-red-600 line-through' : 'text-slate-900'}`}>
                            {row.customerName}
                          </h3>
                          {row.isSued && (
                            <span className="text-[10px] bg-red-50 text-red-600 border border-red-200 px-1.5 py-0.5 rounded font-bold flex items-center gap-1">
                              <AlertTriangle size={10} /> محال للقضاء
                            </span>
                          )}
                          <span className="text-[11px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md border border-slate-200">
                            {row.invoiceNumber}
                          </span>
                          <span className="text-[11px] text-slate-500 font-bold">
                            {formatDateDisplay(row.saleDate)}
                          </span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">
                            {row.paymentMethod === 'installment' ? 'دفع بالتقسيط' : 'نقداً'}
                          </span>
                          {isSettledEarly && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                              تصفية مبكرة (تكييش)
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-1">
                          {row.customerPhone && (
                            <a
                              href={`tel:${row.customerPhone}`}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 font-mono font-bold text-xs transition-colors"
                              title="اتصال مباشر بالعميل"
                            >
                              <Phone size={11} className="text-emerald-600 shrink-0" />
                              <span dir="ltr">{row.customerPhone}</span>
                            </a>
                          )}
                          {row.customerAddress && row.customerAddress !== '-' && (
                            <>
                              <span className="w-1 h-1 bg-slate-300 rounded-full hidden sm:inline-block"></span>
                              <span className="truncate max-w-full sm:max-w-sm">{row.customerAddress}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Left side: Stats & Action Buttons */}
                    <div className="flex items-center gap-2.5 flex-wrap lg:justify-end">
                      {/* Mini Financial Summary Pills */}
                      <div className={`w-full sm:w-auto grid ${downPayment > 0 ? 'grid-cols-2 sm:flex' : 'grid-cols-3 sm:flex'} items-center gap-1.5 bg-slate-50 px-2 py-1 rounded-xl border border-slate-200 text-xs`}>
                        <div className="px-2 py-0.5 text-center">
                          <span className="text-[10px] text-slate-400 block font-bold leading-tight">الإجمالي</span>
                          <span className="font-black text-slate-800 text-xs">{formatCurrency(row.total)}</span>
                        </div>
                        {downPayment > 0 && (
                          <>
                            <div className="hidden sm:block w-px h-5 bg-slate-200"></div>
                            <div className="px-2 py-0.5 text-center">
                              <span className="text-[10px] text-indigo-500 block font-bold leading-tight">المقدم</span>
                              <span className="font-black text-indigo-700 text-xs">{formatCurrency(downPayment)}</span>
                            </div>
                          </>
                        )}
                        <div className="hidden sm:block w-px h-5 bg-slate-200"></div>
                        <div className="px-2 py-0.5 text-center border-x sm:border-x-0 border-slate-200">
                          <span className="text-[10px] text-slate-400 block font-bold leading-tight">المدفوع</span>
                          <span className="font-black text-emerald-700 text-xs">{formatCurrency(row.paid)}</span>
                        </div>
                        {settlementDiscount > 0 && (
                          <>
                            <div className="hidden sm:block w-px h-5 bg-slate-200"></div>
                            <div className="px-2 py-0.5 text-center">
                              <span className="text-[10px] text-amber-600 block font-bold leading-tight">خصم التصفية</span>
                              <span className="font-black text-amber-700 text-xs">{formatCurrency(settlementDiscount)}</span>
                            </div>
                          </>
                        )}
                        <div className="hidden sm:block w-px h-5 bg-slate-200"></div>
                        <div className="px-2 py-0.5 text-center">
                          <span className="text-[10px] text-slate-400 block font-bold leading-tight">المتبقي</span>
                          <span className={`font-black text-xs ${row.remaining > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                            {formatCurrency(row.remaining)}
                          </span>
                        </div>
                      </div>

                      {/* Action Buttons */}
                      <div className="flex items-center gap-1.5">
                        {hasPermission(user, 'sales:write') && (
                          <button
                            onClick={() => handleToggleLegalCustomer(row.customerId, !row.isSued)}
                            className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${row.isSued
                                ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200'
                                : 'bg-amber-50 text-amber-700 hover:bg-amber-100 border border-amber-200'
                              }`}
                            title={row.isSued ? 'إلغاء النزاع والتحويل للقضاء' : 'تحويل العميل للشئون القانونية والنزاعات'}
                          >
                            <Gavel size={13} />
                            <span>{row.isSued ? 'إلغاء النزاع' : 'تحويل للقضاء'}</span>
                          </button>
                        )}

                        <button
                          onClick={() => handlePrint(row)}
                          className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200 transition-colors cursor-pointer"
                        >
                          <Printer size={13} />
                          <span>طباعة</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Compact Single-Row Installments Summary Strip */}
                  {row.paymentMethod === 'installment' && (
                    <div className="shrink-0 mt-2 flex flex-wrap items-center justify-between gap-3 bg-slate-50/80 px-3 py-1.5 rounded-lg border border-slate-200/60 text-xs">
                      <div className="flex items-center gap-3">
                        <span className="text-slate-600 font-bold">
                          المدفوع: <span className="text-emerald-700 font-black">{paidInstallments}</span> من {totalInstallments} قسط
                        </span>
                        {partialInstallments > 0 && (
                          <span className="text-amber-700 font-bold">
                            جزئي: <span className="font-black">{partialInstallments}</span>
                          </span>
                        )}
                        <span className="text-slate-600 font-bold">
                          المتبقي: <span className={`font-black ${unpaidInstallments > 0 ? 'text-rose-600' : 'text-slate-400'}`}>{unpaidInstallments}</span> قسط
                        </span>
                      </div>

                      <div className="flex items-center gap-2 min-w-[210px]">
                        <span className="text-[11px] text-slate-500 font-bold shrink-0">نسبة تحصيل الأقساط: <span className="font-black text-emerald-700">{paymentProgress.toFixed(1)}%</span></span>
                        <div className="flex-1 bg-slate-200 h-1.5 rounded-full overflow-hidden">
                          <div
                            className="bg-emerald-500 h-full rounded-full transition-all duration-300"
                            style={{ width: `${paymentProgress}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Compact Scrollable Installments Table (Desktop) & Cards (Mobile) */}
                  <div className={`mt-2.5 ${isSingle ? 'flex-1 min-h-0' : 'min-h-[200px]'} flex flex-col rounded-xl border border-slate-200 bg-white shadow-2xs overflow-hidden`}>
                    {/* Mobile Installment Cards (< md) */}
                    <div className={`md:hidden ${isSingle ? 'flex-1 min-h-0' : 'max-h-[380px]'} overflow-y-auto p-2 space-y-2 custom-scrollbar`}>
                      {row.schedules.map((schedule) => {
                        const rawRemaining = Math.max(schedule.amount - schedule.paidAmount, 0);
                        const isEffectivelyPaid = schedule.status === 'paid' || rawRemaining <= 1;
                        const isSettledSchedule = !isEffectivelyPaid && (isSettledEarly || (schedule.status as string) === 'settled_early');
                        const remaining = isEffectivelyPaid || isSettledSchedule ? 0 : rawRemaining;
                        const effectiveStatus: InstallmentSchedule['status'] | 'settled_early' = isEffectivelyPaid
                          ? 'paid'
                          : isSettledSchedule
                            ? 'settled_early'
                            : (schedule.status === 'partial' || schedule.paidAmount > 0 ? 'partial' : 'unpaid');
                        const isPaid = effectiveStatus === 'paid' || effectiveStatus === 'settled_early';
                        const isPartial = effectiveStatus === 'partial';

                        return (
                          <div
                            key={`mob-sch-${schedule.id}`}
                            className={`rounded-xl border p-2.5 space-y-2 ${isPaid
                                ? 'bg-emerald-50/40 border-emerald-200/70'
                                : isPartial
                                  ? 'bg-amber-50/40 border-amber-200/70'
                                  : 'bg-rose-50/25 border-slate-200'
                              }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="inline-block px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-800 font-black text-xs">
                                  {schedule.label}
                                </span>
                                <span className="text-xs font-bold text-slate-600 inline-flex items-center gap-1">
                                  <Calendar size={11} className="text-slate-400" />
                                  {formatDateDisplay(schedule.dueDate)}
                                </span>
                              </div>
                              <MonthBadge status={effectiveStatus} />
                            </div>

                            <div className="grid grid-cols-3 gap-1.5 bg-white/80 rounded-lg border border-slate-100 p-1.5 text-center text-xs">
                              <div>
                                <span className="text-[10px] text-slate-400 block font-bold">قيمة الشهر</span>
                                <span className="font-bold text-slate-800">{formatCurrency(schedule.amount)}</span>
                              </div>
                              <div className="border-x border-slate-100">
                                <span className="text-[10px] text-slate-400 block font-bold">المدفوع</span>
                                <span className="font-bold text-emerald-700">{formatCurrency(isEffectivelyPaid ? schedule.amount : schedule.paidAmount)}</span>
                              </div>
                              <div>
                                <span className="text-[10px] text-slate-400 block font-bold">المتبقي</span>
                                <span className={`font-black ${remaining > 0 ? 'text-rose-600' : 'text-slate-400'}`}>{formatCurrency(remaining)}</span>
                              </div>
                            </div>

                            {schedule.paidAt && (
                              <div className="text-[11px] text-slate-500 font-semibold flex items-center justify-end gap-1">
                                <CheckCircle2 size={11} className="text-emerald-600" />
                                <span>تاريخ السداد: {formatDateDisplay(schedule.paidAt)}</span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* Desktop Installments Table (>= md) */}
                    <div className={`hidden md:block ${isSingle ? 'flex-1 min-h-0' : 'max-h-[380px]'} overflow-auto desktop-table-scroll`}>
                      <table className="w-full text-right border-collapse text-xs">
                        <thead className="sticky top-0 z-10 bg-slate-100/95 backdrop-blur-sm border-b border-slate-200 text-xs font-black text-slate-700 shadow-2xs">
                          <tr>
                            <th className="py-2.5 px-3.5 text-center w-24">القسط</th>
                            <th className="py-2.5 px-3.5 text-right">تاريخ الاستحقاق</th>
                            <th className="py-2.5 px-3.5 text-right">قيمة الشهر</th>
                            <th className="py-2.5 px-3.5 text-right">المدفوع</th>
                            <th className="py-2.5 px-3.5 text-right">المتبقي</th>
                            <th className="py-2.5 px-3.5 text-center w-28">الحالة</th>
                            <th className="py-2.5 px-3.5 text-right">تاريخ السداد</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {row.schedules.map((schedule) => {
                            const rawRemaining = Math.max(schedule.amount - schedule.paidAmount, 0);
                            const isEffectivelyPaid = schedule.status === 'paid' || rawRemaining <= 1;
                            const isSettledSchedule = !isEffectivelyPaid && (isSettledEarly || (schedule.status as string) === 'settled_early');
                            const remaining = isEffectivelyPaid || isSettledSchedule ? 0 : rawRemaining;
                            const effectiveStatus: InstallmentSchedule['status'] | 'settled_early' = isEffectivelyPaid
                              ? 'paid'
                              : isSettledSchedule
                                ? 'settled_early'
                                : (schedule.status === 'partial' || schedule.paidAmount > 0 ? 'partial' : 'unpaid');
                            const isPaid = effectiveStatus === 'paid' || effectiveStatus === 'settled_early';
                            const isPartial = effectiveStatus === 'partial';

                            return (
                              <tr
                                key={schedule.id}
                                className={`transition-colors hover:bg-slate-50 ${isPaid
                                    ? 'bg-emerald-50/20'
                                    : isPartial
                                      ? 'bg-amber-50/20'
                                      : 'bg-rose-50/15'
                                  }`}
                              >
                                <td className="py-2 px-3.5 text-center">
                                  <span className="inline-block px-2.5 py-0.5 rounded-md bg-slate-100 text-slate-800 font-bold text-xs">
                                    {schedule.label}
                                  </span>
                                </td>
                                <td className="py-2 px-3.5 font-bold text-slate-700">
                                  {formatDateDisplay(schedule.dueDate)}
                                </td>
                                <td className="py-2 px-3.5 font-bold text-slate-800">
                                  {formatCurrency(schedule.amount)}
                                </td>
                                <td className="py-2 px-3.5 font-bold text-emerald-700">
                                  {formatCurrency(isEffectivelyPaid ? schedule.amount : schedule.paidAmount)}
                                </td>
                                <td className={`py-2 px-3.5 font-black ${remaining > 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                                  {formatCurrency(remaining)}
                                </td>
                                <td className="py-2 px-3.5 text-center">
                                  <MonthBadge status={effectiveStatus} />
                                </td>
                                <td className="py-2 px-3.5 text-slate-500 font-medium">
                                  {schedule.paidAt ? formatDateDisplay(schedule.paidAt) : '---'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    {/* Summary footer bar */}
                    <div className="shrink-0 bg-slate-50/90 border-t border-slate-200 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-600">
                      <span>عدد الأقساط: <span className="text-slate-900 font-extrabold">{row.schedules.length} قسط</span></span>
                      {downPayment > 0 && (
                        <span>المقدم: <span className="text-indigo-700 font-extrabold">{formatCurrency(downPayment)}</span></span>
                      )}
                      <span>مسدد الأقساط: <span className="text-emerald-700 font-extrabold">{formatCurrency(financedPaid)}</span></span>
                      <span>إجمالي المسدد: <span className="text-emerald-800 font-extrabold">{formatCurrency(row.paid)}</span></span>
                      <span>إجمالي المتبقي: <span className="text-rose-700 font-extrabold">{formatCurrency(row.remaining)}</span></span>
                    </div>
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB CONTENT: LEGAL */}
      {activeTab === 'legal' && (
        <div className="desktop-table-card animate-in fade-in slide-in-from-bottom-2 duration-300 print:hidden">
          <div className="bg-red-50/80 border-b border-red-100 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0 print:hidden">
            <div>
              <h3 className="text-red-800 font-bold text-base flex items-center gap-2"><Gavel size={18} /> سجل القضايا والنزاعات القانونية</h3>
              <p className="text-red-600 text-xs mt-0.5">هذه القائمة مخصصة للمتابعة القانونية وللمحامي، وتعرض جميع العملاء الذين تم إحالتهم للقضاء.</p>
            </div>
            <button onClick={() => {
              setPrintingInvoice(null);
              setPrintingLegalReport(true);
              setTimeout(async () => {
                const electronApi = (window as unknown as {
                  electronAPI?: { printPreviewCurrent?: (payload?: { title?: string }) => Promise<unknown> };
                }).electronAPI;
                if (electronApi?.printPreviewCurrent) {
                  await electronApi.printPreviewCurrent({ title: 'كشف المحامي - شركة المتحدة' });
                } else {
                  window.print();
                }
                setPrintingLegalReport(false);
              }, 300);
            }} className="h-9 px-4 bg-red-700 text-white rounded-xl hover:bg-red-800 flex items-center justify-center gap-2 font-bold text-xs shadow-sm transition-all whitespace-nowrap w-full sm:w-auto">
              <Printer size={15} />
              طباعة كشف المحامي
            </button>
          </div>

          {/* Mobile Cards View (< md) */}
          <div className="md:hidden flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5 custom-scrollbar">
            {suedCustomersList.length === 0 ? (
              <div className="py-12 px-4 text-center text-slate-400 flex flex-col items-center justify-center">
                <CheckCircle2 size={36} className="text-slate-300 mb-3" />
                <p className="font-bold text-sm text-slate-700">لا يوجد أي عملاء في الشئون القانونية حالياً</p>
              </div>
            ) : (
              suedCustomersList.map((customer) => {
                const rawDate = (customer as any).suedDate || (customer as any).sued_date || (customer as any).createdAt;
                const formatted = formatDateDisplay(rawDate);

                return (
                  <div key={`mob-legal-${customer.id}`} className="bg-white border border-red-200/80 rounded-2xl p-3.5 shadow-2xs space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-full bg-red-100 flex items-center justify-center text-red-600 shrink-0 mt-0.5">
                          <Gavel size={14} />
                        </div>
                        <div className="min-w-0">
                          <p className="font-black text-slate-900 text-sm leading-snug break-words">{customer.name}</p>
                          <span className="text-[11px] text-slate-500 font-bold">
                            الفواتير: <span className="text-slate-800 font-black">{customer.invoicesCount}</span>
                            {formatted && formatted !== '-' && ` • الإحالة: ${formatted}`}
                          </span>
                        </div>
                      </div>

                      <div className="text-left shrink-0">
                        <p className="font-black text-red-600 text-sm">{formatCurrency(customer.totalDebt)}</p>
                        <p className="text-[10px] text-red-500 font-bold">المديونية</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
                      {customer.phone && (
                        <a
                          href={`tel:${customer.phone}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 font-mono font-bold text-xs transition-colors"
                          title="اتصال مباشر بالعميل"
                        >
                          <Phone size={12} className="text-emerald-600 shrink-0" />
                          <span dir="ltr">{customer.phone}</span>
                        </a>
                      )}

                      {hasPermission(user, 'sales:write') && (
                        <button
                          type="button"
                          onClick={() => handleToggleLegalCustomer(customer.id, false)}
                          className="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-700 hover:bg-emerald-100 text-xs font-bold border border-emerald-200 transition-colors inline-flex items-center gap-1 mr-auto"
                        >
                          <CheckCircle2 size={13} />
                          إلغاء النزاع
                        </button>
                      )}
                    </div>

                    {customer.address && customer.address !== '-' && (
                      <div className="flex items-start gap-1.5 text-xs text-slate-600 bg-slate-50 rounded-lg px-2.5 py-1.5">
                        <MapPin size={13} className="text-slate-400 shrink-0 mt-0.5" />
                        <span className="leading-relaxed break-words">{customer.address}</span>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Desktop Table (>= md) */}
          <div className="hidden md:block desktop-table-scroll">
            <table className="w-full bg-white border-collapse">
              <thead className="desktop-sticky-header">
                <tr>
                  <th className="px-4 py-3 text-right">اسم العميل</th>
                  <th className="px-4 py-3 text-right">رقم الهاتف</th>
                  <th className="px-4 py-3 text-right">العنوان</th>
                  <th className="px-4 py-3 text-center">الفواتير</th>
                  <th className="px-4 py-3 text-center">تاريخ الإحالة</th>
                  <th className="px-4 py-3 text-center">المديونية</th>
                  <th className="px-4 py-3 text-center">الإجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {suedCustomersList.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-5 py-16 text-center text-slate-400">
                      <div className="flex flex-col items-center justify-center min-h-[220px]">
                        <CheckCircle2 size={40} className="text-slate-300 mb-3" />
                        <p className="font-bold text-sm text-slate-700">لا يوجد أي عملاء في الشئون القانونية حالياً</p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  suedCustomersList.map((customer) => (
                    <tr key={customer.id} className="hover:bg-red-50/50 transition-colors">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <div className="w-7 h-7 rounded-full bg-red-100 flex items-center justify-center text-red-600 shrink-0">
                            <Gavel size={13} />
                          </div>
                          <span className="font-bold text-slate-900 text-xs md:text-sm">{customer.name}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs md:text-sm font-semibold text-slate-700">{customer.phone}</td>
                      <td className="px-4 py-3 text-xs md:text-sm text-slate-600 truncate max-w-[200px]">{customer.address}</td>
                      <td className="px-4 py-3 text-center">
                        <span className="bg-slate-100 text-slate-700 font-bold px-2.5 py-0.5 rounded-lg text-xs">{customer.invoicesCount}</span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        {(() => {
                          const rawDate = (customer as any).suedDate || (customer as any).sued_date
                            || (customer as any).createdAt;
                          const formatted = formatDateDisplay(rawDate);
                          return formatted && formatted !== '-' ? (
                            <span className="font-bold text-slate-800 text-xs">{formatted}</span>
                          ) : <span className="text-slate-400">-</span>;
                        })()}
                      </td>
                      <td className="px-4 py-3 text-center font-black text-red-600 text-sm md:text-base">
                        {formatCurrency(customer.totalDebt)}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {hasPermission(user, 'sales:write') && (
                          <button
                            onClick={() => handleToggleLegalCustomer(customer.id, false)}
                            className="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-700 hover:bg-emerald-100 text-xs font-bold border border-emerald-200 transition-colors inline-flex items-center gap-1"
                            title="إلغاء التحويل من الشئون القانونية"
                          >
                            <CheckCircle2 size={13} />
                            إلغاء النزاع
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {suedCustomersList.length > 0 && (
            <div className="erp-status-bar shrink-0">
              <div className="font-bold text-slate-700">
                إجمالي عملاء الشئون القانونية: <span className="text-slate-900 font-black mx-1">{suedCustomersList.length}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs font-bold text-slate-500">إجمالي الديون المعلقة بالنزاعات:</span>
                <span className="text-sm md:text-base font-black text-red-700">{formatCurrency(suedCustomersList.reduce((s, c) => s + c.totalDebt, 0))}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>

    {/* Small Customer Details Modal ("صفحة صغيرة") */}
    <CustomerDetailsModal
      isOpen={Boolean(selectedCustomerModal)}
      onClose={() => setSelectedCustomerModal(null)}
      customerGroup={selectedCustomerModal}
      sales={sales}
      customerMap={customerMap}
      settings={settings}
      dueStatusFilter={dueStatusFilter}
      onPrint={handlePrint}
    />

    {/* PRINTABLE INVOICE STATEMENT */}
    {printingInvoice ? (
      <div className="invoice-page">
        <PrintableView invoice={printingInvoice} settings={settings} />
      </div>
    ) : printingLegalReport || activeTab === 'legal' ? (
      /* PRINTABLE LEGAL AFFAIRS / LAWYER REPORT */
      <div className="hidden print:block bg-white text-slate-900 w-full text-right" dir="rtl">
        <div className="flex justify-between items-start border-b-2 border-slate-900 pb-3 mb-4">
          <div>
            <h1 className="text-2xl font-black text-slate-900 mb-0.5">{settings.companyName}</h1>
            <p className="text-slate-600 text-xs">{settings.companyAddress} | {settings.companyPhone}</p>
          </div>
          <div className="text-left">
            <h2 className="text-xl font-bold text-red-800 border-b-2 border-red-700 pb-0.5 mb-1 inline-block">كشف قضايا العملاء المحالين للشئون القانونية (كشف المحامي)</h2>
            <p className="text-slate-500 font-semibold text-[10px]">تاريخ الاستخراج والطباعة: {formatDateDisplay(new Date())}</p>
          </div>
        </div>

        <table className="w-full text-right border-collapse text-xs">
          <thead>
            <tr className="border-b-2 border-slate-800 bg-slate-100 text-slate-900 font-bold">
              <th className="p-2 w-8 text-center">#</th>
              <th className="p-2 text-right">اسم العميل</th>
              <th className="p-2 text-right">رقم الهاتف</th>
              <th className="p-2 text-right">العنوان</th>
              <th className="p-2 text-center w-20">عدد الفواتير</th>
              <th className="p-2 text-center w-28">تاريخ الإحالة</th>
              <th className="p-2 text-center w-36">إجمالي المديونية المعلقة</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-300">
            {suedCustomersList.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-6 text-center text-slate-500 font-bold">
                  لا يوجد أي عملاء محالين للشئون القانونية حالياً.
                </td>
              </tr>
            ) : (
              suedCustomersList.map((customer, idx) => (
                <tr key={customer.id} className="border-b border-slate-200">
                  <td className="p-2 text-center font-bold text-slate-700">{idx + 1}</td>
                  <td className="p-2 font-bold text-slate-900">{customer.name}</td>
                  <td className="p-2 text-slate-700 text-xs font-semibold">{customer.phone}</td>
                  <td className="p-2 text-slate-600 text-xs">{customer.address || '-'}</td>
                  <td className="p-2 text-center font-bold text-slate-800">{customer.invoicesCount}</td>
                  <td className="p-2 text-center text-xs text-slate-600">
                    {formatDateDisplay((customer as any).suedDate || (customer as any).sued_date || (customer as any).createdAt)}
                  </td>
                  <td className="p-2 text-center font-black text-red-700">{formatCurrency(customer.totalDebt)}</td>
                </tr>
              ))
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-900 bg-slate-50 font-bold">
              <td colSpan={4} className="p-2 text-right">إجمالي عدد العملاء المحالين للقضاء: {suedCustomersList.length} عميل</td>
              <td colSpan={3} className="p-2 text-center text-sm font-black text-red-800">
                إجمالي المديونية المعلقة: {formatCurrency(suedCustomersList.reduce((s, c) => s + c.totalDebt, 0))}
              </td>
            </tr>
          </tfoot>
        </table>

        <div className="mt-8 pt-4 border-t border-slate-300 flex justify-between items-center text-xs text-slate-600">
          <div>توقيع واستلام المحامي: ................................................</div>
          <div>اعتماد الإدارة: ................................................</div>
        </div>
      </div>
    ) : (
      /* PRINTABLE ALL DUE CUSTOMERS (MULTIPLE PAGES) */
      <div className="due-print-page hidden print:block bg-white text-slate-900 w-full text-right" dir="rtl">
        <style>{`
            @page {
              size: A4 portrait;
              margin: 7mm 6mm;
            }
            @media print {
              body {
                margin: 0;
                padding: 0;
                background: #fff;
                -webkit-print-color-adjust: exact !important;
                print-color-adjust: exact !important;
              }
              .due-print-grid {
                display: grid !important;
                grid-template-columns: repeat(2, 1fr) !important;
                gap: 6.5px !important;
                width: 100% !important;
              }
              .due-card {
                border: 1px solid #cbd5e1 !important;
                border-radius: 6px !important;
                padding: 6.5px 8.5px !important;
                page-break-inside: avoid !important;
                break-inside: avoid !important;
                background: #fff !important;
                display: flex !important;
                flex-direction: column !important;
                justify-content: space-between !important;
                gap: 3.5px !important;
                box-shadow: none !important;
              }
              .due-card-header {
                border-bottom: 1px solid #e2e8f0 !important;
                padding-bottom: 3.5px !important;
                margin-bottom: 1px !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: baseline !important;
              }
              .due-card-title {
                font-weight: 900 !important;
                font-size: 12.5px !important;
                color: #0f172a !important;
                white-space: nowrap !important;
                overflow: hidden !important;
                text-overflow: ellipsis !important;
                flex: 1 !important;
                padding-left: 4px !important;
              }
              .due-card-phone {
                font-weight: 800 !important;
                font-size: 11px !important;
                color: #0284c7 !important;
                direction: ltr !important;
                white-space: nowrap !important;
              }
              .due-card-body {
                display: flex !important;
                flex-direction: column !important;
                gap: 3.5px !important;
              }
              .due-amount-banner {
                background: #f8fafc !important;
                border: 1px solid #e2e8f0 !important;
                border-radius: 4px !important;
                padding: 3.5px 7px !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
              }
              .due-amount-banner-unpaid {
                border-right: 3px solid #dc2626 !important;
              }
              .due-amount-banner-paid {
                border-right: 3px solid #16a34a !important;
              }
              .due-amount-main {
                display: flex !important;
                align-items: baseline !important;
                gap: 4px !important;
              }
              .due-amount-label {
                font-size: 10px !important;
                font-weight: 700 !important;
                color: #475569 !important;
              }
              .due-amount-value {
                font-size: 13px !important;
                font-weight: 900 !important;
              }
              .due-amount-side {
                text-align: left !important;
                font-size: 9.5px !important;
                color: #64748b !important;
                font-weight: 700 !important;
              }
              .due-contract-rem {
                color: #475569 !important;
                font-weight: 800 !important;
              }
              .due-info-line {
                display: flex !important;
                align-items: flex-start !important;
                gap: 4px !important;
                font-size: 10px !important;
                line-height: 1.35 !important;
              }
              .due-info-tag {
                font-weight: 800 !important;
                color: #475569 !important;
                white-space: nowrap !important;
                min-width: 44px !important;
              }
              .due-info-val {
                color: #1e293b !important;
                font-weight: 600 !important;
                flex: 1 !important;
              }
              .due-guarantor-strong {
                font-weight: 800 !important;
                color: #0f172a !important;
              }
              .due-guarantor-phone {
                color: #0284c7 !important;
                direction: ltr !important;
                font-weight: 700 !important;
                margin-right: 2px !important;
              }
              .due-installments-strip {
                background: #f1f5f9 !important;
                border-radius: 3px !important;
                padding: 2.5px 6px !important;
                font-size: 9.5px !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                color: #334155 !important;
                font-weight: 700 !important;
              }
              .due-card-footer {
                border-top: 1px dashed #cbd5e1 !important;
                padding-top: 3.5px !important;
                margin-top: 1px !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                font-size: 9.5px !important;
              }
              .due-notes-area {
                display: flex !important;
                align-items: center !important;
              }
              .due-notes-label {
                font-weight: 900 !important;
                color: #1e293b !important;
                font-size: 10px !important;
              }
              .due-lastpay-area {
                font-size: 9.5px !important;
                color: #475569 !important;
                font-weight: 600 !important;
              }
              .due-lastpay-area b {
                color: #0f172a !important;
                font-weight: 800 !important;
              }
            }
          `}</style>

        {/* Header of the full report */}
        <div className="flex justify-between items-start border-b-2 border-slate-800 pb-3 mb-4">
          <div>
            <h1 className="text-3xl font-black text-slate-900 mb-0.5">{settings.companyName}</h1>
            <p className="text-slate-600 text-xs">{settings.companyAddress} | {settings.companyPhone}</p>
          </div>
          <div className="text-left">
            <h2 className="text-2xl font-bold text-slate-800 border-b border-slate-300 pb-0.5 mb-0.5 inline-block">
              {dueStatusFilter === 'paid' ? 'كشف الأقساط المحصلة (المسددة)' : dueStatusFilter === 'all' ? 'كشف التحصيل والمتابعة الشامل' : 'كشف التحصيل والمتابعة (المستحق)'}
            </h2>
            <p className="text-slate-500 font-semibold text-[10px]">من {formatDateDisplay(dueFromDate)} إلى {formatDateDisplay(dueToDate)} | تاريخ الطباعة: {formatDateDisplay(new Date())}</p>
          </div>
        </div>

        {groupedDueRows.length === 0 ? (
          <div className="p-12 text-center text-slate-500">لا توجد أقساط مطابقة للفترة المحددة.</div>
        ) : (
          <div className="due-print-grid">
            {groupedDueRows.map((group, idx) => {
              const totalRemaining = group.reduce((sum, r) => sum + r.remainingAmount, 0);
              const totalPaid = group.reduce((sum, r) => sum + (r.paidAmount || 0), 0);
              const isPaidMode = dueStatusFilter === 'paid' || (dueStatusFilter === 'all' && totalRemaining === 0);
              const firstRow = group[0];
              const activeGuarantors = firstRow.guarantors.filter(g => g && g.name);
              const lastPayment = firstRow.lastPaymentDate ? formatDateDisplay(firstRow.lastPaymentDate) : 'لا يوجد سداد سابق';
              const dueDateStr = group
                .map((r) => {
                  const totalInst =
                    r.totalInstallments ||
                    rows.find((row) => row.saleId === r.saleId)?.schedules.length ||
                    0;
                  return `${r.installmentLabel}${totalInst > 0 ? ` من ${totalInst}` : ''} (${formatDateDisplay(r.dueDate)})`;
                })
                .join(' ، ');

              return (
                <div key={idx} className="due-card">
                  {/* Header: Customer Name and Phone */}
                  <div className="due-card-header">
                    <span className="due-card-title">{idx + 1}. {firstRow.customerName}</span>
                    <span className="due-card-phone">{firstRow.customerPhone || '---'}</span>
                  </div>

                  <div className="due-card-body">
                    {/* Highlight Banner: Due Amount & Contract Remaining */}
                    <div className={`due-amount-banner ${isPaidMode ? 'due-amount-banner-paid' : 'due-amount-banner-unpaid'}`}>
                      <div className="due-amount-main">
                        <span className="due-amount-label">
                          {isPaidMode ? 'المبلغ المحصل:' : 'القسط المستحق:'}
                        </span>
                        <span className={`due-amount-value ${isPaidMode ? 'text-emerald-700' : 'text-red-700'}`}>
                          {formatCurrency(isPaidMode ? (totalPaid > 0 ? totalPaid : group.reduce((sum, r) => sum + r.installmentAmount, 0)) : totalRemaining)}
                        </span>
                      </div>
                      <div className="due-amount-side">
                        {firstRow.totalInvoiceRemaining !== undefined && firstRow.totalInvoiceRemaining > totalRemaining ? (
                          <span>متبقي العقد: <span className="due-contract-rem">{formatCurrency(firstRow.totalInvoiceRemaining)}</span></span>
                        ) : (
                          <span>فاتورة: <b>{firstRow.invoiceNumber || '---'}</b></span>
                        )}
                      </div>
                    </div>

                    {/* Prominent Guarantors */}
                    <div className="due-info-line">
                      <span className="due-info-tag">الضامن:</span>
                      <span className="due-info-val">
                        {activeGuarantors.length > 0 ? (
                          activeGuarantors.map((g, gIdx) => (
                            <span key={gIdx} className="inline-block ml-2">
                              <span className="due-guarantor-strong">{g!.name}</span>
                              {g!.phone && <span className="due-guarantor-phone"> ({g!.phone})</span>}
                            </span>
                          ))
                        ) : (
                          <span className="text-slate-400">لا يوجد ضامن مسجل</span>
                        )}
                      </span>
                    </div>

                    {/* Customer Address */}
                    <div className="due-info-line">
                      <span className="due-info-tag">العنوان:</span>
                      <span className="due-info-val">{firstRow.customerAddress || '---'}</span>
                    </div>

                    {/* Installments strip */}
                    <div className="due-installments-strip">
                      <span>{dueDateStr}</span>
                      <span>المندوب: <b>{firstRow.salesRepName || 'غير محدد'}</b></span>
                    </div>
                  </div>

                  {/* Footer: Notes on Right (no box, no line, open space), Last Payment on Left */}
                  <div className="due-card-footer">
                    <div className="due-notes-area">
                      <span className="due-notes-label">ملاحظات:</span>
                    </div>
                    <div className="due-lastpay-area">
                      <span>آخر سداد: <b>{lastPayment}</b></span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Overall Report Footer */}
        <div className="mt-6 pt-3 border-t border-slate-400 flex justify-between items-center text-xs font-bold">
          <div>
            <p>عدد العملاء المستحقين: <span className="text-slate-900 font-black">{groupedDueRows.length} عميل</span></p>
            <p className="mt-0.5">إجمالي الأقساط المطلوبة: <span className="text-red-700 font-black text-sm">{formatCurrency(dueTotalInPeriod)}</span></p>
          </div>
          {settings.invoiceFooter && (
            <div className="text-left text-[10px] text-slate-500 font-normal">
              <p>{settings.invoiceFooter}</p>
              <p className="mt-0.5">تم الاستخراج من نظام {settings.companyName}</p>
            </div>
          )}
        </div>
      </div>
    )}

    {/* Quick Installment Note Modal */}
    {noteModalRow && (
      <div
        className="fixed inset-0 z-[60] bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 print:hidden"
        onClick={() => !isSavingNote && setNoteModalRow(null)}
      >
        <div
          className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden animate-in fade-in zoom-in-95 duration-150"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-slate-50 border-b border-slate-200 px-5 py-3.5 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center">
                <MessageSquare size={16} />
              </div>
              <div>
                <h3 className="text-sm font-black text-slate-800">ملاحظة متابعة القسط</h3>
                <p className="text-xs text-slate-500 font-semibold">
                  {noteModalRow.customerName} — {noteModalRow.installmentLabel} ({formatDateDisplay(noteModalRow.dueDate)})
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setNoteModalRow(null)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 transition-colors"
            >
              <X size={16} />
            </button>
          </div>

          <div className="p-5 space-y-4">
            {/* Scope Toggle */}
            <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-slate-100 border border-slate-200/80">
              <button
                type="button"
                onClick={() => {
                  setNoteScope('installment');
                  if (noteModalRow.notes !== undefined) {
                    setNoteDraft(noteModalRow.notes || '');
                  }
                }}
                className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${noteScope === 'installment'
                    ? 'bg-white text-amber-800 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                  }`}
              >
                <MessageSquare size={13} className={noteScope === 'installment' ? 'text-amber-600' : 'text-slate-400'} />
                <span>هذا القسط فقط</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setNoteScope('invoice');
                  if (noteModalRow.invoiceNote !== undefined) {
                    setNoteDraft(noteModalRow.invoiceNote || '');
                  }
                }}
                className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${noteScope === 'invoice'
                    ? 'bg-white text-blue-800 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                  }`}
              >
                <Pin size={13} className={noteScope === 'invoice' ? 'text-blue-600' : 'text-slate-400'} />
                <span>تثبيت على الفاتورة</span>
              </button>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">نص الملاحظة:</label>
              <textarea
                rows={3}
                maxLength={250}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder={
                  noteScope === 'invoice'
                    ? 'مثال: بيقبض يوم 10 من كل شهر أو هيدفع 3 شهور مع بعض...'
                    : 'مثال: العميل هيتأخر ليوم 8...'
                }
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 resize-none"
                autoFocus
              />
              <p className={`text-[11px] mt-1 font-medium ${noteScope === 'invoice' ? 'text-blue-600' : 'text-slate-400'}`}>
                {noteScope === 'invoice'
                  ? '📌 ستظل هذه الملاحظة مثبتة على الفاتورة في كل الشهور حتى انتهاء سداد الفاتورة بالكامل.'
                  : '💬 تُحذف هذه الملاحظة تلقائياً بمجرد سداد هذا القسط بالكامل.'}
              </p>
            </div>
          </div>

          <div className="bg-slate-50 border-t border-slate-200 px-5 py-3 flex items-center justify-between gap-2">
            {(noteScope === 'invoice' ? noteModalRow.invoiceNote : noteModalRow.notes) ? (
              <button
                type="button"
                disabled={isSavingNote}
                onClick={() => handleSaveInstallmentNote('')}
                className="px-3 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <Trash2 size={14} />
                <span>مسح الملاحظة</span>
              </button>
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isSavingNote}
                onClick={() => setNoteModalRow(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-xs font-bold transition-colors"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={isSavingNote}
                onClick={() => handleSaveInstallmentNote(noteDraft)}
                className="px-4 py-2 rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50"
              >
                <Save size={14} />
                <span>{isSavingNote ? 'جاري الحفظ...' : 'حفظ الملاحظة'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
  </>
);
}

function StatCard({ label, value, tone }: { label: string; value: string; tone: 'red' | 'amber' | 'slate' }) {
  const toneClass = {
    red: 'bg-red-50 text-red-700 border-red-100',
    amber: 'bg-amber-50 text-amber-700 border-amber-100',
    slate: 'bg-slate-50 text-slate-700 border-slate-200',
  }[tone];

  return (
    <div className={`rounded-xl border px-5 py-4 shadow-sm ${toneClass}`}>
      <p className="text-sm font-medium opacity-80">{label}</p>
      <p className="mt-1 font-bold text-2xl"><CurrencyText value={value} /></p>
    </div>
  );
}

function SmallStat({
  label,
  value,
  tone = 'slate',
}: {
  label: string;
  value: string;
  tone?: 'slate' | 'green' | 'red';
}) {
  const toneClass = {
    slate: 'bg-slate-50 text-slate-700 border border-slate-100',
    green: 'bg-emerald-50 text-emerald-700 border border-emerald-100',
    red: 'bg-red-50 text-red-700 border border-red-100',
  }[tone];

  return (
    <div className={`rounded-xl px-4 py-3 text-center ${toneClass}`}>
      <p className="text-sm opacity-80 font-medium mb-1">{label}</p>
      <p className="font-bold text-base"><CurrencyText value={value} /></p>
    </div>
  );
}

function Badge({ children }: { children: React.ReactNode }) {
  return <span className="rounded-lg bg-slate-100 border border-slate-200 px-3 py-1.5 font-bold text-slate-700 shadow-sm text-xs">{children}</span>;
}

function MonthBadge({ status }: { status: InstallmentSchedule['status'] | 'settled_early' }) {
  const labels: Record<string, string> = {
    paid: 'مدفوع',
    settled_early: 'تسوية مبكرة',
    partial: 'جزئي',
    unpaid: 'غير مدفوع',
  };

  const styles: Record<string, string> = {
    paid: 'bg-emerald-100 text-emerald-700',
    settled_early: 'bg-indigo-100 text-indigo-700',
    partial: 'bg-amber-100 text-amber-700',
    unpaid: 'bg-rose-100 text-rose-700',
  };

  const icons: Record<string, React.ReactNode> = {
    paid: <CheckCircle2 size={14} />,
    settled_early: <CheckCircle2 size={14} />,
    partial: <Clock3 size={14} />,
    unpaid: <AlertTriangle size={14} />,
  };

  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-bold ${styles[status] || styles.unpaid}`}>
      {icons[status] || icons.unpaid}
      {labels[status] || labels.unpaid}
    </span>
  );
}

function MonthRow({ icon, label, value, highlightValue }: { icon: React.ReactNode; label: string; value: string, highlightValue?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="flex items-center gap-2 text-slate-500">
        {icon}
        {label}
      </span>
      <span className={`font-bold text-base ${highlightValue ? 'text-red-600' : 'text-slate-700'}`}>{value}</span>
    </div>
  );
}

function PrintableView({ invoice, settings }: { invoice: CollectionInvoiceView, settings: Setting }) {
  const formatCurrency = (amount: number) => formatWholeCurrency(amount, settings.currency);

  const hasGuarantor = invoice.guarantors.some(g => g && g.name);

  return (
    <div className="hidden print:block bg-white text-slate-900 w-full text-right" dir="rtl">
      <div className="print-container w-full">
        {/* Header */}
        <div className="flex justify-between items-start border-b-2 border-slate-900 pb-3 mb-4">
          <div>
            <h1 className="text-2xl font-black text-slate-900 mb-1">{settings.companyName}</h1>
            <p className="text-slate-600 text-xs">{settings.companyAddress}</p>
            <p className="text-slate-700 font-bold text-xs">{settings.companyPhone}</p>
          </div>
          <div className="text-left">
            <h2 className="text-xl font-bold text-slate-900 border-b-2 border-slate-800 pb-1 mb-1 inline-block">كشف حساب عميل</h2>
            <p className="text-slate-600 font-bold text-xs">تاريخ الطباعة: {formatDateDisplay(new Date())}</p>
            <p className="text-slate-600 font-bold text-xs">رقم الفاتورة: {invoice.invoiceNumber}</p>
            {invoice.salesRepName && (
              <p className="text-sky-700 font-bold text-xs">المندوب: {invoice.salesRepName}</p>
            )}
          </div>
        </div>

        {/* Customer & Guarantor Info */}
        <div className="flex flex-col gap-2 mb-4">
          <div className="border border-slate-300 p-3 rounded-lg bg-slate-50/70">
            <h3 className="font-bold text-sm mb-2 text-slate-800 border-b border-slate-200 pb-1">بيانات العميل</h3>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <p><span className="font-bold text-slate-600 inline-block ml-1">اسم العميل:</span> {invoice.customerName}</p>
              <p><span className="font-bold text-slate-600 inline-block ml-1">رقم الهاتف:</span> {invoice.customerPhone}</p>
              {invoice.customerAddress && (
                <p className="col-span-2"><span className="font-bold text-slate-600 inline-block ml-1">العنوان:</span> {invoice.customerAddress}</p>
              )}
            </div>
            {hasGuarantor && (
              <div className="border-t border-slate-200 pt-2 mt-2 text-xs">
                <span className="font-bold text-slate-700 inline-block ml-1">بيانات الضامن:</span>
                <span className="text-slate-800 font-medium">
                  {invoice.guarantors
                    .filter((g) => g && g.name)
                    .map((g) => `${g!.name} (${g!.phone || 'بدون هاتف'}${g!.nationalId ? ` - رقم قومي: ${g!.nationalId}` : ''})`)
                    .join(' | ')}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Financial Summary */}
        {(() => {
          const printSchedulesSum = invoice.schedules.reduce((sum, s) => sum + Number(s.amount || 0), 0);
          const printDownPayment =
            Number(invoice.downPayment || 0) > 0
              ? Number(invoice.downPayment || 0)
              : invoice.paymentMethod === 'installment' && invoice.total - printSchedulesSum > 1
                ? Math.round(invoice.total - printSchedulesSum)
                : 0;
          const printInstallmentsPaid = Math.max(invoice.paid - printDownPayment, 0);
          return (
            <>
              <div className={`grid ${printDownPayment > 0 ? 'grid-cols-4' : 'grid-cols-3'} gap-3 mb-4`}>
                <div className="border-2 border-slate-800 p-2 text-center rounded-lg bg-slate-50">
                  <p className="text-slate-600 font-bold mb-1 text-xs">إجمالي الفاتورة</p>
                  <p className="text-lg font-black text-slate-900">{formatCurrency(invoice.total)}</p>
                </div>
                {printDownPayment > 0 && (
                  <div className="border-2 border-indigo-700 p-2 text-center rounded-lg bg-indigo-50">
                    <p className="text-indigo-700 font-bold mb-1 text-xs">المقدم (دفعة التعاقد)</p>
                    <p className="text-lg font-black text-indigo-800">{formatCurrency(printDownPayment)}</p>
                  </div>
                )}
                <div className="border-2 border-emerald-700 p-2 text-center rounded-lg bg-emerald-50">
                  <p className="text-emerald-700 font-bold mb-1 text-xs">إجمالي المسدد</p>
                  <p className="text-lg font-black text-emerald-800">{formatCurrency(invoice.paid)}</p>
                  {printDownPayment > 0 && (
                    <p className="text-[10px] font-bold text-emerald-700 mt-0.5">
                      (مقدم + أقساط: {formatCurrency(printInstallmentsPaid)})
                    </p>
                  )}
                </div>
                <div className="border-2 border-red-700 p-2 text-center rounded-lg bg-red-50">
                  <p className="text-red-700 font-bold mb-1 text-xs">إجمالي المتبقي</p>
                  <p className="text-lg font-black text-red-800">{formatCurrency(invoice.remaining)}</p>
                </div>
              </div>

              {/* Installments Table */}
              <div className="mb-4">
                <h3 className="font-bold text-sm mb-2 text-slate-900 border-b-2 border-slate-800 pb-1 inline-block">سجل الأقساط والدفعات التفصيلي</h3>
                <table className="w-full text-right border-collapse border border-slate-300 text-xs">
                  <thead>
                    <tr className="bg-slate-100 text-slate-900 font-bold">
                      <th className="border border-slate-300 px-2 py-1.5 font-bold">البيان</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">الاستحقاق</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">تاريخ الدفع</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">المبلغ</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">المدفوع</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">المتبقي</th>
                      <th className="border border-slate-300 px-2 py-1.5 font-bold text-center">الحالة</th>
                    </tr>
                  </thead>
                  <tbody>
                    {printDownPayment > 0 && (
                      <tr className="bg-indigo-50/70">
                        <td className="border border-slate-300 px-2 py-1.5 font-bold text-indigo-900 text-xs">المقدم (دفعة التعاقد)</td>
                        <td className="border border-slate-300 px-2 py-1.5 whitespace-nowrap text-xs text-center">{formatDateDisplay(invoice.saleDate)}</td>
                        <td className="border border-slate-300 px-2 py-1.5 whitespace-nowrap text-xs text-center">{formatDateDisplay(invoice.saleDate)}</td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center text-xs font-bold text-indigo-900">{formatCurrency(printDownPayment)}</td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center text-emerald-700 font-bold text-xs">{formatCurrency(printDownPayment)}</td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center text-slate-600 font-bold text-xs">{formatCurrency(0)}</td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center font-bold text-indigo-800 text-xs">مدفوع</td>
                      </tr>
                    )}
                    {invoice.schedules.map((schedule) => {
                      const rawRemaining = Math.max(schedule.amount - schedule.paidAmount, 0);
                      const isSettledRow =
                        (invoice.status === 'settled_early' || (schedule.status as string) === 'settled_early') &&
                        schedule.status !== 'paid' &&
                        rawRemaining > 1;
                      const remaining = isSettledRow ? 0 : rawRemaining;
                      const statusLabel =
                        schedule.status === 'paid' || rawRemaining <= 1
                          ? 'مدفوع'
                          : isSettledRow
                            ? 'تسوية مبكرة'
                            : schedule.status === 'partial'
                              ? 'جزئي'
                              : 'غير مدفوع';
                      return (
                        <tr key={schedule.id} className="even:bg-slate-50">
                          <td className="border border-slate-300 px-2 py-1.5 font-semibold text-xs">{schedule.label}</td>
                          <td className="border border-slate-300 px-2 py-1.5 whitespace-nowrap text-xs text-center">{formatDateDisplay(schedule.dueDate)}</td>
                          <td className="border border-slate-300 px-2 py-1.5 whitespace-nowrap text-xs text-center">{formatDateDisplay(schedule.paidAt)}</td>
                          <td className="border border-slate-300 px-2 py-1.5 text-center text-xs font-semibold">{formatCurrency(schedule.amount)}</td>
                          <td className="border border-slate-300 px-2 py-1.5 text-center text-emerald-700 font-bold text-xs">{formatCurrency(schedule.paidAmount)}</td>
                          <td className="border border-slate-300 px-2 py-1.5 text-center text-red-700 font-bold text-xs">{formatCurrency(remaining)}</td>
                          <td className="border border-slate-300 px-2 py-1.5 text-center font-bold text-xs">{statusLabel}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          );
        })()}

        {/* Footer */}
        <div className="mt-6 text-center text-xs text-slate-500 border-t border-slate-300 pt-3 pb-2">
          {settings.invoiceFooter && <p className="mb-1 font-bold">{settings.invoiceFooter}</p>}
          <p>تم استخراج هذا الكشف من نظام {settings.companyName} للتقسيط</p>
        </div>
      </div>
    </div>
  );
}

interface CustomerDetailsModalProps {
  isOpen: boolean;
  onClose: () => void;
  customerGroup: DueCustomerRow[] | null;
  sales: Sale[];
  customerMap: Map<string, Customer>;
  settings: Setting;
  dueStatusFilter: 'unpaid' | 'paid' | 'all';
  onPrint?: (invoice: CollectionInvoiceView) => void;
}

function CustomerDetailsModal({
  isOpen,
  onClose,
  customerGroup,
  sales,
  customerMap,
  settings,
  dueStatusFilter,
  onPrint,
}: CustomerDetailsModalProps) {
  const [activeTab, setActiveTab] = useState<'period' | 'all'>('period');
  const [loadedFullSale, setLoadedFullSale] = useState<Sale | null>(null);
  const targetSaleId = customerGroup?.[0]?.saleId || '';

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoadedFullSale(null);
    if (!isOpen || !targetSaleId || !isApiMode()) return;

    const existing = sales.find((s) => s.id === targetSaleId);
    if (existing?.items && existing.items.length > 0 && existing.guarantorRecords) return;

    api.getSale(targetSaleId)
      .then((fullSale) => {
        if (!cancelled && fullSale) {
          setLoadedFullSale(fullSale);
        }
      })
      .catch(() => { });

    return () => {
      cancelled = true;
    };
  }, [isOpen, targetSaleId, sales]);

  if (!isOpen || !customerGroup || customerGroup.length === 0) return null;

  const primaryRow = customerGroup[0];
  const matchedSale = loadedFullSale || sales.find((s) => s.id === primaryRow.saleId);
  const matchedCustomer = customerMap.get(primaryRow.customerId || matchedSale?.customerId || '');

  // Calculate totals
  const periodInstallments = customerGroup;
  const allSchedules = matchedSale?.financing?.schedules || customerGroup.map((r, i) => ({
    id: `${r.saleId}-${i}`,
    monthIndex: i + 1,
    dueDate: r.dueDate,
    amount: r.installmentAmount,
    paidAmount: r.paidAmount || (r.status === 'paid' ? r.installmentAmount : 0),
    remainingAmount: r.remainingAmount,
    status: r.status,
    paidAt: r.paidAt || r.lastPaymentDate,
    label: r.installmentLabel,
  }));

  const totalPeriodDue = periodInstallments.reduce((sum, r) => sum + r.remainingAmount, 0);
  const totalPeriodAmount = periodInstallments.reduce((sum, r) => sum + r.installmentAmount, 0);
  const totalPeriodPaid = periodInstallments.reduce((sum, r) => sum + (r.paidAmount || (r.status === 'paid' ? r.installmentAmount : 0)), 0);

  const contractTotal = matchedSale ? matchedSale.total : (primaryRow.totalInvoiceRemaining ? primaryRow.totalInvoiceRemaining + totalPeriodPaid : totalPeriodAmount);
  const contractRemaining = matchedSale ? matchedSale.remaining : (primaryRow.totalInvoiceRemaining ?? totalPeriodDue);
  const contractPaid = matchedSale ? matchedSale.paid : Math.max(0, contractTotal - contractRemaining);
  const contractProgressPct = contractTotal > 0 ? Math.min(100, Math.round((contractPaid / contractTotal) * 100)) : 0;

  // Guarantors
  const guarantors = ((matchedSale as any)?.guarantors && (matchedSale as any).guarantors.length > 0)
    ? (matchedSale as any).guarantors.filter(Boolean)
    : (primaryRow.guarantors && primaryRow.guarantors.length > 0)
      ? primaryRow.guarantors.filter(Boolean)
      : [];

  const items = matchedSale?.items || [];
  const displayedRows = activeTab === 'all' && matchedSale?.financing?.schedules ? allSchedules : periodInstallments;
  const formatCurrency = (amount: number) => formatWholeCurrency(amount, settings?.currency || 'جنيه');

  const isCustomerSued = Boolean(primaryRow.isSued || matchedCustomer?.isSued || (matchedSale as any)?.isSued);

  // Check if customer has old overdue installments (past due date and unpaid)
  const todayIso = new Date().toISOString().slice(0, 10);
  const customerSales = sales.filter((s) => s.customerId === (primaryRow.customerId || matchedSale?.customerId));
  const hasPastUnpaidInSales = customerSales.some((s) =>
    s.financing?.schedules?.some((sch) => {
      const isPast = sch.dueDate < todayIso;
      const isUnpaid = sch.status !== 'paid' && (sch.amount - (sch.paidAmount || 0)) > 1;
      return isPast && isUnpaid;
    })
  );

  const hasPastUnpaidInGroup = customerGroup.some((r) => {
    const isPast = r.dueDate < todayIso;
    const isUnpaid = r.status !== 'paid' && r.remainingAmount > 1;
    return isPast && isUnpaid;
  });

  const hasOldOverdue = hasPastUnpaidInSales || hasPastUnpaidInGroup;

  const printStatement = () => {
    if (!onPrint) return;
    const invoiceView: CollectionInvoiceView = {
      saleId: primaryRow.saleId,
      customerId: primaryRow.customerId,
      invoiceNumber: primaryRow.invoiceNumber,
      customerName: primaryRow.customerName,
      customerPhone: primaryRow.customerPhone,
      customerAddress: primaryRow.customerAddress,
      saleDate: matchedSale?.date || primaryRow.dueDate,
      total: contractTotal,
      downPayment: Number(matchedSale?.financing?.upfrontAmount || 0),
      discount: Number(matchedSale?.discount || 0),
      status: matchedSale?.status,
      paid: contractPaid,
      remaining: contractRemaining,
      paymentMethod: matchedSale?.financing?.paymentMethod || 'installment',
      salesRepId: primaryRow.salesRepId,
      salesRepName: primaryRow.salesRepName,
      schedules: (matchedSale?.financing?.schedules && matchedSale.financing.schedules.length > 0
        ? matchedSale.financing.schedules
        : customerGroup.map((r, idx) => ({
          id: `${r.saleId}-${idx}`,
          monthIndex: idx + 1,
          dueDate: r.dueDate,
          amount: r.installmentAmount,
          paidAmount: r.paidAmount || (r.status === 'paid' ? r.installmentAmount : 0),
          status: r.status,
          paidAt: r.paidAt || r.lastPaymentDate,
          label: r.installmentLabel,
        }))) as InstallmentSchedule[],
      guarantors: guarantors as (Guarantor | null)[],
      isSued: primaryRow.isSued,
      lastPaymentDate: primaryRow.lastPaymentDate,
      totalInvoiceRemaining: contractRemaining,
    };
    onPrint(invoiceView);
  };

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-200 print:hidden"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl w-full max-w-4xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col border border-slate-200 animate-in zoom-in-95 duration-200 text-right"
        dir="rtl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="bg-gradient-to-r from-sky-800 via-sky-900 to-indigo-950 text-white p-4 sm:p-5 flex items-center justify-between shrink-0 shadow-md">
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-inner ${isCustomerSued ? 'bg-red-500/20 text-red-300 border border-red-400/30' : 'bg-white/10 text-white border border-white/20'}`}>
              {isCustomerSued ? <Gavel size={22} /> : <User size={22} />}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-black text-white">{primaryRow.customerName}</h3>

                {/* Regularity Badge: عميل منتظم vs عميل غير منتظم */}
                {hasOldOverdue ? (
                  <span className="text-[10px] bg-amber-500/25 text-amber-100 border border-amber-400/40 font-black px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 shadow-2xs">
                    <Clock3 size={11} className="text-amber-300" /> عميل غير منتظم
                  </span>
                ) : (
                  <span className="text-[10px] bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 font-bold px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 shadow-2xs">
                    <CheckCircle2 size={11} className="text-emerald-300" /> عميل منتظم
                  </span>
                )}

                {/* Lawsuit Badge: يظهر في مكان مخصص لو هو محال للقضاء فقط */}
                {isCustomerSued && (
                  <span className="text-[10px] bg-red-600 text-white font-black px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 shadow-xs border border-red-400 animate-pulse">
                    <Gavel size={11} /> محال للقضاء
                  </span>
                )}

                {primaryRow.customerNumber && (
                  <span className="text-[10px] bg-white/15 text-sky-100 font-mono px-2 py-0.5 rounded-md">
                    #{primaryRow.customerNumber}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 text-xs text-sky-100/80 mt-1 flex-wrap font-medium">
                <span className="flex items-center gap-1">
                  <Phone size={12} className="text-sky-300 shrink-0" />
                  <span dir="ltr" className="font-mono">{primaryRow.customerPhone || '---'}</span>
                </span>
                {primaryRow.salesRepName && (
                  <>
                    <span className="w-1 h-1 rounded-full bg-sky-300/40"></span>
                    <span className="flex items-center gap-1">
                      <Briefcase size={12} className="text-sky-300 shrink-0" />
                      <span>المندوب: {primaryRow.salesRepName}</span>
                    </span>
                  </>
                )}
              </div>
              {/* Full Address - No truncation, completely visible */}
              <div className="flex items-start gap-1.5 text-xs text-sky-100/95 mt-1.5 font-medium bg-black/15 px-2.5 py-1 rounded-lg border border-white/10 w-fit max-w-full">
                <MapPin size={13} className="text-sky-300 shrink-0 mt-0.5" />
                <span className="leading-relaxed break-words">{primaryRow.customerAddress || 'العنوان غير مسجل'}</span>
              </div>
            </div>
          </div>

          {/* Header Controls: فقط زر الإغلاق لمنع تكرار زر الطباعة */}
          <div className="flex items-center gap-2 mr-3 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-xl bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-all border border-white/20 cursor-pointer"
              title="إغلاق (Esc)"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Scrollable Modal Content */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
          {/* Legal Case Alert Bar — يظهر في مكان خاص منفصل لو هو محال للقضاء فقط */}
          {isCustomerSued && (
            <div className="bg-red-50 border-2 border-red-300 rounded-xl p-3 flex items-center justify-between text-red-900 shadow-2xs">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-red-100 flex items-center justify-center text-red-700 shrink-0">
                  <Gavel size={18} />
                </div>
                <div>
                  <span className="text-xs font-black block text-red-900">إجراء قضائي نشط: العميل محال للشئون القانونية (نزاع قضائي)</span>
                  <span className="text-[11px] text-red-700 block">هذا العقد مسجل كقضية لدى المحامي لمباشرة الإجراءات القانونية لوجود تعثر.</span>
                </div>
              </div>
              <span className="text-[10px] bg-red-600 text-white font-black px-2.5 py-1 rounded-lg shrink-0 shadow-2xs">
                نزاع قضائي
              </span>
            </div>
          )}
          {/* 4 Financial Metric Cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {/* Invoice Info */}
            <div className="bg-sky-50/70 border border-sky-100 rounded-xl p-3 flex flex-col justify-between">
              <span className="text-[11px] font-bold text-sky-800">رقم الفاتورة والعقد</span>
              <span className="text-base font-black text-sky-950 font-mono mt-1">{primaryRow.invoiceNumber}</span>
              <span className="text-[10px] text-sky-600 font-semibold mt-1">
                تاريخ العقد: {matchedSale ? formatDateDisplay(matchedSale.date) : '---'}
              </span>
            </div>

            {/* Current Period Due */}
            <div className="bg-rose-50/70 border border-rose-100 rounded-xl p-3 flex flex-col justify-between">
              <span className="text-[11px] font-bold text-rose-800">المستحق لهذه الفترة</span>
              <span className="text-base font-black text-rose-600 mt-1">{formatCurrency(totalPeriodDue)}</span>
              <span className="text-[10px] text-rose-500 font-semibold mt-1">
                سُدد بالفترة: {formatCurrency(totalPeriodPaid)}
              </span>
            </div>

            {/* Total Contract Remaining */}
            <div className="bg-amber-50/70 border border-amber-100 rounded-xl p-3 flex flex-col justify-between">
              <span className="text-[11px] font-bold text-amber-800">إجمالي متبقي العقد</span>
              <span className="text-base font-black text-amber-700 mt-1">{formatCurrency(contractRemaining)}</span>
              <span className="text-[10px] text-amber-600 font-semibold mt-1">
                إجمالي العقد: {formatCurrency(contractTotal)}
              </span>
            </div>

            {/* Last Payment */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3 flex flex-col justify-between">
              <span className="text-[11px] font-bold text-slate-600">آخر سداد سابق</span>
              <span className="text-sm font-black text-slate-800 mt-1">
                {primaryRow.lastPaymentDate ? formatDateDisplay(primaryRow.lastPaymentDate) : 'لا يوجد سداد سابق'}
              </span>
              <div className="flex items-center gap-1.5 mt-1">
                <span className="text-[10px] text-slate-400 font-bold">نسبة السداد:</span>
                <span className="text-[10px] font-black text-emerald-700 bg-emerald-50 px-1 rounded">{contractProgressPct}%</span>
              </div>
            </div>
          </div>

          {/* Guarantors Card (Read-only summary; management moved to Invoices Contract Details) */}
          <div className="bg-amber-50/60 border border-amber-200/80 rounded-xl p-3.5">
            <div className="flex items-center justify-between gap-2 mb-2 text-xs font-black text-amber-900">
              <div className="flex items-center gap-2">
                <Shield size={15} className="text-amber-600" />
                <span>بيانات الضامنين ({guarantors.length})</span>
              </div>
              {Number(matchedSale?.guarantorHistoryCount || 0) > 0 && (
                <span className="text-[10px] font-bold bg-white border border-amber-200 text-amber-800 px-2 py-0.5 rounded-md">
                  ضامنون سابقون: {matchedSale?.guarantorHistoryCount}
                </span>
              )}
            </div>
            {guarantors.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {guarantors.map((g: any, idx: number) => (
                  <div key={idx} className="bg-white border border-amber-200/60 rounded-xl p-2.5 flex flex-col gap-1 shadow-2xs">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-800 text-xs">{g.name || 'ضامن'}</span>
                      {(g.relationship || g.relation) && (
                        <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.2 rounded font-bold">
                          {g.relationship || g.relation}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-slate-600 flex-wrap">
                      {g.phone && (
                        <span className="flex items-center gap-1 font-mono text-slate-700 font-semibold" dir="ltr">
                          <Phone size={11} className="text-slate-400" />
                          {g.phone}
                        </span>
                      )}
                      {g.nationalId && (
                        <span className="text-slate-500">
                          الرقم القومي: <span className="font-mono">{g.nationalId}</span>
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-amber-800/80 font-medium">لا يوجد ضامنين مسجلين لهذا العقد.</p>
            )}
          </div>

          {/* Purchased Items Card (if available) */}
          {items.length > 0 && (
            <div className="bg-slate-50/80 border border-slate-200 rounded-xl p-3.5">
              <span className="text-xs font-black text-slate-700 block mb-2 flex items-center gap-1.5">
                <Package size={14} className="text-sky-600" />
                الأصناف والمشتريات المسجلة بالعقد ({items.length})
              </span>
              <div className="flex flex-wrap gap-2">
                {items.map((item: any, idx: number) => (
                  <div key={idx} className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-xs font-bold shadow-2xs">
                    <span className="text-slate-900">{item.productName || item.name}</span>
                    <span className="text-[10px] text-slate-400 font-semibold">×{item.quantity}</span>
                    <span className="text-[11px] font-black text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-100">
                      {formatCurrency(item.total || (item.unitPrice * item.quantity))}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Installments Table Card */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
            {/* Table Header and Scope Switcher */}
            <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-xs font-black text-slate-800 flex items-center gap-1.5">
                <CalendarRange size={14} className="text-sky-600" />
                جدول الأقساط
              </span>
              {matchedSale?.financing?.schedules && matchedSale.financing.schedules.length > 0 && (
                <div className="inline-flex h-7 items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-bold">
                  <button
                    type="button"
                    onClick={() => setActiveTab('period')}
                    className={`h-full px-2.5 rounded-md transition-all ${activeTab === 'period' ? 'bg-white text-sky-700 font-black shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    أقساط الفترة الحالية ({periodInstallments.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('all')}
                    className={`h-full px-2.5 rounded-md transition-all ${activeTab === 'all' ? 'bg-white text-sky-700 font-black shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                  >
                    كامل أقساط العقد ({matchedSale.financing.schedules.length})
                  </button>
                </div>
              )}
            </div>

            {/* Table */}
            <div className="overflow-x-auto max-h-60 overflow-y-auto">
              <table className="w-full text-right text-xs">
                <thead className="sticky top-0 bg-slate-50/95 backdrop-blur-sm text-slate-600 border-b border-slate-200 font-bold">
                  <tr>
                    <th className="px-3.5 py-2 text-right">القسط</th>
                    <th className="px-3 py-2 text-center">تاريخ الاستحقاق</th>
                    <th className="px-3 py-2 text-center">قيمة القسط</th>
                    <th className="px-3 py-2 text-center">المسدد</th>
                    <th className="px-3 py-2 text-center">المتبقي</th>
                    <th className="px-3 py-2 text-center">تاريخ آخر سداد</th>
                    <th className="px-3 py-2 text-center">الحالة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {displayedRows.map((row: any, idx: number) => {
                    const rowLabel = row.installmentLabel || row.label || `القسط ${row.monthIndex || idx + 1}`;
                    const rowAmount = row.installmentAmount || row.amount || 0;
                    const rowPaid = row.paidAmount || (row.status === 'paid' ? rowAmount : 0);
                    const rowRemaining = row.remainingAmount !== undefined ? row.remainingAmount : (row.status === 'paid' ? 0 : Math.max(0, rowAmount - rowPaid));
                    const isPaid = row.status === 'paid' || rowRemaining <= 1;
                    const rowStatus = isPaid ? 'paid' : (rowPaid > 0 ? 'partial' : row.status || 'unpaid');
                    const lastPayDate = row.paidAt || row.lastPaymentDate;

                    return (
                      <tr key={idx} className={`hover:bg-slate-50/50 transition-colors ${isPaid ? 'bg-emerald-50/20' : ''}`}>
                        <td className="px-3.5 py-2 font-bold text-slate-800">{rowLabel}</td>
                        <td className="px-3 py-2 text-center font-medium text-slate-600">
                          {formatDateDisplay(row.dueDate)}
                        </td>
                        <td className="px-3 py-2 text-center font-semibold text-slate-700">
                          {formatCurrency(rowAmount)}
                        </td>
                        <td className="px-3 py-2 text-center font-bold text-emerald-700">
                          {formatCurrency(rowPaid)}
                        </td>
                        <td className={`px-3 py-2 text-center font-black ${isPaid ? 'text-emerald-700' : 'text-rose-600'}`}>
                          {isPaid ? '0 جنيه' : formatCurrency(rowRemaining)}
                        </td>
                        <td className="px-3 py-2 text-center text-slate-500 font-medium text-[11px]">
                          {lastPayDate ? formatDateDisplay(lastPayDate) : '---'}
                        </td>
                        <td className="px-3 py-2 text-center">
                          <MonthBadge status={rowStatus as any} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="bg-slate-50 border-t border-slate-200 px-5 py-3 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 text-xs font-bold text-slate-600">
            <span>نسبة إنجاز العقد:</span>
            <div className="w-28 bg-slate-200 h-2 rounded-full overflow-hidden">
              <div className="bg-emerald-500 h-full rounded-full transition-all duration-300" style={{ width: `${contractProgressPct}%` }}></div>
            </div>
            <span className="text-emerald-700 font-black">{contractProgressPct}%</span>
          </div>

          <div className="flex items-center gap-2">
            {onPrint && (
              <button
                type="button"
                onClick={printStatement}
                className="h-8 px-3.5 rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white font-bold text-xs shadow-2xs transition-all active:scale-95 cursor-pointer flex items-center gap-1.5"
                title="طباعة كشف حساب العميل"
              >
                <Printer size={13} />
                <span>طباعة كشف الحساب</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs shadow-2xs transition-all active:scale-95 cursor-pointer"
            >
              إغلاق
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}


