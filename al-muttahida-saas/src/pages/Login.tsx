import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { Lock, User, Eye, EyeOff } from 'lucide-react';
import companyMark from '../assets/company-mark.png';
// Helmet import removed; title set via useEffect

export default function Login() {
  const showDemoCredentials = import.meta.env.DEV && import.meta.env.VITE_SHOW_DEMO_CREDENTIALS === 'true';
  const [username, setUsername] = useState(showDemoCredentials ? 'admin' : '');
  const [password, setPassword] = useState(showDemoCredentials ? 'admin123' : '');
  const [showPassword, setShowPassword] = useState(false);
  const [showResetHelp, setShowResetHelp] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();
  const navigate = useNavigate();

  // Set page title on mount
  useEffect(() => {
    document.title = 'تسجيل الدخول - شركة المتحدة';
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!username.trim()) {
      setError('يرجى إدخال اسم المستخدم');
      return;
    }
    if (!password) {
      setError('يرجى إدخال كلمة المرور');
      return;
    }
    setLoading(true);

    try {
      const success = await login(username.trim(), password);
      if (success) {
        navigate('/');
      } else {
        setError('اسم المستخدم أو كلمة المرور غير صحيحة');
      }
    } catch (err: any) {
      console.error('Login submit error:', err);
      setError(err?.message || 'اسم المستخدم أو كلمة المرور غير صحيحة');
    } finally {
      setLoading(false);
    }
  };

  return (

    <div className="h-[100dvh] overflow-y-auto overflow-x-hidden bg-gradient-to-br from-slate-900 via-[#1e40af] to-[#1d4ed8] flex items-center justify-center p-4">
      {/* Background Pattern */}
      <div className="absolute inset-0 opacity-10">
        <div className="absolute top-20 right-20 w-40 h-40 bg-white rounded-full blur-3xl" />
        <div className="absolute bottom-20 left-20 w-60 h-60 bg-blue-400 rounded-full blur-3xl" />
      </div>

      {/* Login Card */}
      <div className="relative w-full max-w-md">
        <div className="bg-white rounded-2xl shadow-2xl overflow-hidden border border-slate-100">
          {/* Header */}
          <div className="bg-gradient-to-l from-slate-900 via-[#1e40af] to-[#1d4ed8] p-8 text-center border-b border-slate-800/40">
            <div className="w-20 h-20 mx-auto overflow-hidden mb-3 flex items-center justify-center">
              <img
                src={companyMark}
                alt="شركة المتحدة"
                className="w-full h-full object-contain scale-125 drop-shadow-[0_4px_12px_rgba(16,185,129,0.25)]"
              />
            </div>
            <h1 className="text-2xl font-black text-white">شركة المتحدة</h1>
            <p className="text-slate-300 mt-1.5 text-sm font-medium">نظام إدارة متكامل - تسجيل الدخول</p>
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit} noValidate className="p-8">
            {error && (
              <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-600 text-sm text-center font-bold">
                {error}
              </div>
            )}

            <div className="space-y-6">
              {/* Username */}
              <div>
                <label className="block text-sm font-bold text-slate-700 mb-2">
                  اسم المستخدم
                </label>
                <div className="relative">
                  <User size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full pr-10 pl-4 py-3 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm font-semibold text-slate-800 bg-slate-50/50 focus:bg-white"
                    placeholder="أدخل اسم المستخدم"
                    required
                  />
                </div>
              </div>

              {/* Password */}
              <div>
                <label className="block text-sm font-bold text-slate-700 mb-2">
                  كلمة المرور
                </label>
                <div className="relative">
                  <Lock size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full pr-10 pl-4 py-3 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm font-semibold text-slate-800 bg-slate-50/50 focus:bg-white"
                    placeholder="أدخل كلمة المرور"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </div>

              {/* Submit Button */}
              <button
                type="submit"
                disabled={loading}
                className="w-full py-3.5 bg-[#1e40af] hover:bg-[#1d4ed8] text-white font-bold rounded-xl shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
              >
                {loading ? (
                  <span>
                    <svg className="animate-spin h-5 w-5" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                    </svg>
                    جاري التحميل...
                  </span>
                ) : (
                  'تسجيل الدخول'
                )}
              </button>
            </div>

            <div className="mt-6 text-center pt-3 border-t border-slate-100 space-y-2">
              <button
                type="button"
                onClick={() => setShowResetHelp((prev) => !prev)}
                className="text-xs text-slate-600 hover:text-blue-700 font-bold transition-colors cursor-pointer"
              >
                نسيت كلمة المرور؟
              </button>
              {showResetHelp && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-right text-xs text-amber-900 leading-relaxed font-medium">
                  لاستعادة أو إعادة تعيين كلمة المرور، يرجى التواصل مع مدير النظام لتحديثها من شاشة <strong>المستخدمين</strong>، أو تشغيل أمر استعادة مدير النظام على السيرفر الرئيسي في حال نسيان كلمة مرور المدير العام.
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  navigate('/onboarding');
                }}
                className="text-xs text-blue-600 hover:text-blue-800 font-bold transition-colors flex items-center justify-center gap-1.5 mx-auto py-1 px-3 rounded-lg hover:bg-blue-50 cursor-pointer"
                title="اضغط لتغيير وضع الجهاز بين سيرفر رئيسي أو جهاز فرعي واختبار محرك البيانات"
              >
                <span>⚙️</span>
                <span>معالج إعدادات التثبيت والشبكة (سيرفر / جهاز فرعي)</span>
              </button>
            </div>
          </form>
        </div>

        {/* Footer */}
        <p className="text-center text-white/60 text-sm mt-6">
          جميع الحقوق محفوظة لشركة المتحدة © 2026
        </p>
      </div>
    </div>
    );
}
