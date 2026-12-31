import { Router } from 'express';
import { z } from 'zod';
import { dbPromise } from '../db.js';
import { requireAdmin, requireAnyPermission, requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { audit } from '../audit.js';
import { uid, formatDate, sendRouteError } from '../utils.js';

const router = Router();
router.use(requireAuth);

const productSchema = z.object({
  name: z.string().trim().min(1, 'اسم الصنف مطلوب'),
  barcode: z.string().optional().nullable(),
  category: z.string().default(''),
  fulfillmentType: z.enum(['stocked', 'on_demand']).default('on_demand'),
  unit: z.string().default(''),
  purchasePrice: z.number().nonnegative(),
  salePrice: z.number().nonnegative(),
  allowZeroPrice: z.boolean().optional().default(false),
  discount: z.number().nonnegative().default(0),
  tax: z.number().nonnegative().default(0),
  quantity: z.number().nonnegative().default(0),
  minQuantity: z.number().nonnegative().default(0),
  image: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  isVehicle: z.boolean().optional().default(false),
  chassisNumber: z.string().max(100).optional().nullable(),
  motorNumber: z.string().max(100).optional().nullable(),
  modelYear: z.string().max(20).optional().nullable(),
  plateNumber: z.string().max(50).optional().nullable(),
  vehicleNotes: z.string().max(500).optional().nullable(),
});

const cleanVehicleField = (v?: string | null) => {
  const s = String(v ?? '').trim();
  return s.length > 0 ? s : null;
};

// GET /products — List (lightweight: excludes image NVARCHAR(MAX) column)
router.get('/', requireAnyPermission('inventory:manage', 'sales:read', 'purchases:manage', 'reports:read'), async (_req, res) => {
  try {
    const db = await dbPromise;
    const queryStart = performance.now();
    const rows = await db.all(`
      SELECT id, name, barcode, category, fulfillment_type, unit,
             purchase_price, sale_price, discount, tax, quantity,
             min_quantity, is_vehicle, chassis_number, motor_number,
             model_year, plate_number, vehicle_notes, created_at, updated_at
      FROM products
      ORDER BY created_at DESC
    `);
    const queryElapsed = performance.now() - queryStart;
    const logQueryTiming = queryElapsed > 50 ? console.warn : console.info;
    logQueryTiming(`/products SQL query took ${queryElapsed.toFixed(1)}ms for ${rows.length} rows`);
    const mapped = rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      barcode: row.barcode,
      category: row.category,
      fulfillmentType: row.fulfillment_type,
      unit: row.unit,
      purchasePrice: Number(row.purchase_price),
      salePrice: Number(row.sale_price),
      discount: Number(row.discount),
      tax: Number(row.tax),
      quantity: Number(row.quantity),
      minQuantity: Number(row.min_quantity),
      image: null, // Loaded on demand via GET /products/:id
      description: undefined,
      isVehicle: row.is_vehicle === 1 || row.is_vehicle === true,
      chassisNumber: row.chassis_number || undefined,
      motorNumber: row.motor_number || undefined,
      modelYear: row.model_year || undefined,
      plateNumber: row.plate_number || undefined,
      vehicleNotes: row.vehicle_notes || undefined,
      createdAt: formatDate(row.created_at),
      updatedAt: formatDate(row.updated_at),
    }));
    return res.json(mapped);
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// GET /products/:id — Single product (full detail, includes image)
router.get('/:id', requireAnyPermission('inventory:manage', 'sales:read', 'purchases:manage', 'reports:read'), async (req, res) => {
  try {
    const db = await dbPromise;
    const row = await db.get<any>('SELECT * FROM products WHERE id = ?', req.params.id);
    if (!row) return res.status(404).json({ message: 'Product not found' });
    return res.json({
      id: row.id,
      name: row.name,
      barcode: row.barcode,
      category: row.category,
      fulfillmentType: row.fulfillment_type,
      unit: row.unit,
      purchasePrice: Number(row.purchase_price),
      salePrice: Number(row.sale_price),
      discount: Number(row.discount),
      tax: Number(row.tax),
      quantity: Number(row.quantity),
      minQuantity: Number(row.min_quantity),
      image: row.image,
      description: row.description,
      isVehicle: row.is_vehicle === 1 || row.is_vehicle === true,
      chassisNumber: row.chassis_number || undefined,
      motorNumber: row.motor_number || undefined,
      modelYear: row.model_year || undefined,
      plateNumber: row.plate_number || undefined,
      vehicleNotes: row.vehicle_notes || undefined,
      createdAt: formatDate(row.created_at),
      updatedAt: formatDate(row.updated_at),
    });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

// POST /products
router.post('/', requireAnyPermission('inventory:manage', 'sales:write'), async (req: AuthedRequest, res) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid product payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  if (data.fulfillmentType === 'stocked' && !data.allowZeroPrice && (data.purchasePrice <= 0 || data.salePrice <= 0)) {
    return res.status(400).json({
      message: 'يجب إدخال سعر شراء وسعر بيع أكبر من الصفر للأصناف المخزنية.',
    });
  }
  if (data.salePrice < data.purchasePrice && data.purchasePrice > 0) {
    return res.status(400).json({
      message: `سعر البيع (${data.salePrice} ج) لا يمكن أن يكون أقل من سعر الشراء والتكلفة (${data.purchasePrice} ج). يرجى مراجعة الأسعار لمنع البيع بخسارة.`
    });
  }
  const id = uid();
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;

    let barcode = data.barcode?.trim();
    await db.withTransaction(async (txDb) => {
      if (!barcode) {
        const maxRow = (await txDb.get(`
          SELECT MAX(TRY_CONVERT(BIGINT, barcode)) as max_code
          FROM products WITH (UPDLOCK, HOLDLOCK)
          WHERE TRY_CONVERT(BIGINT, barcode) IS NOT NULL AND barcode LIKE '10000%'
        `)) as { max_code: string | number | null } | undefined;
        const nextNum = Math.max(10000000, Number(maxRow?.max_code || 0)) + 1;
        barcode = String(nextNum);
      }

      await txDb.run(
        `INSERT INTO products (
          id, name, barcode, category, fulfillment_type, unit, purchase_price,
          sale_price, discount, tax, quantity, min_quantity, image, description,
          is_vehicle, chassis_number, motor_number, model_year, plate_number, vehicle_notes,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        data.name,
        barcode,
        data.category,
        data.fulfillmentType,
        data.unit,
        data.purchasePrice,
        data.salePrice,
        data.discount,
        data.tax,
        data.quantity,
        data.minQuantity,
        data.image || null,
        data.description || null,
        data.isVehicle ? 1 : 0,
        data.isVehicle ? cleanVehicleField(data.chassisNumber) : null,
        data.isVehicle ? cleanVehicleField(data.motorNumber) : null,
        data.isVehicle ? cleanVehicleField(data.modelYear) : null,
        data.isVehicle ? cleanVehicleField(data.plateNumber) : null,
        data.isVehicle ? cleanVehicleField(data.vehicleNotes) : null,
        now,
        now,
      );
    });

    await audit('product.create', 'product', id, req.user?.name || 'system', { ...data, barcode });
    return res.status(201).json({ id, barcode });
  } catch (error: any) {
    if (error?.message?.includes('UNIQUE') || error?.message?.includes('violates UNIQUE constraint')) {
      return res.status(409).json({ message: 'الباركود مسجل بالفعل لمنتج آخر' });
    }
    return sendRouteError(res, error);
  }
});

// PUT /products/:id
router.put('/:id', requirePermission('inventory:manage'), async (req: AuthedRequest, res) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Invalid product payload', errors: parsed.error.format() });
  }

  const data = parsed.data;
  if (data.fulfillmentType === 'stocked' && !data.allowZeroPrice && (data.purchasePrice <= 0 || data.salePrice <= 0)) {
    return res.status(400).json({
      message: 'يجب إدخال سعر شراء وسعر بيع أكبر من الصفر للأصناف المخزنية.',
    });
  }
  if (data.salePrice < data.purchasePrice && data.purchasePrice > 0) {
    return res.status(400).json({
      message: `سعر البيع (${data.salePrice} ج) لا يمكن أن يكون أقل من سعر الشراء والتكلفة (${data.purchasePrice} ج). يرجى مراجعة الأسعار لمنع البيع بخسارة.`
    });
  }
  const now = new Date().toISOString();

  try {
    const db = await dbPromise;
    const existing = await db.get<{ id: string; barcode: string; image?: string | null }>(
      'SELECT id, barcode, image FROM products WHERE id = ?',
      req.params.id,
    );
    if (!existing) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const barcode = data.barcode?.trim() || existing.barcode || req.params.id;
    const nextImage = data.image !== undefined ? (data.image || null) : (existing.image || null);

    await db.run(
      `UPDATE products
       SET name = ?, barcode = ?, category = ?, fulfillment_type = ?, unit = ?,
           purchase_price = ?, sale_price = ?, discount = ?, tax = ?,
           quantity = ?, min_quantity = ?, image = ?, description = ?,
           is_vehicle = ?, chassis_number = ?, motor_number = ?, model_year = ?, plate_number = ?, vehicle_notes = ?,
           updated_at = ?
       WHERE id = ?`,
      data.name,
      barcode,
      data.category,
      data.fulfillmentType,
      data.unit,
      data.purchasePrice,
      data.salePrice,
      data.discount,
      data.tax,
      data.quantity,
      data.minQuantity,
      nextImage,
      data.description || null,
      data.isVehicle ? 1 : 0,
      data.isVehicle ? cleanVehicleField(data.chassisNumber) : null,
      data.isVehicle ? cleanVehicleField(data.motorNumber) : null,
      data.isVehicle ? cleanVehicleField(data.modelYear) : null,
      data.isVehicle ? cleanVehicleField(data.plateNumber) : null,
      data.isVehicle ? cleanVehicleField(data.vehicleNotes) : null,
      now,
      req.params.id,
    );

    await audit('product.update', 'product', req.params.id, req.user?.name || 'system', data);
    return res.json({ message: 'Product updated successfully' });
  } catch (error: any) {
    if (error?.message?.includes('UNIQUE') || error?.message?.includes('violates UNIQUE constraint')) {
      return res.status(409).json({ message: 'الباركود مسجل بالفعل لمنتج آخر' });
    }
    return sendRouteError(res, error);
  }
});

// DELETE /products/:id
router.delete('/:id', requirePermission('inventory:manage'), requireAdmin, async (req: AuthedRequest, res) => {
  try {
    const db = await dbPromise;
    const productRow = await db.get<{ id: string; name: string }>('SELECT id, name FROM products WHERE id = ?', req.params.id);
    if (!productRow) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const linkedSales = await db.get<{ count: number }>(
      `SELECT COUNT(DISTINCT s.id) as count
       FROM sales s
       JOIN sale_items si ON si.sale_id = s.id
       WHERE (si.product_id = ? OR si.product_name = ?)
         AND s.status != 'cancelled'`,
      req.params.id,
      productRow.name
    );

    if (linkedSales && Number(linkedSales.count || 0) > 0) {
      return res.status(400).json({
        message: `لا يمكن حذف هذا الصنف لوجود ${linkedSales.count} فاتورة مبيعات سارية تتضمن هذا الصنف.`
      });
    }

    const linkedPurchases = await db.get<{ count: number }>(
      `SELECT COUNT(DISTINCT p.id) as count
       FROM purchases p
       JOIN purchase_items pi ON pi.purchase_id = p.id
       WHERE (pi.product_id = ? OR pi.product_name = ?)`,
      req.params.id,
      productRow.name
    );

    if (linkedPurchases && Number(linkedPurchases.count || 0) > 0) {
      return res.status(400).json({
        message: `لا يمكن حذف هذا الصنف لوجود ${linkedPurchases.count} فاتورة مشتريات وتوريد مرتبطة به.`
      });
    }

    await db.run('DELETE FROM products WHERE id = ?', req.params.id);
    await audit('product.delete', 'product', req.params.id, req.user?.name || 'system', { id: req.params.id });
    return res.json({ message: 'Product deleted successfully' });
  } catch (error: any) {
    return sendRouteError(res, error);
  }
});

export default router;
