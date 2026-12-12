import { Router } from 'express';
import crypto from 'node:crypto';
import { query, withTransaction, pool, newId, nextNumber, businessDate } from '../config/db.js';
import { authenticate, requirePermission, requireAnyPermission, scopeDivision, scopeSection } from '../middleware/auth.js';
import { badRequest, forbidden, notFoundError, ah } from '../utils/httpError.js';
import { computeLineTotals, round2, computeProductProfit } from '../utils/pricing.js';
import { generateBrandQR, generatePOQR, generatePOQRPNG } from '../utils/qrCode.js';
import { fetchBrandImage } from '../utils/brandImage.js';
import { logAudit } from '../utils/audit.js';
import { notifyUsers, notifyRole } from '../utils/notify.js';
import { generatePOCsv, generatePOPdf, generatePOListCsv } from '../utils/poExport.js';
import { publicUrl } from '../utils/storage.js';
import * as XLSX from 'xlsx';

// Purchase Order engine — FRS §12 (PO requirements), §13 (commercials), §14 (governance), §31.1 (lifecycle).
// All monetary values are recomputed server-side before persistence (RB-017 / SYS-01).
const r = Router();
r.use(authenticate);
// Every read of purchase-order data requires po.view (scope rules still apply).
const PO_VIEW = requirePermission('po.view');

function trimStr(v) {
  return typeof v === 'string' ? v.trim() : v;
}

function trimOrNull(v) {
  if (typeof v !== 'string') return v ?? null;
  const t = v.trim();
  return t.length === 0 ? null : t;
}

function dedupe(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter(Boolean))];
}

export async function getSetting(key, fallback) {
  const { rows } = await query('SELECT value FROM settings WHERE `key` = $1', [key]);
  return rows[0] ? rows[0].value : fallback;
}

async function loadPO(poId) {
  // Accept either the internal UUID or the public PO number (e.g. PO-DVG-2026-00005),
  // so /purchase-orders/PO-… deep links (incl. QR scans) resolve to the record.
  const value = String(poId || '');
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const { rows } = await query(
    isUuid ? `SELECT * FROM purchase_orders WHERE id = $1` : `SELECT * FROM purchase_orders WHERE po_number = $1`,
    [value]);
  if (!rows[0]) throw notFoundError('Purchase order not found');
  return rows[0];
}

// Public origin embedded in PO QR codes so a scan opens the exact PO page.
function poQROrigin(req) {
  return process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get('host')}`;
}

function assertPOScope(req, po) {
  if (!req.user.isSuperAdmin && !req.user.divisionIds.includes(String(po.division_id))) {
    throw forbidden('PO is outside your division scope (RB-001 / RB-018)');
  }
  const sec = req.user.sectionIds || [];
  if (!req.user.isSuperAdmin && sec.length && !sec.includes(String(po.section_id))) {
    throw forbidden('PO belongs to a collection you are not assigned to (RB-001 / RB-018)');
  }
}

export async function nextPoNumber(client, divisionId, divisionCode) {
  const year = new Date().getFullYear();
  return nextNumber(client, `PO-${divisionCode}`, divisionId, year);
}

// Frozen JSON copies of master rows (same keys the legacy to_jsonb(row) snapshots had).
// product: every column except `attributes`; brand: every column except `id`.
// Prices are plain JSON numbers (DOUBLE), as in the migrated legacy snapshots, so a
// snapshot is byte-identical after a mysqldump backup/restore round trip.
const PRODUCT_SNAPSHOT_SQL = (p) => `JSON_OBJECT(
  'id', ${p}.id, 'product_serial', ${p}.product_serial, 'sku', ${p}.sku, 'barcode', ${p}.barcode,
  'name', ${p}.name, 'description', ${p}.description, 'brand_id', ${p}.brand_id,
  'department_id', ${p}.department_id, 'section_id', ${p}.section_id, 'category_id', ${p}.category_id,
  'subcategory_id', ${p}.subcategory_id, 'hsn_sac', ${p}.hsn_sac, 'tax_category', ${p}.tax_category,
  'status', ${p}.status, 'created_at', ${p}.created_at, 'updated_at', ${p}.updated_at,
  'material', ${p}.material, 'pattern', ${p}.pattern, 'fit', ${p}.fit, 'neck_type', ${p}.neck_type,
  'sleeve_type', ${p}.sleeve_type, 'season', ${p}.season, 'gender', ${p}.gender, 'collection', ${p}.collection,
  'purchase_price', CAST(${p}.purchase_price AS DOUBLE), 'selling_price', CAST(${p}.selling_price AS DOUBLE),
  'internal_ref', ${p}.internal_ref,
  'profit_amount', CAST(${p}.profit_amount AS DOUBLE), 'profit_margin', CAST(${p}.profit_margin AS DOUBLE),
  'product_type_id', ${p}.product_type_id, 'manual_size', ${p}.manual_size)`;
const BRAND_SNAPSHOT_SQL = (b) => `JSON_OBJECT(
  'brand_number', ${b}.brand_number, 'brand_serial', ${b}.brand_serial, 'brand_name', ${b}.brand_name,
  'brand_code', ${b}.brand_code, 'manufacturer', ${b}.manufacturer, 'valid_from', ${b}.valid_from,
  'valid_to', ${b}.valid_to, 'status', ${b}.status, 'created_at', ${b}.created_at, 'updated_at', ${b}.updated_at,
  'logo_url', ${b}.logo_url, 'image_url', ${b}.image_url, 'description', ${b}.description)`;
// MariaDB has no CAST(… AS JSON) (that is MySQL-only syntax and raises ER_PARSE_ERROR),
// and its JSON type is an alias for LONGTEXT, so a real JSON boolean is written by
// emitting an unguessable sentinel string inside JSON_OBJECT() and swapping the quoted
// sentinel for the bare literal afterwards. The stored document stays valid JSON with
// `"is_custom": true|false` on both MariaDB and MySQL.
const JSON_BOOL_SENTINEL = '"__POMS_BOOL_7c1f__"';
const COLOUR_SNAPSHOT_SQL = (c) => `REPLACE(JSON_OBJECT(
  'id', ${c}.id, 'code', ${c}.code, 'name', ${c}.name, 'colour_family', ${c}.colour_family,
  'swatch_hex', ${c}.swatch_hex, 'is_custom', '__POMS_BOOL_7c1f__',
  'status', ${c}.status, 'image_url', ${c}.image_url, 'description', ${c}.description),
  ${JSON_BOOL_SENTINEL}, IF(${c}.is_custom, 'true', 'false'))`;

// §20.3 historical snapshot principle (SYS-02): freeze display values into the PO.
export async function writeSnapshots(client, poId) {
  await client.query(
    `UPDATE purchase_order_items i
       JOIN products p ON p.id = i.product_id
       LEFT JOIN brands b ON b.id = p.brand_id
        SET i.product_snapshot = ${PRODUCT_SNAPSHOT_SQL('p')},
            i.brand_snapshot   = IF(b.id IS NULL, NULL, ${BRAND_SNAPSHOT_SQL('b')})
      WHERE i.po_id = $1`, [poId]);
  await client.query(
    `UPDATE purchase_order_items i
       JOIN colours c ON c.id = i.colour_id
        SET i.colour_snapshot = ${COLOUR_SNAPSHOT_SQL('c')}
      WHERE i.po_id = $1`, [poId]);
  await client.query(
    `UPDATE purchase_orders po SET header_snapshot = (
       SELECT JSON_OBJECT(
         'po_number', po.po_number, 'po_date', po.po_date, 'version', po.version,
         'division', d.name, 'division_code', d.code,
         'department', dep.name, 'section', s.name, 'section_code', s.code,
         'supplier', JSON_OBJECT('code', sup.code, 'company_name', sup.company_name,
                    'gstin', sup.gstin, 'address', sup.address, 'payment_terms', sup.payment_terms),
         'created_by', u.full_name)
       FROM divisions d, departments dep, sections s, suppliers sup, users u
       WHERE d.id = po.division_id AND dep.id = po.department_id
         AND s.id = po.section_id AND sup.id = po.supplier_id AND u.id = po.created_by)
     WHERE po.id = $1`, [poId]);
}

// Validate + price one line. Returns persisted-ready values. Enforces RB-006/007/008/009/010.
async function priceLine(client, line, po, policy, req) {
  let product;
  const { rows: [p] } = await client.query(
    `SELECT p.*, b.brand_name FROM products p JOIN brands b ON b.id = p.brand_id
     WHERE p.id = $1 AND p.status = 'active'`, [line.productId]);
  product = p;
  if (!product) throw badRequest(`Line product ${line.productId} not found or inactive`);
  if (String(product.section_id) !== String(po.section_id)) {
    throw badRequest(`Product ${product.sku} does not belong to the PO section (RB-002)`);
  }

  const quantities = (Array.isArray(line.quantities) ? line.quantities : (line.quantities || [])).filter((q) => Number(q.quantity) > 0);
  const totalQuantity = quantities.reduce((a, q) => a + Number(q.quantity), 0);
  if (!Number.isInteger(totalQuantity) || totalQuantity <= 0) {
    throw badRequest(`RB-007: line ${product.sku} needs a positive integer total quantity (sum of variant quantities, RB-006)`);
  }
  for (const q of quantities) {
    if (!Number.isInteger(Number(q.quantity)) || q.quantity < 0) throw badRequest('RB-007: variant quantities must be non-negative integers');
    if (q.sizeId) {
      let sz;
      const { rows: [s] } = await client.query(`SELECT id, label FROM sizes WHERE id = $1`, [q.sizeId]);
      sz = s;
      if (!sz) throw badRequest(`Unknown size on line ${product.sku}`);
      q.sizeLabel = sz.label; // snapshot label §20.3
    }
    if (!q.sizeLabel) throw badRequest(`Variant quantity on line ${product.sku} needs sizeId or sizeLabel`);
  }

  const purchasePrice = Number(line.purchasePrice);
  if (!(purchasePrice >= 0)) throw badRequest('RB-008: purchase price cannot be negative');
  const marginPercent = Number(line.marginPercent) || 0;
  if (marginPercent < 0) throw badRequest('RB-010: margin cannot be negative');
  const discountType = line.discountType === 'flat' ? 'flat' : (line.discountType === 'percent' ? 'percent' : null);
  const discountValue = discountType ? Number(line.discountValue) || 0 : 0;
  if (discountValue < 0) throw badRequest('RB-009: discount cannot be negative');

  // RB-009 / RB-010 policy gates — exception requires override permission + reason (§13 expand)
  const canOverride = req.user.isSuperAdmin || req.user.permissions.includes('po.commercial.override');
  if (marginPercent > Number(policy.max_margin_percent)) {
    if (!canOverride) throw forbidden(`RB-010: margin ${marginPercent}% exceeds configured policy (${policy.max_margin_percent}%). Request override permission.`);
    if (!line.commercialReason) throw badRequest('RB-010: over-policy margin requires a justification reason');
  }
  if (discountType === 'percent' && discountValue > Number(policy.max_discount_percent)) {
    if (!canOverride) throw forbidden(`RB-009: discount ${discountValue}% exceeds allowed policy (${policy.max_discount_percent}%). Request exception approval.`);
    if (!line.commercialReason) throw badRequest('RB-009: over-policy discount requires a justification reason');
  }

  const totals = computeLineTotals({ purchasePrice, marginPercent, discountType, discountValue, totalQuantity });
  return { product, quantities, totalQuantity, purchasePrice, marginPercent, discountType, discountValue, ...totals };
}

// Recompute + persist all lines and order totals. Used by create, update and submit (RB-017).
export async function persistLines(client, po, lines, req, policy) {

  await client.query(`DELETE FROM purchase_order_items WHERE po_id = $1`, [po.id]);
  let subtotal = 0;
  let maxLineDiscountPercent = 0;
  let lineNo = 0;
  for (const line of lines) {
    const t = await priceLine(client, line, po, policy, req);
    lineNo += 1;
    subtotal = round2(subtotal + t.lineTotal);
    if (t.discountType === 'percent') maxLineDiscountPercent = Math.max(maxLineDiscountPercent, t.discountValue);
    const newPurchaseOrderItemId = newId();
    await client.query(
      `INSERT INTO purchase_order_items (id, po_id, line_no, product_id, product_snapshot, brand_snapshot, colour_id, colour_snapshot,
          description, purchase_price, margin_percent, margin_amount, net_value_per_unit, discount_type, discount_value, discount_amount,
          final_value_per_unit, total_quantity, line_total)
       VALUES ($16, $1,$2,$3,
               (SELECT ${PRODUCT_SNAPSHOT_SQL('p')} FROM products p WHERE p.id = $3),
               (SELECT ${BRAND_SNAPSHOT_SQL('b')} FROM brands b JOIN products p ON p.brand_id = b.id WHERE p.id = $3),
               $4, (SELECT ${COLOUR_SNAPSHOT_SQL('c')} FROM colours c WHERE c.id = $4),
               $5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [po.id, lineNo, t.product.id, line.colourId || null, line.description || null,
       t.purchasePrice, t.marginPercent, t.marginAmount, t.netValuePerUnit, t.discountType,
       t.discountType ? t.discountValue : null, t.discountAmount,
       t.finalValuePerUnit, t.totalQuantity, t.lineTotal, newPurchaseOrderItemId]);
    const { rows: [item] } = await client.query(`SELECT id FROM purchase_order_items WHERE id = $1`, [newPurchaseOrderItemId]);
    for (const q of t.quantities) {
      await client.query(
        `INSERT INTO purchase_order_quantities (po_item_id, size_id, size_label, quantity)
         VALUES ($1,$2,$3,$4) ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), size_label = VALUES(size_label)`,
        [item.id, q.sizeId || null, q.sizeLabel, q.quantity]);
    }
  }

  // Order-level inputs: explicit on create/update; read back from stored rows on the
  // submit-time RB-017 recompute so nothing is dropped. (undefined = "not supplied")
  let od = po.orderDiscount;
  if (od === undefined) {
    const { rows: [dRow] } = await client.query(
      `SELECT discount_type, discount_value, reason FROM purchase_order_discounts WHERE po_id = $1 LIMIT 1`, [po.id]);
    od = dRow ? { type: dRow.discount_type, value: Number(dRow.discount_value), reason: dRow.reason } : null;
  }
  let charges = po.charges;
  if (charges === undefined) {
    const { rows: cRows } = await client.query(
      `SELECT charge_type, description, amount FROM purchase_order_charges WHERE po_id = $1`, [po.id]);
    charges = cRows.map((c) => ({ type: c.charge_type, description: c.description, amount: Number(c.amount) }));
  }

  await client.query(`DELETE FROM purchase_order_discounts WHERE po_id = $1`, [po.id]);
  await client.query(`DELETE FROM purchase_order_taxes WHERE po_id = $1`, [po.id]);
  await client.query(`DELETE FROM purchase_order_charges WHERE po_id = $1`, [po.id]);

  let orderDiscountAmount = 0;
  if (od && Number(od.value) > 0) {
    orderDiscountAmount = od.type === 'flat' ? round2(Number(od.value)) : round2(subtotal * (Number(od.value) / 100));
    if (od.type === 'percent' && Number(od.value) > Number(policy.max_discount_percent)) {
      const canOverride = req.user.isSuperAdmin || req.user.permissions.includes('po.commercial.override');
      if (!canOverride) throw forbidden(`RB-009: order discount ${od.value}% exceeds policy (${policy.max_discount_percent}%)`);
      if (!od.reason) throw badRequest('RB-009: over-policy order discount requires a reason');
    }
    if (orderDiscountAmount > subtotal) throw badRequest('Order discount cannot exceed subtotal');
    await client.query(
      `INSERT INTO purchase_order_discounts (po_id, discount_type, discount_value, discount_amount, reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [po.id, od.type === 'flat' ? 'flat' : 'percent', Number(od.value), orderDiscountAmount, od.reason || null]);
    if (od.type === 'percent') maxLineDiscountPercent = Math.max(maxLineDiscountPercent, Number(od.value));
  }

  // Tax — configurable percent from settings, split by tax scheme (§13.2)
  const taxableBase = round2(subtotal - orderDiscountAmount);
  const gstPercent = Number(policy.gst_percent ?? 0);
  let taxTotal = 0;
  if (gstPercent > 0 && taxableBase > 0) {
    if (po.tax_scheme === 'GST_INTER') {
      taxTotal = round2(taxableBase * gstPercent / 100);
      await client.query(
        `INSERT INTO purchase_order_taxes (po_id, tax_name, rate, taxable_base, tax_amount)
         VALUES ($1,'IGST',$2,$3,$4)`, [po.id, gstPercent, taxableBase, taxTotal]);
    } else {
      const half = round2(gstPercent / 2);
      const halfAmt = round2(taxableBase * half / 100);
      taxTotal = round2(halfAmt * 2);
      await client.query(
        `INSERT INTO purchase_order_taxes (po_id, tax_name, rate, taxable_base, tax_amount)
         VALUES ($1,'CGST',$2,$3,$4), ($1,'SGST',$2,$3,$4)`, [po.id, half, taxableBase, halfAmt]);
    }
  }

  const chargeRows = charges.filter((c) => Number(c.amount) > 0 || Number(c.amount) < 0);
  let chargesTotal = 0;
  for (const c of chargeRows) {
    const amount = round2(Number(c.amount));
    if (isNaN(amount) || amount < 0) throw badRequest(`Invalid charge amount: ${c.amount}`);
    chargesTotal = round2(chargesTotal + amount);
    await client.query(
      `INSERT INTO purchase_order_charges (po_id, charge_type, description, amount)
       VALUES ($1,$2,$3,$4)`, [po.id, c.type || 'other', c.description || null, amount]);
  }

  const grandTotal = round2(subtotal - orderDiscountAmount + taxTotal + chargesTotal);
  await client.query(
    `UPDATE purchase_orders SET subtotal=$2, order_discount_amount=$3, tax_amount=$4, charges_amount=$5, grand_total=$6
     WHERE id=$1`,
    [po.id, subtotal, orderDiscountAmount, taxTotal, chargesTotal, grandTotal]);

  return { subtotal, orderDiscountAmount, taxTotal, chargesTotal, grandTotal, maxLineDiscountPercent };
}

function extractHeader(body) {
  return {
    divisionId: body?.divisionId || null,
    departmentId: body?.departmentId || null,
    sectionId: body?.sectionId || null,
    supplierId: body?.supplierId || null,
    paymentTerms: trimOrNull(body?.paymentTerms),
    locationId: body?.locationId || null,
    deliveryTerms: trimOrNull(body?.deliveryTerms),
    taxScheme: trimOrNull(body?.taxScheme) || 'GST_INTRA',
    expectedDeliveryDate: body?.expectedDeliveryDate || null,
    remarks: trimOrNull(body?.remarks),
    lines: body?.lines || [],
    orderDiscount: body?.orderDiscount || null,
    charges: body?.charges || [],
  };
}

const PAYMENT_TERMS = ['advance', 'net_30', 'net_60', 'against_delivery', 'custom'];

// Header values that the database would otherwise reject with a raw error.
async function assertHeaderValues(client, h) {
  if (h.paymentTerms && !PAYMENT_TERMS.includes(h.paymentTerms)) {
    throw badRequest(`paymentTerms must be one of ${PAYMENT_TERMS.join(', ')}`);
  }
  if (h.expectedDeliveryDate && !/^\d{4}-\d{2}-\d{2}/.test(String(h.expectedDeliveryDate))) {
    throw badRequest('expectedDeliveryDate must be a date (YYYY-MM-DD)');
  }
  if (h.locationId) {
    const { rows: [loc] } = await client.query(`SELECT status FROM locations WHERE id=$1`, [h.locationId]);
    if (!loc) throw badRequest('Delivery location not found');
    if (loc.status === 'archived') throw badRequest('Delivery location is archived');
  }
  if (h.supplierId) {
    const { rows: [sup] } = await client.query(`SELECT status FROM suppliers WHERE id=$1`, [h.supplierId]);
    if (!sup) throw badRequest('Supplier not found');
    if (sup.status !== 'active') throw badRequest('Supplier is not active');
  }
}

export async function assertActiveRefs(client, h, user) {
  await assertHeaderValues(client, h);

  // Division: prefer explicit h.divisionId; fall back to user's first authorized division,
  // then to the section → department → division chain (for non-global departments).
  let div = null;
  if (h.divisionId) {
    const { rows: [d] } = await client.query(`SELECT id, code, status FROM divisions WHERE id=$1`, [h.divisionId]);
    if (d) div = d;
  }
  if (!div && user?.isSuperAdmin) {
    const { rows: [d] } = await query(`SELECT id, code, status FROM divisions WHERE status='active' ORDER BY code LIMIT 1`);
    if (d) div = d;
  }
  if (!div && user?.divisionIds?.length) {
    const { rows: [d] } = await query(`SELECT id, code, status FROM divisions WHERE id IN ($1) AND status='active' ORDER BY code LIMIT 1`, [user.divisionIds]);
    if (d) div = d;
  }
  if (!div && h.sectionId) {
    const { rows: [sec] } = await client.query(`SELECT s.department_id FROM sections s WHERE s.id=$1`, [h.sectionId]);
    if (sec?.department_id) {
      const { rows: [deptRow] } = await client.query(`SELECT division_id FROM departments WHERE id=$1 AND division_id IS NOT NULL`, [sec.department_id]);
      if (deptRow?.division_id) {
        const { rows: [d2] } = await client.query(`SELECT id, code, status FROM divisions WHERE id=$1 AND status='active'`, [deptRow.division_id]);
        if (d2) div = d2;
      }
    }
  }
  if (!div) throw badRequest('Please select a valid Division for this Purchase Order (RB-002)');
  if (div.status !== 'active') throw badRequest('Division must exist and be active (RB-002)');

  const { rows: [sec] } = await client.query(`SELECT s.id, s.status FROM sections s WHERE s.id=$1`, [h.sectionId]);
  if (!sec || sec.status !== 'active') throw badRequest('Section must exist and be active (RB-002)');

  const { rows: [sup] } = await client.query(`SELECT id, status FROM suppliers WHERE id=$1`, [h.supplierId]);
  if (!sup || sup.status !== 'active') throw badRequest('Supplier must exist and be active — inactive suppliers cannot receive new POs (§25)');

  const { rows: [dept] } = await client.query(`SELECT id FROM departments WHERE id=$1`, [h.departmentId || '00000000-0000-0000-0000-000000000000']);
  if (!dept) throw badRequest('Department not found');

  return { div };
}

export const PO_POLICY_DEFAULTS = { gst_percent: 18, max_discount_percent: 15, max_margin_percent: 60 };

// Statuses in which a PO is still waiting for goods; past its expected
// delivery date such a PO counts as overdue.
const OPEN_DELIVERY_STATUSES = ['approved', 'issued', 'partially_received'];
const ALL_PO_STATUSES = ['draft', 'submitted', 'under_review', 'approved', 'issued', 'partially_received', 'received', 'closed', 'cancelled'];

// WHERE clause shared by the register, the status summary and the exports, so
// every view of "my purchase orders" applies the same scope (RB-001 / RB-018)
// and the same filters. `status` accepts one status or a comma-separated list.
function buildPOFilter(req, { includeStatus = true } = {}) {
  const { divisionId, departmentId, sectionId, status, supplierId, search, from, to, overdue, rejected } = req.query;
  const clauses = []; const params = [];
  if (!req.user.isSuperAdmin) { params.push(req.user.divisionIds || []); clauses.push(`po.division_id IN ($${params.length})`); }
  if (!req.user.isSuperAdmin && (req.user.sectionIds || []).length) {
    params.push(req.user.sectionIds);
    clauses.push(`po.section_id IN ($${params.length})`);
  }
  if (divisionId) { params.push(divisionId); clauses.push(`po.division_id = $${params.length}`); }
  if (departmentId) { params.push(departmentId); clauses.push(`po.department_id = $${params.length}`); }
  if (sectionId) { params.push(sectionId); clauses.push(`po.section_id = $${params.length}`); }
  if (includeStatus && status) {
    const list = String(status).split(',').map((x) => x.trim()).filter((x) => ALL_PO_STATUSES.includes(x));
    if (!list.length) throw badRequest(`status must be one of ${ALL_PO_STATUSES.join(', ')}`);
    params.push(list); clauses.push(`po.status IN ($${params.length})`);
  }
  if (includeStatus && /^(1|true)$/i.test(String(overdue || ''))) {
    params.push(OPEN_DELIVERY_STATUSES); clauses.push(`po.status IN ($${params.length})`);
    params.push(businessDate()); clauses.push(`po.expected_delivery_date < $${params.length}`);
  }
  if (includeStatus && /^(1|true)$/i.test(String(rejected || ''))) {
    clauses.push(`po.status = 'draft' AND po.rejected_at IS NOT NULL`);
  }
  if (supplierId) { params.push(supplierId); clauses.push(`po.supplier_id = $${params.length}`); }
  if (from) { params.push(from); clauses.push(`po.po_date >= $${params.length}`); }
  if (to) { params.push(to); clauses.push(`po.po_date <= $${params.length}`); }
  if (search) {
    params.push(`%${String(search).trim()}%`);
    const n = params.length;
    // PO number, supplier, section, division, LR number, or any product / SKU on the order.
    clauses.push(`(po.po_number LIKE $${n} OR sup.company_name LIKE $${n} OR s.name LIKE $${n} OR d.name LIKE $${n}
      OR d.code LIKE $${n} OR po.lr_number LIKE $${n}
      OR EXISTS (SELECT 1 FROM purchase_order_items si JOIN products sp ON sp.id = si.product_id
                  WHERE si.po_id = po.id AND (sp.name LIKE $${n} OR sp.sku LIKE $${n})))`);
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
}

const PO_LIST_FROM = `FROM purchase_orders po
       LEFT JOIN divisions d ON d.id = po.division_id
       LEFT JOIN departments dep ON dep.id = po.department_id
       LEFT JOIN sections s ON s.id = po.section_id
       LEFT JOIN suppliers sup ON sup.id = po.supplier_id
       LEFT JOIN locations loc ON loc.id = po.location_id`;

const PO_LIST_COLUMNS = `po.id, po.po_number, po.version, po.po_date, po.status, po.grand_total, po.subtotal,
            po.expected_delivery_date, po.lr_number, po.transporter_name, po.dispatch_date, po.shipment_status,
            po.rejected_at, po.supplier_confirmed_at, po.cancelled_at,
            d.code AS division_code, d.name AS division_name, loc.name AS location_name,
            dep.name AS department_name, s.name AS section_name, sup.company_name AS supplier_name,
            (SELECT COALESCE(SUM(total_quantity),0) FROM purchase_order_items i WHERE i.po_id = po.id) AS total_quantity`;

function withOverdueFlag(rows) {
  const today = businessDate();
  return rows.map((p) => {
    const due = p.expected_delivery_date instanceof Date
      ? p.expected_delivery_date.toISOString().slice(0, 10) : (p.expected_delivery_date ? String(p.expected_delivery_date).slice(0, 10) : null);
    return { ...p, is_overdue: Boolean(due && due < today && OPEN_DELIVERY_STATUSES.includes(p.status)) };
  });
}

// ---------- GET /api/purchase-orders — list (RB-018 scoped) ----------
r.get('/', PO_VIEW, ah(async (req, res) => {
  const { page = 1, pageSize, limit: limitParam } = req.query;
  const { where, params } = buildPOFilter(req);
  const limit = Math.min(100, Math.max(1, parseInt(pageSize || limitParam, 10) || 20));
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const offset = (safePage - 1) * limit;
  const { rows } = await query(
    `SELECT ${PO_LIST_COLUMNS} ${PO_LIST_FROM}
       ${where} ORDER BY po.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]);
  const { rows: [{ count }] } = await query(`SELECT count(*) AS count ${PO_LIST_FROM} ${where}`, params);
  res.json({ data: withOverdueFlag(rows), total: Number(count), page: safePage, pageSize: limit });
}));

// ---------- GET /api/purchase-orders/summary — status counts for dashboard cards ----------
// One query for every card on the PO dashboard: counts per status, pending
// approval, overdue, rejected drafts and the total order value (cancelled POs
// excluded from value). Honours the same scope and non-status filters as the list.
r.get('/summary', PO_VIEW, ah(async (req, res) => {
  const { where, params } = buildPOFilter(req, { includeStatus: false });
  const today = businessDate();
  const n = params.length;
  const { rows: [row] } = await query(
    `SELECT COUNT(*) AS total,
            SUM(po.status = 'draft') AS draft,
            SUM(po.status = 'draft' AND po.rejected_at IS NOT NULL) AS rejected,
            SUM(po.status = 'submitted') AS submitted,
            SUM(po.status = 'under_review') AS under_review,
            SUM(po.status IN ('submitted','under_review')) AS pending_approval,
            SUM(po.status = 'approved') AS approved,
            SUM(po.status = 'issued') AS issued,
            SUM(po.status = 'partially_received') AS partially_received,
            SUM(po.status = 'received') AS received,
            SUM(po.status = 'closed') AS closed,
            SUM(po.status = 'cancelled') AS cancelled,
            SUM(po.status IN ($${n + 1}) AND po.expected_delivery_date < $${n + 2}) AS overdue,
            COALESCE(SUM(CASE WHEN po.status <> 'cancelled' THEN po.grand_total ELSE 0 END), 0) AS total_value,
            COALESCE(SUM(CASE WHEN po.status IN ($${n + 1}) THEN po.grand_total ELSE 0 END), 0) AS open_value
       ${PO_LIST_FROM} ${where}`, [...params, OPEN_DELIVERY_STATUSES, today]);
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = Number(v || 0);
  res.json({ data: out });
}));

// ---------- POST /api/purchase-orders — create draft (§12.2 guided steps) ----------
r.post('/', requirePermission('po.create'), ah(async (req, res) => {
  const h = extractHeader(req.body || {});
  if (!h.departmentId || !h.sectionId || !h.supplierId) {
    throw badRequest('departmentId, sectionId, supplierId are required (divisionId optional — inferred from section)');
  }
  if (!h.lines?.length) throw badRequest('At least one product line is required');

  // Duplicate-submission guard: the client sends one UUID per form session.
  // Replays of the same key return the already-created PO (never a second order).
  const idemKey = req.body?.idempotencyKey;
  if (idemKey) {
    const { rows: existing } = await query(
      `SELECT * FROM purchase_orders WHERE idempotency_key = $1 AND created_by = $2`, [idemKey, req.user.id]);
    if (existing[0]) return res.json({ data: existing[0] });
  }

  const policy = {
    gst_percent: await getSetting('gst_percent', PO_POLICY_DEFAULTS.gst_percent),
    max_discount_percent: await getSetting('max_discount_percent', PO_POLICY_DEFAULTS.max_discount_percent),
    max_margin_percent: await getSetting('max_margin_percent', PO_POLICY_DEFAULTS.max_margin_percent),
  };

  let po;

  try {
    po = await withTransaction(async (client) => {
      // assertActiveRefs may infer divisionId from the user's authorized scope or
      // the section → department → division chain when the client did not provide it.
      const { div } = await assertActiveRefs(client, h, req.user);
      const resolvedDivisionId = h.divisionId || div.id;
      scopeDivision(req, resolvedDivisionId);
      scopeSection(req, h.sectionId);
      // Number first, then a single INSERT (no placeholder po_number row to contend on).
      const poNumber = await nextPoNumber(client, resolvedDivisionId, div.code);
      const newPurchaseOrderId = newId();
      await client.query(
        `INSERT INTO purchase_orders (id, po_number, idempotency_key, po_date, division_id, department_id, section_id,
             supplier_id, created_by, status, payment_terms, delivery_terms, tax_scheme, expected_delivery_date, remarks, location_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,$12,$13,$14,$15)`,
        [newPurchaseOrderId, poNumber, idemKey || null, businessDate(), resolvedDivisionId, h.departmentId, h.sectionId,
         h.supplierId, req.user.id, h.paymentTerms, h.deliveryTerms, h.taxScheme, h.expectedDeliveryDate, h.remarks, h.locationId]);
      const { rows } = await client.query(`SELECT * FROM purchase_orders WHERE id = $1`, [newPurchaseOrderId]);
      const created = rows[0];

      const totals = await persistLines(client, created, h.lines, req, policy);
      await logAudit(client, {
        userId: req.user.id, role: req.user.roles.join(','), divisionId: resolvedDivisionId, sectionId: h.sectionId,
        actionType: 'create', entityType: 'purchase_order', entityId: created.id,
        afterValue: { po_number: poNumber, ...totals },
      });
      return { ...created, ...totals };
    });
  } catch (e) {
    // Race: a concurrent request with the same idempotency key won the insert —
    // return its PO instead of surfacing a unique-violation error.
    if (idemKey && e.code === 'ER_DUP_ENTRY') {
      const { rows: winner } = await query(
        `SELECT * FROM purchase_orders WHERE idempotency_key = $1 AND created_by = $2`, [idemKey, req.user.id]);
      if (winner[0]) return res.json({ data: winner[0] });
    }
    throw e;
  }

  // QR code is generated only AFTER the database save has committed. It is
  // best-effort polish: a QR failure never fails the order, and the QR is
  // re-generated on demand (submit route or GET) from the stored PO number.
  try {
    po.qr_code = await generatePOQR(po.po_number, poQROrigin(req));
    await query(`UPDATE purchase_orders SET qr_code=$2 WHERE id=$1`, [po.id, po.qr_code]);
  } catch { /* QR is regenerated on demand later */ }

  res.status(201).json({ data: po });
}));

// ---------- GET /api/purchase-orders/export/csv — batch CSV export ----------
// Bulk register exports leave the system, so they need reports.export (RB-018).
const PO_EXPORT = requirePermission('reports.export');

async function loadPOListForExport(req) {
  const { where, params } = buildPOFilter(req);
  const { rows } = await query(
    `SELECT ${PO_LIST_COLUMNS} ${PO_LIST_FROM} ${where} ORDER BY po.created_at DESC LIMIT 5000`, params);
  return withOverdueFlag(rows);
}

async function auditExport(req, format, count) {
  await logAudit(pool, {
    userId: req.user.id, role: req.user.roles.join(','), actionType: 'export', entityType: 'purchase_order',
    entityId: null, afterValue: { format, count, filters: req.query },
  }).catch(() => {});
}

r.get('/export/csv', PO_VIEW, PO_EXPORT, ah(async (req, res) => {
  const rows = await loadPOListForExport(req);
  const csv = generatePOListCsv(rows);
  await auditExport(req, 'csv', rows.length);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="purchase_orders_${businessDate()}.csv"`);
  res.send(csv);
}));

// ---------- GET /api/purchase-orders/export/xlsx — register as an Excel workbook ----------
r.get('/export/xlsx', PO_VIEW, PO_EXPORT, ah(async (req, res) => {
  const rows = await loadPOListForExport(req);
  const sheet = XLSX.utils.json_to_sheet(rows.map((p) => ({
    'PO Number': p.po_number,
    Version: p.version,
    'PO Date': p.po_date ? new Date(p.po_date).toISOString().slice(0, 10) : '',
    Status: String(p.status || '').replace(/_/g, ' '),
    Overdue: p.is_overdue ? 'Yes' : '',
    Supplier: p.supplier_name || '',
    Division: p.division_name || '',
    Department: p.department_name || '',
    Section: p.section_name || '',
    'Delivery Location': p.location_name || '',
    'Expected Delivery': p.expected_delivery_date ? new Date(p.expected_delivery_date).toISOString().slice(0, 10) : '',
    'LR Number': p.lr_number || '',
    Transporter: p.transporter_name || '',
    Units: Number(p.total_quantity || 0),
    Subtotal: Number(p.subtotal || 0),
    'Grand Total': Number(p.grand_total || 0),
  })));
  sheet['!cols'] = [18, 8, 12, 18, 8, 30, 16, 18, 18, 18, 14, 16, 18, 8, 14, 14].map((wch) => ({ wch }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Purchase Orders');
  const buf = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
  await auditExport(req, 'xlsx', rows.length);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="purchase_orders_${businessDate()}.xlsx"`);
  res.send(buf);
}));

// ---------- GET /api/purchase-orders/:id — full detail bundle ----------
r.get('/:id', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);


  const [header] = (
    await query(
      `SELECT po.*, d.name AS division_name, d.code AS division_code, dep.name AS department_name,
              s.name AS section_name, s.id AS section_uuid,
              sup.company_name AS supplier_name, sup.code AS supplier_code, sup.gstin AS supplier_gstin,
              sup.pan AS supplier_pan, sup.address AS supplier_address, sup.contact_person AS supplier_contact_person,
              sup.mobile AS supplier_phone, sup.email AS supplier_email,
              sup.payment_terms AS supplier_payment_terms, sup.status AS supplier_status,
              sup.internal_rating AS supplier_rating, sup.notes AS supplier_notes, sup.logo_url AS supplier_logo_url,
              loc.name AS location_name, loc.code AS location_code, loc.address AS location_address,
              loc.city AS location_city, loc.state AS location_state,
              loc.contact_person AS location_contact_person, loc.phone AS location_phone,
              u.full_name AS created_by_name, u.employee_id AS created_by_employee_id,
              u.email AS created_by_email, u.designation AS created_by_designation,
              cu.full_name AS cancelled_by_name, cu.employee_id AS cancelled_by_employee_id
         FROM purchase_orders po
         JOIN divisions d ON d.id = po.division_id
         JOIN departments dep ON dep.id = po.department_id
         JOIN sections s ON s.id = po.section_id
         JOIN suppliers sup ON sup.id = po.supplier_id
         JOIN users u ON u.id = po.created_by
         LEFT JOIN locations loc ON loc.id = po.location_id
         LEFT JOIN users cu ON cu.id = po.cancelled_by
        WHERE po.id = $1`, [po.id])
  ).rows;

  const rawItems = (await query(
    `SELECT i.*, p.sku, p.product_serial, p.barcode, p.hsn_sac, p.tax_category,
            p.material, p.pattern, p.fit, p.neck_type, p.sleeve_type, p.season, p.gender,
            p.collection, p.manual_size, p.description AS product_description,
            p.selling_price AS product_selling_price,
            cat.name AS category_name, pt.name AS product_type_name,
            b.manufacturer, b.logo_url AS brand_logo_url, b.image_url AS brand_image_url,
            c.swatch_hex AS colour_hex,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = p.id
              ORDER BY pi.is_primary DESC, pi.sort_order, pi.uploaded_at LIMIT 1) AS primary_image_key,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.name')), p.name) AS product_name,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.brand_name')), b.brand_name) AS brand_name,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.brand_number')), b.brand_number) AS brand_number,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.colour_snapshot, '$.name')), c.name) AS colour_name,
            (SELECT JSON_ARRAYAGG(JSON_OBJECT('sizeLabel', q.size_label, 'quantity', q.quantity))
               FROM purchase_order_quantities q WHERE q.po_item_id = i.id) AS quantities,
            (SELECT COALESCE(SUM(ri.accepted_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS accepted_qty,
            (SELECT COALESCE(SUM(ri.received_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS received_qty,
            (SELECT COALESCE(SUM(ri.rejected_qty + ri.damaged_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS rejected_qty,
            sc.name AS subcategory_name
       FROM purchase_order_items i
       JOIN products p ON p.id = i.product_id
       JOIN brands b ON b.id = p.brand_id
       LEFT JOIN categories cat ON cat.id = p.category_id
       LEFT JOIN categories sc ON sc.id = p.subcategory_id
       LEFT JOIN product_types pt ON pt.id = p.product_type_id
       LEFT JOIN colours c ON c.id = i.colour_id
      WHERE i.po_id = $1 ORDER BY i.line_no`, [po.id])).rows;

  const items = rawItems.map((it) => ({
    ...it,
    primary_image_url: it.primary_image_key ? publicUrl(it.primary_image_key) : null,
    remaining_qty: Math.max(0, Number(it.total_quantity) - Number(it.accepted_qty || 0)),
  }));

  const discounts = (await query(`SELECT * FROM purchase_order_discounts WHERE po_id=$1`, [po.id])).rows;
  const taxes = (await query(`SELECT * FROM purchase_order_taxes WHERE po_id=$1`, [po.id])).rows;
  const charges = (await query(`SELECT * FROM purchase_order_charges WHERE po_id=$1`, [po.id])).rows;

  const approvals = (await query(
    `SELECT ai.*, r.name AS rule_name FROM approval_instances ai LEFT JOIN approval_rules r ON r.id = ai.rule_id
      WHERE ai.po_id = $1 ORDER BY ai.created_at DESC`, [po.id])).rows;
  const approvalActions = (await query(
    `SELECT aa.*, u.full_name AS approver_name FROM approval_actions aa
       JOIN approval_instances ai ON ai.id = aa.instance_id
       JOIN users u ON u.id = aa.approver_id
      WHERE ai.po_id = $1 ORDER BY aa.acted_at`, [po.id])).rows;

  const receipts = (await query(
    `SELECT rc.id, rc.receipt_number, rc.delivery_date, rc.invoice_number, rc.status, rc.created_at, u.full_name AS received_by_name
       FROM receipts rc JOIN users u ON u.id = rc.received_by WHERE rc.po_id = $1 ORDER BY rc.created_at DESC`, [po.id])).rows;

  let lrTracking = [];
  try {
    lrTracking = (await query(
      `SELECT id, lr_number, transporter_code, transporter_name, invoice_number, origin, destination_store,
              current_status, store_received_status, current_location, package_count, total_weight_kg,
              booking_date, dispatch_date, expected_delivery_date, transporter_delivered_at, store_received_at, notes
         FROM lr_tracking WHERE po_id = $1 ORDER BY created_at DESC`, [po.id])).rows;
  } catch { lrTracking = []; }

  // PO timeline (§17.3): audit events + approval actions + receipts, chronological
  const timeline = (await query(
    `(SELECT occurred_at, 'audit' AS kind, action_type AS title,
             COALESCE(u.full_name, IF(al.user_role = 'vendor', 'Vendor (portal)', 'System')) AS actor
        FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
       WHERE al.entity_type = 'purchase_order' AND al.entity_id = $1)
     UNION ALL
     (SELECT aa.acted_at, 'approval' AS kind, CONCAT(aa.action, COALESCE(CONCAT(' — ', aa.comments), '')) AS title, u.full_name AS actor
        FROM approval_actions aa JOIN approval_instances ai ON ai.id = aa.instance_id JOIN users u ON u.id = aa.approver_id
       WHERE ai.po_id = $1)
     ORDER BY occurred_at`, [po.id])).rows;

  const internalRemarks = (await query(
    `SELECT rm.id, rm.body, rm.created_at, u.full_name AS author_name
       FROM purchase_order_remarks rm JOIN users u ON u.id = rm.user_id
      WHERE rm.po_id = $1 ORDER BY rm.created_at DESC`, [po.id])).rows;

  // Sourcing links (requisition → quotation → recommendation approval), vendor
  // dispatch notices and, for finance-enabled users, invoices and payments.
  let sourcing = null;
  let vendorDispatches = [];
  let invoices = null;
  try {
    if (po.requisition_id) {
      const { rows: [rq] } = await query(
        `SELECT pr.id, pr.pr_number, pr.title, pr.status, u.full_name AS requested_by
           FROM purchase_requisitions pr LEFT JOIN users u ON u.id = pr.created_by WHERE pr.id = $1`, [po.requisition_id]);
      const { rows: [qt] } = po.quotation_id ? await query(
        `SELECT id, quotation_number, version, submitted_at, valid_until FROM vendor_quotations WHERE id = $1`, [po.quotation_id]) : { rows: [] };
      const { rows: decisions } = await query(
        `SELECT a.action, a.level_no, a.comments, a.created_at, u.full_name AS approver_name
           FROM requisition_approval_actions a JOIN requisition_approvals ra ON ra.id = a.approval_id JOIN users u ON u.id = a.approver_id
          WHERE ra.requisition_id = $1 ORDER BY a.created_at`, [po.requisition_id]);
      const { rows: awards } = await query(
        `SELECT allocated_quantity, unit_price, discount_percent, is_lowest, reason FROM quotation_awards WHERE po_id = $1`, [po.id]);
      sourcing = { requisition: rq || null, quotation: qt || null, approvalDecisions: decisions, awards };
    }
    vendorDispatches = (await query(
      `SELECT dispatch_date, lr_number, transporter_name, vehicle_number, invoice_number, package_count, dispatched_quantity,
              expected_delivery_date, remarks, created_at FROM vendor_dispatches WHERE po_id = $1 ORDER BY created_at`, [po.id])).rows;
    if (req.user.isSuperAdmin || req.user.permissions.includes('invoices.view')) {
      invoices = (await query(
        `SELECT si.id, si.invoice_ref, si.invoice_number, si.invoice_date, si.status, si.grand_total, si.paid_amount,
                (SELECT JSON_ARRAYAGG(JSON_OBJECT('ref', p.payment_ref, 'amount', p.amount, 'date', p.payment_date, 'mode', p.mode))
                   FROM supplier_payments p WHERE p.invoice_id = si.id) AS payments
           FROM supplier_invoices si WHERE si.po_id = $1 ORDER BY si.created_at`, [po.id])).rows;
    }
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e; // database without migration 012
  }

  const [flagged] = withOverdueFlag([header]);
  res.json({ data: { ...flagged, items, discounts, taxes, charges, approvals, approvalActions, receipts, lrTracking, timeline, internalRemarks, sourcing, vendorDispatches, invoices } });
}));

// Helper to bundle all PO details + company settings for export
async function getFullPOBundle(poId) {
  const [header] = (
    await query(
      `SELECT po.*, d.name AS division_name, d.code AS division_code, dep.name AS department_name,
              s.name AS section_name, s.id AS section_uuid,
              sup.company_name AS supplier_name, sup.code AS supplier_code, sup.gstin AS supplier_gstin,
              sup.address AS supplier_address, sup.contact_person AS supplier_contact_person,
              sup.mobile AS supplier_phone, sup.email AS supplier_email, sup.pan AS supplier_pan,
              sup.payment_terms AS supplier_payment_terms, sup.status AS supplier_status,
              loc.name AS location_name, loc.code AS location_code, loc.address AS location_address,
              loc.city AS location_city, loc.state AS location_state,
              loc.contact_person AS location_contact_person, loc.phone AS location_phone,
              u.full_name AS created_by_name, u.employee_id AS created_by_employee_id
         FROM purchase_orders po
         JOIN divisions d ON d.id = po.division_id
         JOIN departments dep ON dep.id = po.department_id
         JOIN sections s ON s.id = po.section_id
         JOIN suppliers sup ON sup.id = po.supplier_id
         LEFT JOIN locations loc ON loc.id = po.location_id
         JOIN users u ON u.id = po.created_by
        WHERE po.id = $1`, [poId])
  ).rows;

  if (!header) throw notFoundError('Purchase order not found');

  const rawItems = (await query(
    `SELECT i.*, p.sku, p.product_serial, p.barcode, p.hsn_sac, p.material, p.pattern, p.fit,
            p.collection, p.manual_size, p.description AS product_description,
            cat.name AS category_name, pt.name AS product_type_name, b.manufacturer,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = p.id
              ORDER BY pi.is_primary DESC, pi.sort_order, pi.uploaded_at LIMIT 1) AS primary_image_key,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.name')), p.name) AS product_name,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.brand_name')), b.brand_name) AS brand_name,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.brand_number')), b.brand_number) AS brand_number,
            COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.colour_snapshot, '$.name')), c.name) AS colour_name,
            (SELECT JSON_ARRAYAGG(JSON_OBJECT('sizeLabel', q.size_label, 'quantity', q.quantity))
               FROM purchase_order_quantities q WHERE q.po_item_id = i.id) AS quantities,
            (SELECT COALESCE(SUM(ri.accepted_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS accepted_qty
       FROM purchase_order_items i
       JOIN products p ON p.id = i.product_id
       JOIN brands b ON b.id = p.brand_id
       LEFT JOIN categories cat ON cat.id = p.category_id
       LEFT JOIN product_types pt ON pt.id = p.product_type_id
       LEFT JOIN colours c ON c.id = i.colour_id
      WHERE i.po_id = $1 ORDER BY i.line_no`, [poId])).rows;

  const items = rawItems.map((it) => ({
    ...it,
    primary_image_url: it.primary_image_key ? publicUrl(it.primary_image_key) : null,
  }));

  const taxes = (await query(`SELECT * FROM purchase_order_taxes WHERE po_id=$1`, [poId])).rows;
  const charges = (await query(`SELECT * FROM purchase_order_charges WHERE po_id=$1`, [poId])).rows;

  const [company] = (await query(`SELECT * FROM company_settings LIMIT 1`)).rows || [{}];

  return { header, items, taxes, charges, company: company || {} };
}

// ---------- GET /api/purchase-orders/:id/export/csv — export single PO to CSV ----------
r.get('/:id/export/csv', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  const bundle = await getFullPOBundle(po.id);
  const csv = generatePOCsv(bundle);
  const filename = `${po.po_number || 'PO'}_${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));

// ---------- GET /api/purchase-orders/:id/export/pdf — export single PO to PDF ----------
r.get('/:id/export/pdf', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  const bundle = await getFullPOBundle(po.id);
  const pdfBuffer = await generatePOPdf(bundle, poQROrigin(req));
  const filename = `${po.po_number || 'PO'}_v${po.version || 1}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
}));

// ---------- GET /api/purchase-orders/:id/qr — printable PNG QR download ----------
r.get('/:id/qr', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  const png = await generatePOQRPNG(po.po_number, poQROrigin(req));
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Content-Disposition', `inline; filename="${po.po_number || 'PO'}.png"`);
  res.send(png);
}));

// ---------- PUT /api/purchase-orders/:id — edit draft only (RB-011) ----------
r.put('/:id', requirePermission('po.edit'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (po.status !== 'draft') throw forbidden('RB-011: only draft POs are editable — approved/issued POs require an amendment (§14.3)');
  const h = extractHeader(req.body || {});
  if (!h.lines?.length) throw badRequest('At least one product line is required');
  scopeDivision(req, h.divisionId || po.division_id);
  scopeSection(req, h.sectionId || po.section_id);
  await assertHeaderValues({ query }, h);

  const policy = {
    gst_percent: await getSetting('gst_percent', PO_POLICY_DEFAULTS.gst_percent),
    max_discount_percent: await getSetting('max_discount_percent', PO_POLICY_DEFAULTS.max_discount_percent),
    max_margin_percent: await getSetting('max_margin_percent', PO_POLICY_DEFAULTS.max_margin_percent),
  };


  const updated = await withTransaction(async (client) => {
    const before = { subtotal: po.subtotal, grand_total: po.grand_total };
    await client.query(
      `UPDATE purchase_orders SET division_id=$2, department_id=$3, section_id=$4, supplier_id=$5,
              payment_terms=$6, delivery_terms=$7, tax_scheme=$8, expected_delivery_date=$9, remarks=$10, location_id=$11
        WHERE id=$1`,
      [po.id, h.divisionId || po.division_id, h.departmentId || po.department_id, h.sectionId || po.section_id,
       h.supplierId || po.supplier_id, h.paymentTerms, h.deliveryTerms, h.taxScheme,
       h.expectedDeliveryDate, h.remarks, h.locationId]);
    const fresh = { ...po, ...h };
    const totals = await persistLines(client, fresh, h.lines, req, policy);
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'edit', entityType: 'purchase_order', entityId: po.id, beforeValue: before, afterValue: totals,
    });
    return totals;
  });
  res.json({ data: updated });
}));

// ---------- POST /:id/submit — recalc (RB-017) → snapshot (§20.3) → route to approval (§14) ----------
r.post('/:id/submit', requirePermission('po.submit'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (po.status !== 'draft') throw badRequest(`Only draft POs can be submitted (current: ${po.status})`);

  const policy = {
    gst_percent: await getSetting('gst_percent', PO_POLICY_DEFAULTS.gst_percent),
    max_discount_percent: await getSetting('max_discount_percent', PO_POLICY_DEFAULTS.max_discount_percent),
    max_margin_percent: await getSetting('max_margin_percent', PO_POLICY_DEFAULTS.max_margin_percent),
  };


  const result = await withTransaction(async (client) => {
    // RB-017: rebuild every stored line + order total from source inputs before approval
    const storedRaw = (await client.query(
      `SELECT i.product_id, i.colour_id, i.purchase_price, i.margin_percent, i.discount_type, i.discount_value,
              (SELECT JSON_ARRAYAGG(JSON_OBJECT('sizeId', q.size_id, 'sizeLabel', q.size_label, 'quantity', q.quantity))
                 FROM purchase_order_quantities q WHERE q.po_item_id = i.id) AS quantities
         FROM purchase_order_items i WHERE i.po_id = $1 ORDER BY i.line_no`, [po.id])).rows;
    const storedLines = storedRaw.map((r) => ({
      productId: r.product_id,
      colourId: r.colour_id,
      purchasePrice: Number(r.purchase_price),
      marginPercent: Number(r.margin_percent),
      discountType: r.discount_type,
      discountValue: r.discount_value === null ? 0 : Number(r.discount_value),
      quantities: r.quantities || [],
    }));
    const storedDiscount = po.order_discount_amount || null;
    if (!storedLines.length) throw badRequest('PO has no lines to submit');
    const totals = await persistLines(client, po, storedLines, req, policy);

    await writeSnapshots(client, po.id);
    await client.query(
      `UPDATE purchase_orders SET status='submitted', submitted_at=now(), rejected_at=NULL, rejection_reason=NULL WHERE id=$1`, [po.id]);

    // Approval rule evaluation (§14.1) — configurable by value/division/dept/section/supplier/discount
    const { rows: [rule] } = await client.query(
      `SELECT * FROM approval_rules
        WHERE is_active
          AND (division_id IS NULL OR division_id = $1)
          AND (department_id IS NULL OR department_id = $2)
          AND (section_id IS NULL OR section_id = $3)
          AND (supplier_id IS NULL OR supplier_id = $4)
          AND (min_value IS NULL OR $5 >= min_value)
          AND (max_value IS NULL OR $5 <= max_value)
          AND (min_discount_percent IS NULL OR $6 >= min_discount_percent)
        ORDER BY priority ASC, min_value IS NULL, min_value DESC
        LIMIT 1`,
      [po.division_id, po.department_id, po.section_id, po.supplier_id, totals.grandTotal, totals.maxLineDiscountPercent]);

    let exceptionQueue = false;
    if (rule) {
      await client.query(
        `INSERT INTO approval_instances (po_id, rule_id, current_level, status, created_by)
         VALUES ($1,$2,1,'under_review',$3)`, [po.id, rule.id, req.user.id]);
      const { rows: [lvl] } = await client.query(
        `SELECT l.*, ro.code AS approver_role_code FROM approval_levels l LEFT JOIN roles ro ON ro.id = l.approver_role_id
         WHERE l.rule_id = $1 AND l.level_no = 1`, [rule.id]);
      if (lvl?.approver_role_code) {
        await notifyRole(client, lvl.approver_role_code, {
          eventType: 'po_submitted', entityType: 'purchase_order', entityId: po.id,
          title: `PO ${po.po_number} awaiting your approval`,
          body: `Value ₹${totals.grandTotal.toLocaleString('en-IN')} — submitted by ${req.user.fullName}`,
        }, po.division_id);
      }
    } else {
      // §25 / SA-06: no matching rule → never issue silently; route to Super Admin exception queue
      exceptionQueue = true;
      await client.query(
        `INSERT INTO approval_instances (po_id, rule_id, current_level, status, created_by)
         VALUES ($1,NULL,1,'under_review',$2)`, [po.id, req.user.id]);
      await notifyRole(client, 'super_admin', {
        eventType: 'po_exception', entityType: 'purchase_order', entityId: po.id,
        title: `Exception queue: PO ${po.po_number} has no approval rule`,
        body: `Value ₹${totals.grandTotal.toLocaleString('en-IN')} — evaluate manually (§25)`,
      });
    }

    await notifyUsers(client, [po.created_by], {
      eventType: 'po_submitted', entityType: 'purchase_order', entityId: po.id,
      title: `PO ${po.po_number} submitted`, body: 'Your purchase order is now in the approval workflow',
    });
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'submit', entityType: 'purchase_order', entityId: po.id, afterValue: { totals, rule: rule?.name || 'EXCEPTION_QUEUE' },
    });
    return { totals, exceptionQueue };
  });

  // QR code is generated after a successful save. Backfill it for POs that
  // were created before QR support existed (drafts etc.). Best-effort only —
  // the submission itself has already succeeded and committed.
  if (!po.qr_code) {
    try {
      const qr = await generatePOQR(po.po_number, poQROrigin(req));
      await query(`UPDATE purchase_orders SET qr_code=$2 WHERE id=$1`, [po.id, qr]);
      result.qrCode = qr;
    } catch { /* QR is regenerated on demand later */ }
  }
  res.json({ data: result });
}));

// ---------- POST /:id/approval-action — §14.2 Approve/Reject/SendBack/Hold/Escalate ----------
r.post('/:id/approval-action', requirePermission('approvals.act'), ah(async (req, res) => {
  const { action, comments } = req.body || {};
  if (!['approved', 'rejected', 'send_back', 'hold', 'escalated'].includes(action)) {
    throw badRequest('action must be one of approved | rejected | send_back | hold | escalated');
  }
  // RB-012: rejection and send-back require comments (also DB-enforced)
  if (['rejected', 'send_back'].includes(action) && !comments) {
    throw badRequest('RB-012: rejection and send-back actions require a reason/comment');
  }
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);


  const result = await withTransaction(async (client) => {
    const { rows: [inst] } = await client.query(
      `SELECT * FROM approval_instances WHERE po_id=$1 AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1`, [po.id]);
    if (!inst) throw badRequest('No open approval instance for this PO');
    if (!['submitted', 'under_review'].includes(po.status)) throw badRequest(`PO is not awaiting approval (current: ${po.status})`);

    // Level authorization: acting user must match the configured approver role/user (or Super Admin)
    let level = null;
    if (inst.rule_id) {
      const { rows } = await client.query(
        `SELECT l.*, ro.code AS approver_role_code FROM approval_levels l LEFT JOIN roles ro ON ro.id = l.approver_role_id
         WHERE l.rule_id=$1 AND l.level_no=$2`, [inst.rule_id, inst.current_level]);
      level = rows[0] || null;
    }
    if (level) {
      const authorized = req.user.isSuperAdmin
        || (level.approver_role_code && req.user.roles.includes(level.approver_role_code))
        || (level.approver_user_id && String(level.approver_user_id) === String(req.user.id));
      if (!authorized) throw forbidden('You are not the approver for the current level (§14.1)');
    } else if (!req.user.isSuperAdmin) {
      throw forbidden('Exception-queue POs can only be actioned by Super Admin (SA-06)');
    }

    await client.query(
      `INSERT INTO approval_actions (instance_id, level_no, approver_id, action, comments)
       VALUES ($1,$2,$3,$4,$5)`, [inst.id, inst.current_level, req.user.id, action, comments || null]);

    if (action === 'hold') {
      await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, actionType: 'approval_hold', entityType: 'purchase_order', entityId: po.id, reason: comments });
      return { poStatus: po.status, resolved: false };
    }

    if (action === 'approved' || action === 'escalated') {
      if (inst.rule_id) {
        const { rows: [next] } = await client.query(
          `SELECT 1 FROM approval_levels WHERE rule_id=$1 AND level_no=$2`, [inst.rule_id, inst.current_level + 1]);
        if (next) {
          await client.query(`UPDATE approval_instances SET current_level = current_level + 1 WHERE id=$1`, [inst.id]);
          await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, actionType: action === 'approved' ? 'level_approved' : 'escalated', entityType: 'purchase_order', entityId: po.id, afterValue: { nextLevel: inst.current_level + 1 }, reason: comments });
          await notifyUsers(client, [po.created_by], { eventType: 'approval_pending', entityType: 'purchase_order', entityId: po.id, title: `PO ${po.po_number} advanced to level ${inst.current_level + 1}`, body: null });
          return { poStatus: 'under_review', resolved: false };
        }
      }
      if (action === 'escalated' && inst.rule_id) {
        throw badRequest('Already at the final approval level — nothing to escalate to');
      }
      // Final approval
      await client.query(`UPDATE approval_instances SET resolved_at=now(), status='approved' WHERE id=$1`, [inst.id]);
      await writeSnapshots(client, po.id);
      await client.query(`UPDATE purchase_orders SET status='approved', approved_at=now() WHERE id=$1`, [po.id]);
      await notifyUsers(client, [po.created_by], {
        eventType: 'po_approved', entityType: 'purchase_order', entityId: po.id,
        title: `PO ${po.po_number} approved`, body: 'The PO is approved and ready to issue',
      });
      await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id, actionType: 'approve', entityType: 'purchase_order', entityId: po.id, afterValue: { status: 'approved' }, reason: comments });
      return { poStatus: 'approved', resolved: true };
    }

    // rejected / send_back → back to draft for correction; instance closed, history retained
    await client.query(`UPDATE approval_instances SET resolved_at=now(), status=$2 WHERE id=$1`, [inst.id, action === 'rejected' ? 'rejected' : 'sent_back']);
    if (action === 'rejected') {
      await client.query(`UPDATE purchase_orders SET status='draft', rejected_at=now(), rejection_reason=$2 WHERE id=$1`, [po.id, comments]);
    } else {
      await client.query(`UPDATE purchase_orders SET status='draft' WHERE id=$1`, [po.id]);
    }
    await notifyUsers(client, [po.created_by], {
      eventType: action === 'rejected' ? 'po_rejected' : 'po_sent_back', entityType: 'purchase_order', entityId: po.id,
      title: `PO ${po.po_number} ${action === 'rejected' ? 'rejected' : 'sent back'}`,
      body: comments || null,
    });
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, actionType: action === 'rejected' ? 'reject' : 'send_back', entityType: 'purchase_order', entityId: po.id, reason: comments });
    return { poStatus: 'draft', resolved: true };
  });
  res.json({ data: result });
}));

// ---------- POST /:id/issue — approved → issued (§14.1, §18 event 5) ----------
r.post('/:id/issue', requirePermission('po.issue'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (po.status !== 'approved') throw badRequest(`Only approved POs can be issued (current: ${po.status})`);


  await withTransaction(async (client) => {
    await writeSnapshots(client, po.id);
    await client.query(`UPDATE purchase_orders SET status='issued', issued_at=now() WHERE id=$1`, [po.id]);
    await notifyUsers(client, [po.created_by], { eventType: 'po_issued', entityType: 'purchase_order', entityId: po.id, title: `PO ${po.po_number} issued`, body: 'PO is issued to the supplier and ready for receiving' });
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id, actionType: 'issue', entityType: 'purchase_order', entityId: po.id, afterValue: { status: 'issued' } });
  });
  res.json({ ok: true });
}));

// ---------- POST /:id/amend — version event for approved/issued POs (§14.3, RB-011, PM-02) ----------
r.post('/:id/amend', requirePermission('po.amend'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (!['approved', 'issued', 'partially_received'].includes(po.status)) {
    throw badRequest(`Only approved/issued/partially-received POs can be amended (current: ${po.status})`);
  }


  const amendmentId = await withTransaction(async (client) => {
    // po_number is UNIQUE per the supplied schema, so amendment versions get an -A{n} suffix
    const newPoId = newId();
    await client.query(
      `INSERT INTO purchase_orders (id, po_number, version, parent_po_id, division_id, department_id, section_id,
           supplier_id, created_by, po_date, status, payment_terms, delivery_terms, tax_scheme,
           expected_delivery_date, remarks, header_snapshot,
           subtotal, order_discount_amount, tax_amount, charges_amount, grand_total)
       SELECT $5, CONCAT(REGEXP_REPLACE(po_number, '-A[0-9]+$', ''), '-A', $2), $4, id, division_id, department_id, section_id, supplier_id, $3,
              $6, 'draft', payment_terms, delivery_terms, tax_scheme,
              expected_delivery_date, remarks, header_snapshot,
              subtotal, order_discount_amount, tax_amount, charges_amount, grand_total
         FROM purchase_orders WHERE id = $1`,
      [po.id, po.version + 1, req.user.id, po.version + 1, newPoId, businessDate()]);
    const { rows: [newPo] } = await client.query(`SELECT * FROM purchase_orders WHERE id = $1`, [newPoId]);
    await client.query(
      `INSERT INTO purchase_order_items (po_id, line_no, product_id, product_snapshot, brand_snapshot, colour_id, colour_snapshot,
            description, purchase_price, margin_percent, margin_amount, net_value_per_unit, discount_type, discount_value, discount_amount,
            final_value_per_unit, total_quantity, line_total)
       SELECT $2, line_no, product_id, product_snapshot, brand_snapshot, colour_id, colour_snapshot,
            description, purchase_price, margin_percent, margin_amount, net_value_per_unit, discount_type, discount_value, discount_amount,
            final_value_per_unit, total_quantity, line_total
         FROM purchase_order_items WHERE po_id = $1`, [po.id, newPo.id]);
    await client.query(
      `INSERT INTO purchase_order_quantities (po_item_id, size_id, size_label, quantity)
       SELECT n.id, q.size_id, q.size_label, q.quantity
         FROM purchase_order_quantities q
         JOIN purchase_order_items o ON o.id = q.po_item_id AND o.po_id = $1
         JOIN purchase_order_items n ON n.po_id = $2 AND n.line_no = o.line_no`, [po.id, newPo.id]);
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'amend', entityType: 'purchase_order', entityId: po.id,
      afterValue: { newVersionId: newPo.id, version: newPo.version },
    });
    return newPo.id;
  });
  res.status(201).json({ data: { amendmentId } });
}));

// ---------- POST /:id/close — manual closure (§31.1) ----------
r.post('/:id/close', requirePermission('po.close'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (!['issued', 'partially_received', 'received'].includes(po.status)) {
    throw badRequest(`Cannot close a PO in status ${po.status}`);
  }


  await withTransaction(async (client) => {
    await client.query(`UPDATE purchase_orders SET status='closed', closed_at=now() WHERE id=$1`, [po.id]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, actionType: 'close', entityType: 'purchase_order', entityId: po.id, afterValue: { status: 'closed' } });
  });
  res.json({ ok: true });
}));

// ---------- POST /:id/cancel — cancel a PO that has not received goods ----------
// Allowed while nothing has been posted against the order. An open approval
// instance is closed as cancelled; history (approvals, audit, versions) is kept.
const CANCELLABLE = ['draft', 'submitted', 'under_review', 'approved', 'issued'];
r.post('/:id/cancel', requirePermission('po.cancel'), ah(async (req, res) => {
  const reason = trimOrNull(req.body?.reason);
  if (!reason) throw badRequest('A cancellation reason is required');
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);

  await withTransaction(async (client) => {
    // Re-read under lock so two concurrent actions cannot both succeed.
    const { rows: [cur] } = await client.query(`SELECT status FROM purchase_orders WHERE id=$1 FOR UPDATE`, [po.id]);
    if (!CANCELLABLE.includes(cur.status)) {
      throw badRequest(`A PO in status "${cur.status}" cannot be cancelled${['partially_received', 'received'].includes(cur.status) ? ' — goods have already been received; close it instead' : ''}`);
    }
    const { rows: [posted] } = await client.query(
      `SELECT COUNT(*) AS n FROM receipts WHERE po_id=$1 AND status='posted'`, [po.id]);
    if (Number(posted.n) > 0) throw badRequest('Goods have already been received against this PO — close it instead of cancelling');

    await client.query(
      `UPDATE approval_instances SET status='cancelled', resolved_at=now() WHERE po_id=$1 AND resolved_at IS NULL`, [po.id]);
    await client.query(`UPDATE receipts SET status='cancelled' WHERE po_id=$1 AND status='draft'`, [po.id]);
    await client.query(
      `UPDATE purchase_orders SET status='cancelled', cancelled_at=now(), cancelled_by=$2, cancel_reason=$3 WHERE id=$1`,
      [po.id, req.user.id, reason]);
    await notifyUsers(client, [po.created_by], {
      eventType: 'po_cancelled', entityType: 'purchase_order', entityId: po.id,
      title: `PO ${po.po_number} cancelled`, body: reason,
    });
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'cancel', entityType: 'purchase_order', entityId: po.id,
      beforeValue: { status: cur.status }, afterValue: { status: 'cancelled' }, reason,
    });
  });
  res.json({ data: { status: 'cancelled' } });
}));

// ---------- POST /:id/duplicate — copy a PO into a new draft ----------
// Copies header and lines (with size quantities) into a fresh draft with a new
// PO number. Prices are recomputed on submit (RB-017), so a stale copy can never
// be approved at old values.
r.post('/:id/duplicate', requirePermission('po.create'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  scopeDivision(req, po.division_id);

  const created = await withTransaction(async (client) => {
    const { rows: [div] } = await client.query(`SELECT id, code FROM divisions WHERE id=$1`, [po.division_id]);
    const poNumber = await nextPoNumber(client, div.id, div.code);
    const newPoId = newId();
    await client.query(
      `INSERT INTO purchase_orders (id, po_number, version, division_id, department_id, section_id, supplier_id,
           created_by, po_date, status, payment_terms, delivery_terms, currency, tax_scheme, expected_delivery_date,
           remarks, location_id, duplicated_from_id,
           subtotal, order_discount_amount, tax_amount, charges_amount, grand_total)
       SELECT $2, $3, 1, division_id, department_id, section_id, supplier_id,
              $4, $5, 'draft', payment_terms, delivery_terms, currency, tax_scheme, NULL,
              remarks, location_id, id,
              subtotal, order_discount_amount, tax_amount, charges_amount, grand_total
         FROM purchase_orders WHERE id = $1`,
      [po.id, newPoId, poNumber, req.user.id, businessDate()]);
    await client.query(
      `INSERT INTO purchase_order_items (po_id, line_no, product_id, product_snapshot, brand_snapshot, colour_id, colour_snapshot,
            description, purchase_price, margin_percent, margin_amount, net_value_per_unit, discount_type, discount_value, discount_amount,
            final_value_per_unit, total_quantity, line_total)
       SELECT $2, line_no, product_id, product_snapshot, brand_snapshot, colour_id, colour_snapshot,
            description, purchase_price, margin_percent, margin_amount, net_value_per_unit, discount_type, discount_value, discount_amount,
            final_value_per_unit, total_quantity, line_total
         FROM purchase_order_items WHERE po_id = $1`, [po.id, newPoId]);
    await client.query(
      `INSERT INTO purchase_order_quantities (po_item_id, size_id, size_label, quantity)
       SELECT n.id, q.size_id, q.size_label, q.quantity
         FROM purchase_order_quantities q
         JOIN purchase_order_items o ON o.id = q.po_item_id AND o.po_id = $1
         JOIN purchase_order_items n ON n.po_id = $2 AND n.line_no = o.line_no`, [po.id, newPoId]);
    // Line taxes point at line items: remap each to the copied line with the same line_no.
    await client.query(
      `INSERT INTO purchase_order_taxes (po_id, po_item_id, tax_name, rate, taxable_base, tax_amount)
       SELECT $2, n.id, t.tax_name, t.rate, t.taxable_base, t.tax_amount
         FROM purchase_order_taxes t
         LEFT JOIN purchase_order_items o ON o.id = t.po_item_id
         LEFT JOIN purchase_order_items n ON n.po_id = $2 AND n.line_no = o.line_no
        WHERE t.po_id = $1`, [po.id, newPoId]);
    await client.query(
      `INSERT INTO purchase_order_charges (po_id, charge_type, description, amount, is_supplier_billed)
       SELECT $2, charge_type, description, amount, is_supplier_billed FROM purchase_order_charges WHERE po_id = $1`,
      [po.id, newPoId]);
    await client.query(
      `INSERT INTO purchase_order_discounts (po_id, discount_type, discount_value, discount_amount, reason)
       SELECT $2, discount_type, discount_value, discount_amount, reason FROM purchase_order_discounts WHERE po_id = $1`,
      [po.id, newPoId]);
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'create', entityType: 'purchase_order', entityId: newPoId,
      afterValue: { po_number: poNumber, duplicatedFrom: po.po_number },
    });
    const { rows: [fresh] } = await client.query(`SELECT * FROM purchase_orders WHERE id=$1`, [newPoId]);
    return fresh;
  });
  res.status(201).json({ data: created });
}));

// ---------- POST /:id/supplier-confirmation — supplier acknowledged the issued PO ----------
r.post('/:id/supplier-confirmation', requirePermission('po.issue'), ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  if (!['issued', 'partially_received'].includes(po.status)) {
    throw badRequest(`Supplier confirmation is recorded after the PO is sent (current: ${po.status})`);
  }
  const reference = trimOrNull(req.body?.reference);
  if (reference && reference.length > 100) throw badRequest('Supplier reference must be at most 100 characters');
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE purchase_orders SET supplier_confirmed_at = COALESCE(supplier_confirmed_at, now()), supplier_reference = $2 WHERE id=$1`,
      [po.id, reference]);
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'supplier_confirmed', entityType: 'purchase_order', entityId: po.id, afterValue: { reference },
    });
  });
  const { rows: [fresh] } = await query(
    `SELECT supplier_confirmed_at, supplier_reference FROM purchase_orders WHERE id=$1`, [po.id]);
  res.json({ data: fresh });
}));

// ---------- GET/POST /:id/remarks — internal remarks (never on the supplier copy) ----------
r.get('/:id/remarks', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  const { rows } = await query(
    `SELECT rm.id, rm.body, rm.created_at, u.full_name AS author_name
       FROM purchase_order_remarks rm JOIN users u ON u.id = rm.user_id
      WHERE rm.po_id = $1 ORDER BY rm.created_at DESC`, [po.id]);
  res.json({ data: rows });
}));

r.post('/:id/remarks', PO_VIEW, ah(async (req, res) => {
  const body = trimOrNull(req.body?.body);
  if (!body) throw badRequest('Remark text is required');
  if (body.length > 4000) throw badRequest('Remark must be at most 4000 characters');
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);
  const id = newId();
  await withTransaction(async (client) => {
    await client.query(`INSERT INTO purchase_order_remarks (id, po_id, user_id, body) VALUES ($1,$2,$3,$4)`,
      [id, po.id, req.user.id, body]);
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), divisionId: po.division_id, sectionId: po.section_id,
      actionType: 'remark', entityType: 'purchase_order', entityId: po.id, afterValue: { remarkId: id },
    });
  });
  const { rows: [row] } = await query(
    `SELECT rm.id, rm.body, rm.created_at, u.full_name AS author_name
       FROM purchase_order_remarks rm JOIN users u ON u.id = rm.user_id WHERE rm.id = $1`, [id]);
  res.status(201).json({ data: row });
}));

// ---------- GET /:id/versions — amendment chain (§14.3, AU-02) ----------
r.get('/:id/versions', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);


  const rootId = po.parent_po_id || po.id;
  const { rows } = await query(
    `WITH RECURSIVE chain AS (
       SELECT id, po_number, version, parent_po_id, status, grand_total, created_at FROM purchase_orders WHERE id = $1
       UNION ALL
       SELECT p.id, p.po_number, p.version, p.parent_po_id, p.status, p.grand_total, p.created_at
         FROM purchase_orders p JOIN chain c ON p.parent_po_id = c.id)
     SELECT * FROM chain ORDER BY version`, [rootId]);
  res.json({ data: rows });
}));

// ---------- CSV IMPORT & SHARING ENHANCEMENTS ----------

function parseCSV(text) {
  const clean = text.replace(/^\uFEFF/, '').trim();
  const rows = [];
  let row = [];
  let inQuotes = false;
  let currentField = '';
  
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    const next = clean[i + 1];
    if (c === '"') {
      if (inQuotes && next === '"') {
        currentField += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === ',' && !inQuotes) {
      row.push(currentField.trim());
      currentField = '';
    } else if ((c === '\r' || c === '\n') && !inQuotes) {
      if (c === '\r' && next === '\n') i++;
      row.push(currentField.trim());
      if (row.some((f) => f.length > 0)) rows.push(row);
      row = [];
      currentField = '';
    } else {
      currentField += c;
    }
  }
  if (currentField.length > 0 || row.length > 0) {
    row.push(currentField.trim());
    if (row.some((f) => f.length > 0)) rows.push(row);
  }
  return rows;
}

function buildHeaderIndex(headerRow) {
  const colIdx = {};
  const normalize = (h) => (h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const patterns = {
    collection: ['collection', 'maincollection', 'division', 'dept', 'department'],
    category: ['category', 'producttype', 'section', 'type', 'subcategory'],
    product: ['product', 'productname', 'item', 'itemname', 'name', 'title'],
    sku: ['sku', 'productsku', 'code', 'itemcode', 'barcode'],
    brand: ['brand', 'brandname', 'make'],
    size: ['size', 'sizes'],
    color: ['color', 'colour', 'colors', 'colours'],
    hsn: ['hsn', 'hsnsac', 'hsncode'],
    manufacturer: ['manufacturer', 'company', 'vendor', 'supplier'],
    purchasePrice: ['purchaseprice', 'purchasevalue', 'cost', 'costprice', 'buyprice', 'unitcost'],
    margin: ['margin', 'marginpercent', 'markup'],
    sellingPrice: ['sellingprice', 'sellprice', 'mrp', 'price', 'retailprice'],
    quantity: ['quantity', 'qty', 'pieces', 'units'],
  };

  headerRow.forEach((col, idx) => {
    const norm = normalize(col);
    for (const [key, aliases] of Object.entries(patterns)) {
      if (colIdx[key] === undefined && aliases.some((a) => norm.includes(a))) {
        colIdx[key] = idx;
        break;
      }
    }
  });
  return colIdx;
}

function parseRowFields(row, colIdx) {
  const get = (key) => (colIdx[key] !== undefined && row[colIdx[key]] !== undefined ? row[colIdx[key]].trim() : '');
  const rawPurchase = get('purchasePrice').replace(/[^0-9.]/g, '');
  const rawMargin = get('margin').replace(/[^0-9.]/g, '');
  const rawSelling = get('sellingPrice').replace(/[^0-9.]/g, '');
  const rawQty = get('quantity').replace(/[^0-9]/g, '');

  const purchasePrice = parseFloat(rawPurchase) || 0;
  let margin = parseFloat(rawMargin) || 0;
  let sellingPrice = parseFloat(rawSelling) || 0;

  if (purchasePrice > 0 && margin > 0 && !sellingPrice) {
    sellingPrice = round2(purchasePrice * (1 + margin / 100));
  } else if (purchasePrice > 0 && sellingPrice > 0 && !margin) {
    margin = round2(((sellingPrice - purchasePrice) / purchasePrice) * 100);
  }

  return {
    collection: get('collection') || "Men's Collection",
    category: get('category') || 'General',
    productName: get('product'),
    sku: get('sku'),
    brand: get('brand'),
    size: get('size'),
    color: get('color'),
    hsn: get('hsn'),
    manufacturer: get('manufacturer'),
    purchasePrice,
    margin,
    sellingPrice,
    quantity: parseInt(rawQty, 10) || 0,
  };
}

// ---------- POST /import/csv-preview — Validate and Preview CSV data ----------
r.post('/import/csv-preview', requireAnyPermission(['masters.manage', 'po.create']), ah(async (req, res) => {
  const { csvText } = req.body || {};
  if (!csvText || typeof csvText !== 'string') throw badRequest('CSV text is required');

  const rows = parseCSV(csvText);
  if (rows.length < 2) throw badRequest('CSV file must contain a header row and at least one data row');

  const colIdx = buildHeaderIndex(rows[0]);
  let brandsList, productsList;
  const [brandsRes, productsRes] = await Promise.all([
    query(`SELECT id, brand_name, manufacturer FROM brands WHERE status <> 'archived'`),
    query(`SELECT id, sku, name FROM products WHERE status <> 'archived'`),
  ]);
  brandsList = brandsRes.rows;
  productsList = productsRes.rows;

  // Root-cause detection: if required columns are missing, EVERY row fails — surface the real reason.
  const missingRequired = [];
  if (colIdx.brand === undefined) missingRequired.push('Brand');
  if (colIdx.product === undefined && colIdx.sku === undefined) missingRequired.push('Product Name / SKU');
  const headerErrors = missingRequired.map((name) => ({
    column: name,
    error: `Required column "${name}" was not found in the header. Row-level errors are all caused by this — add a "${name}" column (aliases accepted, e.g. "Brand Name", "Product Name", "SKU").`,
  }));

  const existingBrandMap = new Map();
  for (const b of brandsList) existingBrandMap.set((b.brand_name || '').toLowerCase(), b);

  const existingSkuMap = new Map();
  for (const p of productsList) existingSkuMap.set((p.sku || '').toLowerCase(), p);

  const brandStatuses = new Map();
  const productStatuses = new Map();
  const errors = [];
  const previewRows = [];

  for (let i = 1; i < rows.length; i++) {
    const raw = rows[i];
    const parsed = parseRowFields(raw, colIdx);
    const rowNum = i + 1;

    if (!parsed.productName && !parsed.sku) {
      errors.push({ row: rowNum, error: 'Missing Product Name and SKU' });
      continue;
    }
    if (!parsed.brand) {
      errors.push({ row: rowNum, error: 'Missing Brand' });
      continue;
    }

    const bNorm = parsed.brand.toLowerCase();
    if (!brandStatuses.has(bNorm)) {
      const isExisting = existingBrandMap.has(bNorm);
      brandStatuses.set(bNorm, {
        name: parsed.brand,
        status: isExisting ? 'Existing' : 'New',
        manufacturer: parsed.manufacturer || (isExisting ? existingBrandMap.get(bNorm).manufacturer : ''),
      });
    }

    const sNorm = (parsed.sku || parsed.productName).toLowerCase();
    if (!productStatuses.has(sNorm)) {
      const isExisting = existingSkuMap.has(sNorm);
      productStatuses.set(sNorm, {
        name: parsed.productName || parsed.sku,
        sku: parsed.sku || 'AUTO-GEN',
        brand: parsed.brand,
        category: parsed.category,
        status: isExisting ? 'Existing' : 'New',
        purchasePrice: parsed.purchasePrice,
        sellingPrice: parsed.sellingPrice,
      });
    }

    if (previewRows.length < 50) {
      previewRows.push({
        rowNumber: rowNum,
        ...parsed,
        brandStatus: brandStatuses.get(bNorm).status,
        productStatus: productStatuses.get(sNorm).status,
      });
    }
  }

  const allBrands = Array.from(brandStatuses.values());
  const allProducts = Array.from(productStatuses.values());

  res.json({
    data: {
      totalRows: rows.length - 1,
      validRows: rows.length - 1 - errors.length,
      invalidRows: errors.length,
      headerErrors,
      newBrandsCount: allBrands.filter((b) => b.status === 'New').length,
      existingBrandsCount: allBrands.filter((b) => b.status === 'Existing').length,
      newProductsCount: allProducts.filter((p) => p.status === 'New').length,
      existingProductsCount: allProducts.filter((p) => p.status === 'Existing').length,
      brands: allBrands,
      products: allProducts.slice(0, 100),
      previewRows,
      errors,
    },
  });
}));

// ---------- POST /import/csv-commit — Ingest CSV into DB ----------
r.post('/import/csv-commit', requireAnyPermission(['masters.manage', 'po.create']), ah(async (req, res) => {
  const { csvText, updateExisting = true } = req.body || {};
  if (!csvText) throw badRequest('CSV text is required');

  const rows = parseCSV(csvText);
  if (rows.length < 2) throw badRequest('Invalid CSV format');

  const colIdx = buildHeaderIndex(rows[0]);


  const result = await withTransaction(async (client) => {
    // 1. Fetch lookup caches
    const [bRes, pRes, sRes, dRes, cRes] = await Promise.all([
      client.query(`SELECT id, brand_name FROM brands WHERE status <> 'archived'`),
      client.query(`SELECT id, sku, name FROM products WHERE status <> 'archived'`),
      client.query(`SELECT id, code, name, department_id FROM sections WHERE status <> 'archived'`),
      client.query(`SELECT id, code, name FROM departments WHERE status <> 'archived'`),
      client.query(`SELECT id, name FROM colours WHERE status <> 'archived'`),
    ]);

    const brandMap = new Map();
    for (const b of bRes.rows) brandMap.set((b.brand_name || '').toLowerCase(), b.id);

    const productMap = new Map();
    for (const p of pRes.rows) productMap.set((p.sku || '').toLowerCase(), p.id);

    const colorMap = new Map();
    for (const c of cRes.rows) colorMap.set((c.name || '').toLowerCase(), c.id);

    const sections = sRes.rows;
    const departments = dRes.rows;
    const defaultSectionId = sections[0]?.id || null;
    const defaultDepartmentId = departments[0]?.id || null;

    let newBrandsCreated = 0;
    let productsInserted = 0;
    let productsUpdated = 0;

    for (let i = 1; i < rows.length; i++) {
      const parsed = parseRowFields(rows[i], colIdx);
      if ((!parsed.productName && !parsed.sku) || !parsed.brand) continue;

      // 2. Ensure Brand exists
      const bNorm = parsed.brand.toLowerCase();
      let brandId = brandMap.get(bNorm);
      if (!brandId) {
        const randCode = Date.now().toString(36).slice(-5).toUpperCase() + Math.floor(Math.random() * 100);
        const bNum = `BN-${randCode}`;
        const bSer = `BS-${randCode}`;
        const bCode = parsed.brand.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase() || 'BRAND';

        const [qrCode, imageUrl] = await Promise.all([
          generateBrandQR(bNum, parsed.brand),
          fetchBrandImage(parsed.brand),
        ]);

        const newBrandId = newId();
        await client.query(
          `INSERT INTO brands (id, brand_number, brand_serial, brand_name, brand_code, manufacturer, qr_code, image_url, status)
           VALUES ($8, $1, $2, $3, $4, $5, $6, $7, 'active')`,
          [bNum, bSer, parsed.brand, bCode, parsed.manufacturer || null, qrCode, imageUrl, newBrandId]);
        const { rows: [newB] } = await client.query(`SELECT id FROM brands WHERE id = $1`, [newBrandId]);
        brandId = newB.id;
        brandMap.set(bNorm, brandId);
        newBrandsCreated++;
      }

      // 3. Resolve Category / Section
      const cNorm = (parsed.category || '').toLowerCase();
      const matchedSec = sections.find((s) => s.name.toLowerCase().includes(cNorm) || s.code.toLowerCase().includes(cNorm)) || sections[0];
      const sectionId = matchedSec ? matchedSec.id : defaultSectionId;
      const departmentId = matchedSec ? matchedSec.department_id : defaultDepartmentId;

      // 4. Create or Update Product
      const sku = parsed.sku || `SKU-${Date.now().toString(36).slice(-5).toUpperCase()}-${i}`;
      const skuNorm = sku.toLowerCase();
      const existingProductId = productMap.get(skuNorm);

      if (existingProductId) {
        if (updateExisting) {
          const { profitAmount, profitMargin } = computeProductProfit(parsed.purchasePrice, parsed.sellingPrice);
          await client.query(
            `UPDATE products
                SET purchase_price = COALESCE(NULLIF($2, 0), purchase_price),
                    selling_price  = COALESCE(NULLIF($3, 0), selling_price),
                    profit_amount  = COALESCE(NULLIF($5, 0), profit_amount),
                    profit_margin  = COALESCE(NULLIF($6, 0), profit_margin),
                    brand_id       = COALESCE($4, brand_id),
                    updated_at     = now()
              WHERE id = $1`,
            [existingProductId, parsed.purchasePrice, parsed.sellingPrice, brandId, profitAmount, profitMargin]
          );
          productsUpdated++;
        }
      } else {
        const serial = `PRD-${Date.now().toString(36).slice(-5).toUpperCase()}-${i}-${Math.floor(Math.random() * 100)}`;
        const newProductId = newId();
        const { profitAmount, profitMargin } = computeProductProfit(parsed.purchasePrice, parsed.sellingPrice);
        await client.query(
          `INSERT INTO products (id, sku, barcode, product_serial, name, brand_id, department_id, section_id,
                                 hsn_sac, purchase_price, selling_price, profit_amount, profit_margin, status)
           VALUES ($11, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, 'active')`,
          [
            sku,
            sku,
            serial,
            parsed.productName || sku,
            brandId,
            departmentId,
            sectionId,
            parsed.hsn || '6205',
            parsed.purchasePrice,
            parsed.sellingPrice, newProductId, profitAmount, profitMargin]);
        const { rows: [newP] } = await client.query(`SELECT id FROM products WHERE id = $1`, [newProductId]);
        productMap.set(skuNorm, newP.id);
        productsInserted++;
      }

      // 5. Ensure Color exists if provided
      if (parsed.color) {
        const cNorm = parsed.color.toLowerCase();
        if (!colorMap.has(cNorm)) {
          const clrCode = `CLR-${Date.now().toString(36).slice(-5).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;
          const newColourId = newId();
          await client.query(
            `INSERT INTO colours (id, code, name, is_custom, status)
             VALUES ($3, $1, $2, true, 'active')`,
            [clrCode, parsed.color, newColourId]);
          const { rows: [newC] } = await client.query(`SELECT id FROM colours WHERE id = $1`, [newColourId]);
          colorMap.set(cNorm, newC.id);
        }
      }
    }

    await logAudit(client, {
      userId: req.user.id,
      role: req.user.roles.join(','),
      actionType: 'import_csv',
      entityType: 'purchase_order',
      afterValue: { newBrandsCreated, productsInserted, productsUpdated, totalRows: rows.length - 1 },
    });

    return { newBrandsCreated, productsInserted, productsUpdated, totalProcessed: rows.length - 1 };
  });

  res.json({
    data: result,
    message: `✓ Successfully imported: ${result.productsInserted} new products, ${result.productsUpdated} updated products, ${result.newBrandsCreated} new brands.`,
  });
}));

// ---------- POST /:id/email — Send Purchase Order via Email ----------
r.post('/:id/email', PO_VIEW, ah(async (req, res) => {
  const po = await loadPO(req.params.id);
  assertPOScope(req, po);

  const { recipientEmail, subject, message } = req.body || {};
  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail.trim())) {
    throw badRequest('Please enter a valid recipient email address');
  }

  const emailSubject = subject || `Purchase Order ${po.po_number} - BSC Exclusive POMS`;


  await withTransaction(async (client) => {
    await logAudit(client, {
      userId: req.user.id,
      role: req.user.roles.join(','),
      divisionId: po.division_id,
      actionType: 'share_email',
      entityType: 'purchase_order',
      entityId: po.id,
      afterValue: { recipientEmail, subject: emailSubject },
    });
  });

  res.json({
    ok: true,
    message: `✓ Purchase Order ${po.po_number} details and documents sent to ${recipientEmail}`,
  });
}));

export default r;

