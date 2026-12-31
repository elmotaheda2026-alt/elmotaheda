import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { Permission } from './types.js';

export function uid() {
  return crypto.randomUUID();
}

export async function isPeriodClosed(db: any, dateStr: string): Promise<boolean> {
  if (!dateStr) return false;
  let normalized = String(dateStr).trim();
  const dmyMatch = /^([0-3]?\d)[/-]([0-1]?\d)[/-](\d{4})$/.exec(normalized);
  if (dmyMatch) {
    normalized = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  } else {
    const ymdMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(normalized);
    if (ymdMatch) {
      normalized = `${ymdMatch[1]}-${ymdMatch[2].padStart(2, '0')}-${ymdMatch[3].padStart(2, '0')}`;
    } else {
      const parsed = new Date(normalized);
      if (!isNaN(parsed.getTime())) {
        normalized = parsed.toISOString().slice(0, 10);
      }
    }
  }
  const day = normalized.slice(0, 10);
  const month = normalized.slice(0, 7);
  const closed = await db.get(
    `SELECT 1 FROM closing_periods 
     WHERE status = 'closed' 
       AND ((period_type = 'daily' AND period_date = ?) OR (period_type = 'monthly' AND period_date = ?))`,
    day,
    month
  );
  return !!closed;
}

/**
 * Generates a collision-free sequential receipt number (e.g., EXP-1001, PUR-1001)
 * using row/range locks inside an active transaction.
 */
export async function nextPrefixedReceiptNumber(
  txDb: any,
  prefix: string,
  startAt = 1000,
): Promise<string> {
  const row = (await txDb.get(
    `SELECT MAX(TRY_CONVERT(BIGINT, SUBSTRING(receipt_number, LEN(?) + 1, 32))) AS max_num
     FROM payments WITH (UPDLOCK, HOLDLOCK)
     WHERE receipt_number LIKE ?
       AND TRY_CONVERT(BIGINT, SUBSTRING(receipt_number, LEN(?) + 1, 32)) IS NOT NULL`,
    prefix,
    `${prefix}%`,
    prefix,
  )) as { max_num: number | null } | undefined;
  const maxNum = Number(row?.max_num || 0);
  return `${prefix}${Math.max(startAt, maxNum) + 1}`;
}

/**
 * Sends a sanitized HTTP error response from route catch blocks.
 * Preserves explicit 4xx domain/validation errors while never leaking raw SQL/internal 5xx messages.
 */
export function sendRouteError(
  res: any,
  error: any,
  fallbackMessage = 'حدث خطأ داخلي في الخادم، يرجى المحاولة مرة أخرى.',
) {
  const rawStatus = Number(error?.statusCode || error?.status || 500);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  // eslint-disable-next-line no-console
  console.error(`[API Error ${status}]`, error?.message || error);
  if (status < 500) {
    return res.status(status).json({ message: error?.message || fallbackMessage });
  }
  return res.status(500).json({ message: fallbackMessage });
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export function signToken(payload: { userId: string; role: string; name: string; permissions?: Permission[] }) {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: '12h' });
}

export function formatDate(dateStr?: string | null): string {
  if (!dateStr || dateStr === 'null' || dateStr === 'undefined') return '';
  const date = new Date(dateStr);
  if (isNaN(date.getTime()) || date.getFullYear() === 1970) return '';
  const day = date.getDate();
  const month = date.toLocaleString('en-US', { month: 'long' });
  const year = date.getFullYear();
  return `${day} ${month} ${year}`;
}

export function toIsoDateOnly(dateStr?: string | null): string {
  if (!dateStr || dateStr === 'null' || dateStr === 'undefined') return '';
  try {
    return parseDateInput(String(dateStr)).slice(0, 10);
  } catch {
    return '';
  }
}

export function formatDateDisplay(dateStr?: string | null): string {
  if (!dateStr || dateStr === 'null' || dateStr === 'undefined') return '';
  const date = new Date(dateStr);
  if (isNaN(date.getTime()) || date.getFullYear() === 1970) return '';
  return date.toLocaleDateString('en-GB');
}

/**
 * Parse a date string in `DD/MM/YYYY` or `YYYY-MM-DD` (or ISO) format and return an ISO string.
 * Rejects impossible calendar dates such as 31/02/2026 or 2026-04-31.
 */
export function parseDateInput(dateStr: string): string {
  const trimmed = String(dateStr || '').trim();
  if (!trimmed) {
    throw new Error('تاريخ غير صالح؛ يرجى إدخال تاريخ بصيغة DD/MM/YYYY أو YYYY-MM-DD');
  }

  const validateCalendarParts = (year: number, month: number, day: number): string | null => {
    if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      isNaN(dt.getTime()) ||
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() + 1 !== month ||
      dt.getUTCDate() !== day
    ) {
      return null;
    }
    return dt.toISOString();
  };

  // Check DD/MM/YYYY or DD-MM-YYYY FIRST so 05/11/2026 is always Nov 5 (not May 11!)
  const dmyMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    const valid = validateCalendarParts(year, month, day);
    if (valid) return valid;
    throw new Error('تاريخ غير صالح في التقويم (مثل 31/02)؛ يرجى مراجعة اليوم والشهر.');
  }

  // Next, check YYYY-MM-DD (with optional ISO time suffix)
  const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T|\s)/.exec(trimmed);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10);
    const day = parseInt(ymdMatch[3], 10);
    const valid = validateCalendarParts(year, month, day);
    if (!valid) {
      throw new Error('تاريخ غير صالح في التقويم (مثل 31/02)؛ يرجى مراجعة اليوم والشهر.');
    }
    // Preserve full ISO timestamp if valid time portion was supplied
    const fullIso = new Date(trimmed);
    if (!isNaN(fullIso.getTime()) && trimmed.includes('T')) {
      return fullIso.toISOString();
    }
    return valid;
  }

  // Fallback for legacy human-readable English dates such as "20 August 1992" or "20 Aug 1992"
  const monthMap: Record<string, number> = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
  };
  const dMonYMatch = /^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/.exec(trimmed);
  if (dMonYMatch) {
    const day = parseInt(dMonYMatch[1], 10);
    const month = monthMap[dMonYMatch[2].toLowerCase()];
    const year = parseInt(dMonYMatch[3], 10);
    if (month) {
      const valid = validateCalendarParts(year, month, day);
      if (valid) return valid;
      throw new Error('تاريخ غير صالح في التقويم (مثل 31/02)؛ يرجى مراجعة اليوم والشهر.');
    }
  }

  throw new Error('صيغة التاريخ غير صالحة؛ المتوقع DD/MM/YYYY أو YYYY-MM-DD');
}

