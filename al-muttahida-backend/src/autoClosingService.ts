import { dbPromise } from './db.js';
import { audit } from './audit.js';
import { broadcastDataChange } from './realtime.js';
import { uid } from './utils.js';

const CAIRO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function getCairoTodayYmd(now: Date = new Date()): string {
  return CAIRO_DATE_FORMATTER.format(now);
}

export function getPreviousCalendarDayYmd(ymd: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  if (!match) return null;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0));
  if (Number.isNaN(dt.getTime())) return null;
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

let autoCloseTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let lastCheckedYesterdayYmd: string | null = null;
let isRunning = false;

/**
 * Automatically closes yesterday's daily period (Africa/Cairo 12:00 AM midnight).
 *
 * Safety invariants:
 * - Only processes yesterday (never mass-closes historical months).
 * - If ANY row already exists for yesterday (whether 'closed' OR 'open' after an explicit
 *   admin reopen), it is left untouched so manual reopens are never overwritten.
 */
export async function checkAndAutoClosePreviousDay(force = false): Promise<{
  closed: boolean;
  periodDate: string | null;
  reason?: string;
}> {
  const todayCairo = getCairoTodayYmd();
  const yesterdayCairo = getPreviousCalendarDayYmd(todayCairo);
  if (!yesterdayCairo) {
    return { closed: false, periodDate: null, reason: 'invalid_date' };
  }

  if (!force && lastCheckedYesterdayYmd === yesterdayCairo) {
    return { closed: false, periodDate: yesterdayCairo, reason: 'already_checked' };
  }

  if (isRunning) {
    return { closed: false, periodDate: yesterdayCairo, reason: 'busy' };
  }

  isRunning = true;
  try {
    const db = await dbPromise;
    const existing = await db.get<{ id: string; status: string }>(
      `SELECT id, status FROM closing_periods WHERE period_type = 'daily' AND period_date = ?`,
      yesterdayCairo,
    );

    if (existing) {
      lastCheckedYesterdayYmd = yesterdayCairo;
      return {
        closed: false,
        periodDate: yesterdayCairo,
        reason: existing.status === 'closed' ? 'already_closed' : 'reopened_by_admin',
      };
    }

    const newId = uid();
    const closedAt = new Date().toISOString();
    const closedBy = 'النظام التلقائي (12:00 ص)';
    const notes = 'إغلاق يومي تلقائي عند منتصف الليل (12:00 ص بتوقيت القاهرة)';

    try {
      await db.run(
        `INSERT INTO closing_periods (id, period_type, period_date, status, closed_by, closed_at, notes)
         VALUES (?, 'daily', ?, 'closed', ?, ?, ?)`,
        newId,
        yesterdayCairo,
        closedBy,
        closedAt,
        notes,
      );
    } catch (insertErr: any) {
      // Unique index UX_closing_periods_type_date guards concurrent inserts harmlessly
      const msg = String(insertErr?.message || '');
      if (/unique|duplicate|2601|2627/i.test(msg)) {
        lastCheckedYesterdayYmd = yesterdayCairo;
        return { closed: false, periodDate: yesterdayCairo, reason: 'already_closed' };
      }
      throw insertErr;
    }

    lastCheckedYesterdayYmd = yesterdayCairo;
    await audit('period.auto_close', 'closing_period', newId, closedBy, {
      periodType: 'daily',
      periodDate: yesterdayCairo,
    });
    broadcastDataChange('closing', 'update');
    console.log(`[AutoClosing] Automatically closed daily period ${yesterdayCairo} (12:00 AM Cairo).`);
    return { closed: true, periodDate: yesterdayCairo };
  } catch (err: any) {
    console.warn('[AutoClosing] Check failed:', err?.message || err);
    return { closed: false, periodDate: yesterdayCairo, reason: 'error' };
  } finally {
    isRunning = false;
  }
}

export function startAutoClosingScheduler(): void {
  stopAutoClosingScheduler();
  console.log('[AutoClosing] Midnight daily auto-closing scheduler active (12:00 AM Africa/Cairo).');

  // Catch up yesterday shortly after startup in case the server was off at midnight
  startupTimer = setTimeout(() => {
    startupTimer = null;
    void checkAndAutoClosePreviousDay(true);
  }, 8000);

  // Check every 60 seconds; in-memory comparison avoids DB queries except on midnight rollover
  autoCloseTimer = setInterval(() => {
    void checkAndAutoClosePreviousDay(false);
  }, 60 * 1000);
}

export function stopAutoClosingScheduler(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (autoCloseTimer) {
    clearInterval(autoCloseTimer);
    autoCloseTimer = null;
  }
}
