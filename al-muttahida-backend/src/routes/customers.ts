import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { MAX_PAGE_LIMIT } from '../dbQuery.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';
import { uid, formatDate, parseDateInput, sendRouteError, toIsoDateOnly } from '../utils.js';
import { broadcastDataChange } from '../realtime.js';

const router = Router();
router.use(requireAuth);

const guarantorSchema = z.object({
  name: z.string().default(''),
  address: z.string().default(''),
  nationalId: z.string().default(''),
  phone: z.string().default(''),
  relationship: z.string().default(''),
}).nullable();

const customerSchema = z.object({
  customerNumber: z.string().trim().min(1),
  name: z.string().trim().min(1, 'اسم العميل مطلوب'),
  phone: z.string().trim().min(1, 'رقم الهاتف مطلوب'),
  email: z.string().email().optional().nullable().or(z.literal('')),
  address: z.string().trim().min(1, 'العنوان مطلوب'),
  gender: z.enum(['male', 'female']),
  city: z.string().trim().min(1),
  governorate: z.string().trim().min(1),
  region: z.string().trim().min(1),
  dateOfBirth: z.string().trim().min(1, 'تاريخ الميلاد مطلوب'),
  nationalId: z.string().trim().min(1, 'الرقم القومي مطلوب'),
  age: z.number().int(),
  pensionDate: z.string().default(''),
  balance: z.number().default(0),
  balanceType: z.literal('debtor').default('debtor'),
  notes: z.string().optional().nullable(),
  image: z.string().optional().nullable(),
  idCardFront: z.string().optional().nullable(),
  idCardBack: z.string().optional().nullable(),
  guarantors: z.array(guarantorSchema).length(3).optional().nullable(),
  isSued: z.boolean().optional().default(false),
  suedDate: z.string().optional().nullable(),
  caseNumber: z.string().optional().nullable(),
  caseYear: z.string().optional().nullable(),
  caseCourt: z.string().optional().nullable(),
  caseNotes: z.string().optional().nullable(),
});

function validateCustomerFields(data: {
  phone?: string;
  nationalId?: string;
  dateOfBirth?: string;
  age?: number;
}): { error?: string; normalizedDob?: string; computedAge?: number } {
  const phoneDigits = String(data.phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    return { error: 'رقم الهاتف غير صالح؛ يجب أن يحتوي على 10 أرقام على الأقل (حتى 15 رقماً).' };
  }

  const nidDigits = String(data.nationalId || '').replace(/\D/g, '');
  if (!/^\d{14}$/.test(nidDigits)) {
    return { error: 'الرقم القومي غير صالح؛ يجب أن يتكون من 14 رقماً صحيحاً.' };
  }

  let parsedDobIso = '';
  try {
    parsedDobIso = parseDateInput(String(data.dateOfBirth || ''));
  } catch {
    return { error: 'تاريخ الميلاد غير صالح؛ يرجى إدخال تاريخ صحيح.' };
  }

  const dobDate = new Date(parsedDobIso);
  const todayUtc = new Date();
  const todayYmd = todayUtc.toISOString().slice(0, 10);
  const dobYmd = parsedDobIso.slice(0, 10);
  if (dobYmd > todayYmd) {
    return { error: 'تاريخ الميلاد لا يمكن أن يكون في المستقبل.' };
  }

  let computedAge = todayUtc.getUTCFullYear() - dobDate.getUTCFullYear();
  const mDiff = todayUtc.getUTCMonth() - dobDate.getUTCMonth();
  if (mDiff < 0 || (mDiff === 0 && todayUtc.getUTCDate() < dobDate.getUTCDate())) {
    computedAge -= 1;
  }
  if (computedAge < 0 || computedAge > 120 || (typeof data.age === 'number' && data.age < 0)) {
    return { error: 'العمر المحسوب غير صالح (لا يمكن أن يكون سالباً أو أكبر من 120 سنة).' };
  }

  return { normalizedDob: dobYmd, computedAge };
}

async function syncLegalCaseForCustomer(
  db: Awaited<typeof dbPromise>,
  customerId: string,
  customerName: string,
  customerPhone: string | null,
  caseNumber: string | null,
  caseYear: string | null,
  caseCourt: string | null,
  caseNotes: string | null,
  filingDate: string,
  createdBy: string,
  now: string,
) {
  if (!caseNumber || !caseCourt) return;
  const resolvedYear = caseYear || String(new Date().getFullYear());
  const existingCase = await db.get<any>(
    `SELECT id FROM legal_cases WHERE customer_id = ? AND party_type = 'customer' AND case_number = ? AND case_year = ?`,
    customerId,
    caseNumber,
    resolvedYear,
  );
  if (existingCase) {
    await db.run(
      `UPDATE legal_cases SET case_court = ?, notes = ?, status = 'open', updated_at = ? WHERE id = ?`,
      caseCourt,
      caseNotes,
      now,
      existingCase.id,
    );
  } else {
    await db.run(
      `INSERT INTO legal_cases (
        id, customer_id, customer_name, party_type, defendant_name, defendant_phone,
        case_number, case_year, case_court, status, filing_date, notes,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'customer', ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
      uid(),
      customerId,
      customerName || null,
      customerName || '',
      customerPhone || null,
      caseNumber,
      resolvedYear,
      caseCourt,
      filingDate || now,
      caseNotes,
      createdBy || 'system',
      now,
      now,
    );
  }
}

// GET /customers (lightweight list: omits heavy base64 images; supports optional server-side pagination)
router.get('/', requireAnyPermission('sales:read', 'payments:read'), async (req, res) => {
  try {
    const db = await dbPromise;
    const rawPage = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';

    const where: string[] = [];
    const params: any[] = [];

    if (search) {
      where.push('(name LIKE ? OR customer_number LIKE ? OR phone LIKE ? OR national_id LIKE ? OR address LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }

    if (filter === 'debtors') {
      where.push('balance > 0');
    } else if (filter === 'sued') {
      where.push('is_sued = 1');
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const pagination =
      rawPage && rawLimit
        ? { page: Math.max(1, Math.trunc(rawPage)), limit: Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(rawLimit))) }
        : undefined;

    const baseColumns = `id, customer_number, name, phone, email, address, gender,
              city, governorate, region, date_of_birth, national_id, age,
              pension_date, balance, balance_type, notes, guarantors,
              is_sued, sued_date, case_number, case_year, case_court, case_notes, created_at, updated_at`;
    const listSql = `SELECT ${baseColumns}
       FROM customers
       ${whereSql}
       ORDER BY created_at DESC, id DESC`;

    const [rows, countRow, statsRow] = pagination
      ? await Promise.all([
          db.all<any>(listSql, params, pagination),
          db.get<{ total: number }>(`SELECT COUNT(*) AS total FROM customers ${whereSql}`, ...params),
          db.get<{
            totalCount: number;
            debtorsCount: number;
            suedCount: number;
            totalReceivables: number;
          }>(`
            SELECT COUNT(*) AS totalCount,
                   SUM(CASE WHEN balance > 0 THEN 1 ELSE 0 END) AS debtorsCount,
                   SUM(CASE WHEN is_sued = 1 THEN 1 ELSE 0 END) AS suedCount,
                   COALESCE(SUM(CASE WHEN balance > 0 THEN balance ELSE 0 END), 0) AS totalReceivables
            FROM customers
          `),
        ])
      : [await db.all<any>(listSql, params), null, null];

    const mapped = rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      email: row.email || null,
      address: row.address,
      gender: row.gender,
      city: row.city || '',
      governorate: row.governorate || '',
      region: row.region || '',
      notes: row.notes || null,
      image: null,
      idCardFront: null,
      idCardBack: null,
      hasImage: false,
      hasIdCardFront: false,
      hasIdCardBack: false,
      age: Number(row.age || 0),
      balance: Number(row.balance || 0),
      isSued: row.is_sued === 1 || row.is_sued === true,
      guarantors: row.guarantors ? JSON.parse(row.guarantors) : [null, null, null],
      customerNumber: row.customer_number,
      balanceType: row.balance_type || 'debtor',
      dateOfBirth: toIsoDateOnly(row.date_of_birth),
      nationalId: row.national_id || '',
      pensionDate: toIsoDateOnly(row.pension_date),
      suedDate: row.sued_date || null,
      caseNumber: row.case_number || null,
      caseYear: row.case_year || null,
      caseCourt: row.case_court || null,
      caseNotes: row.case_notes || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
    }));

    if (pagination) {
      const total = Number(countRow?.total || 0);
      return res.json({
        total,
        page: pagination.page,
        limit: pagination.limit,
        totalPages: Math.max(1, Math.ceil(total / pagination.limit)),
        stats: {
          totalCount: Number(statsRow?.totalCount || 0),
          debtorsCount: Number(statsRow?.debtorsCount || 0),
          suedCount: Number(statsRow?.suedCount || 0),
          totalReceivables: Number(statsRow?.totalReceivables || 0),
        },
        customers: mapped,
      });
    }

    return res.json(mapped);
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// GET /customers/next-number
router.get('/next-number', requireAnyPermission('sales:read', 'payments:read'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const maxRow = await db.get<{ maxNum: number | null }>(
      `SELECT MAX(TRY_CONVERT(INT, SUBSTRING(customer_number, 3, 32))) AS maxNum
       FROM customers
       WHERE customer_number LIKE 'C-%' AND TRY_CONVERT(INT, SUBSTRING(customer_number, 3, 32)) IS NOT NULL`
    );
    const countRow = await db.get<{ total: number }>('SELECT COUNT(*) AS total FROM customers');
    const nextNum = Math.max(Number(maxRow?.maxNum || 0), Number(countRow?.total || 0)) + 1;
    return res.json({ customerNumber: `C-${String(nextNum).padStart(4, '0')}` });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// GET /customers/:id
router.get('/:id', requireAnyPermission('sales:read', 'payments:read'), async (req, res) => {
  try {
    const db = await dbPromise;
    const row = await db.get<any>('SELECT * FROM customers WHERE id = ?', req.params.id);
    if (!row) return res.status(404).json({ message: 'Customer not found' });
    return res.json({
      id: row.id,
      name: row.name,
      phone: row.phone,
      email: row.email,
      address: row.address,
      gender: row.gender,
      city: row.city,
      governorate: row.governorate,
      region: row.region,
      notes: row.notes,
      image: row.image || null,
      idCardFront: row.id_card_front || null,
      idCardBack: row.id_card_back || null,
      age: Number(row.age),
      balance: Number(row.balance),
      isSued: row.is_sued === 1 || row.is_sued === true,
      guarantors: row.guarantors ? JSON.parse(row.guarantors) : [null, null, null],
      customerNumber: row.customer_number,
      balanceType: row.balance_type,
      dateOfBirth: toIsoDateOnly(row.date_of_birth),
      nationalId: row.national_id,
      pensionDate: toIsoDateOnly(row.pension_date),
      suedDate: row.sued_date || null,
      caseNumber: row.case_number || null,
      caseYear: row.case_year || null,
      caseCourt: row.case_court || null,
      caseNotes: row.case_notes || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /customers
router.post('/', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) {
    // eslint-disable-next-line no-console
    console.error('Customer Validation Error:', JSON.stringify(parsed.error.format(), null, 2));
    return res.status(400).json({ message: 'Invalid customer payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const fieldValidation = validateCustomerFields(data);
  if (fieldValidation.error) {
    return res.status(400).json({ message: fieldValidation.error });
  }
  const normalizedDob = fieldValidation.normalizedDob || data.dateOfBirth;
  const computedAge = fieldValidation.computedAge ?? data.age;
  const finalCaseNumber = data.isSued ? (data.caseNumber?.trim() || null) : null;
  const finalCaseYear = data.isSued ? (data.caseYear?.trim() || null) : null;
  const finalCaseCourt = data.isSued ? (data.caseCourt?.trim() || null) : null;
  const finalCaseNotes = data.isSued ? (data.caseNotes?.trim() || null) : null;
  if (data.isSued && (!finalCaseNumber || !finalCaseYear || !finalCaseCourt)) {
    return res.status(400).json({ message: 'عند تحويل العميل للشئون القانونية يجب إدخال رقم القضية وسنتها والمحكمة.' });
  }
  const id = uid();
  const now = new Date().toISOString();
  const finalSuedDate = data.isSued ? (data.suedDate || now) : null;

  try {
    const db = await dbPromise;

    // Check for duplicate phone number
    const cleanPhone = data.phone?.trim();
    if (cleanPhone) {
      const existingPhone = (await db.get(
        'SELECT id, name, customer_number FROM customers WHERE phone = ?',
        cleanPhone
      )) as { id: string; name: string; customer_number: string } | undefined;
      if (existingPhone) {
        return res.status(409).json({
          message: `رقم الهاتف (${cleanPhone}) مسجل بالفعل للعميل "${existingPhone.name}" (كود: ${existingPhone.customer_number}). يرجى التأكد من عدم تكرار العميل.`
        });
      }
    }

    // Check for duplicate national ID
    const cleanNid = data.nationalId?.trim();
    if (cleanNid) {
      const existingNid = (await db.get(
        'SELECT id, name, customer_number FROM customers WHERE national_id = ?',
        cleanNid
      )) as { id: string; name: string; customer_number: string } | undefined;
      if (existingNid) {
        return res.status(409).json({
          message: `الرقم القومي (${cleanNid}) مسجل بالفعل للعميل "${existingNid.name}" (كود: ${existingNid.customer_number}).`
        });
      }
    }

    await db.run(
      `INSERT INTO customers (
        id, customer_number, name, phone, email, address, gender, city, governorate, region,
        date_of_birth, national_id, age, pension_date, balance, balance_type,
        notes, image, id_card_front, id_card_back, guarantors, is_sued, sued_date,
        case_number, case_year, case_court, case_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      data.customerNumber,
      data.name,
      cleanPhone,
      data.email || null,
      data.address,
      data.gender,
      data.city,
      data.governorate,
      data.region,
      normalizedDob,
      cleanNid,
      computedAge,
      data.pensionDate,
      data.balance,
      data.balanceType,
      data.notes || null,
      data.image || null,
      data.idCardFront || null,
      data.idCardBack || null,
      data.guarantors ? JSON.stringify(data.guarantors) : null,
      data.isSued ? 1 : 0,
      finalSuedDate,
      finalCaseNumber,
      finalCaseYear,
      finalCaseCourt,
      finalCaseNotes,
      now,
      now,
    );

    if (data.isSued && finalCaseNumber && finalCaseCourt) {
      await syncLegalCaseForCustomer(
        db,
        id,
        data.name,
        cleanPhone || null,
        finalCaseNumber,
        finalCaseYear,
        finalCaseCourt,
        finalCaseNotes,
        finalSuedDate || now,
        req.user?.name || 'system',
        now,
      );
      broadcastDataChange('legal_cases', 'create', id);
    }

    const { image: _img, idCardFront: _icf, idCardBack: _icb, ...auditPayload } = data;
    await audit('customer.create', 'customer', id, req.user?.name || 'system', auditPayload);
    return res.status(201).json({ id, customerNumber: data.customerNumber });
  } catch (error: any) {
    if (error?.message?.includes('UNIQUE') || error?.number === 2601 || error?.number === 2627) {
      return res.status(409).json({ message: 'رقم العميل أو الهاتف أو الرقم القومي مسجل بالفعل لعميل آخر' });
    }
    return sendRouteError(res, error);
  }
});

// PUT /customers/:id
router.put('/:id', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  const updateCustomerSchema = customerSchema.extend({
    customerNumber: z.string().min(1).optional(),
  });
  const parsed = updateCustomerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid customer payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  const fieldValidation = validateCustomerFields(data);
  if (fieldValidation.error) {
    return res.status(400).json({ message: fieldValidation.error });
  }
  const normalizedDob = fieldValidation.normalizedDob || data.dateOfBirth;
  const computedAge = fieldValidation.computedAge ?? data.age;
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    const existing = await db.get<any>(
      'SELECT id, customer_number, is_sued, sued_date, case_number, case_year, case_court, case_notes, image, id_card_front, id_card_back FROM customers WHERE id = ?',
      req.params.id,
    );
    if (!existing) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    // Check for duplicate phone number against other customers
    const cleanPhone = data.phone?.trim();
    if (cleanPhone) {
      const existingPhone = (await db.get(
        'SELECT id, name, customer_number FROM customers WHERE phone = ? AND id <> ?',
        cleanPhone,
        req.params.id
      )) as { id: string; name: string; customer_number: string } | undefined;
      if (existingPhone) {
        return res.status(409).json({
          message: `رقم الهاتف (${cleanPhone}) مسجل بالفعل لعميل آخر "${existingPhone.name}" (كود: ${existingPhone.customer_number}).`
        });
      }
    }

    // Check for duplicate national ID against other customers
    const cleanNid = data.nationalId?.trim();
    if (cleanNid) {
      const existingNid = (await db.get(
        'SELECT id, name, customer_number FROM customers WHERE national_id = ? AND id <> ?',
        cleanNid,
        req.params.id
      )) as { id: string; name: string; customer_number: string } | undefined;
      if (existingNid) {
        return res.status(409).json({
          message: `الرقم القومي (${cleanNid}) مسجل بالفعل لعميل آخر "${existingNid.name}" (كود: ${existingNid.customer_number}).`
        });
      }
    }

    const isValidExistingSuedDate = (date?: string | null) => {
      if (!date || date === '0' || date.includes('1970') || date.startsWith('0001')) return false;
      const d = new Date(date);
      return !isNaN(d.getTime()) && d.getFullYear() > 1970;
    };

    const finalSuedDate = data.isSued
      ? (isValidExistingSuedDate(data.suedDate) ? data.suedDate : (isValidExistingSuedDate(existing.sued_date) ? existing.sued_date : now))
      : null;

    const nextCaseNumber = data.isSued ? (data.caseNumber !== undefined ? (data.caseNumber?.trim() || null) : (existing.case_number || null)) : null;
    const nextCaseYear = data.isSued ? (data.caseYear !== undefined ? (data.caseYear?.trim() || null) : (existing.case_year || null)) : null;
    const nextCaseCourt = data.isSued ? (data.caseCourt !== undefined ? (data.caseCourt?.trim() || null) : (existing.case_court || null)) : null;
    const nextCaseNotes = data.isSued ? (data.caseNotes !== undefined ? (data.caseNotes?.trim() || null) : (existing.case_notes || null)) : null;
    const wasAlreadySued = existing.is_sued === 1 || existing.is_sued === true;
    if (data.isSued && !wasAlreadySued && (!nextCaseNumber || !nextCaseYear || !nextCaseCourt)) {
      return res.status(400).json({ message: 'عند تحويل العميل للشئون القانونية يجب إدخال رقم القضية وسنتها والمحكمة.' });
    }

    // Preserve live financial balance managed atomically by sales & payments
    await db.run(
      `UPDATE customers
       SET customer_number = ?, name = ?, phone = ?, email = ?, address = ?, gender = ?,
           city = ?, governorate = ?, region = ?, date_of_birth = ?, national_id = ?, age = ?,
           pension_date = ?, balance_type = ?, notes = ?,
           image = ?, id_card_front = ?, id_card_back = ?, guarantors = ?, is_sued = ?, sued_date = ?,
           case_number = ?, case_year = ?, case_court = ?, case_notes = ?, updated_at = ?
       WHERE id = ?`,
      data.customerNumber || existing.customer_number,
      data.name,
      cleanPhone,
      data.email || null,
      data.address,
      data.gender,
      data.city,
      data.governorate,
      data.region,
      normalizedDob,
      cleanNid,
      computedAge,
      data.pensionDate,
      data.balanceType,
      data.notes || null,
      data.image !== undefined ? (data.image || null) : (existing.image || null),
      data.idCardFront !== undefined ? (data.idCardFront || null) : (existing.id_card_front || null),
      data.idCardBack !== undefined ? (data.idCardBack || null) : (existing.id_card_back || null),
      data.guarantors ? JSON.stringify(data.guarantors) : null,
      data.isSued ? 1 : 0,
      finalSuedDate,
      nextCaseNumber,
      nextCaseYear,
      nextCaseCourt,
      nextCaseNotes,
      now,
      req.params.id,
    );

    if (data.isSued && nextCaseNumber && nextCaseCourt) {
      await syncLegalCaseForCustomer(
        db,
        req.params.id,
        data.name,
        cleanPhone || null,
        nextCaseNumber,
        nextCaseYear,
        nextCaseCourt,
        nextCaseNotes,
        finalSuedDate || now,
        req.user?.name || 'system',
        now,
      );
      broadcastDataChange('legal_cases', 'update', req.params.id);
    }

    const { image: _img, idCardFront: _icf, idCardBack: _icb, ...auditPayload } = data;
    await audit('customer.update', 'customer', req.params.id, req.user?.name || 'system', auditPayload);
    return res.json({
      message: 'Customer updated successfully',
      customer: {
        id: req.params.id,
        isSued: data.isSued,
        suedDate: finalSuedDate,
        updatedAt: now,
      },
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// PATCH /customers/:id/toggle-sued - Quick toggle for legal referral (isSued + case details)
router.patch('/:id/toggle-sued', requirePermission('sales:write'), async (req: AuthedRequest, res) => {
  const toggleSchema = z.object({
    isSued: z.boolean(),
    suedDate: z.string().optional().nullable(),
    caseNumber: z.string().optional().nullable(),
    caseYear: z.string().optional().nullable(),
    caseCourt: z.string().optional().nullable(),
    caseNotes: z.string().optional().nullable(),
  });

  const parsed = toggleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid payload', errors: parsed.error.format() });
  }

  const { isSued, suedDate, caseNumber, caseYear, caseCourt, caseNotes } = parsed.data;
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    const existing = await db.get<any>(
      'SELECT id, name, phone, sued_date, case_number, case_year, case_court, case_notes FROM customers WHERE id = ?',
      req.params.id,
    );
    if (!existing) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    const isValidDate = (date?: string | null) => {
      if (!date || date === '0' || date.includes('1970') || date.startsWith('0001')) return false;
      const d = new Date(date);
      return !isNaN(d.getTime()) && d.getFullYear() > 1970;
    };

    // When toggling off (إلغاء النزاع), clear sued_date & case details.
    // When isSued is true, keep existing valid sued_date; if none, record new timestamp.
    const finalSuedDate = isSued
      ? (isValidDate(existing.sued_date) ? existing.sued_date : (isValidDate(suedDate) ? suedDate : now))
      : null;
    const finalCaseNumber = isSued ? (caseNumber !== undefined ? (caseNumber?.trim() || null) : (existing.case_number || null)) : null;
    const finalCaseYear = isSued ? (caseYear !== undefined ? (caseYear?.trim() || null) : (existing.case_year || null)) : null;
    const finalCaseCourt = isSued ? (caseCourt !== undefined ? (caseCourt?.trim() || null) : (existing.case_court || null)) : null;
    const finalCaseNotes = isSued ? (caseNotes !== undefined ? (caseNotes?.trim() || null) : (existing.case_notes || null)) : null;

    if (isSued) {
      if (!finalCaseNumber) {
        return res.status(400).json({ message: 'يرجى إدخال رقم القضية قبل تحويل العميل للشئون القانونية.' });
      }
      if (!finalCaseYear || !/^\d{4}$/.test(finalCaseYear)) {
        return res.status(400).json({ message: 'يرجى إدخال سنة القضية (4 أرقام، مثل 2026).' });
      }
      if (!finalCaseCourt) {
        return res.status(400).json({ message: 'يرجى إدخال المحكمة / القسم المختص بالقضية.' });
      }
    }

    await db.run(
      `UPDATE customers
       SET is_sued = ?, sued_date = ?, case_number = ?, case_year = ?, case_court = ?, case_notes = ?, updated_at = ?
       WHERE id = ?`,
      isSued ? 1 : 0,
      finalSuedDate,
      finalCaseNumber,
      finalCaseYear,
      finalCaseCourt,
      finalCaseNotes,
      now,
      req.params.id
    );

    // Keep legal_cases register in sync when customer is referred to legal affairs
    if (isSued && finalCaseNumber && finalCaseCourt) {
      await syncLegalCaseForCustomer(
        db,
        req.params.id,
        existing.name || '',
        existing.phone || null,
        finalCaseNumber,
        finalCaseYear,
        finalCaseCourt,
        finalCaseNotes,
        finalSuedDate || now,
        req.user?.name || 'system',
        now,
      );
      broadcastDataChange('legal_cases', 'sync', req.params.id);
    }

    await audit('customer.toggle_sued', 'customer', req.params.id, req.user?.name || 'system', {
      isSued,
      suedDate: finalSuedDate,
      caseNumber: finalCaseNumber,
      caseYear: finalCaseYear,
      caseCourt: finalCaseCourt,
    });
    broadcastDataChange('customers', 'toggle_sued', req.params.id);

    return res.json({
      message: 'Legal referral status updated successfully',
      id: req.params.id,
      isSued,
      suedDate: finalSuedDate,
      caseNumber: finalCaseNumber,
      caseYear: finalCaseYear,
      caseCourt: finalCaseCourt,
      caseNotes: finalCaseNotes,
      updatedAt: now,
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// DELETE /customers/:id
router.delete('/:id', requirePermission('users:manage'), requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const customerRow = await db.get<{ id: string; name: string; balance: number }>(
      'SELECT id, name, balance FROM customers WHERE id = ?',
      req.params.id,
    );
    if (!customerRow) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    if (Math.abs(Number(customerRow.balance || 0)) > 0.01) {
      return res.status(400).json({
        message: 'لا يمكن حذف هذا العميل لأن لديه رصيداً مالياً غير صفري.',
      });
    }

    const linkedCounts = await db.get<{ sales_cnt: number; payments_cnt: number }>(
      `SELECT
         (SELECT COUNT(*) FROM sales WHERE customer_id = ? OR customer_name = ?) AS sales_cnt,
         (SELECT COUNT(*) FROM payments WHERE customer_id = ? OR (reference_type = 'customer' AND reference_id = ?)) AS payments_cnt`,
      req.params.id,
      customerRow.name,
      req.params.id,
      req.params.id,
    );
    if (Number(linkedCounts?.sales_cnt || 0) > 0 || Number(linkedCounts?.payments_cnt || 0) > 0) {
      return res.status(400).json({
        message: 'لا يمكن حذف هذا العميل لوجود فواتير أو حركات سداد مسجلة باسمه في النظام.',
      });
    }

    await db.run('DELETE FROM customers WHERE id = ?', req.params.id);
    await audit('customer.delete', 'customer', req.params.id, req.user?.name || 'system', { id: req.params.id });
    broadcastDataChange('customers', 'delete', req.params.id);
    return res.json({ message: 'Customer deleted successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;
