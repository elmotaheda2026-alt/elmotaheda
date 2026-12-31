import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Plus, Edit, Trash2, Search, Save, X, Camera, Upload, User,
  MapPin, Phone, Calendar, FileText, AlertTriangle, Gavel,
  Building, Users, DollarSign, UserCircle, CreditCard,
  Grid, List, TrendingUp, UserCheck, Coins, Eye
} from 'lucide-react';
import { Customer, Guarantor } from '../types';
import { getCustomers, createCustomer, updateCustomer, deleteCustomer, getSales, syncSales } from '../lib/storage';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { hasPermission, isAdmin } from '../lib/permissions';
import { DatePicker } from '../components/DatePicker';
import { formatWholeCurrency } from '../lib/utils';
import { api, isApiMode } from '../lib/apiClient';
import { useRealtimeSync } from '../lib/realtimeSync';
import PersonRiskAlert from '../components/PersonRiskAlert';
import LegalReferralModal from '../components/LegalReferralModal';

const CUSTOMER_RENDER_LIMIT = 40;
const SEARCH_MODAL_LIMIT = 50;

const compressImageFile = (file: File, maxWidth = 1280, maxHeight = 960, quality = 0.82): Promise<string> => {
  return new Promise((resolve, reject) => {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const mime = (file.type || '').toLowerCase();

    if (mime === 'application/pdf' || ext === 'pdf') {
      reject(new Error('الملف بصيغة PDF — يرجى حفظ السكانر بصيغة صورة (JPG أو PNG) ثم إعادة المحاولة.'));
      return;
    }
    if (mime === 'image/tiff' || ext === 'tif' || ext === 'tiff') {
      reject(new Error('الملف بصيغة TIFF غير مدعومة في المتصفح — يرجى حفظ السكانر بصيغة JPG أو PNG.'));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`تعذر قراءة الصورة (${file.name}). تأكد أنها بصيغة JPG أو PNG أو BMP صالحة.`));
    };
    img.onload = () => {
      try {
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        if (!width || !height) {
          throw new Error('أبعاد الصورة غير صالحة.');
        }
        if (width > maxWidth || height > maxHeight) {
          const ratio = Math.min(maxWidth / width, maxHeight / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('تعذر تجهيز مساحة ضغط الصورة.');
        }
        // Fill white background so transparent PNG/BMP scanner files don't render black in JPEG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl);
      } catch (err) {
        reject(err instanceof Error ? err : new Error('تعذر ضغط الصورة.'));
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    };
    img.src = objectUrl;
  });
};

const calculateAgeFromDate = (dateOfBirth: string): number => {
  const [year, month, day] = dateOfBirth.split('-').map(Number);
  const birthDate = new Date(year, month - 1, day);
  const today = new Date();
  const age = today.getFullYear() - birthDate.getFullYear();
  const hasHadBirthday =
    today.getMonth() > birthDate.getMonth() ||
    (today.getMonth() === birthDate.getMonth() && today.getDate() >= birthDate.getDate());

  return hasHadBirthday ? age : age - 1;
};

const getBirthDateFromEgyptianNationalId = (nationalId: string): string => {
  const digits = nationalId.replace(/\D/g, '');
  if (digits.length !== 14) return '';

  const centuryCode = digits[0];
  const century = centuryCode === '2' ? 1900 : centuryCode === '3' ? 2000 : null;
  if (!century) return '';

  const year = century + Number(digits.slice(1, 3));
  const month = Number(digits.slice(3, 5));
  const day = Number(digits.slice(5, 7));
  const birthDate = new Date(year, month - 1, day);

  if (
    birthDate.getFullYear() !== year ||
    birthDate.getMonth() !== month - 1 ||
    birthDate.getDate() !== day ||
    birthDate > new Date()
  ) {
    return '';
  }

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

export default function Customers() {
  const navigate = useNavigate();
  const { confirmDialog, showToast } = useDialog();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [searchModal, setSearchModal] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalRecords, setTotalRecords] = useState(0);
  const desktopTableScrollRef = useRef<HTMLDivElement | null>(null);
  const mobileCardsScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    desktopTableScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    mobileCardsScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [page]);
  const [serverStats, setServerStats] = useState<{ totalCount: number; debtorsCount: number; suedCount: number; totalReceivables: number } | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(CUSTOMER_RENDER_LIMIT);
  const [viewMode, setViewMode] = useState<'table' | 'grid'>('table');
  const [filterTab, setFilterTab] = useState<'all' | 'debtor' | 'sued'>('all');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const pendingRenderMeasureRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const emptyForm = {
    name: '',
    phone: '',
    email: '',
    address: '',
    gender: 'male' as 'male' | 'female',
    city: '',
    governorate: '',
    region: '',
    dateOfBirth: '',
    nationalId: '',
    age: '',
    pensionDate: '',
    balance: '',
    balanceType: 'debtor' as const,
    notes: '',
    guarantors: [null, null, null] as [Guarantor | null, Guarantor | null, Guarantor | null],
    isSued: false,
    suedDate: '',
    caseNumber: '',
    caseYear: '',
    caseCourt: '',
    caseNotes: '',
    idCardFront: '',
    idCardBack: '',
  };

  const [formData, setFormData] = useState(emptyForm);
  const [showLegalCaseModal, setShowLegalCaseModal] = useState(false);
  const { settings, user } = useAuth();
  const canDelete = isAdmin(user);
  const canModify = hasPermission(user, 'sales:write');

  const frontFileInputRef = useRef<HTMLInputElement>(null);
  const backFileInputRef = useRef<HTMLInputElement>(null);
  const frontCameraInputRef = useRef<HTMLInputElement>(null);
  const backCameraInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);

  const [webcamSide, setWebcamSide] = useState<'front' | 'back' | null>(null);
  const [previewImage, setPreviewImage] = useState<{ src: string; title: string } | null>(null);
  const [, setIsProcessingImage] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchTerm);
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchTerm]);

  const loadCustomers = async (
    targetPage = page,
    targetSearch = debouncedSearch,
    targetFilter = filterTab,
  ) => {
    try {
      if (isApiMode()) {
        const res = await api.listCustomersPaged({
          page: targetPage,
          limit: CUSTOMER_RENDER_LIMIT,
          search: targetSearch,
          filter: targetFilter === 'debtor' ? 'debtors' : targetFilter,
        });
        const updated = (res.customers || []).map((c: Customer, index: number) => ({
          ...c,
          customerNumber: c.customerNumber || `C-${String((targetPage - 1) * CUSTOMER_RENDER_LIMIT + index + 1).padStart(4, '0')}`,
        }));
        pendingRenderMeasureRef.current = true;
        setCustomers(updated);
        setTotalRecords(res.total || 0);
        setTotalPages(Math.max(1, res.totalPages || 1));
        setServerStats(res.stats || null);
      } else {
        const data = getCustomers();
        const updated = data.map((c: Customer, index: number) => ({
          ...c,
          customerNumber: c.customerNumber || `C-${String(index + 1).padStart(4, '0')}`,
        }));
        pendingRenderMeasureRef.current = true;
        setCustomers(updated);
      }
    } catch (err: any) {
      console.error('Failed to load customers:', err);
    }
  };

  useEffect(() => {
    void loadCustomers(page, debouncedSearch, filterTab);
  }, [page, debouncedSearch, filterTab]);

  useRealtimeSync(['customers', 'sales', 'payments'], () => {
    void loadCustomers(page, debouncedSearch, filterTab);
  });

  useEffect(() => {
    if (showForm) {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [showForm]);

  useEffect(() => {
    if (!pendingRenderMeasureRef.current) return;
    pendingRenderMeasureRef.current = false;
  }, [customers]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewImage) setPreviewImage(null);
        if (webcamSide) stopWebcam();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewImage, webcamSide]);

  const [serverNextCustomerNumber, setServerNextCustomerNumber] = useState('');
  const [isSavingCustomer, setIsSavingCustomer] = useState(false);

  useEffect(() => {
    if (!showForm || isEditing || !isApiMode()) return;
    let cancelled = false;
    api.getNextCustomerNumber()
      .then((res) => {
        if (!cancelled && res?.customerNumber) {
          setServerNextCustomerNumber(res.customerNumber);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showForm, isEditing]);

  const nextGeneratedCustomerNumber = useMemo(() => {
    if (!showForm || isEditing) return '';
    if (isApiMode() && serverNextCustomerNumber) return serverNextCustomerNumber;
    const maxNum = customers.reduce((max, c) => {
      const num = parseInt(c.customerNumber?.replace('C-', '') || '0');
      return num > max ? num : max;
    }, 0);
    return `C-${String(maxNum + 1).padStart(4, '0')}`;
  }, [customers, isEditing, showForm, serverNextCustomerNumber]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingCustomer) return;
    setError(null);

    const trimmedName = formData.name.trim();
    const phoneDigits = String(formData.phone || '').replace(/\D/g, '');
    const nidDigits = String(formData.nationalId || '').replace(/\D/g, '');
    const todayIso = new Date().toISOString().slice(0, 10);
    const parsedAge = parseInt(formData.age, 10);

    if (!trimmedName) {
      setError('يرجى إدخال اسم العميل.');
      return;
    }
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      setError('رقم الهاتف غير صالح؛ يجب أن يحتوي على 10 أرقام على الأقل.');
      return;
    }
    if (!/^\d{14}$/.test(nidDigits)) {
      setError('الرقم القومي غير صالح؛ يجب أن يتكون من 14 رقماً صحيحاً.');
      return;
    }
    if (!formData.dateOfBirth || formData.dateOfBirth > todayIso) {
      setError('تاريخ الميلاد غير صالح أو يقع في المستقبل.');
      return;
    }
    if (Number.isNaN(parsedAge) || parsedAge < 0 || parsedAge > 120) {
      setError('العمر المحسوب غير صالح (لا يمكن أن يكون سالباً أو أكبر من 120 سنة).');
      return;
    }
    if (formData.isSued && (!formData.caseNumber.trim() || !formData.caseYear.trim() || !formData.caseCourt.trim())) {
      setError('عند تحويل العميل للشئون القانونية يجب إدخال رقم القضية وسنتها والمحكمة.');
      return;
    }

    setIsSavingCustomer(true);

    const customerData: Partial<Customer> = {
      name: trimmedName,
      phone: phoneDigits,
      email: formData.email || undefined,
      address: formData.address.trim(),
      gender: formData.gender,
      city: formData.city.trim(),
      governorate: formData.governorate.trim(),
      region: formData.region.trim(),
      dateOfBirth: formData.dateOfBirth,
      nationalId: nidDigits,
      age: parsedAge,
      pensionDate: formData.pensionDate || selectedCustomer?.pensionDate || '',
      ...(!isEditing ? { balance: 0, balanceType: 'debtor' as const } : {}),
      notes: formData.notes || undefined,
      idCardFront: formData.idCardFront || (isEditing ? null : undefined),
      idCardBack: formData.idCardBack || (isEditing ? null : undefined),
      image: undefined,
      guarantors: formData.guarantors,
      isSued: formData.isSued,
      suedDate: formData.isSued ? (formData.suedDate || new Date().toISOString()) : undefined,
      caseNumber: formData.isSued ? (formData.caseNumber || null) : null,
      caseYear: formData.isSued ? (formData.caseYear || null) : null,
      caseCourt: formData.isSued ? (formData.caseCourt || null) : null,
      caseNotes: formData.isSued ? (formData.caseNotes || null) : null,
    };

    try {
      if (isEditing && selectedCustomer) {
        await updateCustomer(selectedCustomer.id, {
          ...customerData,
          customerNumber: selectedCustomer.customerNumber,
        });
      } else {
        await createCustomer({
          ...customerData,
          customerNumber: nextGeneratedCustomerNumber,
          balance: 0,
          balanceType: 'debtor'
        } as Customer);
      }

      await loadCustomers();
      handleClose();
    } catch (err: any) {
      setError(err.message || 'حدث خطأ أثناء حفظ بيانات العميل. يرجى التحقق من صحة البيانات المدخلة.');
    } finally {
      setIsSavingCustomer(false);
    }
  };

const normalizeDateToIso = (value?: string | null): string => {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(trimmed);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() > 1900) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return trimmed;
};

  const handleEdit = async (customer: Customer) => {
    console.time('Customers.editDetailFetch');
    const fullCustomer = isApiMode() ? await api.getCustomer(customer.id) as Customer : customer;
    console.timeEnd('Customers.editDetailFetch');
    setSelectedCustomer(fullCustomer);
    setFormData({
      name: fullCustomer.name,
      phone: fullCustomer.phone,
      email: fullCustomer.email || '',
      address: fullCustomer.address,
      gender: fullCustomer.gender,
      city: fullCustomer.city || '',
      governorate: fullCustomer.governorate || '',
      region: fullCustomer.region || '',
      dateOfBirth: normalizeDateToIso(fullCustomer.dateOfBirth),
      nationalId: fullCustomer.nationalId || '',
      age: fullCustomer.age?.toString() || '',
      pensionDate: normalizeDateToIso(fullCustomer.pensionDate),
      balance: fullCustomer.balance?.toString() || '',
      balanceType: 'debtor' as const,
      notes: fullCustomer.notes || '',
      guarantors: fullCustomer.guarantors || [null, null, null],
      isSued: fullCustomer.isSued || false,
      suedDate: fullCustomer.suedDate || '',
      caseNumber: fullCustomer.caseNumber || '',
      caseYear: fullCustomer.caseYear || '',
      caseCourt: fullCustomer.caseCourt || '',
      caseNotes: fullCustomer.caseNotes || '',
      idCardFront: fullCustomer.idCardFront || '',
      idCardBack: fullCustomer.idCardBack || '',
    });
    setIsEditing(true);
    setShowForm(true);
    setError(null);
  };

  const [customerIdsWithActiveSales, setCustomerIdsWithActiveSales] = useState<{
    idSet: Set<string>;
    nameSet: Set<string>;
  }>(() => ({ idSet: new Set(), nameSet: new Set() }));

  useEffect(() => {
    // Compute active-sales lookup asynchronously after initial paint so JSON.parse(almuttahida_sales) never blocks opening Customers
    const timer = window.setTimeout(() => {
      const allSales = getSales();
      const idSet = new Set<string>();
      const nameSet = new Set<string>();
      for (const s of allSales) {
        if (s.status !== 'cancelled') {
          if (s.customerId) idSet.add(s.customerId);
          if (s.customerName) nameSet.add(s.customerName.trim());
        }
      }
      setCustomerIdsWithActiveSales({ idSet, nameSet });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [customers]);

  const handleDelete = async (id: string) => {
    const customer = customers.find(c => c.id === id);
    if (isApiMode()) {
      await syncSales();
    }
    const allSales = getSales();
    const linkedSales = allSales.filter(
      (s) => s.status !== 'cancelled' && s.customerId === id
    );

    if (linkedSales.length > 0) {
      const activeDebts = linkedSales.reduce((sum, s) => sum + (Number(s.remaining) || 0), 0);
      await confirmDialog({
        title: 'لا يمكن حذف العميل',
        message: `لا يمكن حذف هذا العميل لوجود (${linkedSales.length}) فاتورة/تعاقد ساري مسجل باسمه في النظام.`,
        subMessage: activeDebts > 0
          ? `إجمالي المستحقات المتبقية على العميل: ${formatWholeCurrency(activeDebts)} ج.م. لحذف العميل يجب تسوية أو إلغاء العقود السارية أولاً.`
          : 'لحذف العميل، يجب إلغاء أو حذف الفواتير السارية المرتبطة بحسابه أولاً للحفاظ على سلامة الحسابات.',
        confirmText: 'حسناً، فهمت',
        type: 'danger',
      });
      return;
    }

    const isConfirmed = await confirmDialog({
      title: 'تأكيد حذف العميل',
      message: 'هل أنت متأكد من حذف هذا العميل؟',
      subMessage: 'سيتم حذف بيانات العميل ولا يمكن التراجع عن هذا الإجراء.',
      confirmText: 'نعم، حذف العميل',
      cancelText: 'إلغاء',
      type: 'danger',
    });
    if (isConfirmed) {
      try {
        await deleteCustomer(id);
        await loadCustomers();
        handleClose();
        showToast('تم حذف العميل بنجاح', 'success');
      } catch (err: any) {
        showToast(err.message || 'حدث خطأ أثناء حذف العميل.', 'error');
      }
    }
  };

  const handleClose = () => {
    stopWebcam();
    setShowForm(false);
    setIsEditing(false);
    setSelectedCustomer(null);
    setFormData(emptyForm);
    setError(null);
  };

  const startWebcam = async (side: 'front' | 'back') => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (side === 'front') frontCameraInputRef.current?.click();
        else backCameraInputRef.current?.click();
        return;
      }
      setWebcamSide(side);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      cameraStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (err) {
      console.warn('Webcam error, falling back to camera input:', err);
      stopWebcam();
      if (side === 'front') frontCameraInputRef.current?.click();
      else backCameraInputRef.current?.click();
    }
  };

  const stopWebcam = () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((track) => track.stop());
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setWebcamSide(null);
  };

  const captureWebcam = (side: 'front' | 'back') => {
    if (!videoRef.current) return;
    const video = videoRef.current;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      setFormData((prev) => ({
        ...prev,
        [side === 'front' ? 'idCardFront' : 'idCardBack']: dataUrl,
      }));
      showToast(side === 'front' ? 'تم التقاط صورة وجه البطاقة بنجاح' : 'تم التقاط صورة ظهر البطاقة بنجاح', 'success');
    }
    stopWebcam();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>, side: 'front' | 'back') => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setIsProcessingImage(true);
      const dataUrl = await compressImageFile(file, 1280, 960, 0.82);
      setFormData((prev) => ({
        ...prev,
        [side === 'front' ? 'idCardFront' : 'idCardBack']: dataUrl,
      }));
      showToast(side === 'front' ? 'تم إدراج صورة وجه البطاقة بنجاح' : 'تم إدراج صورة ظهر البطاقة بنجاح', 'success');
    } catch (err: any) {
      console.error('ID card image upload error:', err);
      showToast(err?.message || 'تعذر معالجة الصورة، يرجى تجربة صورة JPG أو PNG.', 'error');
    } finally {
      setIsProcessingImage(false);
      e.target.value = '';
    }
  };

  const handleDeleteCardPhoto = (side: 'front' | 'back') => {
    setFormData((prev) => ({
      ...prev,
      [side === 'front' ? 'idCardFront' : 'idCardBack']: '',
    }));
    showToast(side === 'front' ? 'تم حذف صورة وجه البطاقة' : 'تم حذف صورة ظهر البطاقة', 'info');
  };

  const handleNew = () => {
    setFormData(emptyForm);
    setSelectedCustomer(null);
    setIsEditing(false);
    setShowForm(true);
    setError(null);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F2') {
        event.preventDefault();
        if (canModify) handleNew();
      }
      if (event.key === 'F5') {
        event.preventDefault();
        void loadCustomers();
      }
      if (event.key === 'Escape') {
        if (previewImage) {
          setPreviewImage(null);
          return;
        }
        if (webcamSide) {
          stopWebcam();
          return;
        }
        if (searchModal) {
          setSearchModal(false);
          return;
        }
        if (showForm) {
          handleClose();
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewImage, webcamSide, searchModal, showForm]);

  const handleNationalIdChange = (value: string) => {
    const nationalId = value.replace(/\D/g, '').slice(0, 14);
    const dateOfBirth = getBirthDateFromEgyptianNationalId(nationalId);

    setFormData((current) => ({
      ...current,
      nationalId,
      ...(dateOfBirth
        ? {
            dateOfBirth,
            age: String(calculateAgeFromDate(dateOfBirth)),
          }
        : {}),
    }));
  };

  const filteredCustomers = useMemo(() => {
    if (isApiMode()) return customers;
    const term = searchTerm.trim().toLowerCase();
    return customers.filter((customer) => {
      const matchesSearch =
        !term ||
        customer.name.toLowerCase().includes(term) ||
        customer.phone.includes(term) ||
        (customer.nationalId || '').includes(term) ||
        (customer.customerNumber || '').toLowerCase().includes(term) ||
        (customer.guarantors || []).some((g) => g && (
          (g.name || '').toLowerCase().includes(term) ||
          (g.phone || '').includes(term) ||
          (g.nationalId || '').includes(term)
        ));

      if (!matchesSearch) return false;
      if (filterTab === 'debtor') return Math.round(Number(customer.balance)) > 0;
      if (filterTab === 'sued') return !!customer.isSued;
      return true;
    });
  }, [customers, filterTab, searchTerm]);

  const visibleCustomers = useMemo(
    () => filteredCustomers.slice(0, visibleLimit),
    [filteredCustomers, visibleLimit],
  );

  const modalCustomers = useMemo(
    () => (searchModal ? filteredCustomers.slice(0, SEARCH_MODAL_LIMIT) : []),
    [filteredCustomers, searchModal],
  );

  const formatCurrency = (amount: number) => formatWholeCurrency(amount, settings.currency);

  const nextCustomerNumber = showForm ? selectedCustomer?.customerNumber || nextGeneratedCustomerNumber : '';

  const customerStats = useMemo(() => {
    if (isApiMode() && serverStats) {
      return {
        totalCustomersCount: serverStats.totalCount,
        suedCustomersCount: serverStats.suedCount,
        activeCustomersCount: serverStats.debtorsCount,
        totalDebt: serverStats.totalReceivables,
      };
    }
    return customers.reduce(
      (stats, customer) => {
        const balance = Number(customer.balance || 0);
        stats.totalCustomersCount += 1;
        if (customer.isSued) stats.suedCustomersCount += 1;
        if (Math.round(balance) > 0 && !customer.isSued) {
          stats.activeCustomersCount += 1;
          stats.totalDebt += balance;
        }
        return stats;
      },
      { totalCustomersCount: 0, suedCustomersCount: 0, activeCustomersCount: 0, totalDebt: 0 },
    );
  }, [customers, serverStats]);

  const { totalCustomersCount, suedCustomersCount, activeCustomersCount, totalDebt } = customerStats;

  return (
    <div className="desktop-view-container">
      {/* Tier 1: Fixed Compact Header Strip */}
      <div className="erp-action-bar shrink-0">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-black text-slate-900 shrink-0">العملاء</h2>
          <div className="flex bg-slate-100 rounded-lg p-0.5 shrink-0">
            <button
              onClick={() => {
                setFilterTab('all');
                setPage(1);
                setVisibleLimit(CUSTOMER_RENDER_LIMIT);
              }}
              className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all ${filterTab === 'all' ? 'bg-white text-blue-600 shadow-xs' : 'text-slate-500 hover:text-slate-900'}`}
            >
              الكل ({totalCustomersCount})
            </button>
            <button
              onClick={() => {
                setFilterTab('debtor');
                setPage(1);
                setVisibleLimit(CUSTOMER_RENDER_LIMIT);
              }}
              className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all ${filterTab === 'debtor' ? 'bg-white text-blue-600 shadow-xs' : 'text-slate-500 hover:text-slate-900'}`}
            >
              مدينون ({activeCustomersCount})
            </button>
            <button
              onClick={() => {
                setFilterTab('sued');
                setPage(1);
                setVisibleLimit(CUSTOMER_RENDER_LIMIT);
              }}
              className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all ${filterTab === 'sued' ? 'bg-white text-rose-600 shadow-xs' : 'text-slate-500 hover:text-slate-900'}`}
            >
              نزاعات ({suedCustomersCount})
            </button>
          </div>
          <div className="relative flex-1 min-w-[240px] max-w-md">
            <Search size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              ref={searchInputRef}
              autoFocus
              placeholder="بحث باسم العميل، رقم العميل، أو الهاتف..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setVisibleLimit(CUSTOMER_RENDER_LIMIT);
              }}
              className="input-ui h-9 w-full pr-9 pl-3 text-xs bg-white border-slate-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            />
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {filterTab === 'sued' && (
            <button
              type="button"
              onClick={() => navigate('/legal-cases')}
              className="flex items-center gap-1.5 bg-rose-50 text-rose-700 border border-rose-200 px-3 py-1.5 rounded-lg hover:bg-rose-100 transition-colors text-xs font-bold cursor-pointer"
            >
              <Gavel size={14} />
              <span>سجل الشئون القانونية الكامل</span>
            </button>
          )}
          {canModify && (
            <button
              onClick={handleNew}
              className="flex items-center gap-1.5 bg-[#1e40af] text-white px-3.5 py-1.5 rounded-lg hover:bg-[#1d4ed8] transition-colors text-xs font-bold shadow-xs cursor-pointer"
            >
              <Plus size={15} />
              <span>عميل جديد</span>
            </button>
          )}
        </div>
      </div>

      {/* Tier 2: Fixed Height KPI Cards Bar */}
      <div className={`grid grid-cols-2 ${user?.role === 'accountant' ? 'sm:grid-cols-3' : 'sm:grid-cols-4'} gap-3 shrink-0`}>
        <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
          <div className="min-w-0">
            <span className="text-xs font-bold text-slate-500 block truncate">إجمالي العملاء</span>
            <span className="text-xl font-black text-slate-900 tabular-nums">{totalCustomersCount}</span>
          </div>
          <div className="w-10 h-10 bg-indigo-50 rounded-xl flex items-center justify-center text-indigo-600 shrink-0 border border-indigo-100">
            <Users size={20} />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
          <div className="min-w-0">
            <span className="text-xs font-bold text-slate-500 block truncate">العملاء المدينون</span>
            <span className="text-xl font-black text-emerald-700 tabular-nums">{activeCustomersCount}</span>
          </div>
          <div className="w-10 h-10 bg-emerald-50 rounded-xl flex items-center justify-center text-emerald-600 shrink-0 border border-emerald-100">
            <UserCheck size={20} />
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/legal-cases')}
          title="فتح سجل الشئون القانونية الكامل"
          className="bg-white rounded-xl border border-slate-200 hover:border-rose-300 hover:bg-rose-50/30 p-3 shadow-xs h-20 flex items-center justify-between text-right transition-colors cursor-pointer"
        >
          <div className="min-w-0">
            <span className="text-xs font-bold text-slate-500 block truncate">قضايا ونزاعات</span>
            <span className="text-xl font-black text-rose-600 tabular-nums">{suedCustomersCount}</span>
          </div>
          <div className="w-10 h-10 bg-rose-50 rounded-xl flex items-center justify-center text-rose-600 shrink-0 border border-rose-100">
            <Gavel size={20} />
          </div>
        </button>

        {user?.role !== 'accountant' && (
          <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-xs h-20 flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-xs font-bold text-slate-500 block truncate">إجمالي المستحقات</span>
              <span className="text-lg font-black text-rose-700 tabular-nums truncate">{formatCurrency(totalDebt)}</span>
            </div>
            <div className="w-10 h-10 bg-amber-50 rounded-xl flex items-center justify-center text-amber-600 shrink-0 border border-amber-100">
              <Coins size={20} />
            </div>
          </div>
        )}
      </div>

      {/* Tier 3: Flexible & Scrollable Customers Table */}
      {viewMode === 'table' ? (
        <div className="desktop-table-card">
          {/* Mobile Cards View (< md) */}
          <div ref={mobileCardsScrollRef} className="md:hidden flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5 custom-scrollbar">
            {filteredCustomers.length === 0 ? (
              <div className="py-12 px-4 text-center text-slate-400 flex flex-col items-center gap-2">
                <Users size={28} className="text-slate-300" />
                <p className="text-sm font-bold text-slate-700">لا يوجد عملاء مطابِقين للبحث الحالي</p>
              </div>
            ) : (
              visibleCustomers.map((customer) => (
                <div
                  key={`mob-${customer.id}`}
                  onClick={() => canModify && handleEdit(customer)}
                  className={`bg-white border border-slate-200 rounded-2xl p-3.5 shadow-2xs space-y-2.5 ${canModify ? 'cursor-pointer' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${customer.isSued ? 'bg-red-50 text-red-600 border-red-200' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                        {customer.isSued ? <Gavel size={14} /> : <User size={14} />}
                      </div>
                      <div className="min-w-0">
                        <p className={`font-black text-sm leading-snug break-words ${customer.isSued ? 'text-red-600 line-through' : 'text-slate-800'}`}>
                          {customer.name}
                        </p>
                        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-700 font-mono border border-blue-100">
                            {customer.customerNumber}
                          </span>
                          {customer.isSued && (
                            <span className="text-[10px] text-red-500 font-bold inline-flex items-center gap-0.5">
                              <AlertTriangle size={10} /> محال للقضاء
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <span className={`inline-flex items-center px-2 py-1 rounded-lg text-xs font-bold shrink-0 ${Number(customer.balance) > 0 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-slate-100 text-slate-600'}`}>
                      {formatCurrency(customer.balance)} {Math.round(Number(customer.balance)) > 0 ? 'مدين' : ''}
                    </span>
                  </div>

                  {customer.address && (
                    <div className="flex items-start gap-1.5 text-xs text-slate-500">
                      <MapPin size={12} className="text-slate-400 shrink-0 mt-0.5" />
                      <span className="break-words">{customer.address}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100" onClick={(e) => e.stopPropagation()}>
                    {customer.phone ? (
                      <a
                        href={`tel:${customer.phone}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200/80 font-mono font-bold text-xs"
                      >
                        <Phone size={12} className="text-emerald-600 shrink-0" />
                        <span dir="ltr">{customer.phone}</span>
                      </a>
                    ) : <span />}

                    <div className="flex items-center gap-1">
                      {canModify && (
                        <button
                          onClick={() => handleEdit(customer)}
                          className="p-1.5 text-blue-600 bg-blue-50 rounded-lg transition-colors"
                          title="تعديل"
                        >
                          <Edit size={14} />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          onClick={() => handleDelete(customer.id)}
                          className="p-1.5 text-rose-600 bg-rose-50 rounded-lg transition-colors"
                          title="حذف"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>

          <div ref={desktopTableScrollRef} className="hidden md:block desktop-table-scroll">
            <table className="w-full border-collapse">
              <thead className="desktop-sticky-header">
                <tr>
                  <th className="py-2.5 px-4 text-right">كود العميل</th>
                  <th className="py-2.5 px-4 text-right">اسم العميل</th>
                  <th className="py-2.5 px-4 text-right">رقم الهاتف</th>
                  <th className="py-2.5 px-4 text-right">العنوان</th>
                  <th className="py-2.5 px-4 text-right">الرصيد الحالي</th>
                  <th className="py-2.5 px-4 text-center">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-16 px-4 text-center text-slate-400">
                      <div className="flex flex-col items-center justify-center gap-2.5 min-h-[220px]">
                        <div className="w-12 h-12 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-400">
                          <Users size={24} />
                        </div>
                        <p className="text-sm font-bold text-slate-700">لا يوجد عملاء مطابِقين للبحث الحالي</p>
                        <p className="text-xs text-slate-400">تأكد من كتابة الاسم أو رقم الهاتف بشكل صحيح، أو قم بمسح التصفية</p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  visibleCustomers.map(customer => (
                    <tr
                      key={customer.id}
                      onDoubleClick={() => canModify && handleEdit(customer)}
                      title={canModify ? 'انقر مرتين للتعديل' : undefined}
                      className={`group hover:bg-slate-50 transition-colors ${canModify ? 'cursor-pointer' : ''}`}
                    >
                      <td className="py-2.5 px-4">
                        <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold bg-blue-50 text-blue-700 font-mono border border-blue-100">
                          {customer.customerNumber}
                        </span>
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-2.5">
                          <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 border overflow-hidden ${customer.isSued ? 'bg-red-50 text-red-600 border-red-200' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                            {customer.isSued ? (
                              <Gavel size={14} />
                            ) : (
                              <User size={14} />
                            )}
                          </div>
                          <div className="flex flex-col">
                            <span className={`font-bold text-xs md:text-sm ${customer.isSued ? 'text-red-600 line-through' : 'text-slate-800'}`}>{customer.name}</span>
                            {customer.isSued && <span className="text-[10px] text-red-500 font-bold flex items-center gap-1"><AlertTriangle size={10} /> محال للقضاء</span>}
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-xs md:text-sm text-slate-600 font-mono">{customer.phone}</td>
                      <td className="py-2.5 px-4 text-xs md:text-sm text-slate-500 truncate max-w-[200px]">{customer.address || '—'}</td>
                      <td className="py-2.5 px-4">
                        <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold ${Number(customer.balance) > 0 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-slate-100 text-slate-600'}`}>
                          {formatCurrency(customer.balance)} {Math.round(Number(customer.balance)) > 0 ? 'مدين' : ''}
                        </span>
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="erp-icon-actions">
                          {canModify && (
                            <button
                              onClick={() => handleEdit(customer)}
                              className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-md transition-colors"
                              title="تعديل"
                            >
                              <Edit size={15} />
                            </button>
                          )}
                          {canDelete && (
                            <button
                              onClick={() => handleDelete(customer.id)}
                              className={`p-1.5 rounded-md transition-colors ${
                                customerIdsWithActiveSales.idSet.has(customer.id) || customerIdsWithActiveSales.nameSet.has(customer.name.trim())
                                  ? 'text-slate-400 hover:text-rose-600 hover:bg-slate-100'
                                  : 'text-rose-600 hover:bg-rose-50'
                              }`}
                              title={
                                customerIdsWithActiveSales.idSet.has(customer.id) || customerIdsWithActiveSales.nameSet.has(customer.name.trim())
                                  ? 'مرتبط بفواتير سارية (لا يمكن الحذف)'
                                  : 'حذف العميل'
                              }
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {filteredCustomers.length > visibleCustomers.length && (
            <div className="border-t border-slate-100 bg-slate-50 px-4 py-2 text-center">
              <button
                type="button"
                onClick={() => setVisibleLimit((limit) => limit + CUSTOMER_RENDER_LIMIT)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
              >
                عرض المزيد ({filteredCustomers.length - visibleCustomers.length})
              </button>
            </div>
          )}
          {/* Sticky Summary Footer Bar */}
          <div className="erp-status-bar shrink-0">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="font-bold text-slate-700">
                إجمالي السجلات: <span className="text-blue-700 font-extrabold">{isApiMode() ? totalRecords : filteredCustomers.length}</span> (المعروض: {visibleCustomers.length})
              </span>
              {isApiMode() && totalPages > 1 && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-2 py-0.5 rounded border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    السابق
                  </button>
                  <span className="text-xs font-bold text-slate-600 tabular-nums">
                    صفحة {page} من {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="px-2 py-0.5 rounded border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    التالي
                  </button>
                </div>
              )}
            </div>
            {user?.role !== 'accountant' && (
              <span className="font-bold text-slate-700">إجمالي المستحقات: <span className="text-rose-700 font-extrabold">{formatCurrency(totalDebt)}</span></span>
            )}
          </div>
        </div>
      ) : (
        /* Grid View of Cards */
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredCustomers.length === 0 ? (
              <div className="col-span-full bg-white rounded-2xl border border-slate-100 p-12 text-center text-slate-400 shadow-sm">
                <Users size={40} className="mx-auto mb-3 text-slate-300" />
                <p className="text-sm font-bold">لا يوجد عملاء مطابِقين للبحث الحالي</p>
              </div>
            ) : (
              visibleCustomers.map(customer => (
                <div key={customer.id} className={`bg-white rounded-2xl border p-5 shadow-sm hover:shadow-md transition-all flex flex-col justify-between gap-4 group ${customer.isSued ? 'border-red-100 hover:border-red-200' : 'border-slate-100 hover:border-slate-200'}`}>
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-sm border overflow-hidden ${customer.isSued ? 'bg-red-50 text-red-600 border-red-100' : 'bg-indigo-50 text-indigo-600 border-indigo-100'}`}>
                        {customer.isSued ? (
                          <Gavel size={18} />
                        ) : (
                          <User size={18} />
                        )}
                      </div>
                      <div className="flex flex-col">
                        <span className="inline-flex w-fit px-2 py-0.5 rounded-lg text-[10px] font-bold bg-indigo-50 text-indigo-600 border border-indigo-100/30 font-mono mb-1">
                          {customer.customerNumber}
                        </span>
                        <h4 className={`font-bold text-sm leading-tight text-slate-800 ${customer.isSued ? 'line-through text-slate-400' : ''}`}>
                          {customer.name}
                        </h4>
                        {customer.isSued && (
                          <span className="text-[10px] text-red-500 font-bold flex items-center gap-1 mt-0.5">
                            <AlertTriangle size={10} /> محال للقضاء
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Actions Dropdown / Icons */}
                    <div className="flex gap-1 opacity-60 group-hover:opacity-100 transition-opacity">
                      {canModify && (
                        <button
                          onClick={() => handleEdit(customer)}
                          className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg"
                          title="تعديل"
                        >
                          <Edit size={14} />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          onClick={() => handleDelete(customer.id)}
                          className={`p-1.5 rounded-lg transition-colors ${
                            customerIdsWithActiveSales.idSet.has(customer.id) || customerIdsWithActiveSales.nameSet.has(customer.name.trim())
                              ? 'text-slate-400 hover:text-red-500 hover:bg-slate-100'
                              : 'text-red-500 hover:bg-red-50'
                          }`}
                          title={
                            customerIdsWithActiveSales.idSet.has(customer.id) || customerIdsWithActiveSales.nameSet.has(customer.name.trim())
                              ? 'مرتبط بفواتير سارية (لا يمكن الحذف)'
                              : 'حذف العميل'
                          }
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Card Content info */}
                  <div className="space-y-2 text-xs text-slate-500 border-t border-b border-slate-50 py-3 my-1">
                    <div className="flex items-center gap-2">
                      <Phone size={13} className="text-slate-400 shrink-0" />
                      <span className="font-mono">{customer.phone}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <MapPin size={13} className="text-slate-400 shrink-0" />
                      <span className="truncate">{customer.address || 'غير محدد'}</span>
                    </div>
                  </div>

                  {/* Card Balance Badge */}
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-[10px] font-bold text-slate-400">الرصيد المالي:</span>
                    <span className={`px-3 py-1 rounded-full text-xs font-black border ${Number(customer.balance) > 0 ? 'bg-rose-50 text-rose-700 border-rose-100/5' : 'bg-slate-50 text-slate-500 border-slate-100'}`}>
                      {formatCurrency(customer.balance)} {Math.round(Number(customer.balance)) > 0 ? 'مدين' : ''}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
          {filteredCustomers.length > visibleCustomers.length && (
            <div className="text-center pt-2">
              <button
                type="button"
                onClick={() => setVisibleLimit((limit) => limit + CUSTOMER_RENDER_LIMIT)}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 shadow-sm hover:bg-slate-50"
              >
                عرض المزيد ({filteredCustomers.length - visibleCustomers.length})
              </button>
            </div>
          )}
        </div>
      )}

      {/* Customer Form Modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-5xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
            {/* Form Header */}
            <div className="bg-gradient-to-r from-blue-700 to-indigo-800 text-white py-4 px-6 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 bg-white/20 rounded-lg flex items-center justify-center">
                  <UserCircle size={20} />
                </div>
                <h2 className="font-bold text-lg">
                  {isEditing ? 'تعديل بيانات العميل' : 'إضافة عميل جديد'}
                </h2>
              </div>
              <div className="flex items-center gap-2">
                {isEditing && canDelete && (
                  <button
                    type="button"
                    onClick={() => handleDelete(selectedCustomer!.id)}
                    className={`flex items-center gap-1.5 px-3 py-2 rounded-lg transition-colors text-sm font-medium ${
                      selectedCustomer && (customerIdsWithActiveSales.idSet.has(selectedCustomer.id) || customerIdsWithActiveSales.nameSet.has(selectedCustomer.name.trim()))
                        ? 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                        : 'bg-red-500 hover:bg-red-600 text-white'
                    }`}
                    title={
                      selectedCustomer && (customerIdsWithActiveSales.idSet.has(selectedCustomer.id) || customerIdsWithActiveSales.nameSet.has(selectedCustomer.name.trim()))
                        ? 'مرتبط بفواتير سارية'
                        : 'حذف العميل'
                    }
                  >
                    <Trash2 size={15} />
                    <span>حذف</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleClose}
                  className="p-2 hover:bg-white/20 rounded-lg transition-colors"
                >
                  <X size={20} />
                </button>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <div className="flex-1 min-h-0 overflow-y-auto p-6 flex flex-col gap-6">
              {error && (
                <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl text-sm font-medium flex items-center gap-2 shrink-0">
                  <AlertTriangle className="text-red-500 shrink-0" size={18} />
                  <span>{error}</span>
                </div>
              )}
              <div className="flex flex-col lg:flex-row gap-6">
                {/* Right Side - National ID Card Photos (Front & Back) */}
                <div className="w-full lg:w-52 shrink-0 space-y-4">
                  {/* Header Title */}
                  <div className="flex items-center justify-between pb-1.5 border-b border-slate-200">
                    <span className="text-xs font-black text-slate-700 flex items-center gap-1.5">
                      <CreditCard size={15} className="text-indigo-600" />
                      بطاقة الرقم القومي
                    </span>
                    {formData.idCardFront && formData.idCardBack ? (
                      <span className="text-[10px] font-black px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200">
                        مكتملة ✓
                      </span>
                    ) : formData.idCardFront || formData.idCardBack ? (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200">
                        وجه واحد
                      </span>
                    ) : null}
                  </div>

                  {/* Hidden File & Camera Inputs */}
                  <input
                    ref={frontFileInputRef}
                    type="file"
                    accept="image/*,.jpg,.jpeg,.png,.bmp,.webp,.tif,.tiff,.pdf"
                    className="hidden"
                    onChange={(e) => handleFileChange(e, 'front')}
                  />
                  <input
                    ref={backFileInputRef}
                    type="file"
                    accept="image/*,.jpg,.jpeg,.png,.bmp,.webp,.tif,.tiff,.pdf"
                    className="hidden"
                    onChange={(e) => handleFileChange(e, 'back')}
                  />
                  <input
                    ref={frontCameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={(e) => handleFileChange(e, 'front')}
                  />
                  <input
                    ref={backCameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={(e) => handleFileChange(e, 'back')}
                  />

                  {/* 1. FRONT CARD PHOTO */}
                  <div className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-2xs space-y-2">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                      <span>وجه البطاقة (الأمامي)</span>
                      {formData.idCardFront && (
                        <span className="text-[10px] font-bold text-emerald-600">تم الحفظ ✓</span>
                      )}
                    </div>

                    {/* Preview box */}
                    <div
                      onClick={() => formData.idCardFront && setPreviewImage({ src: formData.idCardFront, title: 'وجه بطاقة الرقم القومي (أمامي)' })}
                      className={`w-full aspect-[1.6/1] rounded-lg border-2 ${
                        formData.idCardFront
                          ? 'border-indigo-200 bg-indigo-50/30 cursor-pointer hover:border-indigo-400 group relative overflow-hidden'
                          : 'border-dashed border-slate-200 bg-slate-50 flex flex-col items-center justify-center text-slate-400'
                      } transition-all`}
                    >
                      {formData.idCardFront ? (
                        <>
                          <img
                            src={formData.idCardFront}
                            alt="وجه البطاقة"
                            className="w-full h-full object-cover rounded-md"
                          />
                          <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity text-white text-xs font-bold gap-1">
                            <Eye size={14} />
                            <span>تكبير</span>
                          </div>
                        </>
                      ) : (
                        <div className="flex flex-col items-center justify-center p-2 text-center select-none">
                          <CreditCard size={24} className="text-slate-300 mb-1" />
                          <span className="text-[11px] font-bold text-slate-500">لا توجد صورة</span>
                          <span className="text-[9px] text-slate-400">وجه البطاقة</span>
                        </div>
                      )}
                    </div>

                    {/* Actions */}
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => frontFileInputRef.current?.click()}
                        className="flex items-center justify-center gap-1 px-2 py-1.5 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg transition-colors cursor-pointer"
                        title="اختيار صورة من الجهاز"
                      >
                        <Upload size={12} />
                        <span>من ملف</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => startWebcam('front')}
                        className="flex items-center justify-center gap-1 px-2 py-1.5 text-xs font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg transition-colors cursor-pointer"
                        title="التقاط بالكاميرا"
                      >
                        <Camera size={12} />
                        <span>الكاميرا</span>
                      </button>
                    </div>

                    {formData.idCardFront && (
                      <div className="flex items-center justify-between pt-1 border-t border-slate-100">
                        <button
                          type="button"
                          onClick={() => setPreviewImage({ src: formData.idCardFront!, title: 'وجه بطاقة الرقم القومي (أمامي)' })}
                          className="text-[11px] font-bold text-indigo-600 hover:underline flex items-center gap-1"
                        >
                          <Eye size={12} />
                          <span>معاينة</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteCardPhoto('front')}
                          className="text-[11px] font-bold text-rose-600 hover:underline flex items-center gap-1"
                        >
                          <Trash2 size={12} />
                          <span>حذف</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 2. BACK CARD PHOTO */}
                  <div className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-2xs space-y-2">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                      <span>ظهر البطاقة (الخلفي)</span>
                      {formData.idCardBack && (
                        <span className="text-[10px] font-bold text-emerald-600">تم الحفظ ✓</span>
                      )}
                    </div>

                    {/* Preview box */}
                    <div
                      onClick={() => formData.idCardBack && setPreviewImage({ src: formData.idCardBack, title: 'ظهر بطاقة الرقم القومي (خلفي)' })}
                      className={`w-full aspect-[1.6/1] rounded-lg border-2 ${
                        formData.idCardBack
                          ? 'border-indigo-200 bg-indigo-50/30 cursor-pointer hover:border-indigo-400 group relative overflow-hidden'
                          : 'border-dashed border-slate-200 bg-slate-50 flex flex-col items-center justify-center text-slate-400'
                      } transition-all`}
                    >
                      {formData.idCardBack ? (
                        <>
                          <img
                            src={formData.idCardBack}
                            alt="ظهر البطاقة"
                            className="w-full h-full object-cover rounded-md"
                          />
                          <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity text-white text-xs font-bold gap-1">
                            <Eye size={14} />
                            <span>تكبير</span>
                          </div>
                        </>
                      ) : (
                        <div className="flex flex-col items-center justify-center p-2 text-center select-none">
                          <CreditCard size={24} className="text-slate-300 mb-1" />
                          <span className="text-[11px] font-bold text-slate-500">لا توجد صورة</span>
                          <span className="text-[9px] text-slate-400">ظهر البطاقة</span>
                        </div>
                      )}
                    </div>

                    {/* Actions */}
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => backFileInputRef.current?.click()}
                        className="flex items-center justify-center gap-1 px-2 py-1.5 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg transition-colors cursor-pointer"
                        title="اختيار صورة من الجهاز"
                      >
                        <Upload size={12} />
                        <span>من ملف</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => startWebcam('back')}
                        className="flex items-center justify-center gap-1 px-2 py-1.5 text-xs font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg transition-colors cursor-pointer"
                        title="التقاط بالكاميرا"
                      >
                        <Camera size={12} />
                        <span>الكاميرا</span>
                      </button>
                    </div>

                    {formData.idCardBack && (
                      <div className="flex items-center justify-between pt-1 border-t border-slate-100">
                        <button
                          type="button"
                          onClick={() => setPreviewImage({ src: formData.idCardBack!, title: 'ظهر بطاقة الرقم القومي (خلفي)' })}
                          className="text-[11px] font-bold text-indigo-600 hover:underline flex items-center gap-1"
                        >
                          <Eye size={12} />
                          <span>معاينة</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteCardPhoto('back')}
                          className="text-[11px] font-bold text-rose-600 hover:underline flex items-center gap-1"
                        >
                          <Trash2 size={12} />
                          <span>حذف</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Left Side - Form Fields */}
                <div className="flex-1 space-y-6">
                  {/* Customer Number & Name */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4">
                      <label className="block text-sm font-medium text-gray-600 mb-2">رقم العميل</label>
                      <div className="text-2xl font-bold text-indigo-600">{nextCustomerNumber}</div>
                    </div>
                    <div className="md:col-span-2 space-y-4">
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-sm font-medium text-gray-600 mb-1">اسم العميل *</label>
                          <input
                            type="text"
                            value={formData.name}
                            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                            required
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-gray-600 mb-1">النوع</label>
                          <div className="flex gap-4 h-10 items-center">
                            <label className="flex items-center gap-2 cursor-pointer">
                              <input
                                type="radio"
                                name="gender"
                                value="male"
                                checked={formData.gender === 'male'}
                                onChange={() => setFormData({ ...formData, gender: 'male' })}
                                className="w-4 h-4 text-indigo-600"
                              />
                              <span className="text-sm">ذكر</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                              <input
                                type="radio"
                                name="gender"
                                value="female"
                                checked={formData.gender === 'female'}
                                onChange={() => setFormData({ ...formData, gender: 'female' })}
                                className="w-4 h-4 text-indigo-600"
                              />
                              <span className="text-sm">أنثى</span>
                            </label>
                          </div>
                        </div>
                      </div>

                      {/* Legal Status Toggle */}
                      <div className="p-4 rounded-xl border border-red-200 bg-red-50 space-y-3">
                        <div className="flex items-center justify-between gap-4">
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 bg-red-100 text-red-600 rounded-full flex items-center justify-center shrink-0">
                              <Gavel size={20} />
                            </div>
                            <div>
                              <h4 className="font-bold text-red-800 text-sm">الشئون القانونية والنزاعات</h4>
                              <p className="text-xs text-red-600">تفعيل هذا الخيار سيضع العميل في القائمة السوداء ويمنع التعامل معه.</p>
                            </div>
                          </div>
                          <label className="flex items-center cursor-pointer">
                            <div className="relative">
                              <input
                                type="checkbox"
                                className="sr-only"
                                checked={formData.isSued}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setShowLegalCaseModal(true);
                                  } else {
                                    setFormData({
                                      ...formData,
                                      isSued: false,
                                      suedDate: '',
                                      caseNumber: '',
                                      caseYear: '',
                                      caseCourt: '',
                                      caseNotes: '',
                                    });
                                  }
                                }}
                              />
                              <div className={`block w-14 h-8 rounded-full transition-colors ${formData.isSued ? 'bg-red-500' : 'bg-gray-300'}`}></div>
                              <div className={`dot absolute left-1 top-1 bg-white w-6 h-6 rounded-full transition-transform ${formData.isSued ? 'transform translate-x-6' : ''}`}></div>
                            </div>
                          </label>
                        </div>

                        {formData.isSued && (
                          <div className="pt-2.5 border-t border-red-200/80 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2 text-red-900 font-bold">
                              {formData.caseNumber ? (
                                <span className="px-2.5 py-1 rounded-lg bg-white border border-red-200">
                                  رقم القضية: {formData.caseNumber}{formData.caseYear ? ` لسنة ${formData.caseYear}` : ''}
                                </span>
                              ) : (
                                <span className="text-red-700/80 font-semibold">لم يتم تسجيل رقم القضية بعد</span>
                              )}
                              {formData.caseCourt && (
                                <span className="px-2.5 py-1 rounded-lg bg-white border border-red-200 text-slate-700">
                                  {formData.caseCourt}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowLegalCaseModal(true)}
                              className="px-3 py-1 rounded-lg bg-white hover:bg-red-100 text-red-700 border border-red-200 font-bold transition-colors cursor-pointer"
                            >
                              تعديل بيانات القضية
                            </button>
                          </div>
                        )}
                      </div>

                      <LegalReferralModal
                        open={showLegalCaseModal}
                        customerName={formData.name || selectedCustomer?.name || 'العميل'}
                        isEditing={formData.isSued}
                        initialValues={{
                          caseNumber: formData.caseNumber,
                          caseYear: formData.caseYear,
                          caseCourt: formData.caseCourt,
                          caseNotes: formData.caseNotes,
                        }}
                        onClose={() => setShowLegalCaseModal(false)}
                        onConfirm={(vals) => {
                          setFormData((prev) => ({
                            ...prev,
                            isSued: true,
                            suedDate: prev.suedDate || new Date().toISOString(),
                            caseNumber: vals.caseNumber,
                            caseYear: vals.caseYear,
                            caseCourt: vals.caseCourt,
                            caseNotes: vals.caseNotes,
                          }));
                          setShowLegalCaseModal(false);
                        }}
                      />
                    </div>
                  </div>

                  {/* Personal Info Section */}
                  <div className="border border-gray-300 rounded-xl p-4">
                    <h3 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
                      <CreditCard size={18} className="text-indigo-600" />
                      البيانات الشخصية
                    </h3>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">العنوان *</label>
                        <input
                          type="text"
                          value={formData.address}
                          onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">المدينة *</label>
                        <input
                          type="text"
                          value={formData.city}
                          onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">المحافظة *</label>
                        <input
                          type="text"
                          value={formData.governorate}
                          onChange={(e) => setFormData({ ...formData, governorate: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">المنطقة *</label>
                        <input
                          type="text"
                          value={formData.region}
                          onChange={(e) => setFormData({ ...formData, region: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">رقم الهاتف *</label>
                        <input
                          type="tel"
                          value={formData.phone}
                          onChange={(e) => setFormData({ ...formData, phone: e.target.value.replace(/\D/g, '') })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">الإيميل</label>
                        <input
                          type="email"
                          value={formData.email}
                          onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                        />
                      </div>
                    </div>
                  </div>

                  {/* ID & Financial Info Section */}
                  <div className="border border-gray-300 rounded-xl p-4">
                    <h3 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
                      <FileText size={18} className="text-indigo-600" />
                      البيانات الثبوتية والمالية
                    </h3>
                    <div className="mb-3">
                      <PersonRiskAlert
                        nationalId={formData.nationalId}
                        phone={formData.phone}
                        excludeCustomerId={isEditing ? selectedCustomer?.id : undefined}
                        context="customer"
                      />
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">الرقم القومى *</label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={14}
                          value={formData.nationalId}
                          onChange={(e) => handleNationalIdChange(e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">تاريخ الميلاد *</label>
                        <DatePicker
                          value={formData.dateOfBirth}
                          onChange={(date) =>
                            setFormData({
                              ...formData,
                              dateOfBirth: date,
                              age: date ? String(calculateAgeFromDate(date)) : '',
                            })
                          }
                          className="w-full border-gray-300 px-3 py-2"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">العمر *</label>
                        <input
                          type="number"
                          value={formData.age}
                          readOnly
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg bg-gray-50 text-gray-700 outline-none"
                          required
                        />
                      </div>
                    </div>
                  </div>

                  {/* Notes */}
                  <div>
                    <label className="block text-sm font-medium text-gray-600 mb-1">ملاحظات</label>
                    <textarea
                      value={formData.notes}
                      onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                      rows={2}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none resize-none"
                    />
                  </div>

                  {/* Note: Guarantors are now managed per invoice/contract */}
                  <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-3 text-xs font-semibold text-blue-800 flex items-center gap-2">
                    <Users size={16} className="text-blue-600 shrink-0" />
                    <span>يتم تسجيل الضامنين الآن مع كل فاتورة/عقد بشكل مستقل للحفاظ على السجل القانوني لكل فاتورة.</span>
                  </div>
                </div>
              </div>
              </div>

              {/* Form Actions Footer */}
              <div className="border-t border-slate-200 flex gap-3 shrink-0 justify-end bg-slate-50 px-6 py-4">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-6 py-2 border border-gray-300 text-gray-700 bg-white rounded-lg hover:bg-gray-50 transition-colors font-bold"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isSavingCustomer}
                  className="px-6 py-2 bg-[#1e40af] text-white rounded-lg hover:bg-[#1d4ed8] transition-colors font-bold flex items-center gap-1.5 shadow-2xs disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Save size={16} />
                  <span>{isSavingCustomer ? 'جاري الحفظ...' : 'حفظ البيانات'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Search Modal */}
      {searchModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl w-full max-w-2xl shadow-2xl">
            <div className="p-4 border-b border-gray-200 flex items-center justify-between">
              <h3 className="font-bold text-lg text-gray-800">بحث عن عميل</h3>
              <button
                onClick={() => setSearchModal(false)}
                className="p-2 hover:bg-gray-100 rounded-lg"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-4">
              <input
                type="text"
                placeholder="أدخل رقم العميل أو الاسم أو رقم الهاتف..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none mb-4"
                autoFocus
              />
              <div className="max-h-80 overflow-y-auto border border-gray-200 rounded-lg">
                {modalCustomers.map(customer => (
                  <div
                    key={customer.id}
                    onClick={() => {
                      handleEdit(customer);
                      setSearchModal(false);
                    }}
                    className="p-4 border-b border-gray-100 hover:bg-gray-50 cursor-pointer last:border-b-0"
                  >
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-bold text-gray-800">{customer.name}</div>
                        <div className="text-sm text-gray-500">{customer.phone}</div>
                      </div>
                      <div className="text-left">
                        <div className="text-sm font-semibold text-indigo-600">{customer.customerNumber}</div>
                        <div className={`text-sm ${Math.round(Number(customer.balance)) > 0 ? 'text-red-600' : 'text-slate-500'}`}>
                          {formatCurrency(customer.balance)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                {filteredCustomers.length === 0 && (
                  <div className="p-8 text-center text-gray-500">
                    لا توجد نتائج
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Live Webcam Modal */}
      {webcamSide && (
        <div className="fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl flex flex-col text-white">
            <div className="p-4 bg-slate-800 flex items-center justify-between border-b border-slate-700">
              <div className="flex items-center gap-2">
                <Camera size={18} className="text-blue-400" />
                <h3 className="font-bold text-sm">
                  {webcamSide === 'front' ? 'التقاط صورة وجه البطاقة (الأمامي)' : 'التقاط صورة ظهر البطاقة (الخلفي)'}
                </h3>
              </div>
              <button
                type="button"
                onClick={stopWebcam}
                className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-700 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="relative aspect-[16/10] bg-black flex items-center justify-center overflow-hidden">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                className="w-full h-full object-cover"
              />
              {/* ID Card Guide Outline */}
              <div className="absolute inset-8 border-2 border-dashed border-white/60 rounded-xl pointer-events-none flex items-center justify-center">
                <span className="text-[11px] font-bold bg-black/60 px-2 py-1 rounded-md text-white/90">
                  ضع البطاقة داخل الإطار
                </span>
              </div>
            </div>

            <div className="p-4 bg-slate-800 flex items-center justify-between gap-3 border-t border-slate-700">
              <button
                type="button"
                onClick={stopWebcam}
                className="px-4 py-2 text-xs font-bold bg-slate-700 hover:bg-slate-600 rounded-xl transition-colors cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="button"
                onClick={() => captureWebcam(webcamSide)}
                className="flex items-center gap-2 px-6 py-2.5 text-xs font-black bg-blue-600 hover:bg-blue-500 text-white rounded-xl shadow-lg transition-transform active:scale-95 cursor-pointer"
              >
                <Camera size={16} />
                <span>التقاط الصورة الآن</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Image Preview Lightbox Modal */}
      {previewImage && (
        <div
          className="fixed inset-0 z-[100] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4 animate-fadeIn"
          onClick={() => setPreviewImage(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-3xl w-full overflow-hidden shadow-2xl flex flex-col relative"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CreditCard size={18} className="text-blue-400" />
                <h3 className="font-bold text-sm">{previewImage.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setPreviewImage(null)}
                className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
                title="إغلاق المعاينة"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-4 bg-slate-100 flex items-center justify-center max-h-[75vh] overflow-auto">
              <img
                src={previewImage.src}
                alt={previewImage.title}
                className="max-w-full max-h-[70vh] object-contain rounded-xl shadow-md border border-slate-200"
              />
            </div>
            <div className="p-3 bg-white border-t border-slate-200 flex items-center justify-between">
              <span className="text-xs text-slate-400 font-semibold">اضغط Esc أو في أي مكان بالخارج للإغلاق</span>
              <button
                type="button"
                onClick={() => setPreviewImage(null)}
                className="px-5 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white rounded-xl transition-colors cursor-pointer"
              >
                إغلاق المعاينة
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
