import { Router } from 'express';
import { query, withTransaction, newId, nextNumber, businessDate } from '../config/db.js';
import { authenticate, requirePermission, scopeDivision } from '../middleware/auth.js';
import { ApiError, badRequest, notFoundError, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import { notifyUsers } from '../utils/notify.js';
import { round2 } from '../utils/pricing.js';
import { isDate, str, num, settingValue, notifyVendor } from '../utils/sourcing.js';

// Supplier invoices with three-way matching (PO ↔ posted GRN ↔ invoice) and
// payment tracking. Money is DECIMAL in the database and recomputed here.
const r = Router();
r.use(authenticate);
const VIEW = requirePermission('invoices.view');
const MANAGE = requirePermission('invoices.manage');
const APPROVE = requirePermission('invoices.approve');
const PAY = requirePermission('payments.manage');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ['pending_match', 'matched', 'mismatch', 'approved', 'partially_paid', 'paid', 'cancelled'];
const MODES = ['neft', 'rtgs', 'imps', 'upi', 'cheque', 'cash', 'other'];
const roleOf = (req) => req.user.roles.join(',');

function scopeClause(req, alias, params) {
  if (req.user.isSuperAdmin) return '';
  params.push(req.user.divisionIds || []);
  return `AND ${alias}.division_id IN ($${params.length})`;
}

async function loadPO(executor, req, poId) {
  const { rows: [po] } = await executor.query(
    `SELECT po.*, s.company_name AS supplier_name FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = $1`, [poId]);
  if (!po) throw notFoundError('Purchase order not found');
  scopeDivision(req, po.division_id);
  return po;
}

/**
 * PO lines with what can still be invoiced: accepted quantity from posted GRNs
 * minus quantity on other (not cancelled) invoices. The supplier price per unit
 * is the PO line value without the internal margin.
 */
async function matchableLines(executor, poId, excludeInvoiceId = null) {
  const { rows } = await executor.query(
    `SELECT i.id AS po_item_id, i.line_no, i.total_quantity AS ordered_qty,
            JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.name')) AS product_name,
            JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.sku')) AS sku,
            ROUND(i.final_value_per_unit - i.margin_amount, 2) AS po_unit_price,
            (SELECT COALESCE(SUM(GREATEST(ri.received_qty - ri.damaged_qty - ri.rejected_qty, 0)),0)
               FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS accepted_qty,
            (SELECT COALESCE(SUM(ri.rejected_qty + ri.damaged_qty),0)
               FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
              WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS rejected_qty,
            (SELECT COALESCE(SUM(sii.quantity),0) FROM supplier_invoice_items sii JOIN supplier_invoices si ON si.id = sii.invoice_id
              WHERE sii.po_item_id = i.id AND si.status <> 'cancelled' AND si.id <> $2) AS invoiced_qty
       FROM purchase_order_items i WHERE i.po_id = $1 ORDER BY i.line_no`,
    [poId, excludeInvoiceId || '00000000-0000-0000-0000-000000000000']);
  const { rows: taxes } = await executor.query(`SELECT COALESCE(SUM(rate),0) AS rate FROM purchase_order_taxes WHERE po_id = $1`, [poId]);
  return {
    lines: rows.map((l) => ({
      ...l,
      ordered_qty: Number(l.ordered_qty), accepted_qty: Number(l.accepted_qty), rejected_qty: Number(l.rejected_qty),
      invoiced_qty: Number(l.invoiced_qty), po_unit_price: Number(l.po_unit_price),
      invoiceable_qty: Math.max(0, Number(l.accepted_qty) - Number(l.invoiced_qty)),
    })),
    taxRate: Number(taxes[0]?.rate || 0),
  };
}

async function runMatch(executor, po, invoice, items) {
  const tolerance = Number(await settingValue('invoice_price_tolerance_percent', 1)) || 0;
  const { lines, taxRate } = await matchableLines(executor, po.id, invoice.id);
  const issues = [];
  const out = [];
  for (const it of items) {
    const l = lines.find((x) => x.po_item_id === it.po_item_id);
    if (!l) { issues.push('An invoice line is not on this purchase order'); continue; }
    const qtyOk = Number(it.quantity) <= l.invoiceable_qty;
    const maxPrice = round2(l.po_unit_price * (1 + tolerance / 100));
    const priceOk = Number(it.unit_price) <= maxPrice;
    if (!qtyOk) issues.push(`${l.product_name}: invoiced ${it.quantity} but only ${l.invoiceable_qty} accepted and not yet invoiced (GRN)`);
    if (!priceOk) issues.push(`${l.product_name}: invoice price ₹${Number(it.unit_price)} is above the PO price ₹${l.po_unit_price}${tolerance ? ` (+${tolerance}% tolerance)` : ''}`);
    out.push({
      poItemId: l.po_item_id, productName: l.product_name, sku: l.sku, orderedQty: l.ordered_qty, acceptedQty: l.accepted_qty,
      rejectedQty: l.rejected_qty, previouslyInvoicedQty: l.invoiced_qty, invoicedQty: Number(it.quantity),
      poUnitPrice: l.po_unit_price, invoiceUnitPrice: Number(it.unit_price), qtyOk, priceOk,
    });
  }
  const taxable = round2(items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_price), 0));
  const expectedTax = round2(taxable * taxRate / 100);
  const taxOk = Math.abs(Number(invoice.tax_amount) - expectedTax) <= 1;
  if (!taxOk) issues.push(`Tax ₹${Number(invoice.tax_amount)} differs from ${taxRate}% of the invoice value (₹${expectedTax})`);

  const { rows: [prev] } = await executor.query(
    `SELECT COALESCE(SUM(freight_amount + other_charges),0) AS charged FROM supplier_invoices WHERE po_id = $1 AND status <> 'cancelled' AND id <> $2`,
    [po.id, invoice.id]);
  const chargesAllowed = round2(Number(po.charges_amount) - Number(prev.charged));
  const chargesOk = round2(Number(invoice.freight_amount) + Number(invoice.other_charges)) <= chargesAllowed + 1;
  if (!chargesOk) issues.push(`Freight / other charges exceed what the PO allows (₹${Math.max(0, chargesAllowed)} remaining)`);
  return { lines: out, taxRate, expectedTax, chargesAllowed, taxOk, chargesOk, tolerancePercent: tolerance, issues, matched: issues.length === 0 };
}

function invoiceInput(body) {
  const b = body || {};
  const h = {
    invoiceNumber: str(b.invoiceNumber, 100), invoiceDate: b.invoiceDate, dueDate: b.dueDate || null,
    taxAmount: num(b.taxAmount) ?? 0, freight: num(b.freight) ?? 0, otherCharges: num(b.otherCharges) ?? 0,
    declaredTotal: num(b.declaredTotal), remarks: str(b.remarks, 2000),
  };
  if (!h.invoiceNumber) throw badRequest('Supplier invoice number is required');
  if (!isDate(h.invoiceDate)) throw badRequest('Invoice date is required (YYYY-MM-DD)');
  if (h.dueDate && !isDate(h.dueDate)) throw badRequest('Due date must be YYYY-MM-DD');
  for (const [k, v] of [['Tax', h.taxAmount], ['Freight', h.freight], ['Other charges', h.otherCharges]]) {
    if (!(v >= 0) || !Number.isFinite(v)) throw badRequest(`${k} cannot be negative`);
  }
  const items = (Array.isArray(b.items) ? b.items : []).filter((i) => Number(i.quantity) > 0);
  if (!items.length) throw badRequest('Add at least one invoiced line with a quantity');
  const seen = new Set();
  for (const i of items) {
    if (!Number.isInteger(Number(i.quantity))) throw badRequest('Invoiced quantities must be whole units');
    if (!(Number(i.unitPrice) >= 0)) throw badRequest('Unit price cannot be negative');
    if (seen.has(String(i.poItemId))) throw badRequest('Each PO line can appear once per invoice');
    seen.add(String(i.poItemId));
  }
  return { h, items: items.map((i) => ({ po_item_id: String(i.poItemId), quantity: Number(i.quantity), unit_price: round2(Number(i.unitPrice)) })) };
}

async function loadInvoice(executor, req, id, { lock = false } = {}) {
  const v = String(id || '');
  const { rows: [inv] } = await executor.query(
    `SELECT si.*, s.company_name AS supplier_name, po.po_number, po.status AS po_status
       FROM supplier_invoices si JOIN suppliers s ON s.id = si.supplier_id JOIN purchase_orders po ON po.id = si.po_id
      WHERE ${UUID_RE.test(v) ? 'si.id' : 'si.invoice_ref'} = $1${lock ? ' FOR UPDATE' : ''}`, [v]);
  if (!inv) throw notFoundError('Invoice not found');
  scopeDivision(req, inv.division_id);
  return inv;
}

// ─── Lists ──────────────────────────────────────────────────────────────────
r.get('/', VIEW, ah(async (req, res) => {
  const params = [];
  const clauses = [];
  const scope = scopeClause(req, 'si', params);
  if (req.query.status) {
    const list = String(req.query.status).split(',').filter((s) => STATUSES.includes(s));
    if (!list.length) throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
    params.push(list); clauses.push(`AND si.status IN ($${params.length})`);
  }
  if (req.query.poId) { params.push(String(req.query.poId)); clauses.push(`AND si.po_id = $${params.length}`); }
  if (req.query.search) {
    params.push(`%${String(req.query.search).trim()}%`);
    clauses.push(`AND (si.invoice_number LIKE $${params.length} OR si.invoice_ref LIKE $${params.length} OR po.po_number LIKE $${params.length} OR s.company_name LIKE $${params.length})`);
  }
  const limit = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const from = `FROM supplier_invoices si JOIN suppliers s ON s.id = si.supplier_id JOIN purchase_orders po ON po.id = si.po_id WHERE 1=1 ${scope} ${clauses.join(' ')}`;
  const { rows } = await query(
    `SELECT si.id, si.invoice_ref, si.invoice_number, si.invoice_date, si.due_date, si.grand_total, si.paid_amount, si.status,
            si.created_at, s.company_name AS supplier_name, po.id AS po_id, po.po_number
       ${from} ORDER BY si.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, (page - 1) * limit]);
  const { rows: [{ c }] } = await query(`SELECT COUNT(*) AS c ${from}`, params);
  res.json({ data: rows, total: Number(c), page, pageSize: limit });
}));

// POs with goods accepted that are not fully invoiced yet.
r.get('/po-candidates', MANAGE, ah(async (req, res) => {
  const params = [];
  const scope = scopeClause(req, 'po', params);
  let search = '';
  if (req.query.search) { params.push(`%${String(req.query.search).trim()}%`); search = `AND (po.po_number LIKE $${params.length} OR s.company_name LIKE $${params.length})`; }
  const { rows } = await query(
    `SELECT * FROM (SELECT po.id, po.po_number, po.status, po.grand_total, s.company_name AS supplier_name,
            (SELECT COALESCE(SUM(GREATEST(ri.received_qty - ri.damaged_qty - ri.rejected_qty,0)),0)
               FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id WHERE rc.po_id = po.id AND rc.status = 'posted') AS accepted_qty,
            (SELECT COALESCE(SUM(sii.quantity),0) FROM supplier_invoice_items sii JOIN supplier_invoices si ON si.id = sii.invoice_id
              WHERE si.po_id = po.id AND si.status <> 'cancelled') AS invoiced_qty
       FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id
      WHERE po.status IN ('partially_received','received','closed') ${scope} ${search}) x
      WHERE x.accepted_qty > x.invoiced_qty
      ORDER BY x.po_number DESC LIMIT 50`, params);
  res.json({ data: rows });
}));

r.get('/po/:poId/lines', MANAGE, ah(async (req, res) => {
  const po = await loadPO({ query }, req, req.params.poId);
  const m = await matchableLines({ query }, po.id);
  res.json({ data: { po: { id: po.id, po_number: po.po_number, supplier_name: po.supplier_name, charges_amount: Number(po.charges_amount) }, ...m } });
}));

r.get('/:id', VIEW, ah(async (req, res) => {
  const inv = await loadInvoice({ query }, req, req.params.id);
  const [{ rows: items }, { rows: payments }] = await Promise.all([
    query(`SELECT sii.*, JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.name')) AS product_name,
                  JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.sku')) AS sku, i.line_no
             FROM supplier_invoice_items sii JOIN purchase_order_items i ON i.id = sii.po_item_id
            WHERE sii.invoice_id = $1 ORDER BY i.line_no`, [inv.id]),
    query(`SELECT p.*, u.full_name AS recorded_by FROM supplier_payments p LEFT JOIN users u ON u.id = p.created_by
            WHERE p.invoice_id = $1 ORDER BY p.payment_date, p.created_at`, [inv.id]),
  ]);
  res.json({ data: { ...inv, items, payments, outstanding: round2(Number(inv.grand_total) - Number(inv.paid_amount)) } });
}));

// ─── Create + match ─────────────────────────────────────────────────────────
r.post('/', MANAGE, ah(async (req, res) => {
  const { h, items } = invoiceInput(req.body);
  const poId = String(req.body?.poId || '');
  try {
    const out = await withTransaction(async (client) => {
      const po = await loadPO(client, req, poId);
      await client.query(`SELECT id FROM purchase_orders WHERE id = $1 FOR UPDATE`, [po.id]); // serialise invoicing per PO
      if (!['partially_received', 'received', 'closed'].includes(po.status)) throw badRequest('Invoices are matched against goods received — post a GRN first');
      const subtotal = round2(items.reduce((s, i) => s + i.quantity * i.unit_price, 0));
      const grandTotal = round2(subtotal + h.taxAmount + h.freight + h.otherCharges);
      const id = newId();
      const ref = await nextNumber(client, 'INV', null, new Date().getFullYear());
      await client.query(
        `INSERT INTO supplier_invoices (id, invoice_ref, invoice_number, supplier_id, po_id, division_id, invoice_date, due_date,
            subtotal, tax_amount, freight_amount, other_charges, grand_total, remarks, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, ref, h.invoiceNumber, po.supplier_id, po.id, po.division_id, h.invoiceDate, h.dueDate, subtotal, h.taxAmount,
         h.freight, h.otherCharges, grandTotal, h.remarks, req.user.id]);
      const taxRateRow = await matchableLines(client, po.id, id);
      for (const i of items) {
        const lineTax = round2(i.quantity * i.unit_price * taxRateRow.taxRate / 100);
        await client.query(
          `INSERT INTO supplier_invoice_items (id, invoice_id, po_item_id, quantity, unit_price, tax_amount, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [newId(), id, i.po_item_id, i.quantity, i.unit_price, lineTax, round2(i.quantity * i.unit_price + lineTax)]);
      }
      const inv = { id, tax_amount: h.taxAmount, freight_amount: h.freight, other_charges: h.otherCharges };
      const match = await runMatch(client, po, inv, items);
      if (h.declaredTotal !== null && Math.abs(h.declaredTotal - grandTotal) > 1) {
        match.issues.push(`The invoice total ₹${h.declaredTotal} does not add up (lines + tax + charges = ₹${grandTotal})`);
        match.matched = false;
      }
      const status = match.matched ? 'matched' : 'mismatch';
      await client.query(`UPDATE supplier_invoices SET status=$2, match_result=$3, matched_at=UTC_TIMESTAMP(6) WHERE id=$1`, [id, status, JSON.stringify(match)]);
      await logAudit(client, {
        userId: req.user.id, role: roleOf(req), divisionId: po.division_id, actionType: 'invoice_recorded', entityType: 'supplier_invoice', entityId: id,
        afterValue: { invoice_ref: ref, invoice_number: h.invoiceNumber, po_number: po.po_number, grand_total: grandTotal, status, issues: match.issues },
      });
      await logAudit(client, {
        userId: req.user.id, role: roleOf(req), divisionId: po.division_id, actionType: 'invoice_matched', entityType: 'purchase_order', entityId: po.id,
        afterValue: { invoice_ref: ref, status },
      });
      return { id, invoice_ref: ref, status, match, grand_total: grandTotal };
    });
    res.status(201).json({ data: out });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY' && /uq_si_supplier_number/.test(e.message)) throw new ApiError(409, 'This supplier invoice number is already recorded');
    throw e;
  }
}));

r.post('/:id/rematch', MANAGE, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const inv = await loadInvoice(client, req, req.params.id, { lock: true });
    if (!['pending_match', 'matched', 'mismatch'].includes(inv.status)) throw badRequest(`Only unapproved invoices can be re-matched (current: ${inv.status})`);
    const po = await loadPO(client, req, inv.po_id);
    const { rows: items } = await client.query(`SELECT po_item_id, quantity, unit_price FROM supplier_invoice_items WHERE invoice_id = $1`, [inv.id]);
    const match = await runMatch(client, po, inv, items);
    const status = match.matched ? 'matched' : 'mismatch';
    await client.query(`UPDATE supplier_invoices SET status=$2, match_result=$3, matched_at=UTC_TIMESTAMP(6), row_version=row_version+1 WHERE id=$1`, [inv.id, status, JSON.stringify(match)]);
    await logAudit(client, { userId: req.user.id, role: roleOf(req), divisionId: inv.division_id, actionType: 'invoice_rematched', entityType: 'supplier_invoice', entityId: inv.id, beforeValue: { status: inv.status }, afterValue: { status, issues: match.issues } });
    return { status, match };
  });
  res.json({ data: out });
}));

r.post('/:id/approve', APPROVE, ah(async (req, res) => {
  const reason = str(req.body?.overrideReason, 2000);
  const out = await withTransaction(async (client) => {
    const inv = await loadInvoice(client, req, req.params.id, { lock: true });
    if (!['matched', 'mismatch'].includes(inv.status)) throw badRequest(`Only a matched invoice can be approved (current: ${inv.status})`);
    if (inv.status === 'mismatch' && !reason) throw badRequest('This invoice does not match the PO and GRN — give a reason to approve it anyway');
    await client.query(
      `UPDATE supplier_invoices SET status='approved', approved_by=$2, approved_at=UTC_TIMESTAMP(6), override_reason=$3, row_version=row_version+1 WHERE id=$1`,
      [inv.id, req.user.id, inv.status === 'mismatch' ? reason : null]);
    await logAudit(client, {
      userId: req.user.id, role: roleOf(req), divisionId: inv.division_id, actionType: inv.status === 'mismatch' ? 'invoice_approved_override' : 'invoice_approved',
      entityType: 'supplier_invoice', entityId: inv.id, beforeValue: { status: inv.status }, afterValue: { status: 'approved' }, reason,
    });
    if (inv.created_by !== req.user.id) {
      await notifyUsers(client, [inv.created_by], { eventType: 'invoice_approved', entityType: 'supplier_invoice', entityId: inv.id, title: `Invoice ${inv.invoice_number} approved for payment`, body: inv.po_number });
    }
    return { status: 'approved' };
  });
  res.json({ data: out });
}));

r.post('/:id/cancel', MANAGE, ah(async (req, res) => {
  const reason = str(req.body?.reason, 2000);
  if (!reason) throw badRequest('A reason is required');
  const out = await withTransaction(async (client) => {
    const inv = await loadInvoice(client, req, req.params.id, { lock: true });
    if (Number(inv.paid_amount) > 0) throw badRequest('An invoice with payments cannot be cancelled');
    if (inv.status === 'cancelled') return { status: 'cancelled' };
    await client.query(`UPDATE supplier_invoices SET status='cancelled', row_version=row_version+1 WHERE id=$1`, [inv.id]);
    await logAudit(client, { userId: req.user.id, role: roleOf(req), divisionId: inv.division_id, actionType: 'invoice_cancelled', entityType: 'supplier_invoice', entityId: inv.id, beforeValue: { status: inv.status }, afterValue: { status: 'cancelled' }, reason });
    return { status: 'cancelled' };
  });
  res.json({ data: out });
}));

// ─── Payments ───────────────────────────────────────────────────────────────
r.post('/:id/payments', PAY, ah(async (req, res) => {
  const b = req.body || {};
  const amount = round2(Number(b.amount));
  const idem = b.idempotencyKey && UUID_RE.test(String(b.idempotencyKey)) ? String(b.idempotencyKey) : null;
  if (!(amount > 0)) throw badRequest('Payment amount must be more than zero');
  if (!isDate(b.paymentDate)) throw badRequest('Payment date is required (YYYY-MM-DD)');
  if (b.paymentDate > businessDate()) throw badRequest('Payment date cannot be in the future');
  const mode = MODES.includes(b.mode) ? b.mode : 'neft';
  if (idem) {
    const { rows: [dup] } = await query(`SELECT * FROM supplier_payments WHERE idempotency_key = $1`, [idem]);
    if (dup) return res.json({ data: dup, created: false });
  }
  const out = await withTransaction(async (client) => {
    const inv = await loadInvoice(client, req, req.params.id, { lock: true });
    if (!['approved', 'partially_paid'].includes(inv.status)) throw badRequest('Only an approved invoice can be paid');
    const outstanding = round2(Number(inv.grand_total) - Number(inv.paid_amount));
    if (amount > outstanding) throw badRequest(`Amount is more than the outstanding ₹${outstanding}`);
    const id = newId();
    const ref = await nextNumber(client, 'PAY', null, new Date().getFullYear());
    await client.query(
      `INSERT INTO supplier_payments (id, payment_ref, idempotency_key, invoice_id, supplier_id, amount, payment_date, mode, reference_no, remarks, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, ref, idem, inv.id, inv.supplier_id, amount, b.paymentDate, mode, str(b.referenceNo, 100), str(b.remarks, 1000), req.user.id]);
    const paid = round2(Number(inv.paid_amount) + amount);
    const status = paid >= Number(inv.grand_total) ? 'paid' : 'partially_paid';
    await client.query(`UPDATE supplier_invoices SET paid_amount=$2, status=$3, row_version=row_version+1 WHERE id=$1`, [inv.id, paid, status]);
    await logAudit(client, {
      userId: req.user.id, role: roleOf(req), divisionId: inv.division_id, actionType: 'payment_recorded', entityType: 'supplier_invoice', entityId: inv.id,
      beforeValue: { paid_amount: Number(inv.paid_amount), status: inv.status }, afterValue: { payment_ref: ref, amount, mode, paid_amount: paid, status },
    });
    await logAudit(client, {
      userId: req.user.id, role: roleOf(req), divisionId: inv.division_id, actionType: 'payment_recorded', entityType: 'purchase_order', entityId: inv.po_id,
      afterValue: { invoice: inv.invoice_number, payment_ref: ref, amount },
    });
    await notifyVendor(client, inv.supplier_id, {
      eventType: 'payment_recorded', entityType: 'supplier_invoice', entityId: inv.id,
      title: `Payment of ₹${amount.toLocaleString('en-IN')} recorded for invoice ${inv.invoice_number}`, body: `${inv.po_number} · ${ref}`,
    });
    return { id, payment_ref: ref, amount, paid_amount: paid, status };
  });
  res.status(201).json({ data: out, created: true });
}));

export default r;
