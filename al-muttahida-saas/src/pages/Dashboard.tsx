import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Receipt,
  UserCircle,
  Truck,
  Banknote,
  ClipboardList,
  PieChart,
  Calculator,
  Plus,
  Calendar,
  ArrowLeft,
  Lock,
  RefreshCw,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { formatDateDisplay } from '../lib/dateUtils';
import { hasPermission, isAdmin } from '../lib/permissions';
import { api, isApiMode } from '../lib/apiClient';
import CompanyLogo from '../components/CompanyLogo';
import rasheedAvatar from '../assets/rasheed-avatar.jpg';
import { Permission } from '../types';

export default function Dashboard() {
  const navigate = useNavigate();
  const { user, settings } = useAuth();
  const _now = new Date();
  const todayStr = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-${String(_now.getDate()).padStart(2, '0')}`;

  const roleLabels: Record<string, string> = {
    admin: 'مدير النظام',
    manager: 'مشرف عام',
    finance_manager: 'مدير مالي',
    accountant: 'محاسب',
    reviewer: 'مراجع',
    collector: 'محصل',
    user: 'مستخدم',
  };
  const roleLabel = roleLabels[user?.role || 'user'] || 'مستخدم';

  const allQuickCards: {
    title: string;
    description: string;
    path: string;
    icon: any;
    iconBg: string;
    permission?: Permission;
  }[] = [
    {
      title: 'إصدار فاتورة بيع',
      description: 'إنشاء وعرض فواتير البيع للعملاء',
      path: '/invoices',
      icon: Receipt,
      iconBg: 'bg-blue-50 text-blue-600 border-blue-100',
      permission: 'sales:read',
    },
    {
      title: 'دليل العملاء',
      description: 'متابعة بيانات العملاء والسداد',
      path: '/customers',
      icon: UserCircle,
      iconBg: 'bg-emerald-50 text-emerald-600 border-emerald-100',
      permission: 'sales:read',
    },
    {
      title: 'سجل الموردين',
      description: 'إدارة الموردين وحسابات التوريد',
      path: '/suppliers',
      icon: Truck,
      iconBg: 'bg-amber-50 text-amber-600 border-amber-100',
      permission: 'sales:read',
    },
    {
      title: 'حركة الخزينة',
      description: 'إدارة التحصيلات والنقدية',
      path: '/payments',
      icon: Banknote,
      iconBg: 'bg-purple-50 text-purple-600 border-purple-100',
      permission: 'payments:read',
    },
    {
      title: 'سجل المصروفات',
      description: 'تسجيل ومتابعة المصاريف التشغيلية',
      path: '/expenses',
      icon: ClipboardList,
      iconBg: 'bg-rose-50 text-rose-600 border-rose-100',
      permission: 'payments:read',
    },
    {
      title: 'التقارير والقيود المالية',
      description: 'متابعة الأرباح والسيولة وميزان المراجعة',
      path: '/accounts',
      icon: Calculator,
      iconBg: 'bg-indigo-50 text-indigo-600 border-indigo-100',
      permission: 'reports:read',
    },
  ];
  const quickCards = allQuickCards.filter((card) => !card.permission || hasPermission(user, card.permission));

  const canViewAiBrief =
    isApiMode() &&
    isAdmin(user) &&
    Boolean(settings.aiEnabled && settings.aiHasKey);
  const [aiBrief, setAiBrief] = useState<string | null>(null);
  const [aiBriefLoading, setAiBriefLoading] = useState(false);

  const loadAiBrief = async (refresh = false) => {
    if (!canViewAiBrief) return;
    setAiBriefLoading(true);
    try {
      const res = await api.aiDailyBrief(refresh);
      if (res.enabled && res.brief) {
        setAiBrief(res.brief);
      }
    } catch {
      // Non-critical widget — fail silently
    } finally {
      setAiBriefLoading(false);
    }
  };

  useEffect(() => {
    if (canViewAiBrief) {
      void loadAiBrief(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewAiBrief]);

  return (
    <div className="space-y-6 pb-6 animate-fadeIn">
      {/* 1. Executive Branded Hero Section with Calm Matte Palette */}
      <section className="relative overflow-hidden rounded-2xl bg-gradient-to-l from-slate-900 via-[#0f1f4a] to-[#172959] p-6 sm:p-7 border border-slate-800/70 shadow-sm text-white">
        {/* Subtle Atmospheric Ambient Glows */}
        <div className="absolute -top-24 -left-20 w-80 h-80 rounded-full bg-emerald-500/10 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -right-20 w-80 h-80 rounded-full bg-blue-500/10 blur-3xl pointer-events-none" />
        {/* Very Subtle Geometric Dot Pattern */}
        <div className="absolute inset-0 bg-[radial-gradient(rgba(255,255,255,0.05)_1px,transparent_1px)] [background-size:20px_20px] pointer-events-none" />

        {/* Decorative Brand Emblem Watermark in Background */}
        <div className="absolute left-6 -bottom-6 opacity-10 pointer-events-none scale-150 rotate-12 select-none hidden md:block">
          <CompanyLogo size={160} theme="dark" />
        </div>

        <div className="relative z-10 flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-2.5 max-w-2xl">
            <div className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-3 py-1 text-xs font-bold text-slate-200 border border-white/10 backdrop-blur-md">
              <Calendar size={14} className="text-emerald-400" />
              <span>{formatDateDisplay(todayStr)}</span>
            </div>
            <h1 className="text-2xl font-black tracking-tight sm:text-3xl text-white">
              {settings.companyName && settings.companyName !== 'شركة المتحدة'
                ? settings.companyName
                : 'شركة المتحدة للتجارة والتوريدات'}
            </h1>
            <p className="text-sm font-medium text-slate-300 leading-relaxed">
              مرحباً بك، {user?.name || roleLabel} 👋 — بيئة عمل مخصصة لإدارة العمليات والمبيعات اليومية بسرعة وسهولة.
            </p>
          </div>

          {hasPermission(user, 'sales:write') && (
            <div className="flex items-center shrink-0">
              <button
                type="button"
                onClick={() => navigate('/invoices')}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-white hover:bg-slate-100 px-5 py-3 text-sm font-bold text-[#0f1f4a] transition-all hover:shadow-md active:scale-98 shadow-sm cursor-pointer"
              >
                <Plus size={18} />
                <span>إصدار فاتورة جديدة</span>
                <ArrowLeft size={16} />
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 2. Quick Access Modules Grid (6 Clean Border Cards) */}
      <section>
        <h2 className="mb-3 text-sm font-bold text-slate-500 px-1">الوصول السريع إلى أقسام النظام</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {quickCards.map((card) => {
            const Icon = card.icon;
            return (
              <div
                key={card.title}
                onClick={() => navigate(card.path)}
                className="group flex items-center gap-4 rounded-xl border border-slate-200/80 bg-white p-5 shadow-none transition-all duration-200 hover:border-slate-300 cursor-pointer"
              >
                <div className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border ${card.iconBg}`}>
                  <Icon size={22} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-bold text-sm text-slate-900 group-hover:text-blue-600 transition-colors truncate">
                      {card.title}
                    </h3>
                    <ArrowLeft size={15} className="text-slate-300 group-hover:text-blue-600 group-hover:-translate-x-1 transition-all shrink-0" />
                  </div>
                  <p className="mt-1 text-xs text-slate-500 truncate font-medium">{card.description}</p>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. Rasheed Daily Executive Brief (Read-Only AI, shown below Quick Access for Admin) */}
      {canViewAiBrief && (
        <section className="rounded-2xl border border-slate-200/90 border-r-4 border-r-[#1e40af] bg-white p-4 sm:p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-3 min-w-0">
              <div className="relative shrink-0">
                <img
                  src={rasheedAvatar}
                  alt={settings.aiAssistantName || 'رشيد'}
                  className="w-11 h-11 rounded-full object-cover object-top ring-2 ring-blue-100 shadow-2xs"
                />
                <span className="absolute bottom-0 right-0 w-3 h-3 rounded-full bg-emerald-500 border-2 border-white" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-sm sm:text-base font-black text-slate-900">
                    ملخص اليوم الذكي — {settings.aiAssistantName || 'رشيد'}
                  </h2>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                    <Lock size={10} />
                    قراءة فقط
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">نظرة تنفيذية فورية على السيولة، الأرباح، والتحصيل</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadAiBrief(true)}
              disabled={aiBriefLoading}
              className="h-8 px-3.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200 text-xs font-bold text-slate-600 flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
            >
              <RefreshCw size={13} className={aiBriefLoading ? 'animate-spin' : ''} />
              <span>تحديث</span>
            </button>
          </div>

          {aiBriefLoading && !aiBrief ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 animate-pulse">
              {[1, 2, 3, 4].map((n) => (
                <div key={n} className="h-20 rounded-xl bg-slate-100 border border-slate-200/60" />
              ))}
            </div>
          ) : aiBrief ? (
            (() => {
              const rawLines = aiBrief
                .split('\n')
                .map((l) => l.trim())
                .filter((l) => l && !/^(\*\*)?\s*ملخص\s+(اليوم|تنفيذي)/i.test(l.replace(/^#+\s*/, '')));

              const items = rawLines
                .map((line) => {
                  const cleanLine = line.replace(/^([•*-]|\d+\.)\s+/, '').trim();
                  const titleMatch = cleanLine.match(/^\*\*([^*]+?):?\*\*:?\s*(.*)$/);
                  if (titleMatch) {
                    return {
                      title: titleMatch[1].replace(/:$/, '').trim(),
                      body: titleMatch[2].replace(/\*\*/g, '').trim(),
                    };
                  }
                  const colonIdx = cleanLine.indexOf(':');
                  if (colonIdx > 0 && colonIdx < 40) {
                    return {
                      title: cleanLine.slice(0, colonIdx).replace(/\*\*/g, '').trim(),
                      body: cleanLine.slice(colonIdx + 1).replace(/\*\*/g, '').trim(),
                    };
                  }
                  return { title: '', body: cleanLine.replace(/\*\*/g, '').trim() };
                })
                .filter((item) => Boolean(item.body));

              const accents = [
                { dot: 'bg-blue-600', bg: 'bg-blue-50/40 border-blue-100/90', title: 'text-blue-900' },
                { dot: 'bg-emerald-600', bg: 'bg-emerald-50/40 border-emerald-100/90', title: 'text-emerald-900' },
                { dot: 'bg-indigo-600', bg: 'bg-indigo-50/40 border-indigo-100/90', title: 'text-indigo-900' },
                { dot: 'bg-amber-600', bg: 'bg-amber-50/40 border-amber-100/90', title: 'text-amber-900' },
                { dot: 'bg-rose-600', bg: 'bg-rose-50/40 border-rose-100/90', title: 'text-rose-900' },
              ];

              return (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {items.map((item, idx) => {
                    const tone = accents[idx % accents.length];
                    const isLastOdd = items.length % 2 === 1 && idx === items.length - 1;
                    return (
                      <div
                        key={idx}
                        className={`rounded-xl border p-3.5 transition-colors ${tone.bg} ${isLastOdd ? 'md:col-span-2' : ''}`}
                      >
                        {item.title && (
                          <div className={`flex items-center gap-2 text-xs font-black mb-1 ${tone.title}`}>
                            <span className={`w-2 h-2 rounded-full shrink-0 ${tone.dot}`} />
                            <span>{item.title}</span>
                          </div>
                        )}
                        <p className="text-xs sm:text-[13px] text-slate-700 leading-relaxed font-medium">
                          {item.body}
                        </p>
                      </div>
                    );
                  })}
                </div>
              );
            })()
          ) : (
            <div className="rounded-xl bg-slate-50 border border-slate-100 p-4 text-center text-xs font-bold text-slate-500">
              اضغط «تحديث» لتوليد ملخص اليوم الذكي.
            </div>
          )}
        </section>
      )}
    </div>
  );
}
