// Sourcing workflow helpers: quotation arithmetic, vendor eligibility,
// vendor-side notifications and vendor audit. All money is recomputed here on
// the server; values sent by a browser are never stored as totals.
import { query, newId } from '../config/db.js';
import { round2 } from './pricing.js';
import { currentRequestId } from './requestContext.js';
import { badRequest } from './httpError.js';

export const PAYMENT_TERMS = ['advance', 'net_30', 'net_60', 'against_delivery', 'custom'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const isDate = (v) => typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));
export const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
export const str = (v, max = 255) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

/** Net unit price after the vendor's percentage discount. */
export const netUnitPrice = (unitPrice, discountPercent) =>
  round2(Number(unitPrice) * (1 - (Number(discountPercent) || 0) / 100));

/** One quotation line: subtotal, discount, tax and total for `quantity` units. */
export function quoteLine({ unitPrice, discountPercent = 0, taxPercent = 0, quantity }) {
  const qty = Number(quantity);
  const subtotal = round2(Number(unitPrice) * qty);
  const discount = round2(subtotal * (Number(discountPercent) || 0) / 100);
  const taxable = round2(subtotal - discount);
  const tax = round2(taxable * (Number(taxPercent) || 0) / 100);
  return { subtotal, discount, taxable, tax, total: round2(taxable + tax) };
}

/** Validates and prices vendor quotation lines; returns rows ready to store plus header totals. */
export function priceQuotation(lines, { freight = 0, otherCharges = 0 } = {}) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Quote at least one requested item');
  const seen = new Set();
  const out = [];
  for (const l of lines) {
    const id = String(l.requisitionItemId || '');
    if (!id) throw badRequest('Every quoted line needs requisitionItemId');
    if (seen.has(id)) throw badRequest('Each requested item can be quoted only once');
    seen.add(id);
    const unitPrice = Number(l.unitPrice);
    const qty = Number(l.offeredQuantity);
    const disc = Number(l.discountPercent || 0);
    const tax = Number(l.taxPercent || 0);
    if (!(unitPrice >= 0) || !Number.isFinite(unitPrice)) throw badRequest('Unit price must be zero or more');
    if (!(qty > 0) || !Number.isFinite(qty)) throw badRequest('Offered quantity must be more than zero');
    if (!(disc >= 0 && disc <= 100)) throw badRequest('Discount must be between 0 and 100 percent');
    if (!(tax >= 0 && tax <= 100)) throw badRequest('GST / tax must be between 0 and 100 percent');
    const moq = num(l.moq); const stock = num(l.availableStock); const lead = num(l.leadTimeDays);
    if (moq !== null && !(moq >= 0)) throw badRequest('Minimum order quantity cannot be negative');
    if (stock !== null && !(stock >= 0)) throw badRequest('Available stock cannot be negative');
    if (lead !== null && !(Number.isInteger(lead) && lead >= 0)) throw badRequest('Lead time must be whole days');
    let slabs = null;
    if (Array.isArray(l.priceSlabs) && l.priceSlabs.length) {
      slabs = l.priceSlabs.slice(0, 10).map((s) => ({ minQty: Number(s.minQty), unitPrice: Number(s.unitPrice) }));
      if (slabs.some((s) => !(s.minQty > 0) || !(s.unitPrice >= 0))) throw badRequest('Price slabs need a minimum quantity and a unit price');
    }
    const t = quoteLine({ unitPrice, discountPercent: disc, taxPercent: tax, quantity: qty });
    out.push({
      requisitionItemId: id,
      offeredProductName: str(l.offeredProductName), brand: str(l.brand, 160), specifications: str(l.specifications, 4000),
      offeredQuantity: qty, unitPrice: round2(unitPrice), discountPercent: disc, taxPercent: tax,
      lineSubtotal: t.subtotal, lineDiscount: t.discount, lineTax: t.tax, lineTotal: t.total,
      moq, availableStock: stock, leadTimeDays: lead, priceSlabs: slabs,
    });
  }
  const f = Number(freight || 0); const o = Number(otherCharges || 0);
  if (!(f >= 0) || !(o >= 0)) throw badRequest('Freight and other charges cannot be negative');
  const subtotal = round2(out.reduce((a, l) => a + l.lineSubtotal, 0));
  const discount = round2(out.reduce((a, l) => a + l.lineDiscount, 0));
  const tax = round2(out.reduce((a, l) => a + l.lineTax, 0));
  return {
    lines: out,
    totals: { subtotal, discount, tax, freight: round2(f), otherCharges: round2(o), grandTotal: round2(subtotal - discount + tax + f + o) },
  };
}

/**
 * Vendors eligible for a requisition: active, approved, serving the delivery
 * division (or not restricted to divisions) and matching the requested goods by
 * capability (section / category / keyword), brand, or past orders in the
 * section. A vendor with no capability, brand or order history at all is a
 * generalist and stays eligible. Returns [{ id, code, company_name, reasons[] }].
 */
export async function eligibleVendors(executor, requisition, items) {
  const db = executor || { query };
  const { rows: suppliers } = await db.query(
    `SELECT s.id, s.code, s.company_name, s.email, s.internal_rating,
            (SELECT COUNT(*) FROM supplier_divisions sd WHERE sd.supplier_id = s.id) AS division_links,
            (SELECT COUNT(*) FROM supplier_divisions sd WHERE sd.supplier_id = s.id AND sd.division_id = $1) AS serves_division
       FROM suppliers s
      WHERE s.status = 'active' AND s.is_approved = 1
      ORDER BY s.company_name`, [requisition.division_id]);
  if (!suppliers.length) return [];

  const sectionIds = [...new Set([requisition.section_id, ...items.map((i) => i.section_id)].filter(Boolean))];
  const categoryIds = [...new Set(items.map((i) => i.category_id).filter(Boolean))];
  const brandIds = [...new Set(items.map((i) => i.brand_id).filter(Boolean))];
  const words = [...new Set(items.flatMap((i) => [i.product_name, i.product_type, i.brand_name])
    .filter(Boolean).flatMap((w) => String(w).toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length > 2))];

  const ids = suppliers.map((s) => s.id);
  const [{ rows: caps }, { rows: brandLinks }, { rows: history }] = await Promise.all([
    db.query(`SELECT supplier_id, section_id, category_id, keyword, delivers_to FROM supplier_capabilities WHERE supplier_id IN ($1)`, [ids]),
    db.query(`SELECT supplier_id, brand_id FROM supplier_brands WHERE supplier_id IN ($1)`, [ids]),
    sectionIds.length
      ? db.query(`SELECT DISTINCT supplier_id, section_id FROM purchase_orders WHERE supplier_id IN ($1) AND section_id IN ($2) AND status <> 'cancelled'`, [ids, sectionIds])
      : Promise.resolve({ rows: [] }),
  ]);

  const out = [];
  for (const s of suppliers) {
    if (Number(s.division_links) > 0 && Number(s.serves_division) === 0) continue; // does not serve this location
    const reasons = [];
    const myCaps = caps.filter((c) => c.supplier_id === s.id);
    const myBrands = brandLinks.filter((b) => b.supplier_id === s.id);
    const myHistory = history.filter((h) => h.supplier_id === s.id);
    if (myCaps.some((c) => c.section_id && sectionIds.includes(c.section_id))) reasons.push('supplies this collection');
    if (myCaps.some((c) => c.category_id && categoryIds.includes(c.category_id))) reasons.push('supplies this category');
    if (myCaps.some((c) => c.keyword && words.some((w) => String(c.keyword).toLowerCase().includes(w)))) reasons.push('catalogue keyword match');
    if (myBrands.some((b) => brandIds.includes(b.brand_id))) reasons.push('carries the requested brand');
    if (myHistory.length) reasons.push('previous orders in this collection');
    const generalist = !myCaps.length && !myBrands.length && !myHistory.length;
    if (!reasons.length && !generalist) continue;
    if (generalist) reasons.push('general supplier (no catalogue restrictions registered)');
    out.push({ id: s.id, code: s.code, company_name: s.company_name, internal_rating: s.internal_rating, reasons });
  }
  return out;
}

export async function notifyVendor(executor, supplierId, n) {
  const db = executor || { query };
  await db.query(
    `INSERT INTO vendor_notifications (id, supplier_id, event_type, entity_type, entity_id, title, body)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [newId(), supplierId, n.eventType, n.entityType || null, n.entityId || null, String(n.title).slice(0, 255), n.body || null]);
}

/** Append-only vendor activity log (vendors are not rows in `users`). */
export async function vendorAudit(executor, req, { action, entityType = null, entityId = null, before = null, after = null, reason = null }) {
  const db = executor || { query };
  await db.query(
    `INSERT INTO vendor_audit_logs (id, vendor_user_id, supplier_id, action_type, entity_type, entity_id,
        before_value, after_value, reason, ip_address, user_agent, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [newId(), req.vendor?.id || null, req.vendor?.supplierId, action, entityType, entityId,
     before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, reason,
     String(req.ip || '').slice(0, 64) || null, String(req.get?.('user-agent') || '').slice(0, 255) || null,
     currentRequestId() || null]);
}

/** Reads a JSON-ish setting value (settings.value is JSON). */
export async function settingValue(key, fallback) {
  const { rows: [row] } = await query('SELECT value FROM settings WHERE `key` = $1', [key]);
  if (!row) return fallback;
  let v = row.value;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* raw */ } }
  return v ?? fallback;
}
