import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Save,
  Building,
  Trash2,
  Download,
  Upload,
  Landmark,
  CheckCircle2,
  Wifi,
  WifiOff,
  Copy,
  Server,
  Monitor,
  RefreshCw,
  AlertCircle,
  Clock,
  Folder,
  Play,
  Search,
  ExternalLink,
  RotateCcw,
  QrCode,
  Wallet,
  FileText,
  MessageSquare,
  Send,
  Shield,
  Database,
  AlertTriangle,
} from 'lucide-react';
import QRCode from 'qrcode';
import { useAuth } from '../context/AuthContext';
import { useDialog } from '../context/DialogContext';
import { useRealtimeSync } from '../lib/realtimeSync';
import RolePermissionsManager from '../components/RolePermissionsManager';
import { Setting, OpeningBalances } from '../types';
import {
  clearAllData,
  downloadDatabaseBackup,
  restoreDatabaseBackup,
  getOpeningBalances,
  saveOpeningBalances,
} from '../lib/storage';
import {
  api,
  isApiMode,
  API_BASE,
  getApiToken,
  setServerApiUrl,
  clearServerApiUrl,
  getServerApiUrl,
  testServerUrl,
  detectLocalMachineMode,
  isLoopbackUrl,
} from '../lib/apiClient';
import { hasPermission, isAdmin } from '../lib/permissions';
import { scanLanForServer } from '../lib/lanDiscovery';
import {
  buildWin7MirrorSetupBat,
  generateSafeDeviceId,
  isSafeWinBackupPath,
  normalizeServerUrl,
} from '../lib/win7MirrorScript';
import { applyUiZoom, DEFAULT_UI_ZOOM, getSavedUiZoom, MAX_UI_ZOOM, MIN_UI_ZOOM, UI_ZOOM_STEP } from '../lib/uiZoom';
import DocumentTemplatesManager from '../components/DocumentTemplatesManager';
import WhatsappControlCenter from '../components/WhatsappControlCenter';
import TelegramNotificationsManager from '../components/TelegramNotificationsManager';
import AiAssistantSettings from '../components/AiAssistantSettings';
import PaymentChannelsManager from '../components/PaymentChannelsManager';

async function fetchNetworkInfo(retries = 2, delayMs = 600) {
  const currentBase = getServerApiUrl();
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      let res = await fetch(`${currentBase}/system/network-info`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) {
        res = await fetch(`${currentBase}/api/system/network-info`, { signal: AbortSignal.timeout(3000) });
      }
      if (res.ok) {
        return (await res.json()) as {
          ok: boolean;
          mode?: 'server' | 'client';
          localIp: string;
          hostname: string;
          frontendUrl?: string;
          apiUrl?: string;
          dbConfig?: { mode?: string; host?: string; db?: { host: string; port: number; database: string } };
        };
      }
    } catch (e) {
      if (attempt === retries) throw e;
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error('Could not fetch network info');
}

async function saveDbConfig(payload: {
  host: string;
  port: number;
  database: string;
  mode: 'server' | 'client';
}) {
  const currentBase = getServerApiUrl();
  const token = getApiToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res = await fetch(`${currentBase}/system/db-config`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (res.status === 404) {
    res = await fetch(`${currentBase}/api/system/db-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `HTTP ${res.status}`);
  }
  return res.json();
}

async function testConnection(ip: string) {
  try {
    const res = await fetch(`http://${ip}:4000/health`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) return true;
  } catch {
    // Fallback to /api/health
  }
  try {
    const res2 = await fetch(`http://${ip}:4000/api/health`, { signal: AbortSignal.timeout(4000) });
    return res2.ok;
  } catch {
    return false;
  }
}

export default function Settings() {
  const { settings, updateSettings, user } = useAuth();
  const { confirmDialog, showToast } = useDialog();
  const [formData, setFormData] = useState<Setting>(settings);
  useEffect(() => {
    setFormData(settings);
  }, [settings]);
  const [saved, setSaved] = useState(false);
  const [companyCollapsed, setCompanyCollapsed] = useState<boolean>(() => Boolean(settings?.companyName));
  const [backupBusy, setBackupBusy] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const [obData, setObData] = useState<Omit<OpeningBalances, 'updatedAt'>>(() => {
    const ob = getOpeningBalances();
    return {
      startingCashBalance: ob.startingCashBalance,
      startingReceivables: ob.startingReceivables,
      startingPayables: ob.startingPayables,
      startingInventoryValue: ob.startingInventoryValue,
      baselineCapital: ob.baselineCapital ?? 0,
    };
  });
  const [obSaved, setObSaved] = useState(false);
  const [obLoading, setObLoading] = useState(false);
  const [obSubmitting, setObSubmitting] = useState(false);

  const loadOpeningBalances = async () => {
    setObLoading(true);
    try {
      if (isApiMode()) {
        const backendOb = await api.getOpeningBalances();
        if (backendOb) {
          setObData({
            startingCashBalance: Number(backendOb.startingCashBalance || 0),
            startingReceivables: Number(backendOb.startingReceivables || 0),
            startingPayables: Number(backendOb.startingPayables || 0),
            startingInventoryValue: Number(backendOb.startingInventoryValue || 0),
            baselineCapital: Number(backendOb.baselineCapital ?? 0),
          });
        }
      }
    } catch (e) {
      console.error('Failed to load opening balances in Settings:', e);
    } finally {
      setObLoading(false);
    }
  };

  useRealtimeSync(['settings'], () => {
    void loadOpeningBalances();
    if (isApiMode()) {
      void api.getSettings().then((fresh) => {
        if (fresh) {
          setFormData((prev) => ({ ...prev, ...fresh }));
        }
      }).catch(() => {});
    }
  });

  const [searchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab') as 'company' | 'channels' | 'documents' | 'network' | 'backup' | 'balances' | 'whatsapp' | 'telegram' | 'ai' | 'roles' | 'danger' | null;
  const [activeTab, setActiveTab] = useState<'company' | 'channels' | 'documents' | 'network' | 'backup' | 'balances' | 'whatsapp' | 'telegram' | 'ai' | 'roles' | 'danger'>(() => {
    if (requestedTab && ['company', 'channels', 'documents', 'network', 'backup', 'balances', 'whatsapp', 'telegram', 'ai', 'roles', 'danger'].includes(requestedTab)) {
      return requestedTab;
    }
    return 'company';
  });

  useEffect(() => {
    if (requestedTab && ['company', 'channels', 'documents', 'network', 'backup', 'balances', 'whatsapp', 'telegram', 'ai', 'roles', 'danger'].includes(requestedTab)) {
      setActiveTab(requestedTab);
    }
  }, [requestedTab]);

  useEffect(() => {
    if (activeTab === 'balances') {
      void loadOpeningBalances();
    }
  }, [activeTab]);
  const [networkInfo, setNetworkInfo] = useState<{
    localIp: string;
    hostname: string;
    frontendUrl?: string;
    apiUrl?: string;
  } | null>(null);
  const [networkLoading, setNetworkLoading] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [machineMode, setMachineMode] = useState<'server' | 'client'>(() => detectLocalMachineMode());
  const [allowModeSwitch, setAllowModeSwitch] = useState(false);
  const [clientIp, setClientIp] = useState(() => {
    const saved = localStorage.getItem('server_api_url');
    if (saved) return saved.replace(/^https?:\/\//, '').replace(/:4000$/, '');
    return '192.168.1.9';
  });
  const [connStatus, setConnStatus] = useState<'idle' | 'testing' | 'connected' | 'failed'>('idle');
  const [connSaved, setConnSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [scanLoading, setScanLoading] = useState(false);

  interface TrustedBackupDeviceInfo {
    deviceId: string;
    deviceName: string;
    authorizedAt: string;
    authorizedBy: string;
    lastPullAt: string | null;
    lastPullFileName: string | null;
  }

  interface AutoBackupSettings {
    enabled: boolean;
    destinationPath: string;
    frequency: 'daily' | 'twice_daily' | 'hourly';
    backupTime: string;
    retentionDays: number;
    lastBackupAt: string | null;
    lastBackupStatus: 'success' | 'failed' | null;
    lastBackupFileName: string | null;
    trustedBackupDevice?: TrustedBackupDeviceInfo | null;
  }

  interface LocalMirrorBackupConfig {
    deviceId: string;
    deviceName: string;
    enabled: boolean;
    destinationPath: string;
    retentionDays: number;
    hasMirrorToken: boolean;
    lastPullAt: string | null;
    lastPullFileName: string | null;
    lastPullStatus: 'success' | 'failed' | null;
    lastPullError: string | null;
  }

  const [autoBackupConfig, setAutoBackupConfig] = useState<AutoBackupSettings>({
    enabled: true,
    destinationPath: 'D:\\AlMuttahida_Backups',
    frequency: 'daily',
    backupTime: '23:00',
    retentionDays: 30,
    lastBackupAt: null,
    lastBackupStatus: null,
    lastBackupFileName: null,
    trustedBackupDevice: null,
  });
  const [autoBackupLoading, setAutoBackupLoading] = useState(false);
  const [autoBackupSaved, setAutoBackupSaved] = useState(false);
  const [localMirrorCfg, setLocalMirrorCfg] = useState<LocalMirrorBackupConfig | null>(null);
  const [localMirrorSaving, setLocalMirrorSaving] = useState(false);
  const [localMirrorSaved, setLocalMirrorSaved] = useState(false);
  const [mirrorAuthorizing, setMirrorAuthorizing] = useState(false);
  const [mirrorRevoking, setMirrorRevoking] = useState(false);
  const [mirrorPulling, setMirrorPulling] = useState(false);
  const [mirrorStatusMsg, setMirrorStatusMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [win7DeviceName, setWin7DeviceName] = useState('Win7-Client');
  const [win7ServerUrl, setWin7ServerUrl] = useState(() => {
    if (typeof window !== 'undefined' && /^https?:/i.test(window.location.protocol) && !isLoopbackUrl(window.location.origin)) {
      return window.location.origin;
    }
    const base = getServerApiUrl();
    return base && !isLoopbackUrl(base) ? base : 'http://192.168.1.9:4000';
  });
  const [win7DestPath, setWin7DestPath] = useState('D:\\AlMuttahida_Backups');
  const [win7RetentionDays, setWin7RetentionDays] = useState(30);
  const [win7Generating, setWin7Generating] = useState(false);
  const [win7Generated, setWin7Generated] = useState(false);
  const [obCollapsed, setObCollapsed] = useState<boolean>(() => localStorage.getItem('almuttahida_ob_collapsed') === '1');
  const [autoBackupCollapsed, setAutoBackupCollapsed] = useState<boolean>(() => localStorage.getItem('almuttahida_autobackup_collapsed') === '1');
  const [manualBackupRunning, setManualBackupRunning] = useState(false);
  const [manualBackupSuccessMsg, setManualBackupSuccessMsg] = useState<string | null>(null);

  const toggleObCollapsed = (collapsed: boolean) => {
    setObCollapsed(collapsed);
    if (collapsed) {
      localStorage.setItem('almuttahida_ob_collapsed', '1');
    } else {
      localStorage.removeItem('almuttahida_ob_collapsed');
    }
  };

  const toggleAutoBackupCollapsed = (collapsed: boolean) => {
    setAutoBackupCollapsed(collapsed);
    if (collapsed) {
      localStorage.setItem('almuttahida_autobackup_collapsed', '1');
    } else {
      localStorage.removeItem('almuttahida_autobackup_collapsed');
    }
  };

  const loadLocalMirrorConfig = async () => {
    try {
      const electronAPI = (window as any).electronAPI;
      if (!electronAPI?.getLocalBackupConfig) return;
      const cfg = await electronAPI.getLocalBackupConfig();
      if (cfg) {
        setLocalMirrorCfg(cfg);
      }
      if (electronAPI.getMachineConfig) {
        const mCfg = await electronAPI.getMachineConfig();
        if (mCfg?.mode === 'server' || mCfg?.mode === 'client') {
          setMachineMode(mCfg.mode);
        }
      }
    } catch (e) {
      console.warn('Could not load local mirror backup config:', e);
    }
  };

  const loadAutoBackupConfig = async () => {
    try {
      setAutoBackupLoading(true);
      const res = await api.getAutoBackupConfig();
      if (res) {
        setAutoBackupConfig({
          enabled: res.enabled ?? true,
          destinationPath: res.destinationPath || 'D:\\AlMuttahida_Backups',
          frequency: res.frequency || 'daily',
          backupTime: res.backupTime || '23:00',
          retentionDays: res.retentionDays || 30,
          lastBackupAt: res.lastBackupAt || null,
          lastBackupStatus: res.lastBackupStatus || null,
          lastBackupFileName: res.lastBackupFileName || null,
          trustedBackupDevice: res.trustedBackupDevice || null,
        });
      }
    } catch (e) {
      console.warn('Could not load auto backup config:', e);
    } finally {
      setAutoBackupLoading(false);
    }
  };

  const handleAuthorizeThisDevice = async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.setLocalMirrorToken || !localMirrorCfg) return;
    const existing = autoBackupConfig.trustedBackupDevice;
    if (existing && existing.deviceId !== localMirrorCfg.deviceId) {
      const confirmed = await confirmDialog({
        title: 'استبدال جهاز النسخ الموثوق؟',
        message: `الجهاز المعتمد حالياً هو "${existing.deviceName}". اعتماد هذا الجهاز (${localMirrorCfg.deviceName}) سيلغي اعتماد الجهاز السابق فوراً.`,
        confirmText: 'اعتماد هذا الجهاز',
        type: 'warning',
      });
      if (!confirmed) return;
    }
    try {
      setMirrorAuthorizing(true);
      setMirrorStatusMsg(null);
      const res = await api.authorizeBackupDevice({
        deviceId: localMirrorCfg.deviceId,
        deviceName: localMirrorCfg.deviceName,
      });
      const tokenRes = await electronAPI.setLocalMirrorToken(res.mirrorToken);
      if (!tokenRes?.ok) {
        throw new Error(tokenRes?.error || 'تعذر حفظ رمز الاعتماد على هذا الجهاز.');
      }
      if (tokenRes.config) setLocalMirrorCfg(tokenRes.config);
      setAutoBackupConfig((prev) => ({ ...prev, trustedBackupDevice: res.trustedBackupDevice || null }));
      setMirrorStatusMsg({
        type: 'success',
        text: 'تم اعتماد هذا الجهاز بنجاح كجهاز النسخ الاحتياطي الموثوق. اختر مجلد الحفظ المحلي وفعّل السحب التلقائي.',
      });
    } catch (err: any) {
      setMirrorStatusMsg({ type: 'error', text: err?.message || 'تعذر اعتماد هذا الجهاز.' });
    } finally {
      setMirrorAuthorizing(false);
    }
  };

  const handleRevokeTrustedDevice = async () => {
    const existing = autoBackupConfig.trustedBackupDevice;
    if (!existing) return;
    const confirmed = await confirmDialog({
      title: 'إلغاء اعتماد جهاز النسخ الاحتياطي؟',
      message: `هل أنت متأكد من إلغاء اعتماد الجهاز "${existing.deviceName}"؟ سيتوقف عن سحب أي نسخ احتياطية جديدة من السيرفر فوراً.`,
      confirmText: 'إلغاء الاعتماد',
      type: 'danger',
    });
    if (!confirmed) return;
    try {
      setMirrorRevoking(true);
      setMirrorStatusMsg(null);
      await api.revokeBackupDevice();
      const electronAPI = (window as any).electronAPI;
      if (electronAPI?.clearLocalMirrorToken && localMirrorCfg?.deviceId === existing.deviceId) {
        const cleared = await electronAPI.clearLocalMirrorToken();
        if (cleared?.config) setLocalMirrorCfg(cleared.config);
      }
      setAutoBackupConfig((prev) => ({ ...prev, trustedBackupDevice: null }));
      setMirrorStatusMsg({ type: 'info', text: 'تم إلغاء اعتماد الجهاز الموثوق.' });
    } catch (err: any) {
      setMirrorStatusMsg({ type: 'error', text: err?.message || 'تعذر إلغاء اعتماد الجهاز.' });
    } finally {
      setMirrorRevoking(false);
    }
  };

  const handleBrowseLocalMirrorFolder = async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.selectDirectory || !localMirrorCfg) return;
    try {
      const selected = await electronAPI.selectDirectory(localMirrorCfg.destinationPath || undefined);
      if (selected) {
        setLocalMirrorCfg((prev) => (prev ? { ...prev, destinationPath: selected } : prev));
      }
    } catch (e) {
      console.warn('Local mirror folder selection error:', e);
    }
  };

  const handleSaveLocalMirrorConfig = async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.saveLocalBackupConfig || !localMirrorCfg) return;
    try {
      setLocalMirrorSaving(true);
      setMirrorStatusMsg(null);
      const res = await electronAPI.saveLocalBackupConfig({
        enabled: localMirrorCfg.enabled,
        destinationPath: localMirrorCfg.destinationPath,
        retentionDays: localMirrorCfg.retentionDays,
      });
      if (!res?.ok) {
        setMirrorStatusMsg({ type: 'error', text: res?.error || 'تعذر حفظ إعدادات هذا الجهاز.' });
        return;
      }
      if (res.config) setLocalMirrorCfg(res.config);
      setLocalMirrorSaved(true);
      setTimeout(() => setLocalMirrorSaved(false), 3500);
    } catch (err: any) {
      setMirrorStatusMsg({ type: 'error', text: err?.message || 'تعذر حفظ إعدادات هذا الجهاز.' });
    } finally {
      setLocalMirrorSaving(false);
    }
  };

  const handleRunLocalMirrorPullNow = async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.runLocalMirrorBackup || !localMirrorCfg) return;
    try {
      setMirrorPulling(true);
      setMirrorStatusMsg(null);
      // Persist current path/retention changes before pulling
      if (localMirrorCfg.destinationPath.trim()) {
        await electronAPI.saveLocalBackupConfig({
          enabled: localMirrorCfg.enabled,
          destinationPath: localMirrorCfg.destinationPath,
          retentionDays: localMirrorCfg.retentionDays,
        });
      }
      const res = await electronAPI.runLocalMirrorBackup();
      if (!res?.ok) {
        setMirrorStatusMsg({ type: 'error', text: res?.error || 'تعذر سحب أحدث نسخة احتياطية.' });
      } else if (res.skipped) {
        setMirrorStatusMsg({
          type: 'info',
          text: `أحدث نسخة موجودة بالفعل على هذا الجهاز (${res.fileName}).`,
        });
      } else {
        setMirrorStatusMsg({
          type: 'success',
          text: `تم سحب وحفظ النسخة الاحتياطية بنجاح: ${res.fileName}`,
        });
      }
      await Promise.all([loadLocalMirrorConfig(), loadAutoBackupConfig()]);
    } catch (err: any) {
      setMirrorStatusMsg({ type: 'error', text: err?.message || 'فشل سحب النسخة الاحتياطية.' });
    } finally {
      setMirrorPulling(false);
    }
  };

  const handleGenerateWin7MirrorScript = async () => {
    const cleanName = win7DeviceName.trim();
    if (!cleanName) {
      setMirrorStatusMsg({ type: 'error', text: 'اكتب اسم الجهاز الفرعي أولاً (مثال: Win7-Client).' });
      return;
    }
    const normalizedUrl = normalizeServerUrl(win7ServerUrl);
    if (!normalizedUrl) {
      setMirrorStatusMsg({ type: 'error', text: 'عنوان السيرفر غير صالح. مثال: http://192.168.1.9:4000' });
      return;
    }
    if (isLoopbackUrl(normalizedUrl)) {
      setMirrorStatusMsg({
        type: 'error',
        text: 'لا تستخدم localhost أو 127.0.0.1 هنا — اكتب IP السيرفر على الشبكة (مثال: http://192.168.1.9:4000).',
      });
      return;
    }
    const cleanDest = win7DestPath.trim().replace(/[\\/]+$/, '');
    if (!isSafeWinBackupPath(cleanDest)) {
      setMirrorStatusMsg({
        type: 'error',
        text: 'مسار مجلد الحفظ غير صالح أو غير مسموح به. مثال: D:\\AlMuttahida_Backups أو E:\\AlMuttahida_Backups',
      });
      return;
    }
    const safeRetention = Math.max(1, Math.min(365, Number(win7RetentionDays) || 30));

    const existing = autoBackupConfig.trustedBackupDevice;
    if (existing) {
      const confirmed = await confirmDialog({
        title: 'استبدال جهاز النسخ الموثوق؟',
        message: `الجهاز المعتمد حالياً هو "${existing.deviceName}". إنشاء ملف تفعيل جديد باسم "${cleanName}" سيلغي اعتماد الجهاز السابق فوراً.`,
        confirmText: 'اعتماد وتحميل الملف',
        type: 'warning',
      });
      if (!confirmed) return;
    }

    try {
      setWin7Generating(true);
      setWin7Generated(false);
      setMirrorStatusMsg(null);
      const deviceId = generateSafeDeviceId();
      const res = await api.authorizeBackupDevice({
        deviceId,
        deviceName: cleanName,
      });
      const script = buildWin7MirrorSetupBat({
        serverUrl: normalizedUrl,
        deviceId,
        deviceName: cleanName,
        mirrorToken: res.mirrorToken,
        destinationPath: cleanDest,
        retentionDays: safeRetention,
      });

      const blob = new Blob([script.content], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = script.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      setAutoBackupConfig((prev) => ({ ...prev, trustedBackupDevice: res.trustedBackupDevice || null }));
      setWin7Generated(true);
      setMirrorStatusMsg({
        type: 'success',
        text: `تم اعتماد "${cleanName}" وتحميل ملف ${script.fileName}. شغّله مرتين بالماوس على جهاز ويندوز 7 لإكمال التفعيل.`,
      });
    } catch (err: any) {
      setMirrorStatusMsg({ type: 'error', text: err?.message || 'تعذر إنشاء ملف التفعيل لجهاز ويندوز 7.' });
    } finally {
      setWin7Generating(false);
    }
  };

  const handleSaveAutoBackup = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    try {
      setAutoBackupLoading(true);
      const res = await api.updateAutoBackupConfig(autoBackupConfig);
      if (res?.config) {
        setAutoBackupConfig(res.config);
      }
      setAutoBackupSaved(true);
      setTimeout(() => setAutoBackupSaved(false), 3500);
      toggleAutoBackupCollapsed(true);
    } catch (err: any) {
      showToast(err.message || 'تعذر حفظ إعدادات النسخ التلقائي.', 'error');
    } finally {
      setAutoBackupLoading(false);
    }
  };

  const handleBrowseFolder = async () => {
    try {
      const electronAPI = (window as any).electronAPI;
      if (electronAPI?.selectDirectory) {
        const selected = await electronAPI.selectDirectory();
        if (selected) {
          setAutoBackupConfig((prev) => ({ ...prev, destinationPath: selected }));
        }
      } else {
        const manual = prompt('أدخل مسار مجلد حفظ النسخ الاحتياطية:', autoBackupConfig.destinationPath);
        if (manual && manual.trim()) {
          setAutoBackupConfig((prev) => ({ ...prev, destinationPath: manual.trim() }));
        }
      }
    } catch (e: any) {
      console.warn('Folder selection error:', e);
    }
  };

  const handleRunAutoBackupNow = async () => {
    try {
      setManualBackupRunning(true);
      setManualBackupSuccessMsg(null);
      const res = await api.runAutoBackupNow();
      setManualBackupSuccessMsg(`تم إنشاء وحفظ النسخة الاحتياطية بنجاح: ${res.fileName}`);
      await loadAutoBackupConfig();
      setTimeout(() => setManualBackupSuccessMsg(null), 6000);
    } catch (err: any) {
      showToast(err.message || 'فشل تشغيل النسخ الاحتياطي التلقائي.', 'error');
    } finally {
      setManualBackupRunning(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'backup') {
      void loadAutoBackupConfig();
      void loadLocalMirrorConfig();
    }
  }, [activeTab]);

  const loadNetworkInfo = async () => {
    setNetworkLoading(true);
    setNetworkError(null);
    try {
      // 1. Always determine THIS machine's actual role locally first (never trust remote server's mode)
      const electronApi = (window as any)?.electronAPI;
      let resolvedLocalMode: 'server' | 'client' = detectLocalMachineMode();
      if (electronApi?.getMachineConfig) {
        try {
          const localCfg = await electronApi.getMachineConfig();
          if (localCfg?.mode === 'server' || localCfg?.mode === 'client') {
            resolvedLocalMode = localCfg.mode;
          }
          if (localCfg?.mode === 'client' && localCfg?.serverIp && !clientIp) {
            setClientIp(String(localCfg.serverIp));
          }
        } catch {
          // Fallback to URL-based detection
        }
      }
      const activeBase = getServerApiUrl();
      if (!isLoopbackUrl(activeBase)) {
        resolvedLocalMode = 'client';
      }
      setMachineMode(resolvedLocalMode);

      const data = await fetchNetworkInfo();
      setNetworkInfo({
        localIp: data.localIp,
        hostname: data.hostname,
        frontendUrl: data.frontendUrl || `http://${data.localIp}:4000`,
        apiUrl: data.apiUrl || `http://${data.localIp}:4000`,
      });
    } catch {
      const saved = localStorage.getItem('server_api_url');
      if (saved && !isLoopbackUrl(saved)) {
        setMachineMode('client');
      }
    } finally {
      setNetworkLoading(false);
    }
  };

  const [appVersion, setAppVersion] = useState<string>('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckMsg, setUpdateCheckMsg] = useState<string | null>(null);
  const [uiZoom, setUiZoom] = useState<number>(() => getSavedUiZoom());
  const [preventSleep, setPreventSleep] = useState<boolean>(true);
  const [preventSleepActive, setPreventSleepActive] = useState<boolean>(false);

  useEffect(() => {
    const onZoomChanged = (e: Event) => {
      const next = (e as CustomEvent<number>).detail;
      if (typeof next === 'number') setUiZoom(next);
    };
    window.addEventListener('erp:ui-zoom-changed', onZoomChanged);
    return () => window.removeEventListener('erp:ui-zoom-changed', onZoomChanged);
  }, []);

  useEffect(() => {
    if (activeTab === 'network') {
      void loadNetworkInfo();
      const apiBridge = (window as any)?.electronAPI;
      if (apiBridge?.getAppVersion) {
        void apiBridge.getAppVersion().then((v: string) => setAppVersion(v || '')).catch(() => {});
      }
      if (apiBridge?.getPreventSleep) {
        void apiBridge.getPreventSleep().then((res: any) => {
          if (typeof res?.enabled === 'boolean') setPreventSleep(res.enabled);
          if (typeof res?.active === 'boolean') setPreventSleepActive(res.active);
        }).catch(() => {});
      }
    }
  }, [activeTab]);

  const handleTogglePreventSleep = async (next: boolean) => {
    setPreventSleep(next);
    const apiBridge = (window as any)?.electronAPI;
    if (apiBridge?.setPreventSleep) {
      try {
        const res = await apiBridge.setPreventSleep(next);
        if (typeof res?.active === 'boolean') setPreventSleepActive(res.active);
        showToast(
          next ? 'تم تفعيل منع الجهاز الرئيسي من السكون أثناء تشغيل البرنامج' : 'تم إيقاف منع وضع السكون',
          'success',
        );
      } catch (err: any) {
        showToast(err?.message || 'تعذر تحديث إعداد السكون', 'error');
      }
    }
  };

  const handleCheckForUpdates = async () => {
    const apiBridge = (window as any)?.electronAPI;
    if (!apiBridge?.checkForUpdates) {
      setUpdateCheckMsg('الفحص التلقائي متاح في تطبيق سطح المكتب المثبت (EXE) فقط.');
      return;
    }
    setCheckingUpdate(true);
    setUpdateCheckMsg(null);
    try {
      const isNewerVersion = (remote: string, current: string) => {
        const r = remote.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
        const c = current.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(r.length, c.length); i++) {
          const rv = r[i] || 0;
          const cv = c[i] || 0;
          if (rv > cv) return true;
          if (rv < cv) return false;
        }
        return false;
      };

      const res = await apiBridge.checkForUpdates();
      if (res?.error) {
        const errText = String(res.error);
        const isOfflineErr = /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ENOTFOUND/i.test(errText);
        setUpdateCheckMsg(isOfflineErr ? 'تعذر الفحص: لا يوجد اتصال بالإنترنت حالياً.' : `تعذر الفحص: ${errText}`);
      } else if (res?.supported === false) {
        setUpdateCheckMsg(res?.message || 'الفحص التلقائي يعمل في النسخة المثبتة فقط');
      } else if (res?.version && appVersion && isNewerVersion(res.version, appVersion)) {
        setUpdateCheckMsg(`يتوفر إصدار أحدث (${res.version}) — جاري التحميل في الخلفية...`);
      } else {
        setUpdateCheckMsg(`النظام محدّث على آخر إصدار (v${appVersion || res?.version || 'الحالي'}).`);
      }
    } catch (err: any) {
      setUpdateCheckMsg(err?.message || 'حدث خطأ أثناء فحص التحديثات');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const browserLanUrl =
    networkInfo?.frontendUrl || `http://${networkInfo?.localIp || 'localhost'}:4000`;

  useEffect(() => {
    let cancelled = false;
    if (activeTab !== 'network' || !browserLanUrl) return;
    QRCode.toDataURL(browserLanUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#0f1f4a', light: '#ffffff' },
    })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, browserLanUrl]);

  const handleCopyIp = () => {
    if (!networkInfo) return;
    navigator.clipboard.writeText(networkInfo.localIp).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleCopyUrl = () => {
    const url = networkInfo?.frontendUrl || `http://${networkInfo?.localIp || 'localhost'}:4000`;
    navigator.clipboard.writeText(url).then(() => {
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    });
  };

  const handleSaveModeServer = async () => {
    setNetworkLoading(true);
    setNetworkError(null);
    try {
      clearServerApiUrl();
      const electronApi = (window as any)?.electronAPI;
      if (electronApi?.saveConfig) {
        const res = await electronApi.saveConfig({ mode: 'server' });
        if (res && res.ok === false) {
          throw new Error(res.error || 'تعذر تفعيل وضع الجهاز الرئيسي');
        }
      }
      await saveDbConfig({ host: '127.0.0.1', port: 1433, database: 'AlMuttahida_New', mode: 'server' });
      setMachineMode('server');
      setAllowModeSwitch(false);
      setConnSaved(true);
      setTimeout(() => setConnSaved(false), 3000);
      showToast('تم حفظ وضع الجهاز الرئيسي بنجاح', 'success');
      void loadNetworkInfo();
    } catch (err: any) {
      const msg = err?.message || 'تعذر حفظ الإعدادات';
      setNetworkError(msg);
      showToast(msg, 'error');
    } finally {
      setNetworkLoading(false);
    }
  };

  const handleTestAndSaveClient = async () => {
    if (!clientIp.trim()) return;
    setConnStatus('testing');
    setNetworkError(null);
    try {
      const testRes = await testServerUrl(clientIp);
      if (!testRes.ok) throw new Error(testRes.message || 'connection failed');
      const electronApi = (window as any)?.electronAPI;
      if (electronApi?.saveConfig) {
        const saveRes = await electronApi.saveConfig({ mode: 'client', serverIp: clientIp.trim(), serverUrl: clientIp.trim(), host: clientIp.trim() });
        if (saveRes && saveRes.ok === false) {
          throw new Error(saveRes.error || 'تعذر حفظ وضع الجهاز الفرعي');
        }
      }
      setServerApiUrl(clientIp);
      setMachineMode('client');
      setAllowModeSwitch(false);
      setConnStatus('connected');
      setConnSaved(true);
      showToast('تم ربط الجهاز الفرعي بالخادم الرئيسي وحفظ الإعدادات بنجاح', 'success');
      setTimeout(() => setConnSaved(false), 4000);
    } catch (e: any) {
      setConnStatus('failed');
      setNetworkError('فشل الاتصال أو الحفظ على: ' + clientIp + (e?.message ? ` (${e.message})` : '') + ' — تأكد أن السيرفر قيد التشغيل على الجهاز الرئيسي.');
      setTimeout(() => setConnStatus('idle'), 6000);
    }
  };

  const handleAutoScan = async () => {
    setScanLoading(true);
    setNetworkError(null);
    setConnStatus('testing');
    try {
      const discoveredUrl = await scanLanForServer();
      if (discoveredUrl) {
        const cleanHost = discoveredUrl.replace(/^https?:\/\//, '').replace(/:4000$/, '');
        const electronApi = (window as any)?.electronAPI;
        if (electronApi?.saveConfig) {
          await electronApi.saveConfig({ mode: 'client', serverIp: cleanHost, serverUrl: discoveredUrl, host: cleanHost });
        }
        setClientIp(cleanHost);
        setServerApiUrl(discoveredUrl);
        setMachineMode('client');
        setAllowModeSwitch(false);
        setConnStatus('connected');
        setConnSaved(true);
        setTimeout(() => setConnSaved(false), 4000);
      } else {
        setConnStatus('failed');
        setNetworkError('لم يتم العثور على سيرفر نشط في الشبكة المحلية تلقائياً. تأكد من تشغيل السيرفر على الجهاز الرئيسي ثم ادخل رقم الـ IP يدوياً.');
        setTimeout(() => setConnStatus('idle'), 5000);
      }
    } catch (e: any) {
      setConnStatus('failed');
      setNetworkError('حدث خطأ أثناء فحص الشبكة: ' + e.message);
    } finally {
      setScanLoading(false);
    }
  };

  const handleResetToLocalhost = () => {
    clearServerApiUrl();
    window.location.reload();
  };

  const [isSavingCompany, setIsSavingCompany] = useState(false);
  const [isClearingData, setIsClearingData] = useState(false);
  const [clearDataPassword, setClearDataPassword] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingCompany) return;
    setIsSavingCompany(true);
    const updated = { ...formData };
    try {
      await updateSettings(updated);
      setFormData(updated);
      setSaved(true);
      setCompanyCollapsed(true);
      showToast('تم حفظ إعدادات النظام بنجاح', 'success');
      setTimeout(() => setSaved(false), 3000);
    } catch (err: any) {
      showToast(err?.message || 'تعذر حفظ الإعدادات. يرجى التحقق من الصلاحيات واتصال الخادم.', 'error');
    } finally {
      setIsSavingCompany(false);
    }
  };

  const handleObSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setObSubmitting(true);
    try {
      if (isApiMode()) {
        await api.updateOpeningBalances(obData);
      }
      saveOpeningBalances(obData, false);

      setObSaved(true);
      showToast('تم حفظ الأرصدة الافتتاحية بنجاح', 'success');
      setTimeout(() => setObSaved(false), 4000);
      toggleObCollapsed(true);
    } catch (err: any) {
      console.error('Failed to save opening balances:', err);
      showToast(err?.message || 'حدث خطأ أثناء حفظ الأرصدة الافتتاحية', 'error');
    } finally {
      setObSubmitting(false);
    }
  };

  const handleExportBackup = async () => {
    try {
      setBackupBusy(true);
      await downloadDatabaseBackup();
    } catch (err: any) {
      showToast(err.message || 'تعذر تصدير النسخة الاحتياطية.', 'error');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportBackup = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    const isConfirmed = await confirmDialog({
      title: 'استيراد نسخة احتياطية',
      message: 'استيراد النسخة الاحتياطية سيستبدل بيانات النظام الحالية بالكامل.',
      subMessage: 'هل تريد المتابعة واستبدال البيانات الحالية؟',
      confirmText: 'نعم، استيراد واستبدال',
      cancelText: 'إلغاء',
      type: 'warning',
    });
    if (!isConfirmed) return;

    const reader = new FileReader();
    reader.onload = async () => {
      setBackupBusy(true);
      try {
        await restoreDatabaseBackup(String(reader.result || ''));
        showToast('تم استيراد النسخة الاحتياطية بنجاح. ستتم إعادة تحميل النظام.', 'success');
        setTimeout(() => window.location.reload(), 1500);
      } catch (err: any) {
        showToast(err.message || 'تعذر استيراد ملف النسخة الاحتياطية.', 'error');
      } finally {
        setBackupBusy(false);
      }
    };
    reader.onerror = () => {
      setBackupBusy(false);
      showToast('تعذر قراءة ملف النسخة الاحتياطية.', 'error');
    };
    reader.readAsText(file);
  };

  const handleClearData = async () => {
    if (isClearingData) return;
    if (isApiMode() && !clearDataPassword.trim()) {
      showToast('يرجى إدخال كلمة مرور مدير النظام للتأكيد.', 'warning');
      return;
    }
    setIsClearingData(true);
    try {
      await clearAllData(clearDataPassword);
      setClearDataPassword('');
      setShowDeleteConfirm(false);
      window.location.reload();
    } catch (err: any) {
      showToast(err?.message || 'تعذر مسح البيانات.', 'error');
    } finally {
      setIsClearingData(false);
    }
  };

  const tabGroups: Array<{
    title: string;
    items: Array<{
      key: typeof activeTab;
      label: string;
      icon: React.ElementType;
      danger?: boolean;
    }>;
  }> = [
    {
      title: 'عام ومالي',
      items: [
        { key: 'company', label: 'معلومات الشركة', icon: Building },
        { key: 'channels', label: 'قنوات الدفع والخزائن', icon: Wallet },
        { key: 'documents', label: 'قوالب المستندات', icon: FileText },
        { key: 'balances', label: 'الأرصدة الافتتاحية', icon: Landmark },
      ],
    },
    {
      title: 'التكامل والربط',
      items: [
        ...(user?.role === 'admin' ? [{ key: 'ai' as const, label: 'المساعد الذكي (رشيد)', icon: Shield }] : []),
        { key: 'whatsapp', label: 'رسائل الواتساب', icon: MessageSquare },
        { key: 'telegram', label: 'إشعارات تليجرام', icon: Send },
        { key: 'network', label: 'إعدادات الشبكة', icon: Wifi },
      ],
    },
    {
      title: 'النظام والأمان',
      items: [
        { key: 'backup', label: 'النسخ الاحتياطي', icon: Database },
        ...(user?.role === 'admin' ? [{ key: 'roles' as const, label: 'صلاحيات الأدوار', icon: Shield }] : []),
        { key: 'danger', label: 'منطقة الخطر', icon: AlertTriangle, danger: true },
      ],
    },
  ];

  return (
    <div className="space-y-4" dir="rtl">
      <div className="bg-white rounded-2xl px-6 py-4 shadow-xs border border-slate-200/80 flex items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-900">الإعدادات</h2>
          <p className="text-slate-500 text-xs mt-0.5">إدارة إعدادات النظام، الفواتير، النسخ الاحتياطي، والاتصال بالشبكة</p>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-xs border border-slate-200/80 overflow-hidden flex flex-col lg:flex-row min-h-[540px]">
        {/* Vertical Settings Navigation Sidebar */}
        <aside className="w-full lg:w-64 shrink-0 bg-slate-50/75 border-b lg:border-b-0 lg:border-l border-slate-200/80 p-3 space-y-4">
          {tabGroups.map((group) => (
            <div key={group.title} className="space-y-1">
              <p className="px-2.5 text-[11px] font-bold text-slate-400 tracking-wide">{group.title}</p>
              <div className="flex flex-wrap lg:flex-col gap-1">
                {group.items.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeTab === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setActiveTab(tab.key)}
                      className={`flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-xs sm:text-[13px] font-bold transition-all cursor-pointer text-right lg:w-full ${
                        isActive
                          ? tab.danger
                            ? 'bg-rose-50 text-rose-700 border border-rose-200/90 shadow-2xs'
                            : 'bg-white text-[#1e40af] border border-blue-200/90 shadow-2xs'
                          : tab.danger
                            ? 'text-rose-600/80 hover:bg-rose-50/60 hover:text-rose-700 border border-transparent'
                            : 'text-slate-600 hover:bg-white/80 hover:text-slate-900 border border-transparent'
                      }`}
                    >
                      <span
                        className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                          isActive
                            ? tab.danger
                              ? 'bg-rose-100 text-rose-600'
                              : 'bg-blue-50 text-[#1e40af]'
                            : tab.danger
                              ? 'bg-rose-50 text-rose-500'
                              : 'bg-slate-200/60 text-slate-500'
                        }`}
                      >
                        <Icon size={15} />
                      </span>
                      <span className="truncate">{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </aside>

        {/* Active Settings Content Area */}
        <div className="flex-1 min-w-0 bg-white">

        {activeTab === 'company' && (
          <div className="p-6">
            <div className="border border-slate-200 rounded-xl p-5 space-y-4 bg-slate-50/60">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
                    <Building size={19} />
                  </div>
                  <div>
                    <h4 className="font-bold text-slate-800 text-sm">معلومات الشركة ({formData.companyName || 'غير محدد'})</h4>
                    <p className="text-xs text-slate-500">
                      {formData.companyAddress || 'اسم الشركة، العنوان، الهاتف، والعملة المستخدمة في الفواتير والمستندات.'}
                    </p>
                  </div>
                </div>

                {companyCollapsed && (
                  <div className="flex items-center gap-2 self-start sm:self-auto">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold">
                      <CheckCircle2 size={14} />
                      <span>مفعّل ومحفوظ</span>
                    </span>
                    {hasPermission(user, 'settings:manage') && (
                      <button
                        type="button"
                        onClick={() => setCompanyCollapsed(false)}
                        className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold shadow-xs transition-colors cursor-pointer"
                      >
                        تعديل الإعدادات
                      </button>
                    )}
                  </div>
                )}
              </div>

              {!companyCollapsed && (
                <form onSubmit={handleSubmit} className="space-y-5 pt-1">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">اسم الشركة</label>
                      <input
                        type="text"
                        value={formData.companyName}
                        onChange={(e) => setFormData({ ...formData, companyName: e.target.value })}
                        className="input-ui w-full bg-white"
                        required
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">عنوان الشركة</label>
                      <input
                        type="text"
                        value={formData.companyAddress}
                        onChange={(e) => setFormData({ ...formData, companyAddress: e.target.value })}
                        className="input-ui w-full bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">رقم الهاتف</label>
                      <input
                        type="text"
                        value={(formData as any).companyPhone ?? ''}
                        onChange={(e) => setFormData({ ...formData, companyPhone: e.target.value } as any)}
                        className="input-ui w-full bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">العملة</label>
                      <select
                        value={formData.currency || 'جنيه'}
                        onChange={(e) => setFormData({ ...formData, currency: e.target.value })}
                        className="input-ui w-full bg-white"
                      >
                        <option value="جنيه">جنيه مصري (جنيه)</option>
                        <option value="EGP">جنيه مصري (EGP)</option>
                        <option value="USD">دولار امريكي (USD)</option>
                        <option value="SAR">ريال سعودي (SAR)</option>
                        <option value="AED">درهم اماراتي (AED)</option>
                      </select>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 pt-2">
                    {hasPermission(user, 'settings:manage') ? (
                      <>
                        <button
                          type="submit"
                          disabled={isSavingCompany}
                          className="flex items-center gap-2 bg-[#1e40af] text-white px-6 py-2.5 rounded-lg hover:bg-[#1d4ed8] transition-colors font-bold text-sm shadow-2xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <Save size={16} />
                          {isSavingCompany ? 'جاري الحفظ...' : 'حفظ الاعدادات'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setCompanyCollapsed(true)}
                          className="px-4 py-2.5 rounded-lg bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold cursor-pointer"
                        >
                          إلغاء
                        </button>
                      </>
                    ) : (
                      <span className="text-xs font-bold text-amber-700 bg-amber-50 px-3.5 py-2 rounded-lg border border-amber-200">
                        وضع العرض فقط (ليس لديك صلاحية تعديل الإعدادات)
                      </span>
                    )}
                    {saved && (
                      <span className="flex items-center gap-1 text-emerald-600 font-bold text-sm">
                        <CheckCircle2 size={16} />
                        تم الحفظ بنجاح
                      </span>
                    )}
                  </div>
                </form>
              )}
            </div>
          </div>
        )}

        {activeTab === 'network' && (
          <div className="p-6 space-y-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Wifi size={18} className="text-blue-600" />
                <h3 className="font-bold text-slate-800">اعدادات الشبكة وربط الأجهزة</h3>
              </div>
              <button
                type="button"
                onClick={() => void loadNetworkInfo()}
                disabled={networkLoading}
                className="flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-blue-600 px-3 py-1.5 rounded-lg border border-slate-200 hover:border-blue-300 transition-colors cursor-pointer"
              >
                <RefreshCw size={13} className={networkLoading ? 'animate-spin text-blue-600' : ''} />
                تحديث معلومات الشبكة
              </button>
            </div>

            {networkError && (
              <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-4 py-3 text-xs font-bold">
                <AlertCircle size={16} className="text-amber-600 shrink-0" />
                <span>{networkError}</span>
              </div>
            )}

            {/* Mode Status (Read-Only by default) or Selection Cards (when unlocked) */}
            {!allowModeSwitch ? (
              <div className={`flex flex-wrap items-center justify-between gap-4 p-5 rounded-2xl border-2 ${
                machineMode === 'server'
                  ? 'border-blue-200 bg-blue-50/50'
                  : 'border-indigo-200 bg-indigo-50/50'
              }`}>
                <div className="flex items-start gap-3.5">
                  <div className={`p-3 rounded-xl shrink-0 ${
                    machineMode === 'server' ? 'bg-[#1e40af] text-white' : 'bg-[#1e40af] text-white'
                  }`}>
                    {machineMode === 'server' ? <Server size={22} /> : <Monitor size={22} />}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-black text-base text-slate-800">
                        {machineMode === 'server' ? 'جهاز رئيسي (Server)' : 'جهاز فرعي (Client)'}
                      </span>
                      <span className={`text-[11px] font-black px-2.5 py-0.5 rounded-full border ${
                        machineMode === 'server'
                          ? 'text-blue-700 bg-blue-100 border-blue-200'
                          : 'text-indigo-700 bg-indigo-100 border-indigo-200'
                      }`}>
                        الوضع النشط
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 leading-relaxed font-semibold">
                      {machineMode === 'server'
                        ? 'الجهاز الأساسي الذي يحمل قاعدة البيانات ومحرك النظام. تشارك منه الرابط لبقية الأجهزة في المكتب.'
                        : 'جهاز فرعي يتصل بالجهاز الرئيسي عبر الشبكة لحفظ واستعراض الفواتير والبيانات.'}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: 'تغيير وضع الجهاز (إعداد متقدم)',
                      message: 'يتم تحديد وضع الجهاز (رئيسي أو فرعي) أثناء التثبيت الأولي للنظام.',
                      subMessage: 'تغيير هذا الوضع قد يقطع الاتصال بقاعدة البيانات إذا تم عن طريق الخطأ. هل تريد فتح خيارات التبديل؟',
                    });
                    if (ok) {
                      setAllowModeSwitch(true);
                    }
                  }}
                  className="text-xs font-bold text-slate-600 hover:text-slate-900 bg-white border border-slate-200 hover:border-slate-300 px-3.5 py-2 rounded-xl transition-all cursor-pointer shadow-2xs shrink-0"
                >
                  تغيير وضع الجهاز (متقدم)
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-xl px-4 py-2.5 text-xs">
                  <span className="font-bold text-amber-800">
                    وضع التعديل المتقدم مفتوح — اختر وضع الجهاز ثم قم بالتأكيد
                  </span>
                  <button
                    type="button"
                    onClick={() => setAllowModeSwitch(false)}
                    className="font-bold text-slate-600 hover:text-slate-900 bg-white border border-slate-200 px-3 py-1 rounded-lg cursor-pointer"
                  >
                    إلغاء / قفل التعديل
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <button
                    type="button"
                    onClick={() => setMachineMode('server')}
                    className={`flex flex-col items-start p-5 rounded-2xl border-2 transition-all cursor-pointer text-right ${
                      machineMode === 'server'
                        ? 'border-blue-600 bg-blue-50/60 shadow-sm'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full mb-3">
                      <div className={`p-2.5 rounded-xl ${machineMode === 'server' ? 'bg-[#1e40af] text-white' : 'bg-slate-100 text-slate-500'}`}>
                        <Server size={22} />
                      </div>
                      {machineMode === 'server' && (
                        <span className="text-xs font-black text-blue-700 bg-blue-100 border border-blue-200 px-2.5 py-0.5 rounded-full">
                          الوضع النشط
                        </span>
                      )}
                    </div>
                    <span className="font-black text-base text-slate-800">جهاز رئيسي (Server)</span>
                    <p className="mt-1 text-xs text-slate-500 leading-relaxed font-semibold">
                      الجهاز الأساسي الذي يحمل قاعدة البيانات ومحرك النظام. تشارك منه الرابط لبقية الأجهزة في المكتب.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setMachineMode('client')}
                    className={`flex flex-col items-start p-5 rounded-2xl border-2 transition-all cursor-pointer text-right ${
                      machineMode === 'client'
                        ? 'border-indigo-600 bg-indigo-50/60 shadow-sm'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full mb-3">
                      <div className={`p-2.5 rounded-xl ${machineMode === 'client' ? 'bg-[#1e40af] text-white' : 'bg-slate-100 text-slate-500'}`}>
                        <Monitor size={22} />
                      </div>
                      {machineMode === 'client' && (
                        <span className="text-xs font-black text-indigo-700 bg-indigo-100 border border-indigo-200 px-2.5 py-0.5 rounded-full">
                          الوضع النشط
                        </span>
                      )}
                    </div>
                    <span className="font-black text-base text-slate-800">جهاز فرعي (Client)</span>
                    <p className="mt-1 text-xs text-slate-500 leading-relaxed font-semibold">
                      جهاز كمبيوتر آخر أو لابتوب في المكتب يتصل بالجهاز الرئيسي عبر الشبكة لحفظ واستعراض الفواتير والبيانات.
                    </p>
                  </button>
                </div>
              </div>
            )}

            {/* SERVER MODE DETAILS */}
            {machineMode === 'server' && (
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-6 space-y-5">
                <div className="flex items-center gap-2 pb-3 border-b border-slate-200">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  <p className="text-sm font-black text-slate-800">
                    هذا الجهاز يعمل كخادم رئيسي (Server)
                  </p>
                  {networkInfo?.hostname && (
                    <span className="mr-auto text-xs text-slate-400 font-bold">
                      اسم الجهاز: <strong className="text-slate-600 font-mono">{networkInfo.hostname}</strong>
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* IP Display Card */}
                  <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
                    <label className="block text-xs font-bold text-slate-500">
                      عنوان IP السيرفر بالشبكة المحلية
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 font-mono font-black text-slate-800 text-base" dir="ltr">
                        {networkLoading ? '...' : (networkInfo?.localIp || '127.0.0.1')}
                      </div>
                      <button
                        type="button"
                        onClick={handleCopyIp}
                        disabled={!networkInfo?.localIp}
                        className={`flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          copied ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                        }`}
                      >
                        {copied ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                        {copied ? 'تم النسخ' : 'نسخ IP'}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400 font-medium">
                      أدخل هذا العنوان في أي جهاز فرعي للربط المباشر.
                    </p>
                  </div>

                  {/* Browser Web Link Card */}
                  <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between gap-4">
                    <div className="flex-1 min-w-0 space-y-2">
                      <label className="block text-xs font-bold text-slate-500">
                        رابط تشغيل النظام من أي متصفح في المكتب
                      </label>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 font-mono font-black text-blue-700 text-xs truncate" dir="ltr">
                          {browserLanUrl}
                        </div>
                        <button
                          type="button"
                          onClick={handleCopyUrl}
                          className={`flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer shrink-0 ${
                            copiedUrl ? 'bg-emerald-600 text-white' : 'bg-blue-50 text-blue-700 hover:bg-blue-100'
                          }`}
                        >
                          {copiedUrl ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                          {copiedUrl ? 'تم النسخ' : 'نسخ الرابط'}
                        </button>
                      </div>
                      <p className="text-[11px] text-slate-400 font-medium">
                        افتح Google Chrome على أي جهاز متصل بالراوتر واكتب الرابط، أو امسح كود QR بكاميرا الموبايل مباشرة.
                      </p>
                    </div>

                    {qrDataUrl && (
                      <button
                        type="button"
                        onClick={() => setShowQrModal(true)}
                        className="shrink-0 flex flex-col items-center gap-1 p-1.5 rounded-xl border border-slate-200 bg-white hover:border-blue-400 hover:shadow-xs transition-all cursor-pointer group"
                        title="اضغط لتكبير QR Code"
                      >
                        <img src={qrDataUrl} alt="QR Code لرابط النظام" className="w-20 h-20 rounded" />
                        <span className="text-[10px] font-bold text-slate-500 group-hover:text-blue-700 flex items-center gap-1">
                          <QrCode size={11} /> تكبير QR
                        </span>
                      </button>
                    )}
                  </div>

                  {showQrModal && qrDataUrl && (
                    <div
                      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
                      onClick={() => setShowQrModal(false)}
                    >
                      <div
                        className="bg-white rounded-2xl p-6 max-w-sm w-full text-center space-y-4 shadow-2xl border border-slate-200"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <h4 className="font-black text-slate-900 text-base">امسح الكود للدخول للنظام</h4>
                        <div className="inline-block p-3 rounded-2xl border-2 border-slate-200 bg-white">
                          <img src={qrDataUrl} alt="QR Code لرابط النظام" className="w-56 h-56 mx-auto" />
                        </div>
                        <div className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 font-mono font-black text-blue-700 text-sm break-all" dir="ltr">
                          {browserLanUrl}
                        </div>
                        <p className="text-xs text-slate-500 font-medium">
                          وجّه كاميرا الموبايل أو التابلت المتصل بنفس الراوتر نحو الكود لفتح النظام فوراً.
                        </p>
                        <button
                          type="button"
                          onClick={() => setShowQrModal(false)}
                          className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold cursor-pointer"
                        >
                          إغلاق
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {allowModeSwitch && (
                  <div className="flex items-center gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => void handleSaveModeServer()}
                      disabled={networkLoading}
                      className="flex items-center gap-2 bg-[#1e40af] text-white px-5 py-2.5 rounded-xl hover:bg-[#1d4ed8] transition-colors text-xs font-bold cursor-pointer shadow-sm"
                    >
                      <Save size={15} />
                      تأكيد وتثبيت وضع الجهاز الرئيسي
                    </button>
                    {connSaved && (
                      <span className="flex items-center gap-1 text-emerald-600 font-bold text-xs bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg">
                        <CheckCircle2 size={15} />
                        تم تثبيت وضع الجهاز الرئيسي بنجاح
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* CLIENT MODE DETAILS */}
            {machineMode === 'client' && (
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200">
                  <div className="flex items-center gap-2">
                    <Monitor size={18} className="text-indigo-600" />
                    <p className="text-sm font-black text-slate-800">
                      إعدادات اتصال الجهاز الفرعي بالخادم الرئيسي
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-xs font-mono font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1 rounded-lg">
                    <span>السيرفر الحالي:</span>
                    <span className="text-indigo-700" dir="ltr">{getServerApiUrl()}</span>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-2">
                    عنوان IP الخادم الرئيسي أو رابطه (مثال: 192.168.1.9)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={clientIp}
                      onChange={(e) => {
                        setClientIp(e.target.value);
                        setConnStatus('idle');
                      }}
                      placeholder="192.168.1.9"
                      className="input-ui flex-1 font-mono text-sm"
                      dir="ltr"
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 font-medium mt-1.5">
                    انسخ عنوان IP من صفحة إعدادات الشبكة على الجهاز الرئيسي وضعه هنا.
                  </p>
                </div>

                {/* Action Buttons */}
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  {/* Test & Save */}
                  <button
                    type="button"
                    onClick={() => void handleTestAndSaveClient()}
                    disabled={connStatus === 'testing' || !clientIp.trim()}
                    className={`flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer shadow-sm ${
                      connStatus === 'testing'
                        ? 'bg-slate-200 text-slate-500 cursor-wait'
                        : 'bg-[#1e40af] text-white hover:bg-[#1d4ed8] disabled:opacity-50'
                    }`}
                  >
                    {connStatus === 'testing' ? (
                      <RefreshCw size={15} className="animate-spin" />
                    ) : (
                      <Wifi size={15} />
                    )}
                    {connStatus === 'testing' ? 'جاري الفحص والربط...' : 'اختبار الاتصال وربط السيرفر'}
                  </button>

                  {/* Auto-scan LAN */}
                  <button
                    type="button"
                    onClick={() => void handleAutoScan()}
                    disabled={scanLoading || connStatus === 'testing'}
                    className="flex items-center gap-2 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-indigo-700 px-4 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer"
                  >
                    <Search size={15} className={scanLoading ? 'animate-spin' : ''} />
                    {scanLoading ? 'جاري فحص الشبكة المحلية...' : 'فحص واكتشاف السيرفر تلقائياً (Auto-Scan)'}
                  </button>

                  {/* Reset to Localhost */}
                  <button
                    type="button"
                    onClick={handleResetToLocalhost}
                    className="flex items-center gap-1.5 text-slate-500 hover:text-slate-700 text-xs font-bold px-3 py-2 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer mr-auto"
                    title="إعادة التعيين للوضع المحلي الافتراضي"
                  >
                    <RotateCcw size={14} />
                    استعادة الوضع الافتراضي
                  </button>
                </div>

                {/* Status Indicator Banners */}
                {connStatus === 'connected' && (
                  <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl px-4 py-3 text-xs font-bold">
                    <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
                    <span>تم الاتصال بالسيرفر بنجاح وتم حفظ الرابط للجهاز الفرعي. يرجى إعادة تحميل الصفحة لتطبيق الربط.</span>
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="mr-auto bg-emerald-600 text-white px-3 py-1 rounded-lg text-xs font-bold hover:bg-emerald-700 transition-colors cursor-pointer"
                    >
                      تحديث الصفحة الآن
                    </button>
                  </div>
                )}

                {connStatus === 'failed' && (
                  <div className="flex items-center gap-2 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-4 py-3 text-xs font-bold">
                    <WifiOff size={16} className="text-rose-600 shrink-0" />
                    <span>فشل الاتصال بالسيرفر. تأكد من صحة رقم الـ IP وأن السيرفر قيد التشغيل على الجهاز الرئيسي.</span>
                  </div>
                )}

                {/* Instructions Box */}
                <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-600 space-y-2">
                  <p className="font-black text-slate-800">خطوات تشغيل جهاز فرعي في المكتب:</p>
                  <ol className="list-decimal list-inside space-y-1 text-slate-500 font-semibold pr-1">
                    <li>تأكد من تشغيل ملف السيستم على الجهاز الرئيسي وتوصيل كلا الجهازين بنفس الراوتر (Wi-Fi أو كابل).</li>
                    <li>افتح صفحة إعدادات الشبكة على الجهاز الرئيسي وانسخ عنوان IP.</li>
                    <li>ألصق عنوان IP في الحقل أعلاه واضغط <strong className="text-slate-700">"اختبار الاتصال وربط السيرفر"</strong>، أو اضغط <strong className="text-slate-700">"فحص واكتشاف السيرفر تلقائياً"</strong>.</li>
                  </ol>
                </div>
              </div>
            )}

            {/* UI Zoom / Font Scale Card */}
            <div className="bg-white border border-slate-200 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <h4 className="text-sm font-black text-slate-900">حجم الخط والواجهة (Zoom)</h4>
                <p className="text-xs text-slate-500 font-medium">
                  تكبير أو تصغير جميع الخطوط والعناصر بنسبة متوازنة دون التأثير على ترتيب الأقسام. (اختصار: <span dir="ltr" className="font-mono font-bold text-slate-700">Ctrl + / Ctrl - / Ctrl 0</span>)
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setUiZoom(applyUiZoom(uiZoom - UI_ZOOM_STEP))}
                  disabled={uiZoom <= MIN_UI_ZOOM}
                  className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-black text-slate-800 cursor-pointer disabled:opacity-40"
                >
                  A-
                </button>
                <button
                  type="button"
                  onClick={() => setUiZoom(applyUiZoom(DEFAULT_UI_ZOOM))}
                  title="إعادة ضبط إلى 100%"
                  className="min-w-[68px] px-3 py-2 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-black text-blue-800 cursor-pointer"
                >
                  {Math.round(uiZoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => setUiZoom(applyUiZoom(uiZoom + UI_ZOOM_STEP))}
                  disabled={uiZoom >= MAX_UI_ZOOM}
                  className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-black text-slate-800 cursor-pointer disabled:opacity-40"
                >
                  A+
                </button>
              </div>
            </div>

            {/* Prevent Sleep Card (Server Mode) */}
            {machineMode === 'server' && (window as any)?.electronAPI?.setPreventSleep && (
              <div className="bg-white border border-slate-200 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h4 className="text-sm font-black text-slate-900">منع الجهاز الرئيسي من الدخول في وضع السكون (Sleep)</h4>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        preventSleepActive
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {preventSleepActive ? 'نشط الآن' : 'متوقف'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 font-medium">
                    يسمح بإطفاء الشاشة لتوفير الكهرباء مع إبقاء الجهاز والسيرفر متصلين لعدم فصل الأجهزة الفرعية. (ملاحظة: في اللابتوب تأكد من ضبط إغلاق الغطاء على Do nothing)
                  </p>
                </div>
                <label className="relative inline-flex items-center cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={preventSleep}
                    onChange={(e) => void handleTogglePreventSleep(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-11 h-6 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:bg-[#1e40af] after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:border after:border-slate-300 after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:-translate-x-5"></div>
                </label>
              </div>
            )}

            {/* System Updates Card */}
            <div className="bg-white border border-slate-200 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <h4 className="text-sm font-black text-slate-900 flex items-center gap-2">
                  <RefreshCw size={16} className="text-blue-600" />
                  <span>تحديثات النظام</span>
                  {appVersion && (
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                      الإصدار الحالي: v{appVersion}
                    </span>
                  )}
                </h4>
                <p className="text-xs text-slate-500">
                  يفحص وجود إصدارات أحدث من الخادم الرسمي عند الاتصال بالإنترنت.
                </p>
                {updateCheckMsg && (
                  <p className="text-xs font-bold text-blue-700 mt-1">{updateCheckMsg}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleCheckForUpdates()}
                disabled={checkingUpdate}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={14} className={checkingUpdate ? 'animate-spin' : ''} />
                <span>{checkingUpdate ? 'جاري الفحص...' : 'فحص التحديثات الآن'}</span>
              </button>
            </div>
          </div>
        )}

        {activeTab === 'balances' && obCollapsed && (
          <div className="p-6">
            <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <CheckCircle2 size={22} />
                </div>
                <div>
                  <h3 className="font-black text-slate-800 text-sm">تم حفظ الأرصدة الافتتاحية بنجاح</h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    الأرصدة المالية محفوظة ومعتمدة في النظام. يمكنك إعادة فتح النموذج عند الحاجة للتعديل.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => toggleObCollapsed(false)}
                className="px-4 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold shadow-xs transition-colors cursor-pointer"
              >
                عرض / تعديل الأرصدة
              </button>
            </div>
          </div>
        )}

        {activeTab === 'balances' && !obCollapsed && (
          <form onSubmit={handleObSubmit} className="p-6 space-y-6">
            {/* Header info */}
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold shadow-xs">
                  <Landmark size={20} />
                </div>
                <div>
                  <h3 className="font-black text-slate-800 text-base">الأرصدة الافتتاحية</h3>
                  <p className="text-xs text-slate-500">
                    ترحيل الأرصدة المالية الافتتاحية للشركة (الخزينة، العملاء، الموردين، المخزون)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void loadOpeningBalances()}
                disabled={obLoading}
                className="flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-blue-600 px-3 py-1.5 rounded-lg border border-slate-200 hover:border-blue-300 transition-colors cursor-pointer"
              >
                <RefreshCw size={13} className={obLoading ? 'animate-spin text-blue-600' : ''} />
                <span>تحديث البيانات</span>
              </button>
            </div>

            {/* Financial Opening Balances */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Landmark size={18} className="text-emerald-600" />
                <h4 className="font-bold text-slate-800 text-sm">
                  الأرصدة المالية الافتتاحية (ترحيل أرقام الشركة القديمة)
                </h4>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    الرصيد الافتتاحي للخزينة (النقدية الفعلية بالدرج)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={obData.startingCashBalance === 0 ? '' : obData.startingCashBalance}
                    onChange={(e) => setObData({ ...obData, startingCashBalance: Number(e.target.value) })}
                    className="input-ui w-full font-bold"
                    placeholder="0.00"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">النقد الفعلي الموجود في الخزينة لبدء العمليات</p>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    إجمالي ديون العملاء الافتتاحية (المتبقي الفعلي على العملاء)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={obData.startingReceivables === 0 ? '' : obData.startingReceivables}
                    onChange={(e) => setObData({ ...obData, startingReceivables: Number(e.target.value) })}
                    className="input-ui w-full font-bold"
                    placeholder="0.00"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">الديون المستحقة على العملاء من فواتير النظام القديم</p>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    إجمالي مستحقات الموردين الافتتاحية (ديون على شركتنا)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={obData.startingPayables === 0 ? '' : obData.startingPayables}
                    onChange={(e) => setObData({ ...obData, startingPayables: Number(e.target.value) })}
                    className="input-ui w-full font-bold"
                    placeholder="0.00"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">مستحقات الموردين القديمة الواجب سدادها</p>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    قيمة بضاعة أول المدة (المخزون الافتتاحي)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={obData.startingInventoryValue === 0 ? '' : obData.startingInventoryValue}
                    onChange={(e) => setObData({ ...obData, startingInventoryValue: Number(e.target.value) })}
                    className="input-ui w-full font-bold"
                    placeholder="0.00"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">القيمة الإجمالية لسعر تكلفة البضائع المتوفرة بالمخازن</p>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    رأس المال الافتتاحي / المرجعي (يُستخدم فقط عند عدم وجود شركاء مسجلين)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={!obData.baselineCapital ? '' : obData.baselineCapital}
                    onChange={(e) => setObData({ ...obData, baselineCapital: Math.max(0, Number(e.target.value) || 0) })}
                    className="input-ui w-full font-bold"
                    placeholder="0.00"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">
                    الافتراضي 0 جنيه. إذا تم تسجيل شركاء برؤوس أموال في صفحة المساهمين يُعتمد إجمالي رؤوس أموال الشركاء تلقائياً في الميزانية.
                  </p>
                </div>
              </div>
            </div>

            {/* Submit Bar */}
            <div className="flex items-center gap-4 pt-2">
              {hasPermission(user, 'settings:manage') ? (
                <button
                  type="submit"
                  disabled={obSubmitting}
                  className="flex items-center gap-2 bg-[#1e40af] hover:bg-[#1d4ed8] text-white px-8 py-3 rounded-xl font-bold text-sm shadow-md transition-all cursor-pointer disabled:opacity-50"
                >
                  <Save size={18} />
                  <span>{obSubmitting ? 'جاري الحفظ...' : 'حفظ الأرصدة الافتتاحية'}</span>
                </button>
              ) : (
                <span className="text-xs font-bold text-amber-700 bg-amber-50 px-3.5 py-2 rounded-lg border border-amber-200">
                  وضع العرض فقط (ليس لديك صلاحية تعديل الإعدادات)
                </span>
              )}
              {obSaved && (
                <span className="flex items-center gap-1.5 text-emerald-600 font-black text-sm">
                  <CheckCircle2 size={18} />
                  <span>تم حفظ الأرصدة الافتتاحية بنجاح!</span>
                </span>
              )}
            </div>
          </form>
        )}

        {activeTab === 'backup' && (
          <div className="p-6 space-y-5">
            <h3 className="font-bold text-slate-800 flex items-center gap-2">
              <Download size={18} className="text-indigo-600" />
              النسخ الاحتياطي لقاعدة البيانات
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="border border-slate-200 rounded-xl p-5 space-y-3">
                <p className="font-bold text-slate-700 text-sm">تصدير نسخة احتياطية</p>
                <p className="text-slate-500 text-xs">تحميل جميع بيانات النظام وقاعدة البيانات في ملف SQL (.sql) شامل لجميع الجداول والعمليات.</p>
                <button
                  type="button"
                  onClick={() => void handleExportBackup()}
                  disabled={backupBusy}
                  className="flex items-center gap-2 bg-emerald-600 text-white px-5 py-2 rounded-lg hover:bg-emerald-700 transition-colors text-sm font-bold disabled:opacity-50"
                >
                  <Download size={15} />
                  {backupBusy ? 'جاري التصدير...' : 'تصدير نسخة احتياطية'}
                </button>
              </div>
              <div className="border border-slate-200 rounded-xl p-5 space-y-3">
                <p className="font-bold text-slate-700 text-sm">استيراد نسخة احتياطية</p>
                <p className="text-slate-500 text-xs">استعادة البيانات من ملف نسخة احتياطية (.sql). سيتم استبدال البيانات الحالية بالكامل.</p>
                <input
                  ref={backupInputRef}
                  type="file"
                  accept=".sql,.json"
                  className="hidden"
                  onChange={handleImportBackup}
                />
                {isAdmin(user) ? (
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={() => backupInputRef.current?.click()}
                    className="flex items-center gap-2 bg-amber-500 text-white px-5 py-2 rounded-lg hover:bg-amber-600 transition-colors text-sm font-bold cursor-pointer disabled:opacity-50"
                  >
                    <Upload size={15} />
                    {backupBusy ? 'جاري الاستيراد...' : 'استيراد نسخة احتياطية'}
                  </button>
                ) : (
                  <span className="text-xs font-bold text-slate-400 block pt-1">
                    استعادة النسخ الاحتياطية متاحة لمدير النظام فقط
                  </span>
                )}
              </div>
            </div>

            {/* Automated Scheduled Backup Card */}
            <div className="border border-slate-200 rounded-xl p-5 space-y-4 bg-slate-50/60">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
                    <Clock size={19} />
                  </div>
                  <div>
                    <h4 className="font-bold text-slate-800 text-sm">النسخ الاحتياطي التلقائي المجدول (Auto-Backup Scheduler)</h4>
                    <p className="text-xs text-slate-500">حفظ نسخة احتياطية لقاعدة البيانات تلقائياً على قرص آمن (مثل D:\) دون مقاطعة العمل.</p>
                  </div>
                </div>

                {autoBackupCollapsed ? (
                  <div className="flex items-center gap-2 self-start sm:self-auto">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold">
                      <CheckCircle2 size={14} />
                      <span>{autoBackupConfig.enabled ? 'مفعّل ومحفوظ' : 'متوقف ومحفوظ'}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleAutoBackupCollapsed(false)}
                      className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold shadow-xs transition-colors cursor-pointer"
                    >
                      تعديل الإعدادات
                    </button>
                  </div>
                ) : (
                  <label className="flex items-center gap-2 cursor-pointer select-none self-start sm:self-auto bg-white px-3 py-1.5 rounded-lg border border-slate-200 shadow-sm">
                    <input
                      type="checkbox"
                      checked={autoBackupConfig.enabled}
                      onChange={(e) => setAutoBackupConfig({ ...autoBackupConfig, enabled: e.target.checked })}
                      className="w-4 h-4 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
                    />
                    <span className="text-xs font-bold text-slate-700">تفعيل النسخ التلقائي</span>
                  </label>
                )}
              </div>

              {!autoBackupCollapsed && (
                <div className="space-y-4 pt-1">
                  {autoBackupConfig.enabled && (
                    <>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      مسار مجلد الحفظ التلقائي (Destination Directory)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={autoBackupConfig.destinationPath}
                        onChange={(e) => setAutoBackupConfig({ ...autoBackupConfig, destinationPath: e.target.value })}
                        placeholder="D:\AlMuttahida_Backups"
                        className="input-ui flex-1 font-mono text-sm"
                        dir="ltr"
                      />
                      <button
                        type="button"
                        onClick={handleBrowseFolder}
                        className="flex items-center gap-1.5 px-3.5 py-2 bg-white border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50 text-xs font-bold transition-colors shadow-sm"
                        title="اختر المجلد من جهازك"
                      >
                        <Folder size={15} className="text-amber-500" />
                        تصفح
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1">
                      يُفضل اختيار قرص غير قرص النظام الأساسي (مثل <span className="font-bold text-slate-600 font-mono">D:\AlMuttahida_Backups</span>) أو وسيط تخزين خارجي لحماية البيانات عند تعطل الويندوز.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">تكرار النسخ الاحتياطي</label>
                      <select
                        value={autoBackupConfig.frequency}
                        onChange={(e) => setAutoBackupConfig({ ...autoBackupConfig, frequency: e.target.value as any })}
                        className="input-ui w-full text-xs"
                      >
                        <option value="daily">يومياً (موصى به)</option>
                        <option value="twice_daily">مرتين يومياً (كل 12 ساعة)</option>
                        <option value="hourly">كل ساعة</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">وقت النسخ اليومي</label>
                      <input
                        type="time"
                        value={autoBackupConfig.backupTime}
                        onChange={(e) => setAutoBackupConfig({ ...autoBackupConfig, backupTime: e.target.value })}
                        className="input-ui w-full text-xs font-mono"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">مدة الاحتفاظ (أقصى عدد نسخ)</label>
                      <input
                        type="number"
                        min="1"
                        max="365"
                        value={autoBackupConfig.retentionDays}
                        onChange={(e) => setAutoBackupConfig({ ...autoBackupConfig, retentionDays: Number(e.target.value) || 30 })}
                        className="input-ui w-full text-xs"
                      />
                      <span className="text-[10px] text-slate-400">حذف النسخ الأقدم تلقائياً لتوفير مساحة القرص</span>
                    </div>
                  </div>

                  {/* Status Strip */}
                  <div className="bg-white border border-slate-200 rounded-lg p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500">حالة آخر عملية نسخ:</span>
                      {autoBackupConfig.lastBackupAt ? (
                        <span className="font-bold text-slate-800">
                          {new Date(autoBackupConfig.lastBackupAt).toLocaleString('ar-EG')}
                          {autoBackupConfig.lastBackupFileName && (
                            <span className="text-indigo-600 font-mono text-[11px] mr-1.5 font-normal">
                              ({autoBackupConfig.lastBackupFileName})
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="text-slate-400">لم يتم إجراء نسخ تلقائي بعد</span>
                      )}
                    </div>
                    <div>
                      {autoBackupConfig.lastBackupStatus === 'success' && (
                        <span className="inline-flex items-center gap-1 text-emerald-600 font-bold bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 text-[11px]">
                          <CheckCircle2 size={13} /> ناجحة
                        </span>
                      )}
                      {autoBackupConfig.lastBackupStatus === 'failed' && (
                        <span className="inline-flex items-center gap-1 text-rose-600 font-bold bg-rose-50 px-2.5 py-0.5 rounded-full border border-rose-200 text-[11px]">
                          <AlertCircle size={13} /> حدث خطأ في النسخ السابق
                        </span>
                      )}
                    </div>
                  </div>

                  {manualBackupSuccessMsg && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-xs font-bold flex items-center gap-2">
                      <CheckCircle2 size={16} className="text-emerald-600" />
                      {manualBackupSuccessMsg}
                    </div>
                  )}
                    </>
                  )}

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleSaveAutoBackup()}
                      disabled={autoBackupLoading}
                      className="flex items-center gap-1.5 bg-[#1e40af] text-white px-5 py-2 rounded-lg hover:bg-[#1d4ed8] transition-colors text-xs font-bold disabled:opacity-50 shadow-2xs cursor-pointer"
                    >
                      <Save size={14} />
                      {autoBackupLoading ? 'جاري الحفظ...' : 'حفظ إعدادات النسخ التلقائي'}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleRunAutoBackupNow()}
                      disabled={manualBackupRunning || autoBackupLoading}
                      className="flex items-center gap-1.5 bg-white border border-slate-300 text-slate-700 px-4 py-2 rounded-lg hover:bg-slate-50 transition-colors text-xs font-bold disabled:opacity-50 shadow-sm"
                    >
                      {manualBackupRunning ? (
                        <RefreshCw size={14} className="animate-spin text-indigo-600" />
                      ) : (
                        <Play size={14} className="text-emerald-600" />
                      )}
                      {manualBackupRunning ? 'جاري إنشاء النسخة...' : 'تشغيل وحفظ نسخة احتياطية الآن بالمجلد'}
                    </button>

                    {autoBackupSaved && (
                      <span className="flex items-center gap-1 text-emerald-600 font-bold text-xs">
                        <CheckCircle2 size={14} />
                        تم حفظ الإعدادات بنجاح
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Single Trusted Client Mirror Backup Card (Admin Only) */}
            {isAdmin(user) && (() => {
              const isElectronClient = Boolean((window as any)?.electronAPI?.getLocalBackupConfig) && machineMode === 'client';
              const trustedDevice = autoBackupConfig.trustedBackupDevice;
              const isThisDeviceAuthorized = Boolean(
                isElectronClient &&
                localMirrorCfg &&
                trustedDevice &&
                localMirrorCfg.deviceId === trustedDevice.deviceId &&
                localMirrorCfg.hasMirrorToken,
              );

              return (
                <div className="border border-slate-200 rounded-xl p-5 space-y-4 bg-white">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                        <Monitor size={19} />
                      </div>
                      <div>
                        <h4 className="font-bold text-slate-800 text-sm">نسخة احتياطية مرآة على جهاز فرعي واحد موثوق</h4>
                        <p className="text-xs text-slate-500">
                          يسحب جهاز فرعي واحد فقط آخر نسخة SQL من السيرفر تلقائياً في الخلفية إلى مجلد محلي مستقل خاص به (دون التأثير على مسار السيرفر أو باقي الأجهزة).
                        </p>
                      </div>
                    </div>

                    {isThisDeviceAuthorized && (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold self-start sm:self-auto">
                        <CheckCircle2 size={14} />
                        <span>هذا الجهاز معتمد</span>
                      </span>
                    )}
                  </div>

                  {/* Currently Authorized Device Info on Server */}
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                    {trustedDevice ? (
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-slate-500">الجهاز الموثوق حالياً:</span>
                          <span className="font-bold text-slate-800 font-mono">{trustedDevice.deviceName}</span>
                          {localMirrorCfg?.deviceId === trustedDevice.deviceId && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                              هذا الجهاز
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>تاريخ الاعتماد: {new Date(trustedDevice.authorizedAt).toLocaleString('ar-EG')}</span>
                          {trustedDevice.lastPullAt ? (
                            <span>
                              آخر سحب من السيرفر: {new Date(trustedDevice.lastPullAt).toLocaleString('ar-EG')}
                              {trustedDevice.lastPullFileName && (
                                <span className="font-mono text-indigo-600 mr-1">({trustedDevice.lastPullFileName})</span>
                              )}
                            </span>
                          ) : (
                            <span>لم يتم سحب أي نسخة بعد</span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="text-slate-500">
                        لا يوجد جهاز فرعي معتمد حالياً. افتح هذه الصفحة من الجهاز الفرعي الموثوق لاعتماده وتحديد مجلد الحفظ الخاص به.
                      </div>
                    )}

                    {trustedDevice && (
                      <button
                        type="button"
                        onClick={() => void handleRevokeTrustedDevice()}
                        disabled={mirrorRevoking}
                        className="px-3.5 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 hover:bg-rose-100 text-xs font-bold transition-colors shrink-0 self-start sm:self-auto cursor-pointer disabled:opacity-50"
                      >
                        {mirrorRevoking ? 'جاري الإلغاء...' : 'إلغاء اعتماد الجهاز'}
                      </button>
                    )}
                  </div>

                  {/* Local Client PC Controls */}
                  {isElectronClient && localMirrorCfg ? (
                    <div className="space-y-4 pt-1">
                      {!isThisDeviceAuthorized && (
                        <div className="flex flex-wrap items-center justify-between gap-3 bg-indigo-50/70 border border-indigo-200 rounded-lg p-3 text-xs">
                          <div className="text-indigo-900">
                            <span className="font-bold">اسم هذا الجهاز الفرعي:</span>{' '}
                            <span className="font-mono">{localMirrorCfg.deviceName}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleAuthorizeThisDevice()}
                            disabled={mirrorAuthorizing}
                            className="flex items-center gap-1.5 bg-[#1e40af] text-white px-4 py-2 rounded-lg hover:bg-[#1d4ed8] text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <Shield size={14} />
                            {mirrorAuthorizing ? 'جاري الاعتماد...' : 'اعتماد هذا الجهاز كجهاز النسخ الموثوق'}
                          </button>
                        </div>
                      )}

                      {isThisDeviceAuthorized && (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <span className="text-xs font-bold text-slate-700">
                              إعدادات السحب المحلي المستقلة لهذا الجهاز (<span className="font-mono">{localMirrorCfg.deviceName}</span>)
                            </span>
                            <label className="flex items-center gap-2 cursor-pointer select-none bg-slate-50 px-3 py-1.5 rounded-lg border border-slate-200">
                              <input
                                type="checkbox"
                                checked={localMirrorCfg.enabled}
                                onChange={(e) => setLocalMirrorCfg({ ...localMirrorCfg, enabled: e.target.checked })}
                                className="w-4 h-4 text-emerald-600 rounded border-slate-300 focus:ring-emerald-500"
                              />
                              <span className="text-xs font-bold text-slate-700">تفعيل السحب التلقائي في الخلفية</span>
                            </label>
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                            <div className="md:col-span-2">
                              <label className="block text-xs font-bold text-slate-700 mb-1">
                                مسار مجلد الحفظ المحلي على هذا الجهاز فقط
                              </label>
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  value={localMirrorCfg.destinationPath}
                                  onChange={(e) => setLocalMirrorCfg({ ...localMirrorCfg, destinationPath: e.target.value })}
                                  placeholder="E:\AlMuttahida_Backups"
                                  className="input-ui flex-1 font-mono text-sm"
                                  dir="ltr"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleBrowseLocalMirrorFolder()}
                                  className="flex items-center gap-1.5 px-3.5 py-2 bg-white border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50 text-xs font-bold transition-colors shadow-sm cursor-pointer"
                                >
                                  <Folder size={15} className="text-amber-500" />
                                  تصفح
                                </button>
                              </div>
                            </div>

                            <div>
                              <label className="block text-xs font-bold text-slate-700 mb-1">عدد النسخ المحتفظ بها</label>
                              <input
                                type="number"
                                min="1"
                                max="365"
                                value={localMirrorCfg.retentionDays}
                                onChange={(e) =>
                                  setLocalMirrorCfg({
                                    ...localMirrorCfg,
                                    retentionDays: Math.max(1, Math.min(365, Number(e.target.value) || 30)),
                                  })
                                }
                                className="input-ui w-full text-xs"
                              />
                            </div>
                          </div>

                          <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <div>
                                <span className="text-slate-500">آخر سحب محلي: </span>
                                {localMirrorCfg.lastPullAt ? (
                                  <span className="font-bold text-slate-800">
                                    {new Date(localMirrorCfg.lastPullAt).toLocaleString('ar-EG')}
                                    {localMirrorCfg.lastPullFileName && (
                                      <span className="font-mono text-indigo-600 text-[11px] mr-1.5 font-normal">
                                        ({localMirrorCfg.lastPullFileName})
                                      </span>
                                    )}
                                  </span>
                                ) : (
                                  <span className="text-slate-400">لم يتم السحب بعد</span>
                                )}
                              </div>
                              {localMirrorCfg.lastPullError && localMirrorCfg.lastPullStatus === 'failed' && (
                                <p className="text-[11px] text-rose-600 font-semibold">{localMirrorCfg.lastPullError}</p>
                              )}
                            </div>
                            <div>
                              {localMirrorCfg.lastPullStatus === 'success' && (
                                <span className="inline-flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 text-[11px]">
                                  <CheckCircle2 size={13} /> ناجحة
                                </span>
                              )}
                              {localMirrorCfg.lastPullStatus === 'failed' && (
                                <span className="inline-flex items-center gap-1 text-rose-700 font-bold bg-rose-50 px-2.5 py-0.5 rounded-full border border-rose-200 text-[11px]">
                                  <AlertCircle size={13} /> تعذر السحب
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-3">
                            <button
                              type="button"
                              onClick={() => void handleSaveLocalMirrorConfig()}
                              disabled={localMirrorSaving}
                              className="flex items-center gap-1.5 bg-[#1e40af] text-white px-5 py-2 rounded-lg hover:bg-[#1d4ed8] transition-colors text-xs font-bold disabled:opacity-50 shadow-2xs cursor-pointer"
                            >
                              <Save size={14} />
                              {localMirrorSaving ? 'جاري الحفظ...' : 'حفظ إعدادات هذا الجهاز'}
                            </button>

                            <button
                              type="button"
                              onClick={() => void handleRunLocalMirrorPullNow()}
                              disabled={mirrorPulling || localMirrorSaving}
                              className="flex items-center gap-1.5 bg-white border border-slate-300 text-slate-700 px-4 py-2 rounded-lg hover:bg-slate-50 transition-colors text-xs font-bold disabled:opacity-50 shadow-sm cursor-pointer"
                            >
                              {mirrorPulling ? (
                                <RefreshCw size={14} className="animate-spin text-emerald-600" />
                              ) : (
                                <Download size={14} className="text-emerald-600" />
                              )}
                              {mirrorPulling ? 'جاري السحب...' : 'سحب أحدث نسخة الآن'}
                            </button>

                            {localMirrorSaved && (
                              <span className="flex items-center gap-1 text-emerald-600 font-bold text-xs">
                                <CheckCircle2 size={14} />
                                تم حفظ إعدادات هذا الجهاز
                              </span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-4 bg-slate-50/70 border border-slate-200 rounded-lg p-4">
                      <div className="space-y-1">
                        <h5 className="text-xs font-bold text-slate-800">
                          إعداد السحب التلقائي لجهاز ويندوز 7 (أو جهاز يعمل من متصفح كروم)
                        </h5>
                        <p className="text-[11px] text-slate-500 leading-relaxed">
                          بما أن المتصفح لا يمكنه الحفظ تلقائياً في مجلدات الجهاز، يمكنك توليد ملف تفعيل واحد (<span className="font-mono font-bold text-slate-700">setup-win7-backup-mirror.bat</span>) يضيف مهمة في الويندوز تسحب آخر نسخة SQL من السيرفر كل 30 دقيقة في الخلفية تلقائياً بدون فتح كروم أو تثبيت EXE.
                        </p>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">اسم الجهاز الفرعي</label>
                          <input
                            type="text"
                            value={win7DeviceName}
                            onChange={(e) => setWin7DeviceName(e.target.value)}
                            placeholder="Win7-Client"
                            className="input-ui w-full text-xs font-mono"
                            dir="ltr"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">عنوان السيرفر على الشبكة</label>
                          <input
                            type="text"
                            value={win7ServerUrl}
                            onChange={(e) => setWin7ServerUrl(e.target.value)}
                            placeholder="http://192.168.1.9:4000"
                            className="input-ui w-full text-xs font-mono"
                            dir="ltr"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">مسار مجلد الحفظ على جهاز ويندوز 7</label>
                          <input
                            type="text"
                            value={win7DestPath}
                            onChange={(e) => setWin7DestPath(e.target.value)}
                            placeholder="D:\AlMuttahida_Backups"
                            className="input-ui w-full text-xs font-mono"
                            dir="ltr"
                          />
                          <p className="text-[10px] text-slate-400 mt-0.5">
                            تأكد أن القرص (مثل <span className="font-mono">D:\</span> أو <span className="font-mono">E:\</span>) موجود فعلاً على جهاز ويندوز 7.
                          </p>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">عدد النسخ المحتفظ بها</label>
                          <input
                            type="number"
                            min="1"
                            max="365"
                            value={win7RetentionDays}
                            onChange={(e) =>
                              setWin7RetentionDays(Math.max(1, Math.min(365, Number(e.target.value) || 30)))
                            }
                            className="input-ui w-full text-xs"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          onClick={() => void handleGenerateWin7MirrorScript()}
                          disabled={win7Generating}
                          className="flex items-center gap-1.5 bg-[#1e40af] text-white px-4 py-2 rounded-lg hover:bg-[#1d4ed8] text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <Download size={14} />
                          {win7Generating ? 'جاري التوليد...' : 'اعتماد هذا الجهاز وتحميل ملف التفعيل (.bat)'}
                        </button>
                      </div>

                      {win7Generated && (
                        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-[11px] text-amber-900 space-y-1 leading-relaxed">
                          <p className="font-bold">خطوات التفعيل على جهاز ويندوز 7:</p>
                          <p>1. شغّل ملف <span className="font-mono font-bold">setup-win7-backup-mirror.bat</span> مرتين بالماوس على جهاز ويندوز 7.</p>
                          <p>2. انتظر ظهور <span className="font-mono font-bold">[OK]</span> — سيُنشئ مهمة مجدولة تسحب آخر نسخة كل 30 دقيقة في الخلفية.</p>
                          <p>3. بعد التأكد من نجاح السحب، <strong>احذف ملف <span className="font-mono">.bat</span> من مجلد التنزيلات (Downloads)</strong> لحماية رمز الاعتماد.</p>
                          <p className="text-amber-800/80 pt-0.5">
                            لإيقاف المهمة لاحقاً على جهاز ويندوز 7: <span className="font-mono" dir="ltr">schtasks /Delete /TN &quot;AlMuttahidaBackupMirror&quot; /F</span>
                          </p>
                        </div>
                      )}

                      <p className="text-[11px] text-slate-400 border-t border-slate-200 pt-2">
                        ملاحظة: لو الجهاز الفرعي يعمل بنظام ويندوز 10 أو 11، يمكنك فتح هذه الصفحة من تطبيق سطح المكتب (EXE) مباشرة بدون ملف تفعيل.
                      </p>
                    </div>
                  )}

                  {mirrorStatusMsg && (
                    <div
                      className={`p-2.5 rounded-lg text-xs font-bold flex items-center gap-2 border ${
                        mirrorStatusMsg.type === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : mirrorStatusMsg.type === 'error'
                            ? 'bg-rose-50 border-rose-200 text-rose-800'
                            : 'bg-sky-50 border-sky-200 text-sky-800'
                      }`}
                    >
                      {mirrorStatusMsg.type === 'error' ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
                      <span>{mirrorStatusMsg.text}</span>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}

        {activeTab === 'channels' && <PaymentChannelsManager />}

        {activeTab === 'documents' && <DocumentTemplatesManager />}

        {activeTab === 'whatsapp' && (
          <WhatsappControlCenter
            formData={formData}
            setFormData={setFormData}
            onSave={handleSubmit}
            saved={saved}
            canManage={hasPermission(user, 'settings:manage')}
          />
        )}

        {activeTab === 'ai' && user?.role === 'admin' && <AiAssistantSettings />}

        {activeTab === 'telegram' && (
          <TelegramNotificationsManager canManage={hasPermission(user, 'settings:manage')} />
        )}

        {activeTab === 'roles' && <RolePermissionsManager />}

        {activeTab === 'danger' && (
          <div className="p-6">
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-5 space-y-4">
              <h3 className="font-bold text-rose-800 flex items-center gap-2">
                <Trash2 size={18} className="text-rose-600" />
                منطقة الخطر
              </h3>
              <p className="text-rose-700 text-sm">مسح كامل البيانات سيحذف جميع السجلات نهائيا. لا يمكن التراجع.</p>
              {isAdmin(user) ? (
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="flex items-center gap-2 bg-rose-600 text-white px-6 py-2 rounded-lg hover:bg-rose-700 transition-colors text-sm font-bold cursor-pointer"
                >
                  <Trash2 size={16} />
                  مسح جميع البيانات
                </button>
              ) : (
                <span className="text-xs font-bold text-slate-500 block pt-1">
                  مسح جميع البيانات متاح لمدير النظام فقط
                </span>
              )}
            </div>

            {showDeleteConfirm && (
              <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
                <div className="bg-white rounded-xl p-6 max-w-sm mx-4 shadow-2xl">
                  <h4 className="text-lg font-black text-slate-800 mb-2">تاكيد المسح الكامل</h4>
                  <p className="text-slate-600 mb-4 text-sm">سيتم حذف جميع البيانات التالية نهائيا:</p>
                  <ul className="text-sm text-slate-600 mb-6 list-disc list-inside space-y-1">
                    <li>سجلات المبيعات</li>
                    <li>بيانات العملاء</li>
                    <li>بيانات الموردين</li>
                    <li>سجلات المدفوعات</li>
                    <li>المصروفات</li>
                    <li>كتالوج الاصناف</li>
                    <li>بيانات المناديب</li>
                  </ul>
                  <p className="text-rose-600 font-bold text-sm mb-4">لا يمكن التراجع عن هذا الاجراء!</p>
                  {isApiMode() && (
                    <div className="mb-5">
                      <label className="block text-xs font-bold text-slate-700 mb-1.5">
                        أدخل كلمة مرور مدير النظام للتأكيد *
                      </label>
                      <input
                        type="password"
                        value={clearDataPassword}
                        onChange={(e) => setClearDataPassword(e.target.value)}
                        placeholder="كلمة مرور المدير"
                        autoFocus
                        className="input-ui w-full text-sm font-bold"
                      />
                    </div>
                  )}
                  <div className="flex gap-3">
                    <button
                      onClick={() => void handleClearData()}
                      disabled={isClearingData || (isApiMode() && !clearDataPassword.trim())}
                      className="flex-1 bg-rose-600 text-white px-4 py-2 rounded-lg hover:bg-rose-700 transition-colors font-bold text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {isClearingData ? 'جاري المسح...' : 'نعم، امسح كل شيء'}
                    </button>
                    <button
                      onClick={() => {
                        setShowDeleteConfirm(false);
                        setClearDataPassword('');
                      }}
                      className="flex-1 bg-slate-100 text-slate-800 px-4 py-2 rounded-lg hover:bg-slate-200 transition-colors font-bold text-sm"
                    >
                      الغاء
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Developer Credit Footer */}
      <div className="bg-white rounded-xl border border-slate-200 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500 shadow-2xs">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-slate-600">تم تطوير وتنفيذ النظام بواسطة:</span>
          <a
            href="https://www.soratics.com/"
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              const api = (window as unknown as { electronAPI?: { openExternalUrl?: (url: string) => Promise<void> } }).electronAPI;
              if (api?.openExternalUrl) {
                e.preventDefault();
                void api.openExternalUrl('https://www.soratics.com/');
              }
            }}
            className="inline-flex items-center gap-1.5 font-black text-blue-700 hover:text-blue-800 hover:underline"
          >
            <span>Soratics</span>
            <ExternalLink size={13} />
          </a>
        </div>
        <a
          href="https://www.soratics.com/"
          target="_blank"
          rel="noopener noreferrer"
          dir="ltr"
          onClick={(e) => {
            const api = (window as unknown as { electronAPI?: { openExternalUrl?: (url: string) => Promise<void> } }).electronAPI;
            if (api?.openExternalUrl) {
              e.preventDefault();
              void api.openExternalUrl('https://www.soratics.com/');
            }
          }}
          className="font-mono text-[11px] text-slate-400 hover:text-blue-600 transition-colors"
        >
          www.soratics.com
        </a>
      </div>
    </div>
  );
}