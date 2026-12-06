import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';
import { uid } from '../utils.js';
import { broadcastDataChange } from '../realtime.js';
import { createSystemNotification } from '../financialNotifications.js';

const router = Router();
router.use(requireAuth);

const legalCaseSchema = z.object({
  customerId: z.string().optional().nullable(),
  customerName: z.string().optional().nullable(),
  partyType: z.enum(['customer', 'guarantor']).default('customer'),
  defendantName: z.string().trim().min(1, 'اسم المدعى عليه مطلوب'),
  defendantPhone: z.string().optional().nullable(),
  caseNumber: z.string().trim().min(1, 'رقم القضية مطلوب'),
  caseYear: z.string().trim().min(1, 'سنة القضية مطلوبة'),
  caseCourt: z.string().trim().min(1, 'المحكمة / القسم مطلوب'),
  status: z.enum(['open', 'verdict', 'settled', 'closed']).default('open'),
  filingDate: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

async function syncCustomerSuedFromCases(db: any, customerId?: string | null) {
  if (!customerId) return;
  const now = new Date().toISOString();
  const activeCases = await db.all(
    `SELECT TOP 5 party_type, case_number, case_year, case_court, notes, filing_date
     FROM legal_cases
     WHERE customer_id = ? AND status IN ('open', 'verdict')
     ORDER BY CASE WHEN party_type = 'customer' THEN 0 ELSE 1 END ASC, created_at DESC`,
    customerId,
  );
  if (activeCases.length > 0) {
    const primary = activeCases[0];
    await db.run(
      `UPDATE customers
       SET is_sued = 1,
           sued_date = COALESCE(NULLIF(sued_date, ''), ?),
           case_number = ?,
           case_year = ?,
           case_court = ?,
           case_notes = ?,
           updated_at = ?
       WHERE id = ?`,
      primary.filing_date || now,
      primary.case_number,
      primary.case_year,
      primary.case_court,
      primary.notes || null,
      now,
      customerId,
    );
  }
}

// GET /legal-cases
router.get('/', requireAnyPermission('sales:read', 'payments:read'), async (req, res) => {
  try {
    const db = await dbPromise;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const partyType = typeof req.query.partyType === 'string' ? req.query.partyType.trim() : '';

    const where: string[] = [];
    const params: any[] = [];

    if (search) {
      where.push('(lc.defendant_name LIKE ? OR lc.customer_name LIKE ? OR lc.case_number LIKE ? OR lc.case_court LIKE ? OR lc.defendant_phone LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }
    if (status && status !== 'all') {
      where.push('lc.status = ?');
      params.push(status);
    }
    if (partyType && partyType !== 'all') {
      where.push('lc.party_type = ?');
      params.push(partyType);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await db.all<any>(
      `SELECT lc.*,
              c.customer_number,
              c.phone AS linked_customer_phone,
              COALESCE(c.balance, 0) AS linked_customer_balance
       FROM legal_cases lc
       LEFT JOIN customers c ON c.id = lc.customer_id
       ${whereSql}
       ORDER BY TRY_CONVERT(INT, lc.case_year) DESC, TRY_CONVERT(INT, lc.case_number) ASC, lc.created_at DESC`,
      ...params,
    );

    const mapped = rows.map((r: any) => ({
      id: r.id,
      customerId: r.customer_id || null,
      customerNumber: r.customer_number || null,
      customerName: r.customer_name || null,
      partyType: (r.party_type === 'guarantor' ? 'guarantor' : 'customer') as 'customer' | 'guarantor',
      defendantName: r.defendant_name,
      defendantPhone: r.defendant_phone || r.linked_customer_phone || '',
      caseNumber: r.case_number,
      caseYear: r.case_year,
      caseCourt: r.case_court,
      status: r.status || 'open',
      filingDate: r.filing_date || r.created_at,
      notes: r.notes || '',
      customerBalance: Number(r.linked_customer_balance || 0),
      createdBy: r.created_by || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    return res.json(mapped);
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// POST /legal-cases
router.post('/', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  const parsed = legalCaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات القضية غير مكتملة', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const now = new Date().toISOString();
  const id = uid();

  try {
    const db = await dbPromise;
    let resolvedCustomerName = data.customerName?.trim() || null;
    if (data.customerId && !resolvedCustomerName) {
      const cRow = await db.get<any>('SELECT name FROM customers WHERE id = ?', data.customerId);
      if (cRow) resolvedCustomerName = cRow.name;
    }

    await db.run(
      `INSERT INTO legal_cases (
        id, customer_id, customer_name, party_type, defendant_name, defendant_phone,
        case_number, case_year, case_court, status, filing_date, notes,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      data.customerId || null,
      resolvedCustomerName,
      data.partyType,
      data.defendantName,
      data.defendantPhone?.trim() || null,
      data.caseNumber,
      data.caseYear,
      data.caseCourt,
      data.status,
      data.filingDate || now,
      data.notes?.trim() || null,
      req.user?.name || 'system',
      now,
      now,
    );

    if (data.customerId) {
      await syncCustomerSuedFromCases(db, data.customerId);
    }

    await audit('legal_case.create', 'legal_case', id, req.user?.name || 'system', {
      defendantName: data.defendantName,
      partyType: data.partyType,
      caseNumber: data.caseNumber,
      caseYear: data.caseYear,
      caseCourt: data.caseCourt,
    });
    await createSystemNotification(
      'warning',
      'تسجيل قضية جديدة',
      `${data.partyType === 'guarantor' ? 'ضامن' : 'عميل'}: ${data.defendantName} — قضية رقم ${data.caseNumber} لسنة ${data.caseYear} (${data.caseCourt})`,
    );
    broadcastDataChange('legal_cases', 'create', id);
    broadcastDataChange('customers', 'update', data.customerId || id);
    return res.status(201).json({ id });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// PUT /legal-cases/:id
router.put('/:id', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  const parsed = legalCaseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'بيانات القضية غير مكتملة', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    const existing = await db.get<any>('SELECT id, customer_id FROM legal_cases WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'القضية غير موجودة' });
    }

    let resolvedCustomerName = data.customerName?.trim() || null;
    if (data.customerId && !resolvedCustomerName) {
      const cRow = await db.get<any>('SELECT name FROM customers WHERE id = ?', data.customerId);
      if (cRow) resolvedCustomerName = cRow.name;
    }

    await db.run(
      `UPDATE legal_cases
       SET customer_id = ?, customer_name = ?, party_type = ?, defendant_name = ?, defendant_phone = ?,
           case_number = ?, case_year = ?, case_court = ?, status = ?, filing_date = COALESCE(?, filing_date),
           notes = ?, updated_at = ?
       WHERE id = ?`,
      data.customerId || null,
      resolvedCustomerName,
      data.partyType,
      data.defendantName,
      data.defendantPhone?.trim() || null,
      data.caseNumber,
      data.caseYear,
      data.caseCourt,
      data.status,
      data.filingDate || null,
      data.notes?.trim() || null,
      now,
      req.params.id,
    );

    if (data.customerId) {
      await syncCustomerSuedFromCases(db, data.customerId);
    }

    await audit('legal_case.update', 'legal_case', req.params.id, req.user?.name || 'system', {
      defendantName: data.defendantName,
      caseNumber: data.caseNumber,
      caseYear: data.caseYear,
      status: data.status,
    });
    await createSystemNotification(
      'info',
      'تحديث بيانات قضية',
      `${data.defendantName} — قضية رقم ${data.caseNumber} لسنة ${data.caseYear} (${data.caseCourt})`,
    );
    broadcastDataChange('legal_cases', 'update', req.params.id);
    broadcastDataChange('customers', 'update', data.customerId || req.params.id);
    return res.json({ message: 'تم تحديث بيانات القضية بنجاح', id: req.params.id });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

// DELETE /legal-cases/:id
router.delete('/:id', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const existing = await db.get<any>('SELECT id, customer_id, defendant_name, case_number, case_year FROM legal_cases WHERE id = ?', req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'القضية غير موجودة' });
    }

    await db.run('DELETE FROM legal_cases WHERE id = ?', req.params.id);
    await audit('legal_case.delete', 'legal_case', req.params.id, req.user?.name || 'system', {
      defendantName: existing.defendant_name,
      caseNumber: existing.case_number,
      caseYear: existing.case_year,
    });
    await createSystemNotification(
      'warning',
      'حذف قضية من السجل',
      `تم حذف القضية رقم ${existing.case_number} لسنة ${existing.case_year} (${existing.defendant_name})`,
    );
    broadcastDataChange('legal_cases', 'delete', req.params.id);
    broadcastDataChange('customers', 'update', existing.customer_id || req.params.id);
    return res.json({ message: 'تم حذف القضية بنجاح' });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || 'Database error' });
  }
});

export default router;
