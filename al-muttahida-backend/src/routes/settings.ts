import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';
import { clearNonAdminUserPermissionOverrides, getRolePermissions, hasPermission, setRolePermissions, validPermissions } from '../permissions.js';
import { broadcastDataChange } from '../realtime.js';
import type { Permission, UserRole } from '../types.js';
import { invalidateTelegramConfigCache, parseTelegramConfig, testTelegramConnection } from '../telegramService.js';
import { comparePassword, sendRouteError } from '../utils.js';
import { DEFAULT_AI_PROMPTS, maskApiKey, parseAiConfig } from './ai.js';

const clearDataAttempts = new Map<string, { count: number; resetAt: number }>();
const CLEAR_DATA_MAX_ATTEMPTS = 5;
const CLEAR_DATA_WINDOW_MS = 15 * 60 * 1000;

function checkClearDataRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = clearDataAttempts.get(key);
  if (!entry || now > entry.resetAt) return true;
  return entry.count < CLEAR_DATA_MAX_ATTEMPTS;
}

function recordClearDataFailure(key: string): void {
  const now = Date.now();
  const entry = clearDataAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    clearDataAttempts.set(key, { count: 1, resetAt: now + CLEAR_DATA_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

const router = Router();
router.use(requireAuth);

const settingsSchema = z.object({
  companyName: z.string().min(1),
  companyAddress: z.string().min(1),
  companyPhone: z.string().min(1),
  companyEmail: z.string().email(),
  taxRate: z.number().nonnegative(),
  currency: z.string().min(1),
  invoicePrefix: z.string().min(1),
  invoiceFooter: z.string().optional().nullable(),
  whatsappRemindersEnabled: z.boolean().optional(),
  whatsappMode: z.enum(['web_session', 'meta_api']).optional(),
  whatsappPhoneNumberId: z.string().optional().nullable(),
  whatsappAccessToken: z.string().optional().nullable(),
  whatsappTemplateName: z.string().optional().nullable(),
  whatsappTemplateLanguage: z.string().optional().nullable(),
  whatsappMessageTemplate: z.string().optional().nullable(),
  whatsappReminderOffsets: z.array(z.number()).optional(),
  whatsappMinDelaySec: z.number().nonnegative().optional(),
  whatsappMaxDelaySec: z.number().nonnegative().optional(),
  whatsappDailyLimit: z.number().positive().optional(),
  whatsappBatchSize: z.number().positive().optional(),
  whatsappBatchPauseSec: z.number().nonnegative().optional(),
  whatsappSendStartHour: z.string().optional().nullable(),
  whatsappSendEndHour: z.string().optional().nullable(),
  whatsappAntiBanVariation: z.boolean().optional(),
  whatsappAutoSkipInvalid: z.boolean().optional(),
});

export interface PaymentChannelSettingItem {
  id: string;
  label: string;
  icon: 'cash' | 'wallet' | 'bank' | 'instapay' | 'card';
  color: 'emerald' | 'rose' | 'blue' | 'violet' | 'amber' | 'slate';
  isDefault?: boolean;
}

export const DEFAULT_PAYMENT_CHANNELS: PaymentChannelSettingItem[] = [
  { id: 'cash', label: 'الدرج (كاش)', icon: 'cash', color: 'emerald', isDefault: true },
];

const paymentChannelItemSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  icon: z.enum(['cash', 'wallet', 'bank', 'instapay', 'card']).default('wallet'),
  color: z.enum(['emerald', 'rose', 'blue', 'violet', 'amber', 'slate']).default('blue'),
  isDefault: z.boolean().optional(),
});

export function parsePaymentChannelsJson(raw?: string | null): PaymentChannelSettingItem[] {
  let list: PaymentChannelSettingItem[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        for (const item of parsed) {
          const checked = paymentChannelItemSchema.safeParse(item);
          if (!checked.success) continue;
          const cleanId = checked.data.id.trim();
          if (!cleanId || seen.has(cleanId)) continue;
          seen.add(cleanId);
          list.push({
            ...checked.data,
            id: cleanId,
            isDefault: cleanId === 'cash' ? true : undefined,
          });
        }
      }
    } catch {
      list = [];
    }
  }

  const cashIdx = list.findIndex((c) => c.id === 'cash');
  if (cashIdx === -1) {
    return [{ ...DEFAULT_PAYMENT_CHANNELS[0] }, ...list];
  }
  const cashItem: PaymentChannelSettingItem = { ...list[cashIdx], isDefault: true };
  return [cashItem, ...list.filter((_, idx) => idx !== cashIdx)];
}

async function ensureWhatsappConfigColumn(db: any) {
  await db.run(`
    IF COL_LENGTH('settings', 'whatsapp_config_json') IS NULL
    BEGIN
      ALTER TABLE settings ADD whatsapp_config_json NVARCHAR(MAX) NULL;
    END
    IF COL_LENGTH('settings', 'role_permissions_json') IS NULL
    BEGIN
      ALTER TABLE settings ADD role_permissions_json NVARCHAR(MAX) NULL;
    END
    IF COL_LENGTH('settings', 'payment_channels_json') IS NULL
    BEGIN
      ALTER TABLE settings ADD payment_channels_json NVARCHAR(MAX) NULL;
    END
    IF COL_LENGTH('settings', 'telegram_config_json') IS NULL
    BEGIN
      ALTER TABLE settings ADD telegram_config_json NVARCHAR(MAX) NULL;
    END
    IF COL_LENGTH('settings', 'ai_config_json') IS NULL
    BEGIN
      ALTER TABLE settings ADD ai_config_json NVARCHAR(MAX) NULL;
    END
  `);
}

function parseRolePermissionsJson(raw?: string | null): Partial<Record<UserRole, Permission[]>> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseWhatsappConfig(raw?: string | null) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const openingBalancesSchema = z.object({
  startingCashBalance: z.number().nonnegative(),
  startingReceivables: z.number().nonnegative(),
  startingPayables: z.number().nonnegative(),
  startingInventoryValue: z.number().nonnegative(),
  baselineCapital: z.number().nonnegative().optional(),
});

// GET /settings
router.get('/', async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    let settings = await db.get<any>('SELECT TOP 1 * FROM settings');
    
    // Seed default settings if not exists
    if (!settings) {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, invoice_footer)
         VALUES (?, ?, ?, ?, 0, ?, ?, ? )`,
        'شركة المتحدة',
        'الشارع المقابل للبوابة الخلفية للمستشفى العام',
        '01001207474',
        'info@almuttahida.com',
        'جنيه',
        'INV',
        'شكراً للتعامل معنا - شركة المتحدة'
      );
      settings = await db.get<any>('SELECT TOP 1 * FROM settings');
    }

    const waConfig = parseWhatsappConfig(settings.whatsapp_config_json);
    const savedRolePerms = parseRolePermissionsJson(settings.role_permissions_json);
    const effectiveRolePermissions = savedRolePerms ? setRolePermissions(savedRolePerms) : getRolePermissions();
    const canManageSettings = Boolean(
      req.user && hasPermission(req.user.role, 'settings:manage', req.user.permissions)
    );
    const aiCfg = parseAiConfig(settings.ai_config_json);

    return res.json({
      companyName: settings.company_name,
      companyAddress: settings.company_address,
      companyPhone: settings.company_phone,
      companyEmail: settings.company_email,
      taxRate: Number(settings.tax_rate),
      currency: settings.currency,
      invoicePrefix: settings.invoice_prefix,
      baselineCapital: Number(settings.baseline_capital ?? 0),
      invoiceFooter: settings.invoice_footer,
      whatsappRemindersEnabled: Boolean(waConfig.whatsappRemindersEnabled),
      whatsappMode: waConfig.whatsappMode === 'meta_api' ? 'meta_api' : 'web_session',
      whatsappPhoneNumberId: canManageSettings ? (waConfig.whatsappPhoneNumberId || '') : '',
      whatsappAccessToken: canManageSettings ? (waConfig.whatsappAccessToken || '') : '',
      whatsappTemplateName: waConfig.whatsappTemplateName || 'installment_reminder',
      whatsappTemplateLanguage: waConfig.whatsappTemplateLanguage || 'ar',
      whatsappMessageTemplate: waConfig.whatsappMessageTemplate || '',
      whatsappReminderOffsets: Array.isArray(waConfig.whatsappReminderOffsets) ? waConfig.whatsappReminderOffsets : [-2, -1, 0],
      whatsappMinDelaySec: Number.isFinite(waConfig.whatsappMinDelaySec) ? waConfig.whatsappMinDelaySec : 15,
      whatsappMaxDelaySec: Number.isFinite(waConfig.whatsappMaxDelaySec) ? waConfig.whatsappMaxDelaySec : 45,
      whatsappDailyLimit: Number.isFinite(waConfig.whatsappDailyLimit) ? waConfig.whatsappDailyLimit : 80,
      whatsappBatchSize: Number.isFinite(waConfig.whatsappBatchSize) ? waConfig.whatsappBatchSize : 15,
      whatsappBatchPauseSec: Number.isFinite(waConfig.whatsappBatchPauseSec) ? waConfig.whatsappBatchPauseSec : 180,
      whatsappSendStartHour: waConfig.whatsappSendStartHour || '10:00',
      whatsappSendEndHour: waConfig.whatsappSendEndHour || '21:00',
      whatsappAntiBanVariation: waConfig.whatsappAntiBanVariation !== false,
      whatsappAutoSkipInvalid: waConfig.whatsappAutoSkipInvalid !== false,
      rolePermissions: effectiveRolePermissions,
      paymentChannels: parsePaymentChannelsJson(settings.payment_channels_json),
      aiEnabled: aiCfg.enabled,
      aiAssistantName: aiCfg.assistantName,
      aiModel: aiCfg.model,
      aiHasKey: Boolean(aiCfg.apiKey),
      aiCustomPrompts: aiCfg.customPrompts,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PUT /settings
router.put('/', requirePermission('settings:manage'), async (req: AuthedRequest, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid settings payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const whatsappConfigJson = JSON.stringify({
    whatsappRemindersEnabled: Boolean(data.whatsappRemindersEnabled),
    whatsappMode: data.whatsappMode === 'meta_api' ? 'meta_api' : 'web_session',
    whatsappPhoneNumberId: data.whatsappPhoneNumberId || '',
    whatsappAccessToken: data.whatsappAccessToken || '',
    whatsappTemplateName: data.whatsappTemplateName || 'installment_reminder',
    whatsappTemplateLanguage: data.whatsappTemplateLanguage || 'ar',
    whatsappMessageTemplate: data.whatsappMessageTemplate || '',
    whatsappReminderOffsets: Array.isArray(data.whatsappReminderOffsets) ? data.whatsappReminderOffsets : [-2, -1, 0],
    whatsappMinDelaySec: Number.isFinite(data.whatsappMinDelaySec) ? data.whatsappMinDelaySec : 15,
    whatsappMaxDelaySec: Number.isFinite(data.whatsappMaxDelaySec) ? data.whatsappMaxDelaySec : 45,
    whatsappDailyLimit: Number.isFinite(data.whatsappDailyLimit) ? data.whatsappDailyLimit : 80,
    whatsappBatchSize: Number.isFinite(data.whatsappBatchSize) ? data.whatsappBatchSize : 15,
    whatsappBatchPauseSec: Number.isFinite(data.whatsappBatchPauseSec) ? data.whatsappBatchPauseSec : 180,
    whatsappSendStartHour: data.whatsappSendStartHour || '10:00',
    whatsappSendEndHour: data.whatsappSendEndHour || '21:00',
    whatsappAntiBanVariation: data.whatsappAntiBanVariation !== false,
    whatsappAutoSkipInvalid: data.whatsappAutoSkipInvalid !== false,
  });

  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    const existing = await db.get('SELECT TOP 1 company_name FROM settings');
    if (!existing) {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, invoice_footer, whatsapp_config_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        data.companyName,
        data.companyAddress,
        data.companyPhone,
        data.companyEmail,
        data.taxRate,
        data.currency,
        data.invoicePrefix,
        data.invoiceFooter || null,
        whatsappConfigJson
      );
    } else {
      await db.run(
        `UPDATE settings
         SET company_name = ?, company_address = ?, company_phone = ?, company_email = ?,
             tax_rate = ?, currency = ?, invoice_prefix = ?, invoice_footer = ?, whatsapp_config_json = ?`,
        data.companyName,
        data.companyAddress,
        data.companyPhone,
        data.companyEmail,
        data.taxRate,
        data.currency,
        data.invoicePrefix,
        data.invoiceFooter || null,
        whatsappConfigJson
      );
    }

    await audit('settings.update', 'settings', 'global', req.user?.name || 'system', data);
    return res.json({ message: 'Settings updated successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// GET /settings/telegram
router.get('/telegram', requirePermission('settings:manage'), async (_req, res) => {
  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    const row = await db.get<{ telegram_config_json?: string | null }>('SELECT TOP 1 telegram_config_json FROM settings');
    return res.json(parseTelegramConfig(row?.telegram_config_json));
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PUT /settings/telegram
router.put('/telegram', requirePermission('settings:manage'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    enabled: z.boolean(),
    botToken: z.string().max(256).default(''),
    chatIds: z.string().max(1000).default(''),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات إعدادات تليجرام غير صالحة' });
  }

  const payload = {
    enabled: Boolean(parsed.data.enabled),
    botToken: parsed.data.botToken.trim(),
    chatIds: parsed.data.chatIds.trim(),
  };

  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    await db.run('UPDATE settings SET telegram_config_json = ?', JSON.stringify(payload));
    invalidateTelegramConfigCache();
    await audit('settings.telegram.update', 'settings', 'telegram', req.user?.name || 'system', {
      enabled: payload.enabled,
      hasToken: Boolean(payload.botToken),
      chatIdsCount: payload.chatIds ? payload.chatIds.split(/[\s,;،]+/).filter(Boolean).length : 0,
    });
    return res.json({ message: 'تم حفظ إعدادات تليجرام بنجاح', config: payload });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /settings/telegram/test
router.post('/telegram/test', requirePermission('settings:manage'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    botToken: z.string().default(''),
    chatIds: z.string().default(''),
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات الاختبار غير صالحة' });
  }
  const result = await testTelegramConnection(parsed.data.botToken, parsed.data.chatIds);
  if (!result.ok) {
    return res.status(400).json({ ok: false, message: result.error || 'فشل إرسال الرسالة التجريبية' });
  }
  return res.json({
    ok: true,
    sentCount: result.sentCount,
    message: `تم إرسال الرسالة التجريبية بنجاح إلى (${result.sentCount}) محادثة على تليجرام!`,
  });
});

// GET /settings/opening-balances
router.get('/opening-balances', requireAnyPermission('settings:manage', 'reports:read'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const settings = await db.get<any>('SELECT TOP 1 baseline_capital, starting_cash_balance, starting_receivables, starting_payables, starting_inventory_value FROM settings');
    return res.json({
      startingCashBalance: Number(settings?.starting_cash_balance || 0),
      startingReceivables: Number(settings?.starting_receivables || 0),
      startingPayables: Number(settings?.starting_payables || 0),
      startingInventoryValue: Number(settings?.starting_inventory_value || 0),
      baselineCapital: Number(settings?.baseline_capital ?? 0),
      updatedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PUT /settings/opening-balances
router.put('/opening-balances', requirePermission('settings:manage'), async (req: AuthedRequest, res) => {
  const parsed = openingBalancesSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid opening balances payload', errors: parsed.error.format() });
  }

  const { startingCashBalance, startingReceivables, startingPayables, startingInventoryValue, baselineCapital } = parsed.data;

  try {
    const db = await dbPromise;
    const existing = await db.get<any>('SELECT TOP 1 company_name, baseline_capital FROM settings');
    const nextBaselineCapital = baselineCapital !== undefined ? baselineCapital : Number(existing?.baseline_capital ?? 0);
    if (!existing) {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, baseline_capital, starting_cash_balance, starting_receivables, starting_payables, starting_inventory_value)
         VALUES (N'شركة المتحدة', N'', '01001207474', 'info@almuttahida.com', 0, N'جنيه', 'INV', ?, ?, ?, ?, ?)`,
        nextBaselineCapital,
        startingCashBalance,
        startingReceivables,
        startingPayables,
        startingInventoryValue
      );
    } else {
      await db.run(
        `UPDATE settings
         SET baseline_capital = ?, starting_cash_balance = ?, starting_receivables = ?, starting_payables = ?, starting_inventory_value = ?`,
        nextBaselineCapital,
        startingCashBalance,
        startingReceivables,
        startingPayables,
        startingInventoryValue
      );
    }

    await audit('opening_balances.update', 'settings', 'global', req.user?.name || 'system', parsed.data);
    try {
      await db.run('EXEC sp_refresh_dashboard_metrics');
    } catch {
      // Ignore cache refresh errors
    }
    broadcastDataChange('settings', 'update');
    broadcastDataChange('payments', 'update');
    return res.json({ message: 'Opening balances updated successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /settings/clear-data — Requires server-side admin password verification and clears all operational tables
router.post('/clear-data', requirePermission('settings:manage'), requireAdmin, async (req: AuthedRequest, res) => {
  const adminPassword = typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '';
  if (!adminPassword.trim()) {
    return res.status(400).json({ message: 'يرجى إدخال كلمة مرور مدير النظام لتأكيد مسح جميع البيانات.' });
  }

  const rateKey = `${req.user?.userId || req.ip}:clear-data`;
  if (!checkClearDataRateLimit(rateKey)) {
    return res.status(429).json({
      message: 'تم تجاوز عدد محاولات التحقق المسموح بها، يرجى الانتظار 15 دقيقة ثم المحاولة.',
    });
  }

  try {
    const db = await dbPromise;
    const adminRow = await db.get<{ id: string; password_hash: string; is_active: number | boolean }>(
      "SELECT id, password_hash, is_active FROM users WHERE id = ? AND role = 'admin'",
      req.user!.userId,
    );
    if (!adminRow || !(adminRow.is_active === 1 || adminRow.is_active === true)) {
      return res.status(403).json({ message: 'حساب المدير غير صالح أو غير نشط.' });
    }
    const validPass = await comparePassword(adminPassword, adminRow.password_hash);
    if (!validPass) {
      recordClearDataFailure(rateKey);
      return res.status(401).json({ message: 'كلمة مرور مدير النظام غير صحيحة.' });
    }
    clearDataAttempts.delete(rateKey);

    // Delete child tables before parent tables atomically inside a transaction
    await db.withTransaction(async (txDb) => {
      await txDb.run('DELETE FROM sale_items');
      await txDb.run('DELETE FROM sale_guarantors');
      await txDb.run('DELETE FROM installment_schedules');
      await txDb.run('DELETE FROM reschedule_requests');
      await txDb.run('DELETE FROM payments');
      await txDb.run('DELETE FROM payments_archive');
      await txDb.run('DELETE FROM collection_tasks');
      await txDb.run('DELETE FROM collection_tasks_archive');
      await txDb.run('DELETE FROM sales');

      await txDb.run('DELETE FROM purchase_items');
      await txDb.run('DELETE FROM purchases');

      await txDb.run('DELETE FROM shareholder_transactions');
      await txDb.run('DELETE FROM shareholders');
      await txDb.run('DELETE FROM expenses');
      await txDb.run('DELETE FROM notifications');
      await txDb.run('DELETE FROM sales_reps');
      await txDb.run('DELETE FROM audit_log');
      await txDb.run('DELETE FROM closing_periods');
      await txDb.run('DELETE FROM dashboard_metrics_cache');
      await txDb.run("IF OBJECT_ID('legal_cases', 'U') IS NOT NULL DELETE FROM legal_cases");
      await txDb.run("IF OBJECT_ID('deleted_sales_archive', 'U') IS NOT NULL DELETE FROM deleted_sales_archive");
      await txDb.run("IF OBJECT_ID('document_templates', 'U') IS NOT NULL DELETE FROM document_templates");
      await txDb.run("IF OBJECT_ID('realtime_events', 'U') IS NOT NULL DELETE FROM realtime_events");
      await txDb.run("IF OBJECT_ID('idempotency_keys', 'U') IS NOT NULL DELETE FROM idempotency_keys");
      await txDb.run('DELETE FROM customers');
      await txDb.run('DELETE FROM suppliers');
      await txDb.run('DELETE FROM products');
      await txDb.run(`
        UPDATE settings
        SET baseline_capital = 0,
            starting_cash_balance = 0,
            starting_receivables = 0,
            starting_payables = 0,
            starting_inventory_value = 0
      `);
    });

    try {
      await db.run('EXEC sp_refresh_dashboard_metrics');
    } catch {
      // Non-fatal if cache proc not present
    }

    await audit('database.clear', 'database', 'global', req.user?.name || 'system', {});
    broadcastDataChange('settings', 'clear_data');
    return res.json({ message: 'تم حذف جميع البيانات بنجاح' });
  } catch (error: any) {
    return sendRouteError(res, error, 'تعذر مسح البيانات، يرجى المحاولة مرة أخرى.');
  }
});

const rolePermissionsUpdateSchema = z.object({
  rolePermissions: z.record(
    z.enum(['admin', 'manager', 'accountant', 'user', 'collector', 'reviewer', 'finance_manager']),
    z.array(z.string())
  ),
  applyToExistingUsers: z.boolean().optional().default(true),
});

// PUT /settings/role-permissions (Admin only)
router.put('/role-permissions', requireAdmin, async (req: AuthedRequest, res) => {
  const parsed = rolePermissionsUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid role permissions payload', errors: parsed.error.format() });
  }

  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);

    const sanitized: Partial<Record<UserRole, Permission[]>> = {};
    for (const [role, perms] of Object.entries(parsed.data.rolePermissions)) {
      if (role === 'admin') continue;
      sanitized[role as UserRole] = Array.from(
        new Set(perms.filter((p): p is Permission => validPermissions.includes(p as Permission)))
      );
    }

    const updatedMatrix = setRolePermissions(sanitized);
    const jsonPayload = JSON.stringify(updatedMatrix);

    const existing = await db.get('SELECT TOP 1 company_name FROM settings');
    if (existing) {
      await db.run('UPDATE settings SET role_permissions_json = ?', jsonPayload);
    } else {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, invoice_footer, role_permissions_json)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        'شركة المتحدة',
        'الشارع المقابل للبوابة الخلفية للمستشفى العام',
        '01001207474',
        'info@almuttahida.com',
        'جنيه',
        'INV',
        'شكراً للتعامل معنا - شركة المتحدة',
        jsonPayload
      );
    }

    if (parsed.data.applyToExistingUsers !== false) {
      await db.run("UPDATE users SET permissions = NULL WHERE role <> 'admin'");
      clearNonAdminUserPermissionOverrides();
    }

    await audit('settings.role_permissions.update', 'settings', 'role_permissions', req.user?.name || 'admin', updatedMatrix);
    broadcastDataChange('settings', 'update');
    broadcastDataChange('users', 'update');
    return res.json({ message: 'تم تحديث صلاحيات الأدوار بنجاح', rolePermissions: updatedMatrix });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

const paymentChannelsUpdateSchema = z.object({
  paymentChannels: z.array(paymentChannelItemSchema).min(1).max(20),
});

// PUT /settings/payment-channels
router.put('/payment-channels', requirePermission('settings:manage'), async (req: AuthedRequest, res) => {
  const parsed = paymentChannelsUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات قنوات الدفع غير صالحة', errors: parsed.error.format() });
  }

  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);

    const sanitized = parsePaymentChannelsJson(JSON.stringify(parsed.data.paymentChannels));
    const jsonPayload = JSON.stringify(sanitized);

    const existing = await db.get('SELECT TOP 1 company_name FROM settings');
    if (existing) {
      await db.run('UPDATE settings SET payment_channels_json = ?', jsonPayload);
    } else {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, invoice_footer, payment_channels_json)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        'شركة المتحدة',
        'الشارع المقابل للبوابة الخلفية للمستشفى العام',
        '01001207474',
        'info@almuttahida.com',
        'جنيه',
        'INV',
        'شكراً للتعامل معنا - شركة المتحدة',
        jsonPayload,
      );
    }

    await audit('settings.payment_channels.update', 'settings', 'payment_channels', req.user?.name || 'system', sanitized);
    broadcastDataChange('settings', 'update');
    return res.json({ message: 'تم حفظ قنوات الدفع بنجاح', paymentChannels: sanitized });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

const aiSettingsUpdateSchema = z.object({
  enabled: z.boolean(),
  provider: z.enum(['groq', 'gemini']).default('groq'),
  assistantName: z.string().trim().min(1).max(40).default('رشيد'),
  model: z.string().trim().min(1).max(80).default('llama-3.3-70b-versatile'),
  apiKey: z.string().trim().max(256).optional(),
  clearApiKey: z.boolean().optional(),
  customPrompts: z.array(z.string().trim().min(1).max(160)).max(12).optional(),
});

// GET /settings/ai (Admin only — returns masked key preview, never raw key)
router.get('/ai', requireAdmin, async (_req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    const row = await db.get<any>('SELECT TOP 1 ai_config_json FROM settings');
    const cfg = parseAiConfig(row?.ai_config_json);
    return res.json({
      enabled: cfg.enabled,
      provider: cfg.provider,
      assistantName: cfg.assistantName,
      model: cfg.model,
      hasApiKey: Boolean(cfg.apiKey),
      apiKeyPreview: maskApiKey(cfg.apiKey),
      customPrompts: cfg.customPrompts,
      defaultPrompts: DEFAULT_AI_PROMPTS,
      securityMode: 'strict_read_only',
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PUT /settings/ai (Admin only)
router.put('/ai', requireAdmin, async (req: AuthedRequest, res) => {
  const parsed = aiSettingsUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات إعدادات الذكاء الاصطناعي غير صالحة', errors: parsed.error.format() });
  }

  try {
    const db = await dbPromise;
    await ensureWhatsappConfigColumn(db);
    const row = await db.get<any>('SELECT TOP 1 company_name, ai_config_json FROM settings');
    const current = parseAiConfig(row?.ai_config_json);

    let nextApiKey = current.apiKey;
    if (parsed.data.clearApiKey) {
      nextApiKey = '';
    } else if (typeof parsed.data.apiKey === 'string' && parsed.data.apiKey.trim()) {
      nextApiKey = parsed.data.apiKey.trim();
    }

    const nextProvider = nextApiKey.startsWith('gsk_')
      ? 'groq'
      : nextApiKey.startsWith('AIza')
        ? 'gemini'
        : parsed.data.provider || current.provider;

    const nextConfig = {
      enabled: Boolean(parsed.data.enabled),
      provider: nextProvider,
      assistantName: parsed.data.assistantName || 'رشيد',
      model: parsed.data.model || (nextProvider === 'groq' ? 'llama-3.3-70b-versatile' : 'gemini-2.5-flash'),
      apiKey: nextApiKey,
      customPrompts:
        parsed.data.customPrompts && parsed.data.customPrompts.length > 0
          ? parsed.data.customPrompts
          : current.customPrompts,
    };

    const jsonPayload = JSON.stringify(nextConfig);
    if (row) {
      await db.run('UPDATE settings SET ai_config_json = ?', jsonPayload);
    } else {
      await db.run(
        `INSERT INTO settings (company_name, company_address, company_phone, company_email, tax_rate, currency, invoice_prefix, invoice_footer, ai_config_json)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        'شركة المتحدة',
        'الشارع المقابل للبوابة الخلفية للمستشفى العام',
        '01001207474',
        'info@almuttahida.com',
        'جنيه',
        'INV',
        'شكراً للتعامل معنا - شركة المتحدة',
        jsonPayload,
      );
    }

    await audit('settings.ai.update', 'settings', 'ai', req.user?.name || 'admin', {
      enabled: nextConfig.enabled,
      provider: nextConfig.provider,
      assistantName: nextConfig.assistantName,
      model: nextConfig.model,
      hasApiKey: Boolean(nextConfig.apiKey),
      securityMode: 'strict_read_only',
    });
    broadcastDataChange('settings', 'update');
    return res.json({
      message: 'تم حفظ إعدادات المساعد الذكي بنجاح',
      enabled: nextConfig.enabled,
      provider: nextConfig.provider,
      assistantName: nextConfig.assistantName,
      model: nextConfig.model,
      hasApiKey: Boolean(nextConfig.apiKey),
      apiKeyPreview: maskApiKey(nextConfig.apiKey),
      customPrompts: nextConfig.customPrompts,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;