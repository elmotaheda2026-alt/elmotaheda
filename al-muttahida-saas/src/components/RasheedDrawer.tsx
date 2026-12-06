import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, FileDown, Lock, Paperclip, Send, Settings as SettingsIcon, Trash2, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { hasPermission } from '../lib/permissions';
import { api } from '../lib/apiClient';
import rasheedAvatar from '../assets/rasheed-avatar.jpg';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  imagePreview?: string;
}

interface RasheedDrawerProps {
  open: boolean;
  onClose: () => void;
}

const DEFAULT_PROMPTS = [
  'ملخص اليوم الإداري',
  'أكتر 10 عملاء متأخرين ومش محالين للقضاء',
  'تحصيل الشهر ده حسب قناة الدفع',
  'أولويات الاتصال للمناديب اليوم',
  'قارنلي مبيعات ومصاريف الشهر ده بالشهر اللي فات',
  'موقف القضايا والضامنين حالياً',
];

function renderInlineFormatted(line: string): React.ReactNode {
  const cleaned = line.replace(/\s*\|\s*/g, ' — ').replace(/^\*(.+)\*$/, '$1');
  const parts = cleaned.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-black text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <span key={idx} className="text-slate-600 font-semibold">
          {part.slice(1, -1)}
        </span>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function FormattedAiReply({ text }: { text: string }) {
  const lines = text.split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i].trim();
    if (!raw) {
      i += 1;
      continue;
    }

    // Markdown table block
    if (raw.startsWith('|') && raw.endsWith('|')) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableLines.push(lines[i].trim());
        i += 1;
      }
      const parsedRows = tableLines
        .filter((l) => !/^\|[\s:-]+\|$/.test(l.replace(/\|/g, '|')))
        .filter((l) => !l.replace(/[|\s:-]/g, '').length === false)
        .map((l) =>
          l
            .slice(1, -1)
            .split('|')
            .map((cell) => cell.trim()),
        );
      if (parsedRows.length > 0) {
        const [header, ...body] = parsedRows;
        blocks.push(
          <div key={`tbl-${i}`} className="overflow-x-auto rounded-xl border border-slate-200 my-1.5">
            <table className="w-full text-[11px] text-right border-collapse">
              <thead className="bg-slate-100 text-slate-800 font-black">
                <tr>
                  {header.map((h, hIdx) => (
                    <th key={hIdx} className="px-2 py-1.5 border-b border-slate-200">
                      {renderInlineFormatted(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {body.map((r, rIdx) => (
                  <tr key={rIdx}>
                    {r.map((c, cIdx) => (
                      <td key={cIdx} className="px-2 py-1.5 text-slate-700">
                        {renderInlineFormatted(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
      }
      continue;
    }

    // Heading (### / ## / #)
    if (/^#{1,4}\s+/.test(raw)) {
      const title = raw.replace(/^#{1,4}\s+/, '');
      blocks.push(
        <div key={`h-${i}`} className="font-black text-[#0f1f4a] text-xs pt-1.5 pb-0.5 border-b border-slate-100">
          {renderInlineFormatted(title)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Blockquote note (> ...)
    if (/^>\s*/.test(raw)) {
      const noteText = raw.replace(/^>\s*/, '');
      blocks.push(
        <div key={`q-${i}`} className="rounded-lg bg-blue-50/70 border-r-2 border-blue-500 px-2.5 py-1.5 text-[11px] text-slate-700 leading-relaxed">
          {renderInlineFormatted(noteText)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Bullet item
    if (/^([•*-]|\d+\.)\s+/.test(raw)) {
      const content = raw.replace(/^([•*-]|\d+\.)\s+/, '');
      blocks.push(
        <div key={`b-${i}`} className="flex items-start gap-1.5 leading-relaxed">
          <span className="text-blue-600 font-black mt-0.5 shrink-0">•</span>
          <span className="flex-1">{renderInlineFormatted(content)}</span>
        </div>,
      );
      i += 1;
      continue;
    }

    blocks.push(
      <p key={`p-${i}`} className="leading-relaxed">
        {renderInlineFormatted(raw)}
      </p>,
    );
    i += 1;
  }

  return <div className="space-y-1">{blocks}</div>;
}

export default function RasheedDrawer({ open, onClose }: RasheedDrawerProps) {
  const { settings, user } = useAuth();
  const navigate = useNavigate();

  const assistantName = settings.aiAssistantName || 'رشيد';
  const isConfigured = Boolean(settings.aiEnabled && settings.aiHasKey);
  const canManageSettings = hasPermission(user, 'settings:manage');
  const quickPrompts =
    Array.isArray(settings.aiCustomPrompts) && settings.aiCustomPrompts.length > 0
      ? settings.aiCustomPrompts
      : DEFAULT_PROMPTS;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [attachedImage, setAttachedImage] = useState<{ base64: string; mimeType: string; name: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isSending]);

  const handleImagePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (result) {
        setAttachedImage({
          base64: result,
          mimeType: file.type || 'image/jpeg',
          name: file.name,
        });
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if ((!text && !attachedImage) || isSending) return;

    const finalText = text || 'اقرأ البيانات الموجودة في هذه الصورة واعرضها منظمة للمراجعة';
    const imageToSend = attachedImage;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: finalText,
      imagePreview: imageToSend?.base64,
    };

    const nextHistory = messages.slice(-8).map((m) => ({ role: m.role, text: m.text }));
    setMessages((prev) => [...prev, userMsg]);
    if (!overrideText) setInput('');
    setAttachedImage(null);
    setIsSending(true);

    try {
      const res = await api.aiChat({
        message: finalText,
        history: nextHistory,
        imageBase64: imageToSend?.base64,
        imageMimeType: imageToSend?.mimeType,
      });
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: res.reply,
        },
      ]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          text: `⚠️ ${err?.message || 'تعذر الاتصال بالمساعد الذكي حالياً.'}`,
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const exportReplyToPdf = (replyText: string) => {
    const win = window.open('', '_blank', 'width=900,height=720');
    if (!win) return;
    const escaped = replyText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/^#{1,4}\s+(.+)$/gm, '<h3>$1</h3>')
      .replace(/^([•*-]|\d+\.)\s+(.+)$/gm, '<li>$2</li>')
      .replace(/\n/g, '<br/>');
    const todayStr = new Date().toLocaleDateString('ar-EG', { year: 'numeric', month: '2-digit', day: '2-digit' });
    win.document.write(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <title>تقرير ${assistantName} - ${settings.companyName}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; color: #0f172a; line-height: 1.8; font-size: 13px; margin: 0; }
    .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f1f4a; padding-bottom: 10px; margin-bottom: 18px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #0f1f4a; }
    .hdr p { margin: 2px 0 0; font-size: 11px; color: #475569; }
    .badge { display: inline-block; padding: 3px 10px; border-radius: 6px; background: #eff6ff; color: #1e40af; font-weight: 700; font-size: 11px; border: 1px solid #bfdbfe; }
    .content h3 { color: #0f1f4a; font-size: 15px; margin: 14px 0 6px; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px; }
    .content li { margin: 4px 0; }
    .ftr { margin-top: 32px; padding-top: 10px; border-top: 1px dashed #cbd5e1; display: flex; justify-content: space-between; font-size: 11px; color: #64748b; }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <h1>${settings.companyName || 'شركة المتحدة'}</h1>
      <p>${settings.companyAddress || ''} ${settings.companyPhone ? `| ${settings.companyPhone}` : ''}</p>
    </div>
    <div style="text-align:left">
      <div class="badge">تقرير تحليلي — ${assistantName}</div>
      <p>تاريخ الاستخراج: ${todayStr}</p>
    </div>
  </div>
  <div class="content">${escaped}</div>
  <div class="ftr">
    <span>تم التوليد بواسطة المساعد الذكي (${assistantName} • وضع القراءة فقط)</span>
    <span>اعتماد الإدارة: ............................</span>
  </div>
  <script>window.onload = () => { window.print(); };</script>
</body>
</html>`);
    win.document.close();
  };

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex justify-end print:hidden" dir="rtl">
      {/* Backdrop */}
      <div className="fixed inset-0 bg-slate-900/35 backdrop-blur-[1px]" onClick={onClose} />

      {/* Drawer Panel (left side in RTL) */}
      <aside className="relative z-10 flex h-full w-full max-w-[480px] flex-col bg-white shadow-2xl border-r border-slate-200 animate-in slide-in-from-left duration-200 mr-auto">
        {/* Persona Header */}
        <div
          className="px-4 py-3 text-white flex items-center justify-between shrink-0"
          style={{ background: 'linear-gradient(135deg, #0f1f4a 0%, #1e40af 100%)' }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative shrink-0">
              <img
                src={rasheedAvatar}
                alt={assistantName}
                className="w-11 h-11 rounded-full object-cover object-top ring-2 ring-white/50 shadow-md bg-white"
              />
              <span
                className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-[#0f1f4a] ${
                  isConfigured ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <h3 className="font-black text-sm truncate">{assistantName}</h3>
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/15 border border-white/25 text-[10px] font-bold text-emerald-200">
                  <Lock size={9} />
                  قراءة فقط
                </span>
              </div>
              <p className="text-[11px] text-blue-100/90 truncate">المستشار المالي والتحصيلي • {settings.companyName}</p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => setMessages([])}
                title="مسح المحادثة"
                className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer"
              >
                <Trash2 size={14} />
              </button>
            )}
            {canManageSettings && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  navigate('/settings?tab=ai');
                }}
                title="إعدادات المساعد الذكي"
                className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer"
              >
                <SettingsIcon size={15} />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title="إغلاق (Esc)"
              className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Chat Body */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-3.5 space-y-3 bg-slate-50/70 custom-scrollbar">
          {/* Welcome Spotlight */}
          <div className="bg-white border border-slate-200/90 rounded-2xl p-3 shadow-2xs flex items-center gap-3">
            <img
              src={rasheedAvatar}
              alt={assistantName}
              className="w-12 h-12 rounded-xl object-cover object-top ring-1 ring-slate-200 shrink-0"
            />
            <div className="text-xs text-slate-700 leading-relaxed min-w-0">
              <div className="font-black text-slate-900">أهلاً يا {user?.name || 'مدير'} 👋 أنا {assistantName}</div>
              <p className="text-[11px] text-slate-600 mt-0.5">
                أقرأ أرقام السيستم والتقارير والصور فقط — لا أعدّل ولا أحذف أي بيانات. اختار سؤال سريع أو اكتب سؤالك:
              </p>
            </div>
          </div>

          {!isConfigured && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-2">
              <div className="font-black">المساعد الذكي يحتاج تفعيل أولاً</div>
              <p className="text-[11px] leading-relaxed">
                أضف مفتاح <b>Groq (مجاني)</b> أو <b>Gemini API</b> وفعّل «{assistantName}» من الإعدادات للبدء.
              </p>
              {canManageSettings && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    navigate('/settings?tab=ai');
                  }}
                  className="px-3 py-1.5 rounded-lg bg-[#1e40af] text-white text-xs font-bold hover:bg-[#1d4ed8] cursor-pointer"
                >
                  فتح إعدادات الذكاء الاصطناعي
                </button>
              )}
            </div>
          )}

          {/* Preset Quick Prompts */}
          <div className="flex flex-wrap gap-1.5">
            {quickPrompts.map((prompt, idx) => (
              <button
                key={idx}
                type="button"
                disabled={!isConfigured || isSending}
                onClick={() => void sendMessage(prompt)}
                className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 hover:border-blue-300 text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed text-right"
              >
                {prompt}
              </button>
            ))}
          </div>

          {/* Messages */}
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex items-end gap-2 ${msg.role === 'user' ? 'justify-start' : 'justify-end'}`}
            >
              {msg.role === 'user' ? (
                <div className="max-w-[85%] bg-[#1e40af] text-white rounded-2xl rounded-tr-sm px-3 py-2 text-xs font-semibold space-y-1.5 shadow-2xs">
                  {msg.imagePreview && (
                    <img
                      src={msg.imagePreview}
                      alt="مرفق"
                      className="max-h-36 rounded-lg border border-white/25 object-contain bg-black/10"
                    />
                  )}
                  <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                </div>
              ) : (
                <>
                  <div className="max-w-[90%] bg-white border border-slate-200 rounded-2xl rounded-tl-sm px-3.5 py-2.5 text-xs text-slate-800 leading-relaxed shadow-2xs space-y-2">
                    <FormattedAiReply text={msg.text} />
                    <div className="pt-1.5 border-t border-slate-100 flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void navigator.clipboard?.writeText(msg.text)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-50 hover:bg-slate-100 text-slate-600 text-[10px] font-bold border border-slate-200 cursor-pointer"
                        title="نسخ النص"
                      >
                        <Copy size={11} />
                        <span>نسخ</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => exportReplyToPdf(msg.text)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 text-[10px] font-bold border border-blue-200 cursor-pointer"
                        title="طباعة أو حفظ كتقرير PDF"
                      >
                        <FileDown size={11} />
                        <span>طباعة / PDF</span>
                      </button>
                    </div>
                  </div>
                  <img
                    src={rasheedAvatar}
                    alt={assistantName}
                    className="w-7 h-7 rounded-full object-cover object-top ring-1 ring-slate-200 shrink-0"
                  />
                </>
              )}
            </div>
          ))}

          {isSending && (
            <div className="flex items-end justify-end gap-2">
              <div className="bg-white border border-slate-200 rounded-2xl rounded-tl-sm px-3 py-2 text-xs font-bold text-slate-500 animate-pulse">
                {assistantName} يراجع الأرقام...
              </div>
              <img
                src={rasheedAvatar}
                alt={assistantName}
                className="w-7 h-7 rounded-full object-cover object-top ring-1 ring-slate-200 shrink-0"
              />
            </div>
          )}
        </div>

        {/* Attached Image Preview Strip */}
        {attachedImage && (
          <div className="px-3 py-2 bg-blue-50 border-t border-blue-100 flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <img src={attachedImage.base64} alt="preview" className="w-9 h-9 rounded-lg object-cover border border-blue-200" />
              <span className="truncate font-bold text-blue-900 text-[11px]">{attachedImage.name}</span>
            </div>
            <button
              type="button"
              onClick={() => setAttachedImage(null)}
              className="text-rose-600 hover:text-rose-700 font-bold text-xs cursor-pointer"
            >
              إزالة
            </button>
          </div>
        )}

        {/* Input Bar */}
        <div className="p-3 bg-white border-t border-slate-200 flex items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleImagePick}
            className="hidden"
          />
          <button
            type="button"
            disabled={!isConfigured || isSending}
            onClick={() => fileInputRef.current?.click()}
            title="إرفاق صورة (بطاقة / إيصال / كشف قضايا)"
            className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-blue-50 text-slate-600 hover:text-blue-700 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 shrink-0"
          >
            <Paperclip size={16} />
          </button>
          <input
            type="text"
            value={input}
            disabled={!isConfigured || isSending}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
              }
            }}
            placeholder={isConfigured ? `اسأل ${assistantName} أي سؤال عن الأرقام...` : 'فعّل المساعد من الإعدادات أولاً...'}
            className="flex-1 h-9 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white px-3 text-xs font-medium text-slate-800 outline-none focus:border-blue-500 disabled:opacity-60"
          />
          <button
            type="button"
            disabled={!isConfigured || isSending || (!input.trim() && !attachedImage)}
            onClick={() => void sendMessage()}
            className="h-9 px-3.5 rounded-xl bg-[#1e40af] hover:bg-[#1d4ed8] text-white text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
          >
            <Send size={13} />
            <span>إرسال</span>
          </button>
        </div>
      </aside>
    </div>,
    document.body,
  );
}
