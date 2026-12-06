import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAnyPermission, requireAuth, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';

const router = Router();
router.use(requireAuth);
router.use(requireAdmin);

export type AiProvider = 'groq' | 'gemini';

export interface AiConfig {
  enabled: boolean;
  provider: AiProvider;
  assistantName: string;
  model: string;
  apiKey: string;
  customPrompts: string[];
}

export const DEFAULT_AI_PROMPTS = [
  'ملخص اليوم الإداري',
  'أكتر 10 عملاء متأخرين ومش محالين للقضاء',
  'تحصيل الشهر ده حسب قناة الدفع',
  'أولويات الاتصال للمناديب اليوم',
  'قارنلي مبيعات ومصاريف الشهر ده بالشهر اللي فات',
  'موقف القضايا والضامنين حالياً',
];

export function parseAiConfig(raw?: string | null): AiConfig {
  let parsed: any = {};
  if (raw) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') parsed = obj;
    } catch {
      parsed = {};
    }
  }
  const customPrompts = Array.isArray(parsed.customPrompts)
    ? parsed.customPrompts.filter((p: any) => typeof p === 'string' && p.trim()).map((p: string) => p.trim()).slice(0, 12)
    : DEFAULT_AI_PROMPTS;

  const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
  const provider: AiProvider =
    parsed.provider === 'gemini' || parsed.provider === 'groq'
      ? parsed.provider
      : apiKey.startsWith('AIza')
        ? 'gemini'
        : 'groq';
  const defaultModel = provider === 'groq' ? 'llama-3.3-70b-versatile' : 'gemini-2.5-flash';

  return {
    enabled: Boolean(parsed.enabled),
    provider,
    assistantName: typeof parsed.assistantName === 'string' && parsed.assistantName.trim() ? parsed.assistantName.trim().slice(0, 40) : 'رشيد',
    model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : defaultModel,
    apiKey,
    customPrompts: customPrompts.length > 0 ? customPrompts : DEFAULT_AI_PROMPTS,
  };
}

export function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `••••••••${key.slice(-4)}`;
}

// Per-user rate limiter (25 requests per 5 minutes)
const rateLimitMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX = 25;

function checkRateLimit(userId: string): boolean {
  const now = Date.now();
  const prev = (rateLimitMap.get(userId) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (prev.length >= RATE_LIMIT_MAX) {
    rateLimitMap.set(userId, prev);
    return false;
  }
  prev.push(now);
  rateLimitMap.set(userId, prev);
  return true;
}

async function getAiConfigFromDb(): Promise<AiConfig> {
  const db = await dbPromise;
  const row = await db.get<any>('SELECT TOP 1 ai_config_json FROM settings');
  return parseAiConfig(row?.ai_config_json);
}

// Call Gemini REST API (Read-Only generation)
async function callGemini(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> }>;
  jsonMode?: boolean;
  temperature?: number;
}): Promise<string> {
  const safeModel = params.model.replace(/[^a-zA-Z0-9._-]/g, '') || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent?key=${encodeURIComponent(params.apiKey)}`;

  const body: any = {
    systemInstruction: {
      parts: [{ text: params.systemInstruction }],
    },
    contents: params.contents,
    generationConfig: {
      temperature: params.temperature ?? 0.25,
      maxOutputTokens: 2048,
      ...(params.jsonMode ? { responseMimeType: 'application/json' } : {}),
    },
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || `Gemini API error (${resp.status})`;
      throw new Error(msg);
    }
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p: any) => p?.text || '')
        .join('')
        .trim() || '';
    if (!text) {
      throw new Error('لم يرجع المساعد الذكي إجابة صالحة.');
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

async function listActiveGroqModels(apiKey: string): Promise<string[]> {
  try {
    const resp = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok || !Array.isArray(data?.data)) return [];
    return data.data
      .map((m: any) => String(m?.id || ''))
      .filter((id: string) => id && !id.includes('whisper') && !id.includes('tts') && !id.includes('guard') && !id.includes('safeguard'));
  } catch {
    return [];
  }
}

function pickBestGroqModel(available: string[], needVision: boolean): string | null {
  if (!available.length) return null;
  if (needVision) {
    const visionPrefs = [
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'meta-llama/llama-4-maverick-17b-128e-instruct',
      'llama-3.2-90b-vision-preview',
      'llama-3.2-11b-vision-preview',
    ];
    for (const p of visionPrefs) {
      if (available.includes(p)) return p;
    }
    const anyVision = available.find((m) => m.includes('vision') || m.includes('llama-4'));
    if (anyVision) return anyVision;
  }
  const textPrefs = [
    'llama-3.3-70b-versatile',
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'meta-llama/llama-4-maverick-17b-128e-instruct',
    'qwen/qwen3-32b',
    'llama-3.1-8b-instant',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
  ];
  for (const p of textPrefs) {
    if (available.includes(p)) return p;
  }
  return available[0];
}

// Call Groq OpenAI-compatible REST API (100% Free Tier, supports Vision + automatic model fallback)
async function callGroq(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> }>;
  jsonMode?: boolean;
  temperature?: number;
}): Promise<{ text: string; usedModel: string }> {
  const hasImage = params.contents.some((c) => c.parts.some((p) => Boolean(p.inline_data)));
  let effectiveModel = hasImage
    ? 'meta-llama/llama-4-scout-17b-16e-instruct'
    : params.model && !params.model.startsWith('gemini')
      ? params.model
      : 'llama-3.3-70b-versatile';

  const messages: Array<{ role: string; content: any }> = [
    { role: 'system', content: params.systemInstruction },
  ];

  for (const item of params.contents) {
    const role = item.role === 'model' ? 'assistant' : 'user';
    const hasInlineImg = item.parts.some((p) => Boolean(p.inline_data));
    if (hasInlineImg) {
      const contentParts: any[] = [];
      for (const p of item.parts) {
        if (p.text) contentParts.push({ type: 'text', text: p.text });
        if (p.inline_data) {
          contentParts.push({
            type: 'image_url',
            image_url: { url: `data:${p.inline_data.mime_type};base64,${p.inline_data.data}` },
          });
        }
      }
      messages.push({ role, content: contentParts });
    } else {
      const combinedText = item.parts.map((p) => p.text || '').join('\n').trim();
      messages.push({ role, content: combinedText });
    }
  }

  const execute = async (modelId: string) => {
    const body: any = {
      model: modelId,
      messages,
      temperature: params.temperature ?? 0.25,
      max_tokens: 2048,
      ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 35000);
    try {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data: any = await resp.json().catch(() => ({}));
      return { ok: resp.ok, status: resp.status, data };
    } finally {
      clearTimeout(timeout);
    }
  };

  let result = await execute(effectiveModel);
  if (!result.ok) {
    const errMsg = String(result.data?.error?.message || '');
    if (errMsg.toLowerCase().includes('does not exist') || errMsg.toLowerCase().includes('not found') || errMsg.toLowerCase().includes('decommissioned')) {
      const available = await listActiveGroqModels(params.apiKey);
      const fallback = pickBestGroqModel(available, hasImage);
      if (fallback && fallback !== effectiveModel) {
        effectiveModel = fallback;
        result = await execute(effectiveModel);
      }
    }
  }

  if (!result.ok) {
    const msg = result.data?.error?.message || `Groq API error (${result.status})`;
    throw new Error(msg);
  }
  const text = String(result.data?.choices?.[0]?.message?.content || '').trim();
  if (!text) {
    throw new Error('لم يرجع المساعد الذكي إجابة صالحة.');
  }
  return { text, usedModel: effectiveModel };
}

async function callAiProvider(params: {
  provider: AiProvider;
  apiKey: string;
  model: string;
  systemInstruction: string;
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> }>;
  jsonMode?: boolean;
  temperature?: number;
}): Promise<string> {
  const effectiveProvider: AiProvider = params.apiKey.startsWith('gsk_')
    ? 'groq'
    : params.apiKey.startsWith('AIza')
      ? 'gemini'
      : params.provider;

  if (effectiveProvider === 'groq') {
    const res = await callGroq(params);
    return res.text;
  }
  return callGemini(params);
}

/**
 * STRICTLY READ-ONLY DATABASE SNAPSHOT + SMART ENTITY LOOKUP
 * Zero INSERT / UPDATE / DELETE / DDL. Only hardcoded parameterized SELECT queries.
 */
async function lookupMentionedEntitiesReadOnly(message: string) {
  const db = await dbPromise;
  const stopWords = new Set([
    'ازيك', 'ايه', 'رايك', 'تحليل', 'تحليلك', 'ارقام', 'الشركه', 'الشركة', 'ملخص', 'اليوم', 'الشهر',
    'عملاء', 'العملاء', 'عميل', 'متاخرين', 'متأخرين', 'قضايا', 'القضايا', 'مصروفات', 'المصروفات',
    'مبيعات', 'المبيعات', 'تحصيل', 'التحصيل', 'مندوب', 'المناديب', 'كام', 'عند', 'عليه', 'عليهم',
    'الموقف', 'المالي', 'الخزينة', 'الخزنه', 'قارنلي', 'مقارنة', 'الضامنين', 'ضامن', 'فاتورة', 'فواتير',
  ]);
  const tokens = message
    .replace(/[^\u0600-\u06FFa-zA-Z0-9-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !stopWords.has(t.toLowerCase()))
    .slice(0, 4);

  if (tokens.length === 0) return null;

  const matchedCustomers: any[] = [];
  const seenIds = new Set<string>();
  for (const tok of tokens) {
    const like = `%${tok}%`;
    const rows = await db.all<any>(
      `SELECT TOP 5 id, customer_number AS customerNumber, name, phone, address, balance, is_sued AS isSued
       FROM customers
       WHERE name LIKE ? OR phone LIKE ? OR customer_number LIKE ?`,
      like,
      like,
      like,
    );
    for (const r of rows) {
      if (!seenIds.has(r.id)) {
        seenIds.add(r.id);
        matchedCustomers.push({
          customerNumber: r.customerNumber,
          name: r.name,
          phone: r.phone || '',
          balance: Math.round(Number(r.balance || 0)),
          isSued: Boolean(r.isSued),
        });
      }
    }
  }

  return matchedCustomers.length > 0 ? { matchedCustomers: matchedCustomers.slice(0, 8) } : null;
}

async function buildReadOnlySnapshot(includeLegalList = false) {
  const db = await dbPromise;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const currentYear = now.getFullYear();
  const todayStr = `${currentYear}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const yearStart = `${currentYear}-01-01`;
  const yearEnd = `${currentYear}-12-31`;
  const monthStart = `${currentYear}-${pad(now.getMonth() + 1)}-01`;
  const monthEnd = `${currentYear}-${pad(now.getMonth() + 1)}-${pad(new Date(currentYear, now.getMonth() + 1, 0).getDate())}`;
  const prevMonthDate = new Date(currentYear, now.getMonth() - 1, 1);
  const prevMonthStart = `${prevMonthDate.getFullYear()}-${pad(prevMonthDate.getMonth() + 1)}-01`;
  const prevMonthEnd = `${prevMonthDate.getFullYear()}-${pad(prevMonthDate.getMonth() + 1)}-${pad(new Date(prevMonthDate.getFullYear(), prevMonthDate.getMonth() + 1, 0).getDate())}`;

  const saleCostCte = `
    WITH sale_costs AS (
      SELECT
        s.id,
        s.invoice_number,
        COALESCE(TRY_CONVERT(date, s.date), TRY_CONVERT(date, s.date, 103)) AS sale_dt,
        CASE WHEN s.status = 'settled_early' THEN s.paid ELSE s.total END AS eff_total,
        CASE
          WHEN COUNT(si.id) > 0
            THEN SUM(si.quantity * COALESCE(NULLIF(si.unit_cost, 0), pr.purchase_price, 0))
          WHEN COALESCE(s.subtotal, 0) > 0
            THEN COALESCE(s.subtotal, 0)
          ELSE (CASE WHEN s.status = 'settled_early' THEN s.paid ELSE s.total END)
        END AS sale_cost
      FROM sales s
      LEFT JOIN sale_items si ON si.sale_id = s.id
      LEFT JOIN products pr ON pr.id = si.product_id
      WHERE COALESCE(s.status, '') <> 'cancelled'
      GROUP BY s.id, s.invoice_number, s.status, s.date, s.total, s.paid, s.subtotal
    )
  `;

  const [
    settingsRow,
    cashInRow,
    cashOutRow,
    standaloneExpRow,
    customersRow,
    suppliersRow,
    topSuppliers,
    inventoryRow,
    shareholdersRow,
    ytdSalesRow,
    ytdExpRow,
    ytdRealizedRow,
    ytdMonthlySales,
    ytdMonthlyExp,
    todayPayRow,
    monthPayByChannel,
    monthSalesRow,
    prevMonthSalesRow,
    monthExpRow,
    prevMonthExpRow,
    monthExpByCategory,
    monthDueVsPaid,
    repPerformance,
    overdueCustomers,
    legalSummaryRow,
    legalCasesList,
  ] = await Promise.all([
    db.get<any>('SELECT TOP 1 company_name, currency, starting_cash_balance, baseline_capital FROM settings'),
    db.get<any>("SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE type='in' AND status='posted' AND COALESCE(created_by,'')!='import' AND COALESCE(reference_type,'')!='internal_transfer'"),
    db.get<any>("SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE type='out' AND status='posted' AND COALESCE(created_by,'')!='import' AND COALESCE(reference_type,'')!='internal_transfer'"),
    db.get<any>(`
      SELECT COALESCE(SUM(e.amount),0) AS total FROM expenses e
      WHERE COALESCE(e.created_by,'')!='import'
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.type='out' AND p.status='posted' AND p.reference_type='expense' AND p.reference_id=e.id)
    `),
    db.get<any>('SELECT COUNT(*) AS totalCount, SUM(CASE WHEN balance > 0 THEN 1 ELSE 0 END) AS debtorsCount, SUM(CASE WHEN is_sued = 1 THEN 1 ELSE 0 END) AS suedCount, COALESCE(SUM(balance),0) AS totalReceivables FROM customers'),
    db.get<any>('SELECT COALESCE(SUM(balance),0) AS totalPayables FROM suppliers'),
    db.all<any>('SELECT TOP 5 name, ROUND(balance, 0) AS balance FROM suppliers WHERE balance > 0 ORDER BY balance DESC'),
    db.get<any>('SELECT COALESCE(SUM(quantity * purchase_price),0) AS total, COUNT(*) AS productsCount FROM products'),
    db.get<any>('SELECT COUNT(*) AS count, COALESCE(SUM(capital),0) AS totalCapital FROM shareholders'),
    db.get<any>(
      `${saleCostCte}
       SELECT COUNT(*) AS count, COALESCE(SUM(eff_total),0) AS effSales, COALESCE(SUM(sale_cost),0) AS cogs
       FROM sale_costs
       WHERE sale_dt BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      yearStart,
      yearEnd,
    ),
    db.get<any>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount),0) AS total
       FROM expenses
       WHERE COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      yearStart,
      yearEnd,
    ),
    db.get<any>(
      `${saleCostCte}
       SELECT
         COALESCE(SUM(p.amount), 0) AS cashCollected,
         COALESCE(SUM(
           CASE
             WHEN sc.id IS NOT NULL AND sc.eff_total > 0 AND sc.eff_total > sc.sale_cost
               THEN p.amount * ((sc.eff_total - sc.sale_cost) / sc.eff_total)
             ELSE 0
           END
         ), 0) AS realizedMargin
       FROM payments p
       LEFT JOIN sale_costs sc
         ON sc.id = p.sale_id
         OR (p.sale_id IS NULL AND p.invoice_number IS NOT NULL AND sc.invoice_number = p.invoice_number)
       WHERE p.type = 'in' AND p.status = 'posted'
         AND (p.sale_id IS NOT NULL OR p.reference_type = 'sale' OR p.invoice_number IS NOT NULL)
         AND COALESCE(TRY_CONVERT(date, p.date), TRY_CONVERT(date, p.date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      yearStart,
      yearEnd,
    ),
    db.all<any>(
      `SELECT FORMAT(COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)), 'yyyy-MM') AS m,
              COUNT(*) AS cnt,
              ROUND(COALESCE(SUM(total), 0), 0) AS total
       FROM sales
       WHERE COALESCE(status,'') != 'cancelled'
         AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)
       GROUP BY FORMAT(COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)), 'yyyy-MM')
       ORDER BY m ASC`,
      yearStart,
      yearEnd,
    ),
    db.all<any>(
      `SELECT FORMAT(COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)), 'yyyy-MM') AS m,
              ROUND(COALESCE(SUM(amount), 0), 0) AS total
       FROM expenses
       WHERE COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)
       GROUP BY FORMAT(COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)), 'yyyy-MM')
       ORDER BY m ASC`,
      yearStart,
      yearEnd,
    ),
    db.get<any>(
      `SELECT
         COALESCE(SUM(CASE WHEN type='in' THEN amount ELSE 0 END),0) AS todayIn,
         COALESCE(SUM(CASE WHEN type='out' THEN amount ELSE 0 END),0) AS todayOut,
         COUNT(*) AS todayCount
       FROM payments
       WHERE status='posted' AND COALESCE(created_by,'')!='import' AND COALESCE(reference_type,'')!='internal_transfer'
         AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) = TRY_CONVERT(date, ?, 23)`,
      todayStr,
    ),
    db.all<any>(
      `SELECT COALESCE(NULLIF(LTRIM(RTRIM(channel)), ''), 'cash') AS channel,
              COALESCE(SUM(amount), 0) AS total,
              COUNT(*) AS count
       FROM payments
       WHERE type='in' AND status='posted' AND COALESCE(created_by,'')!='import' AND COALESCE(reference_type,'')!='internal_transfer'
         AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)
       GROUP BY COALESCE(NULLIF(LTRIM(RTRIM(channel)), ''), 'cash')`,
      monthStart,
      monthEnd,
    ),
    db.get<any>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS total
       FROM sales
       WHERE COALESCE(status,'') != 'cancelled'
         AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      monthStart,
      monthEnd,
    ),
    db.get<any>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS total
       FROM sales
       WHERE COALESCE(status,'') != 'cancelled'
         AND COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      prevMonthStart,
      prevMonthEnd,
    ),
    db.get<any>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount),0) AS total
       FROM expenses
       WHERE COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      monthStart,
      monthEnd,
    ),
    db.get<any>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount),0) AS total
       FROM expenses
       WHERE COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      prevMonthStart,
      prevMonthEnd,
    ),
    db.all<any>(
      `SELECT category, COUNT(*) AS count, COALESCE(SUM(amount),0) AS total
       FROM expenses
       WHERE COALESCE(TRY_CONVERT(date, date), TRY_CONVERT(date, date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)
       GROUP BY category
       ORDER BY total DESC`,
      monthStart,
      monthEnd,
    ),
    db.get<any>(
      `SELECT
         COALESCE(SUM(i.amount), 0) AS dueThisMonth,
         COALESCE(SUM(CASE WHEN i.status = 'paid' THEN i.amount ELSE COALESCE(i.paid_amount, 0) END), 0) AS collectedThisMonth
       FROM installment_schedules i
       INNER JOIN sales s ON s.id = i.sale_id AND COALESCE(s.status,'') != 'cancelled'
       INNER JOIN customers c ON c.id = s.customer_id AND COALESCE(c.is_sued, 0) = 0
       WHERE COALESCE(TRY_CONVERT(date, i.due_date), TRY_CONVERT(date, i.due_date, 103)) BETWEEN TRY_CONVERT(date, ?, 23) AND TRY_CONVERT(date, ?, 23)`,
      monthStart,
      monthEnd,
    ),
    db.all<any>(
      `SELECT TOP 10
         COALESCE(sr.name, N'بدون مندوب') AS repName,
         COUNT(DISTINCT s.id) AS activeInvoices,
         ROUND(COALESCE(SUM(CASE WHEN i.status != 'paid' AND COALESCE(TRY_CONVERT(date, i.due_date), TRY_CONVERT(date, i.due_date, 103)) < TRY_CONVERT(date, ?, 23) THEN i.amount - COALESCE(i.paid_amount, 0) ELSE 0 END), 0), 0) AS overdueAmount
       FROM sales s
       INNER JOIN customers c ON c.id = s.customer_id AND COALESCE(c.is_sued, 0) = 0
       LEFT JOIN sales_reps sr ON sr.id = s.sales_rep_id
       LEFT JOIN installment_schedules i ON i.sale_id = s.id
       WHERE COALESCE(s.status,'') != 'cancelled' AND s.remaining > 0
       GROUP BY COALESCE(sr.name, N'بدون مندوب')
       ORDER BY overdueAmount DESC`,
      todayStr,
    ),
    db.all<any>(
      `SELECT TOP 10
         c.name AS customerName,
         c.phone AS phone,
         COUNT(i.id) AS overdueInstallments,
         ROUND(SUM(CASE WHEN i.amount - COALESCE(i.paid_amount, 0) > 0 THEN i.amount - COALESCE(i.paid_amount, 0) ELSE 0 END), 0) AS overdueAmount,
         MIN(COALESCE(TRY_CONVERT(date, i.due_date), TRY_CONVERT(date, i.due_date, 103))) AS oldestDueDate,
         MAX(sr.name) AS salesRep
       FROM installment_schedules i
       INNER JOIN sales s ON s.id = i.sale_id AND COALESCE(s.status,'') != 'cancelled'
       INNER JOIN customers c ON c.id = s.customer_id AND COALESCE(c.is_sued, 0) = 0
       LEFT JOIN sales_reps sr ON sr.id = s.sales_rep_id
       WHERE i.status != 'paid'
         AND COALESCE(TRY_CONVERT(date, i.due_date), TRY_CONVERT(date, i.due_date, 103)) < TRY_CONVERT(date, ?, 23)
       GROUP BY c.id, c.name, c.phone
       ORDER BY overdueAmount DESC`,
      todayStr,
    ),
    db.get<any>(
      `SELECT
         COUNT(*) AS totalCases,
         SUM(CASE WHEN party_type = 'customer' THEN 1 ELSE 0 END) AS customerCases,
         SUM(CASE WHEN party_type = 'guarantor' THEN 1 ELSE 0 END) AS guarantorCases,
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS openCases
       FROM legal_cases`,
    ),
    includeLegalList
      ? db.all<any>(
          `SELECT TOP 20 defendant_name AS name, party_type AS type, customer_name AS client, case_number AS num, case_year AS yr, case_court AS court
           FROM legal_cases
           ORDER BY created_at DESC`,
        )
      : Promise.resolve([]),
  ]);

  const cashInSafe = Math.round(
    Number(settingsRow?.starting_cash_balance || 0) +
      Number(cashInRow?.total || 0) -
      Number(cashOutRow?.total || 0) -
      Number(standaloneExpRow?.total || 0),
  );
  const totalReceivables = Math.round(Number(customersRow?.totalReceivables || 0));
  const totalPayables = Math.round(Number(suppliersRow?.totalPayables || 0));
  const inventoryValue = Math.round(Number(inventoryRow?.total || 0));
  const totalCapital = Math.round(
    Number(shareholdersRow?.totalCapital || 0) > 0
      ? Number(shareholdersRow?.totalCapital || 0)
      : Number(settingsRow?.baseline_capital || 8500000),
  );
  const ytdSales = Math.round(Number(ytdSalesRow?.effSales || 0));
  const ytdCogs = Math.round(Number(ytdSalesRow?.cogs || 0));
  const ytdGrossProfit = ytdSales - ytdCogs;
  const ytdExpenses = Math.round(Number(ytdExpRow?.total || 0));
  const ytdAccrualNetProfit = ytdGrossProfit - ytdExpenses;
  const ytdCashCollected = Math.round(Number(ytdRealizedRow?.cashCollected || 0));
  const ytdRealizedMargin = Math.round(Number(ytdRealizedRow?.realizedMargin || 0));
  const ytdRealizedNetProfit = ytdRealizedMargin - ytdExpenses;
  const accrualRoiPerEgp = totalCapital > 0 ? Number((ytdAccrualNetProfit / totalCapital).toFixed(3)) : 0;
  const realizedRoiPerEgp = totalCapital > 0 ? Number((ytdRealizedNetProfit / totalCapital).toFixed(3)) : 0;

  const expByMonthMap = new Map<string, number>();
  for (const r of ytdMonthlyExp || []) {
    if (r?.m) expByMonthMap.set(r.m, Number(r.total || 0));
  }
  const ytdMonths = (ytdMonthlySales || []).map((r: any) => ({
    m: r.m,
    sales: Number(r.total || 0),
    cnt: Number(r.cnt || 0),
    exp: expByMonthMap.get(r.m) || 0,
  }));

  const dueThisMonth = Math.round(Number(monthDueVsPaid?.dueThisMonth || 0));
  const collectedThisMonth = Math.round(Number(monthDueVsPaid?.collectedThisMonth || 0));
  const collectionRatePct = dueThisMonth > 0 ? Math.round((collectedThisMonth / dueThisMonth) * 100) : 0;

  return {
    asOfDate: todayStr,
    companyName: settingsRow?.company_name || 'شركة المتحدة',
    currency: settingsRow?.currency || 'جنيه',
    liquidity: {
      cashInSafe,
      totalReceivables,
      totalPayables,
      inventoryValue,
      netFinancialPosition: cashInSafe + totalReceivables - totalPayables,
    },
    capitalAndRoiYtd: {
      year: currentYear,
      shareholdersCount: Number(shareholdersRow?.count || 0),
      totalCapital,
      ytdSales,
      ytdGrossProfit,
      ytdExpenses,
      ytdAccrualNetProfit,
      ytdCashCollected,
      ytdRealizedNetProfit,
      accrualReturnPer1Egp: accrualRoiPerEgp,
      accrualRoiPercent: Number((accrualRoiPerEgp * 100).toFixed(1)),
      realizedReturnPer1Egp: realizedRoiPerEgp,
      realizedRoiPercent: Number((realizedRoiPerEgp * 100).toFixed(1)),
      monthlyBreakdown: ytdMonths,
    },
    topSuppliersPayables: topSuppliers,
    today: {
      inflow: Math.round(Number(todayPayRow?.todayIn || 0)),
      outflow: Math.round(Number(todayPayRow?.todayOut || 0)),
      transactionsCount: Number(todayPayRow?.todayCount || 0),
    },
    currentMonth: {
      range: `${monthStart} to ${monthEnd}`,
      salesCount: Number(monthSalesRow?.count || 0),
      salesTotal: Math.round(Number(monthSalesRow?.total || 0)),
      expensesCount: Number(monthExpRow?.count || 0),
      expensesTotal: Math.round(Number(monthExpRow?.total || 0)),
      expensesByCategory: monthExpByCategory.map((e: any) => ({
        category: e.category,
        total: Math.round(Number(e.total || 0)),
        count: Number(e.count || 0),
      })),
      installmentsDueThisMonth: dueThisMonth,
      installmentsCollectedThisMonth: collectedThisMonth,
      collectionRatePct,
      collectionsByChannel: monthPayByChannel.map((c: any) => ({
        channel: c.channel,
        total: Math.round(Number(c.total || 0)),
        count: Number(c.count || 0),
      })),
    },
    previousMonth: {
      range: `${prevMonthStart} to ${prevMonthEnd}`,
      salesCount: Number(prevMonthSalesRow?.count || 0),
      salesTotal: Math.round(Number(prevMonthSalesRow?.total || 0)),
      expensesCount: Number(prevMonthExpRow?.count || 0),
      expensesTotal: Math.round(Number(prevMonthExpRow?.total || 0)),
    },
    salesRepsPerformance: repPerformance.map((r: any) => ({
      repName: r.repName,
      activeInvoices: Number(r.activeInvoices || 0),
      overdueAmount: Math.round(Number(r.overdueAmount || 0)),
    })),
    customersOverview: {
      total: Number(customersRow?.totalCount || 0),
      debtors: Number(customersRow?.debtorsCount || 0),
      sued: Number(customersRow?.suedCount || 0),
    },
    topOverdueNonSuedCustomers: overdueCustomers.map((r: any) => ({
      name: r.customerName,
      phone: r.phone || '',
      overdueInstallments: Number(r.overdueInstallments || 0),
      overdueAmount: Math.round(Number(r.overdueAmount || 0)),
      oldestDueDate: r.oldestDueDate ? String(r.oldestDueDate).slice(0, 10) : '',
      salesRep: r.salesRep || 'غير محدد',
    })),
    legalCases: {
      summary: {
        total: Number(legalSummaryRow?.totalCases || 0),
        customers: Number(legalSummaryRow?.customerCases || 0),
        guarantors: Number(legalSummaryRow?.guarantorCases || 0),
        open: Number(legalSummaryRow?.openCases || 0),
      },
      cases: legalCasesList,
    },
  };
}

// Daily brief simple in-memory cache (10 min)
let briefCache: { date: string; expiresAt: number; brief: string } | null = null;

// POST /ai/test (Admin only)
router.post('/test', requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const config = await getAiConfigFromDb();
    const apiKey = typeof req.body?.apiKey === 'string' && req.body.apiKey.trim()
      ? req.body.apiKey.trim()
      : config.apiKey;
    const provider: AiProvider =
      req.body?.provider === 'gemini' || req.body?.provider === 'groq'
        ? req.body.provider
        : apiKey.startsWith('gsk_')
          ? 'groq'
          : apiKey.startsWith('AIza')
            ? 'gemini'
            : config.provider;
    const model = typeof req.body?.model === 'string' && req.body.model.trim()
      ? req.body.model.trim()
      : config.model;

    if (!apiKey) {
      return res.status(400).json({ ok: false, message: 'يرجى إدخال مفتاح API أولاً.' });
    }

    const reply = await callAiProvider({
      provider,
      apiKey,
      model,
      systemInstruction: 'أجب بجملة عربية قصيرة جداً تؤكد أن الاتصال يعمل بنجاح.',
      contents: [{ role: 'user', parts: [{ text: 'اختبار اتصال' }] }],
      temperature: 0,
    });

    await audit('ai.test', 'settings', 'ai', req.user?.name || 'admin', { provider, model, ok: true });
    return res.json({
      ok: true,
      provider,
      model,
      message: `تم الاتصال بـ ${provider === 'groq' ? 'Groq' : 'Gemini'} بنجاح!`,
      sampleReply: reply,
    });
  } catch (err: any) {
    return res.status(400).json({ ok: false, message: err?.message || 'فشل الاتصال بمزوّد الذكاء الاصطناعي' });
  }
});

// GET /ai/daily-brief (Read-Only executive summary)
router.get('/daily-brief', requireAnyPermission('dashboard:view', 'reports:read'), async (req: AuthedRequest, res) => {
  try {
    const config = await getAiConfigFromDb();
    if (!config.enabled || !config.apiKey) {
      return res.json({ enabled: false, configured: Boolean(config.apiKey), brief: null });
    }

    const forceRefresh = req.query.refresh === '1';
    const todayKey = new Date().toISOString().slice(0, 10);
    if (!forceRefresh && briefCache && briefCache.date === todayKey && briefCache.expiresAt > Date.now()) {
      return res.json({ enabled: true, configured: true, assistantName: config.assistantName, brief: briefCache.brief, cached: true });
    }

    if (!checkRateLimit(req.user?.userId || 'anon')) {
      return res.status(429).json({ message: 'تم تجاوز الحد المسموح مؤقتاً. حاول بعد دقائق.' });
    }

    const snapshot = await buildReadOnlySnapshot();
    const brief = await callAiProvider({
      provider: config.provider,
      apiKey: config.apiKey,
      model: config.model,
      systemInstruction: `أنت "${config.assistantName}"، المستشار المالي الذكي لشركة المتحدة للتقسيط.
أنت تعمل في وضع القراءة فقط (Read-Only): لا تعدّل ولا تحذف ولا تضيف أي بيانات.
قدّم ملخصاً تنفيذياً يومياً مختصراً جداً للمدير العام في 4 إلى 5 نقاط واضحة بالعربية، مستخدماً الأرقام الحقيقية من البيانات المرفقة فقط بدون أي تخمين.`,
      contents: [
        {
          role: 'user',
          parts: [{ text: `أعطني ملخص اليوم الإداري بناءً على هذه البيانات الحية:\n${JSON.stringify(snapshot)}` }],
        },
      ],
      temperature: 0.2,
    });

    briefCache = { date: todayKey, expiresAt: Date.now() + 10 * 60 * 1000, brief };
    await audit('ai.daily_brief', 'ai', 'daily_brief', req.user?.name || 'user', { refreshed: forceRefresh });
    return res.json({ enabled: true, configured: true, assistantName: config.assistantName, brief, cached: false });
  } catch (err: any) {
    return res.status(500).json({ message: err?.message || 'تعذر توليد الملخص اليومي' });
  }
});

const chatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string().max(3000),
      }),
    )
    .max(10)
    .optional(),
  imageBase64: z.string().max(8_000_000).optional(),
  imageMimeType: z.string().max(64).optional(),
});

// POST /ai/chat (Strictly Read-Only Q&A + Image Reading inside chat)
router.post('/chat', requireAnyPermission('reports:read', 'payments:read', 'sales:read'), async (req: AuthedRequest, res) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'رسالة غير صالحة' });
  }

  try {
    const config = await getAiConfigFromDb();
    if (!config.enabled || !config.apiKey) {
      return res.status(400).json({
        message: 'المساعد الذكي غير مفعّل حالياً. يرجى إدخال مفتاح Gemini API وتفعيله من الإعدادات ← التكامل والربط.',
      });
    }

    if (!checkRateLimit(req.user?.userId || 'anon')) {
      return res.status(429).json({ message: 'تم تجاوز الحد المسموح مؤقتاً لطلبات المساعد الذكي. انتظر قليلاً ثم حاول.' });
    }

    const needsLegalDetails = /قض|قانون|ضامن|محكم|نزاع|جنح/i.test(parsed.data.message);
    const [snapshot, entityLookup] = await Promise.all([
      buildReadOnlySnapshot(needsLegalDetails),
      lookupMentionedEntitiesReadOnly(parsed.data.message),
    ]);
    const systemInstruction = `أنت "${config.assistantName}"، مدير مالي ومستشار تحصيل ذكي لـ ${snapshot.companyName} (شركة مبيعات بالتقسيط).
قاموس المصطلحات العملية في الشركة:
- "الجنيه جايب كام" / "عائد الجنيه" = صافي الربح ÷ إجمالي رأس المال (استخدم capitalAndRoiYtd: ووضّح الرقمين: المحقق كاش realizedReturnPer1Egp / realizedRoiPercent والربح الدفتري accrualReturnPer1Egp / accrualRoiPercent، بالقروش والنسبة %).
- "اللي برّه" = مستحقات عند العملاء (totalReceivables).
- "السيولة" = النقدية بالخزينة (cashInSafe).
- "البضاعة" = قيمة المخزون بالتكلفة (inventoryValue).

شخصيتك وأسلوبك:
- اتكلم بعربي مصري طبيعي، ذكي، مختصر، وعملي جداً.
- ممنوع نهائياً استخدام جداول Markdown أو علامة | أو علامة > في الرد! استخدم عناوين قصيرة ونقاط (•) فقط.
- لو المستخدم طلب تقرير أو PDF: اكتبله التقرير منظم جداً وفكّره يضغط زر «طباعة / PDF» تحت الرد.
- استخدم الأرقام الحقيقية من البيانات المرفقة فقط (عندك أرقام السنة كلها شهر بشهر في capitalAndRoiYtd.monthlyBreakdown). أنت تعمل في وضع القراءة فقط (Read-Only).

البيانات الحية:
${JSON.stringify(entityLookup ? { ...snapshot, lookupResults: entityLookup } : snapshot)}`;

    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> }> = [];
    for (const h of (parsed.data.history || []).slice(-4)) {
      contents.push({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.text.slice(0, 700) }],
      });
    }

    const userParts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> = [
      { text: parsed.data.message },
    ];
    if (parsed.data.imageBase64) {
      const cleanBase64 = parsed.data.imageBase64.replace(/^data:[^;]+;base64,/, '');
      userParts.push({
        inline_data: {
          mime_type: parsed.data.imageMimeType || 'image/jpeg',
          data: cleanBase64,
        },
      });
    }
    contents.push({ role: 'user', parts: userParts });

    const reply = await callAiProvider({
      provider: config.provider,
      apiKey: config.apiKey,
      model: config.model,
      systemInstruction,
      contents,
      temperature: 0.25,
    });

    await audit('ai.chat', 'ai', 'chat', req.user?.name || 'user', {
      hasImage: Boolean(parsed.data.imageBase64),
      promptLen: parsed.data.message.length,
    });

    return res.json({
      reply,
      assistantName: config.assistantName,
      mode: 'read_only',
      snapshotAt: snapshot.asOfDate,
    });
  } catch (err: any) {
    return res.status(500).json({ message: err?.message || 'حدث خطأ أثناء التواصل مع المساعد الذكي' });
  }
});

const extractSchema = z.object({
  documentType: z.enum(['id_card', 'payment_receipt', 'legal_cases_sheet']),
  imageBase64: z.string().min(50).max(10_000_000),
  imageMimeType: z.string().max(64).default('image/jpeg'),
});

// POST /ai/extract-document (Strictly Read-Only OCR -> returns JSON fields for form pre-fill; NEVER writes to DB)
router.post('/extract-document', requireAnyPermission('sales:write', 'payments:write'), async (req: AuthedRequest, res) => {
  const parsed = extractSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات الصورة غير صالحة' });
  }

  try {
    const config = await getAiConfigFromDb();
    if (!config.enabled || !config.apiKey) {
      return res.status(400).json({
        message: 'المساعد الذكي غير مفعّل. يرجى تفعيله وإضافة مفتاح Gemini API من الإعدادات.',
      });
    }

    if (!checkRateLimit(req.user?.userId || 'anon')) {
      return res.status(429).json({ message: 'تم تجاوز الحد المسموح مؤقتاً. حاول بعد دقائق.' });
    }

    const cleanBase64 = parsed.data.imageBase64.replace(/^data:[^;]+;base64,/, '');

    let prompt = '';
    if (parsed.data.documentType === 'id_card') {
      prompt = `استخرج بيانات بطاقة الرقم القومي المصرية من هذه الصورة وأرجع JSON فقط بهذه المفاتيح بالضبط (استخدم نص فارغ "" لأي حقل غير واضح):
{
  "name": "الاسم الكامل بالعربية",
  "nationalId": "الرقم القومي 14 رقم بالأرقام الإنجليزية 0-9 فقط",
  "address": "العنوان الكامل بالعربية",
  "governorate": "المحافظة إن وجدت",
  "gender": "male أو female"
}`;
    } else if (parsed.data.documentType === 'payment_receipt') {
      prompt = `استخرج بيانات إيصال التحويل المالي (إنستاباي أو فودافون كاش أو تحويل بنكي) من هذه الصورة وأرجع JSON فقط بهذه المفاتيح:
{
  "amount": 0,
  "date": "YYYY-MM-DD",
  "channel": "instapay أو vodafone_cash أو bank أو cash",
  "reference": "رقم المرجع أو العملية إن وجد",
  "senderName": "اسم المرسل إن وجد",
  "notes": "ملخص قصير للإيصال بالعربية"
}`;
    } else {
      prompt = `استخرج قائمة القضايا من هذه الصورة وأرجع JSON فقط بالشكل التالي:
{
  "cases": [
    {
      "defendantName": "اسم المدعى عليه بالعربية",
      "caseNumber": "رقم القضية بالأرقام الإنجليزية",
      "caseYear": "السنة 4 أرقام إنجليزية",
      "caseCourt": "اسم المحكمة أو القسم"
    }
  ]
}`;
    }

    const rawJson = await callAiProvider({
      provider: config.provider,
      apiKey: config.apiKey,
      model: config.model,
      systemInstruction: 'أنت محرك استخراج بيانات دقيق (OCR) تعمل للقراءة فقط. أرجع JSON صالح 100% بدون أي نص إضافي أو علامات markdown.',
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inline_data: { mime_type: parsed.data.imageMimeType || 'image/jpeg', data: cleanBase64 } },
          ],
        },
      ],
      jsonMode: true,
      temperature: 0.1,
    });

    let extracted: any = {};
    try {
      extracted = JSON.parse(rawJson.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
    } catch {
      return res.status(422).json({ message: 'تعذر قراءة الصورة بوضوح، يرجى رفع صورة أوضح.' });
    }

    await audit('ai.ocr', 'ai', parsed.data.documentType, req.user?.name || 'user', {
      documentType: parsed.data.documentType,
    });

    return res.json({ ok: true, mode: 'read_only', data: extracted });
  } catch (err: any) {
    return res.status(500).json({ message: err?.message || 'تعذر تحليل الصورة' });
  }
});

export default router;
