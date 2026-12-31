import React, { Suspense, lazy, useEffect } from 'react';
import companyLogo from './assets/company-logo-sm.jpg';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { DialogProvider } from './context/DialogContext';
import Layout from './components/Layout';
import UpdateBanner from './components/UpdateBanner';
import ServerOfflineOverlay from './components/ServerOfflineOverlay';
import Login from './pages/Login';

import { routeImporters } from './lib/routePreloader';

const Dashboard = lazy(routeImporters['/']);
const Users = lazy(routeImporters['/users']);
const Customers = lazy(routeImporters['/customers']);
const Suppliers = lazy(routeImporters['/suppliers']);
const Sales = lazy(routeImporters['/sales']);
const Invoices = lazy(routeImporters['/invoices']);
const Payments = lazy(routeImporters['/payments']);
const Expenses = lazy(routeImporters['/expenses']);
const Accounts = lazy(routeImporters['/accounts']);
const Settings = lazy(routeImporters['/settings']);
const Notifications = lazy(routeImporters['/notifications']);
const SalesReps = lazy(routeImporters['/sales-reps']);
const CollectionStatement = lazy(routeImporters['/collection-statement']);
const LegalCases = lazy(routeImporters['/legal-cases']);
const Shareholders = lazy(routeImporters['/shareholders']);
const ProductsInventory = lazy(routeImporters['/products-inventory']);
const OnboardingWizard = lazy(routeImporters['/onboarding']);

import ProtectedRoute from './components/ProtectedRoute';
import { isAdmin } from './lib/permissions';
import WhatsappReminderRunner from './components/WhatsappReminderRunner';
import LoadingState from './components/LoadingState';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Building2 } from 'lucide-react';
import { initUiZoomAndShortcuts } from './lib/uiZoom';

function AppRoutes() {
  const { isAuthenticated, user, settings, isLoading } = useAuth();
  const isNetworkWebBrowser =
    typeof window !== 'undefined' &&
    !(window as any).electronAPI &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';
  const isConfigured =
    isNetworkWebBrowser ||
    localStorage.getItem('almuttahida_configured') === 'true' ||
    settings.isConfigured;

  useEffect(() => {
    // Allow Ctrl+Shift+S/O for Admins (or when unauthenticated), and F2 only before login so it doesn't collide with form F2 shortcuts
    const handleKeyDown = (e: KeyboardEvent) => {
      const canOpenOnboarding = !isAuthenticated || isAdmin(user);
      if (!canOpenOnboarding) return;
      if (
        (e.ctrlKey && e.shiftKey && (e.key.toLowerCase() === 's' || e.key.toLowerCase() === 'o')) ||
        (!isAuthenticated && e.key === 'F2')
      ) {
        window.location.hash = '#/onboarding';
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    if (window.electronAPI && (window.electronAPI as any).onNavigate) {
      (window.electronAPI as any).onNavigate((route: string) => {
        window.location.hash = `#${route}`;
      });
    }

    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated, user]);

  if (isLoading) {
    return (
      <div
        className="min-h-screen flex flex-col items-center justify-center p-6"
        style={{ background: 'linear-gradient(135deg, #0f172a 0%, #0f1f4a 55%, #172959 100%)' }}
        dir="rtl"
      >
        <div className="flex flex-col items-center gap-4 text-center max-w-sm">
          <div className="w-[76px] h-[76px] rounded-[18px] overflow-hidden shadow-2xl border border-white/20 bg-[#0f245c]">
            <img
              src={companyLogo}
              alt="شركة المتحدة"
              className="w-full h-full object-cover"
            />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-[22px] font-bold text-white">شركة المتحدة</h2>
            <p className="text-xs text-slate-200/90">جاري التحقق من الجلسة ومزامنة النظام...</p>
          </div>
          <LoadingState size="md" />
        </div>
      </div>
    );
  }

  // If system is not configured yet, direct user to /onboarding
  if (!isConfigured) {
    return (
      <Suspense fallback={<LoadingState />}>
        <Routes>
          <Route path="/onboarding" element={<OnboardingWizard />} />
          <Route path="*" element={<Navigate to="/onboarding" replace />} />
        </Routes>
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<LoadingState />}>
      {!isAuthenticated && <UpdateBanner />}
      <WhatsappReminderRunner enabled={isAuthenticated && settings.whatsappRemindersEnabled} />
      <Routes>
        <Route path="/onboarding" element={<OnboardingWizard />} />
        <Route path="/login" element={isAuthenticated ? <Navigate to="/" /> : <Login />} />

        <Route path="/" element={<ProtectedRoute><Layout /></ProtectedRoute>}>
          <Route index element={<ProtectedRoute permission="dashboard:view" fallbackToDefault><Dashboard /></ProtectedRoute>} />
          <Route path="users" element={<ProtectedRoute permission="users:manage"><Users /></ProtectedRoute>} />
          <Route path="customers" element={<ProtectedRoute permission="sales:read"><Customers /></ProtectedRoute>} />
          <Route path="suppliers" element={<ProtectedRoute anyPermissions={['sales:read', 'purchases:manage']}><Suppliers /></ProtectedRoute>} />
          <Route path="products-inventory" element={<ProtectedRoute permission="inventory:manage"><ProductsInventory /></ProtectedRoute>} />
          <Route path="sales" element={<ProtectedRoute permission="reports:read"><Sales /></ProtectedRoute>} />
          <Route path="invoices" element={<ProtectedRoute permission="sales:read"><Invoices /></ProtectedRoute>} />
          <Route path="payments" element={<ProtectedRoute permission="payments:read"><Payments /></ProtectedRoute>} />
          <Route path="expenses" element={<ProtectedRoute permission="payments:read"><Expenses /></ProtectedRoute>} />
          <Route path="accounts" element={<ProtectedRoute permission="reports:read"><Accounts /></ProtectedRoute>} />
          <Route path="reports" element={<Navigate to="/accounts" replace />} />

          <Route path="settings" element={<ProtectedRoute permission="settings:manage"><Settings /></ProtectedRoute>} />
          <Route path="notifications" element={<ProtectedRoute permission="notifications:read"><Notifications /></ProtectedRoute>} />
          <Route path="sales-reps" element={<ProtectedRoute permission="sales:read"><SalesReps /></ProtectedRoute>} />
          <Route path="collection-statement" element={<ProtectedRoute permission="payments:read"><CollectionStatement /></ProtectedRoute>} />
          <Route path="legal-cases" element={<ProtectedRoute anyPermissions={['payments:read', 'sales:read']}><LegalCases /></ProtectedRoute>} />
          <Route path="shareholders" element={<ProtectedRoute permission="shareholders:manage"><Shareholders /></ProtectedRoute>} />
          <Route path="*" element={<NotFoundFallback />} />
        </Route>

        <Route path="*" element={<Navigate to={isAuthenticated ? '/' : '/login'} replace />} />
      </Routes>
    </Suspense>
  );
}

function NotFoundFallback() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center p-8 text-center" dir="rtl">
      <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-sm space-y-4">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-50 text-blue-700 font-black text-2xl">
          404
        </div>
        <h2 className="text-xl font-black text-slate-900">الصفحة غير موجودة</h2>
        <p className="text-xs font-semibold text-slate-500 leading-relaxed">
          الرابط الذي حاولت الوصول إليه غير موجود في النظام أو تم نقله.
        </p>
        <button
          type="button"
          onClick={() => { window.location.hash = '#/'; }}
          className="inline-flex items-center justify-center rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white px-5 py-2.5 text-xs font-bold shadow-xs transition-colors cursor-pointer"
        >
          العودة إلى لوحة التحكم الرئيسية
        </button>
      </div>
    </div>
  );
}

export default function App() {
  useEffect(() => {
    return initUiZoomAndShortcuts();
  }, []);

  return (
        <AuthProvider>
          <ServerOfflineOverlay />
          <ErrorBoundary>
            <DialogProvider>
              <HashRouter>
                <AppRoutes />
              </HashRouter>
            </DialogProvider>
      </ErrorBoundary >
    </AuthProvider >
  );
}
