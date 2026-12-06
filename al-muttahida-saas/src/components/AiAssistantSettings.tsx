import React, { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, Lock, Pencil, Plus, RefreshCw, Save, ShieldCheck, Trash2, Unlock, Zap } from 'lucide-react';
import { api } from '../lib/apiClient';
import { useDialog } from '../context/DialogContext';
import { useAuth } from '../context/AuthContext';
import rasheedAvatar from '../assets/rasheed-avatar.jpg';

const MODELS_BY_PROVIDER: Record<'groq' | 'gemini', Array<{ value: string; label: string }>> = {
  groq: [
    { value: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B (سريع ومجاني — مقترح ⭐)' },
    { value: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout (نصوص + صور)' },
  ],
  gemini: [
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (سريع واقتصادي)' },
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (تحليل أعمق)' },
    { value: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
  ],
};

export default function AiAssistantSettings() {
  const { showToast } = useDialog();
  const { settings, updateSettings } = useAuth();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<'groq' | 'gemini'>('groq');
  const [assistantName, setAssistantName] = useState('رشيد');
  const [model, setModel] = useState('llama-3.3-70b-versatile');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [apiKeyPreview, setApiKeyPreview] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [prompts, setPrompts] = useState<string[]>([]);
  const [newPrompt, setNewPrompt] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [isLocked, setIsLocked] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const data = await api.getAiSettings();
      const loadedProvider = data.provider === 'gemini' ? 'gemini' : 'groq';
      setEnabled(Boolean(data.enabled));
      setProvider(loadedProvider);
      setAssistantName(data.assistantName || 'رشيد');
      setModel(data.model || MODELS_BY_PROVIDER[loadedProvider][0].value);
      setHasApiKey(Boolean(data.hasApiKey));
      setApiKeyPreview(data.apiKeyPreview || '');
      setPrompts(Array.isArray(data.customPrompts) ? data.customPrompts : []);
      setIsLocked(Boolean(data.hasApiKey));
    } catch (err: any) {
      showToast(err?.message || 'تعذر تحميل إعدادات المساعد الذكي', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleSave = async (clearApiKey = false) => {
    setSaving(true);
    setTestResult(null);
    try {
      const res = await api.updateAiSettings({
        enabled,
        provider,
        assistantName: assistantName.trim() || 'رشيد',
        model,
        apiKey: apiKeyInput.trim() || undefined,
        clearApiKey,
        customPrompts: prompts.filter((p) => p.trim()),
      });
      setProvider(res.provider || provider);
      setHasApiKey(res.hasApiKey);
      setApiKeyPreview(res.apiKeyPreview || '');
      setApiKeyInput('');
      updateSettings({
        ...settings,
        aiEnabled: res.enabled,
        aiAssistantName: res.assistantName,
        aiModel: res.model,
        aiHasKey: res.hasApiKey,
        aiCustomPrompts: res.customPrompts,
      });
      setIsLocked(true);
      showToast(clearApiKey ? 'تم مسح مفتاح API بنجاح' : 'تم حفظ وقفل إعدادات المساعد الذكي بنجاح', 'success');
    } catch (err: any) {
      showToast(err?.message || 'تعذر حفظ الإعدادات', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testAiConnection({
        provider,
        apiKey: apiKeyInput.trim() || undefined,
        model,
      });
      setTestResult({ ok: true, text: `${res.message}${res.sampleReply ? ` — "${res.sampleReply}"` : ''}` });
      showToast('تم الاتصال بنجاح', 'success');
    } catch (err: any) {
      setTestResult({ ok: false, text: err?.message || 'فشل الاتصال بـ Gemini API' });
      showToast(err?.message || 'فشل الاتصال', 'error');
    } finally {
      setTesting(false);
    }
  };

  const addPrompt = () => {
    const t = newPrompt.trim();
    if (!t || prompts.length >= 12) return;
    if (!prompts.includes(t)) {
      setPrompts((prev) => [...prev, t]);
    }
    setNewPrompt('');
  };

  if (loading) {
    return <div className="p-8 text-center text-xs font-bold text-slate-500">جاري تحميل إعدادات المساعد الذكي...</div>;
  }

  // Collapsed summary card when saved & locked (matches Telegram Bot Settings style)
  if (isLocked) {
    return (
      <div className="p-5 sm:p-6" dir="rtl">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 min-w-0">
              <img
                src={rasheedAvatar}
                alt={assistantName}
                className="w-12 h-12 rounded-xl object-cover object-top ring-2 ring-blue-100 shrink-0"
              />
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-black text-slate-900 flex items-center gap-2 flex-wrap">
                  <span>{assistantName} — المساعد الذكي للنظام</span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-bold">
                    <Lock size={11} />
                    قراءة فقط • للأدمن
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  المزوّد: <b className="text-slate-700">{provider === 'groq' ? 'Groq (مجاني)' : 'Google Gemini'}</b>
                  {apiKeyPreview ? ` • المفتاح: ${apiKeyPreview}` : ''}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <span
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold ${
                  enabled
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-slate-50 border-slate-200 text-slate-600'
                }`}
              >
                <CheckCircle2 size={14} />
                <span>{enabled ? 'مفعّل ومحفوظ' : 'متوقف ومحفوظ'}</span>
              </span>
              <button
                type="button"
                onClick={() => setIsLocked(false)}
                className="h-9 px-4 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold transition-colors cursor-pointer"
              >
                تعديل الإعدادات
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="p-5 sm:p-6 space-y-5" dir="rtl">
      {/* Header Card with Rasheed Avatar + Read-Only Security Guarantee */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-2xl border border-blue-100 bg-gradient-to-l from-[#0f1f4a] to-[#1e40af] p-4 text-white">
        <div className="flex items-center gap-3.5">
          <img
            src={rasheedAvatar}
            alt={assistantName}
            className="w-14 h-14 rounded-2xl object-cover object-top ring-2 ring-white/40 shadow-md shrink-0"
          />
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-black">{assistantName} — المساعد الذكي للنظام</h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-400/20 border border-emerald-300/40 text-emerald-100 text-[11px] font-bold">
                <Lock size={11} />
                وضع القراءة فقط (Read-Only)
              </span>
            </div>
            <p className="text-xs text-blue-100/90 mt-1">
              يقرأ البيانات والتقارير والصور فقط ويقترح عليك — ممنوع برمجياً من التعديل أو الإضافة أو الحذف في قاعدة البيانات.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <label
            className={`inline-flex items-center gap-2.5 bg-white/10 border border-white/20 rounded-xl px-3.5 py-2 select-none ${
              isLocked ? 'opacity-80 cursor-not-allowed' : 'cursor-pointer'
            }`}
          >
            <input
              type="checkbox"
              checked={enabled}
              disabled={isLocked}
              onChange={(e) => setEnabled(e.target.checked)}
              className="w-4 h-4 accent-emerald-400 cursor-pointer disabled:cursor-not-allowed"
            />
            <span className="text-xs font-bold">{enabled ? 'مفعّل للأدمن فقط' : 'متوقف مؤقتاً'}</span>
          </label>
          {isLocked ? (
            <button
              type="button"
              onClick={() => setIsLocked(false)}
              className="inline-flex items-center gap-1.5 bg-white text-[#0f1f4a] hover:bg-blue-50 rounded-xl px-3.5 py-2 text-xs font-black shadow-xs transition-colors cursor-pointer"
            >
              <Pencil size={13} />
              <span>تعديل الإعدادات</span>
            </button>
          ) : (
            hasApiKey && (
              <button
                type="button"
                onClick={() => {
                  setApiKeyInput('');
                  void load();
                }}
                className="inline-flex items-center gap-1.5 bg-white/15 hover:bg-white/25 text-white border border-white/25 rounded-xl px-3 py-2 text-xs font-bold transition-colors cursor-pointer"
              >
                <Lock size={13} />
                <span>إلغاء وقفل</span>
              </button>
            )
          )}
        </div>
      </div>

      {/* Strict Read-Only Security Rules Banner */}
      <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5 flex items-start gap-2.5 text-xs text-emerald-900">
        <ShieldCheck size={18} className="text-emerald-600 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-black">ضمانات الأمان المفعّلة تلقائياً:</div>
          <ul className="list-disc pr-4 space-y-0.5 font-medium text-emerald-800">
            <li>لا توجد أي أوامر كتابة (`INSERT / UPDATE / DELETE`) في خدمة الذكاء الاصطناعي مطلقاً.</li>
            <li>قراءة الصور (البطاقات والإيصالات) تملأ الحقول للمراجعة فقط، والحفظ لا يتم إلا بضغطك أنت.</li>
            <li>مفتاح الـ API محفوظ في السيرفر فقط ومخفي تماماً عن المتصفح والمستخدمين غير المدير.</li>
            <li>حد أقصى 25 طلب كل 5 دقائق لكل مستخدم + تسجيل كامل في سجل المراجعة (`Audit Log`).</li>
          </ul>
        </div>
      </div>

      {/* Main Settings Form (locked after save) */}
      <fieldset disabled={isLocked} className={`space-y-5 ${isLocked ? 'opacity-75' : ''}`}>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="md:col-span-2 space-y-1.5">
          <label className="block text-xs font-bold text-slate-700">مزوّد الذكاء الاصطناعي (Provider)</label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setProvider('groq');
                setModel(MODELS_BY_PROVIDER.groq[0].value);
              }}
              className={`p-3 rounded-xl border text-right transition-all cursor-pointer ${
                provider === 'groq'
                  ? 'border-blue-500 bg-blue-50/70 ring-2 ring-blue-100'
                  : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-black text-slate-900">Groq (مجاني 100% بدون فيزا ⭐)</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">مقترح في مصر</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                احصل على مفتاح مجاني في ثوانٍ من <span className="font-mono text-blue-700">console.groq.com/keys</span>
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setProvider('gemini');
                setModel(MODELS_BY_PROVIDER.gemini[0].value);
              }}
              className={`p-3 rounded-xl border text-right transition-all cursor-pointer ${
                provider === 'gemini'
                  ? 'border-blue-500 bg-blue-50/70 ring-2 ring-blue-100'
                  : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-black text-slate-900">Google Gemini</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">AI Studio</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                من <span className="font-mono text-blue-700">aistudio.google.com/apikey</span>
              </p>
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="block text-xs font-bold text-slate-700">اسم المساعد في الشريط العلوي</label>
          <input
            type="text"
            value={assistantName}
            onChange={(e) => setAssistantName(e.target.value)}
            maxLength={40}
            className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-800 outline-none focus:border-blue-500"
            placeholder="رشيد"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-xs font-bold text-slate-700">نموذج الذكاء الاصطناعي</label>
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-800 outline-none focus:border-blue-500 cursor-pointer"
          >
            {MODELS_BY_PROVIDER[provider].map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <KeyRound size={14} className="text-blue-600" />
              <span>مفتاح {provider === 'groq' ? 'Groq API Key' : 'Gemini API Key'}</span>
            </label>
            {hasApiKey && (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                <CheckCircle2 size={12} />
                محفوظ ({apiKeyPreview})
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => {
                const v = e.target.value;
                setApiKeyInput(v);
                if (v.trim().startsWith('gsk_') && provider !== 'groq') {
                  setProvider('groq');
                  setModel(MODELS_BY_PROVIDER.groq[0].value);
                } else if (v.trim().startsWith('AIza') && provider !== 'gemini') {
                  setProvider('gemini');
                  setModel(MODELS_BY_PROVIDER.gemini[0].value);
                }
              }}
              placeholder={
                hasApiKey
                  ? 'اتركه فارغاً للإبقاء على المفتاح المحفوظ، أو الصق مفتاحاً جديداً...'
                  : provider === 'groq'
                    ? 'gsk_...'
                    : 'AIza...'
              }
              className="flex-1 min-w-[220px] h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-mono text-slate-800 outline-none focus:border-blue-500"
              dir="ltr"
            />
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing}
              className="h-10 px-3.5 rounded-xl border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {testing ? <RefreshCw size={14} className="animate-spin" /> : <Zap size={14} />}
              <span>اختبار الاتصال</span>
            </button>
            {hasApiKey && (
              <button
                type="button"
                onClick={() => void handleSave(true)}
                disabled={saving}
                className="h-10 px-3 rounded-xl border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                مسح المفتاح
              </button>
            )}
          </div>
          {testResult && (
            <div
              className={`mt-2 rounded-xl border px-3 py-2 text-xs font-bold ${
                testResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {testResult.text}
            </div>
          )}
        </div>
      </div>

      {/* Custom Preset Quick Questions */}
      <div className="space-y-2.5 pt-2 border-t border-slate-100">
        <div>
          <h4 className="text-xs font-black text-slate-800">الأسئلة الثابتة السريعة داخل درج «{assistantName}»</h4>
          <p className="text-[11px] text-slate-500">تظهر كأزرار بضغطة واحدة فوق مربع الكتابة الحرّ.</p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {prompts.map((p, idx) => (
            <span
              key={idx}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-slate-100 text-slate-800 text-xs font-bold border border-slate-200"
            >
              <span>{p}</span>
              <button
                type="button"
                onClick={() => setPrompts((prev) => prev.filter((_, i) => i !== idx))}
                className="text-slate-400 hover:text-rose-600 cursor-pointer"
                title="حذف"
              >
                <Trash2 size={12} />
              </button>
            </span>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={newPrompt}
            onChange={(e) => setNewPrompt(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addPrompt())}
            placeholder="أضف سؤالاً ثابتاً جديداً (مثلاً: إجمالي تحصيل المندوب مصطفى هذا الشهر)..."
            className="flex-1 h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-medium text-slate-800 outline-none focus:border-blue-500 disabled:bg-slate-50"
          />
          <button
            type="button"
            onClick={addPrompt}
            className="h-9 px-3 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <Plus size={14} />
            <span>إضافة</span>
          </button>
        </div>
      </div>
      </fieldset>

      {/* Save / Locked Footer */}
      <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-3">
        {isLocked ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500">
              <Lock size={13} className="text-emerald-600" />
              الإعدادات مقفولة للحماية — اضغط «تعديل الإعدادات» لفتح التعديل.
            </span>
            <button
              type="button"
              onClick={() => setIsLocked(false)}
              className="h-9 px-4 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Unlock size={14} />
              <span>فتح التعديل</span>
            </button>
          </>
        ) : (
          <div className="mr-auto">
            <button
              type="button"
              onClick={() => void handleSave(false)}
              disabled={saving}
              className="h-10 px-5 rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white text-xs font-bold flex items-center gap-2 shadow-xs cursor-pointer disabled:opacity-50"
            >
              <Save size={15} />
              <span>{saving ? 'جاري الحفظ...' : 'حفظ وقفل الإعدادات'}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
