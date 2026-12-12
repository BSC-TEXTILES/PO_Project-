import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query, withTransaction, newId, nextNumber, businessDate } from '../config/db.js';
import { generateSessionToken, hashToken } from '../middleware/auth.js';
import { rateLimit } from '../middleware/security.js';
import { validateUploadedFiles } from '../middleware/fileSecurity.js';
import { ApiError, badRequest, forbidden, notFoundError, ah } from '../utils/httpError.js';
import { notifyUsers, notifyRole } from '../utils/notify.js';
import { upload, publicUrl, fileStorageKey } from '../utils/storage.js';
import { logAudit } from '../utils/audit.js';
import { PAYMENT_TERMS, isDate, str, num, priceQuotation, vendorAudit } from '../utils/sourcing.js';

// Vendor portal — separate authentication and data isolation.
//   * Sessions live in vendor_sessions; an internal user token is never accepted
//     here and a vendor token is never accepted by the internal API.
//   * Every query is pinned to req.vendor.supplierId: a vendor only ever sees
//     its own invitations, quotations, orders, documents and notifications.
//   * Vendors never see budgets, target prices, other invited vendors or any
//     competing quotation.
const r = Router();

const IDLE_MINUTES = Number(process.env.VENDOR_SESSION_IDLE_MINUTES || 60);
const MAX_HOURS = Number(process.env.VENDOR_SESSION_MAX_HOURS || 12);
const ALIVE = `vs.logout_at IS NULL AND vs.last_seen_at > (UTC_TIMESTAMP(6) - INTERVAL ${IDLE_MINUTES} MINUTE)
               AND vs.login_at > (UTC_TIMESTAMP(6) - INTERVAL ${MAX_HOURS} HOUR)`;
// Compared against when the email is unknown, so both paths take the same time.
const DUMMY_HASH = bcrypt.hashSync('no-such-vendor-account', 10);
const VENDOR_PO_STATUSES = ['issued', 'partially_received', 'received', 'closed'];

async function authenticateVendor(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new ApiError(401, 'Vendor sign-in required');
    const hashed = hashToken(token);
    const { rows: [s] } = await query(
      `SELECT vs.vendor_user_id, vu.supplier_id, vu.full_name, vu.email, vu.status, sup.status AS supplier_status, sup.company_name
         FROM vendor_sessions vs
         JOIN vendor_users vu ON vu.id = vs.vendor_user_id
         JOIN suppliers sup ON sup.id = vu.supplier_id
        WHERE vs.token_hash = $1 AND ${ALIVE}`, [hashed]);
    if (!s) throw new ApiError(401, 'Vendor session expired — please sign in again');
    if (s.status !== 'active' || s.supplier_status !== 'active') throw new ApiError(401, 'Vendor account is not active');
    await query(`UPDATE vendor_sessions SET last_seen_at = UTC_TIMESTAMP(6) WHERE token_hash = $1`, [hashed]).catch(() => {});
    req.vendor = { id: s.vendor_user_id, supplierId: s.supplier_id, fullName: s.full_name, email: s.email, companyName: s.company_name, sessionHash: hashed };
    next();
  } catch (e) { next(e); }
}

// ─── Auth ───────────────────────────────────────────────────────────────────
r.post('/auth/login', rateLimit(10, 60 * 1000), ah(async (req, res) => {
  const email = str(req.body?.email, 255)?.toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!email || !password) throw badRequest('Email and password are required');
  const { rows: [vu] } = await query(
    `SELECT vu.*, s.status AS supplier_status, s.company_name FROM vendor_users vu JOIN suppliers s ON s.id = vu.supplier_id WHERE vu.email = $1`, [email]);
  // Same message for unknown email, wrong password and inactive account (no account enumeration).
  const fail = new ApiError(401, 'Invalid email or password');
  if (!vu) { await bcrypt.compare(password, DUMMY_HASH); throw fail; }
  if (vu.locked_until && new Date(vu.locked_until) > new Date()) throw new ApiError(423, 'Too many failed attempts — try again in 15 minutes');
  const ok = await bcrypt.compare(password, vu.password_hash);
  if (!ok) {
    await query(
      `UPDATE vendor_users SET failed_attempts = failed_attempts + 1,
              locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN UTC_TIMESTAMP(6) + INTERVAL 15 MINUTE ELSE locked_until END
        WHERE id = $1`, [vu.id]);
    throw fail;
  }
  if (vu.status !== 'active' || vu.supplier_status !== 'active') throw fail;
  const token = generateSessionToken();
  await query(
    `INSERT INTO vendor_sessions (id, vendor_user_id, token_hash, ip_address, user_agent) VALUES ($1,$2,$3,$4,$5)`,
    [newId(), vu.id, hashToken(token), String(req.ip || '').slice(0, 64), String(req.get('user-agent') || '').slice(0, 255)]);
  await query(`UPDATE vendor_users SET failed_attempts = 0, locked_until = NULL, last_login_at = UTC_TIMESTAMP(6) WHERE id = $1`, [vu.id]);
  await vendorAudit(null, { ...req, vendor: { id: vu.id, supplierId: vu.supplier_id } }, { action: 'login', entityType: 'vendor_user', entityId: vu.id });
  res.json({ token, vendor: { id: vu.id, fullName: vu.full_name, email: vu.email, supplierId: vu.supplier_id, companyName: vu.company_name } });
}));

r.use(authenticateVendor);

r.post('/auth/logout', ah(async (req, res) => {
  await query(`UPDATE vendor_sessions SET logout_at = UTC_TIMESTAMP(6) WHERE token_hash = $1`, [req.vendor.sessionHash]);
  await vendorAudit(null, req, { action: 'logout', entityType: 'vendor_user', entityId: req.vendor.id });
  res.json({ ok: true });
}));

r.get('/auth/me', ah(async (req, res) => {
  const { sessionHash, ...vendor } = req.vendor;
  res.json({ vendor });
}));

r.post('/auth/change-password', rateLimit(5, 60 * 1000), ah(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    throw badRequest('The new password needs at least 8 characters with letters and numbers');
  }
  const { rows: [vu] } = await query(`SELECT password_hash FROM vendor_users WHERE id = $1`, [req.vendor.id]);
  if (!(await bcrypt.compare(String(currentPassword || ''), vu.password_hash))) throw badRequest('Current password is incorrect');
  await query(`UPDATE vendor_users SET password_hash = $2 WHERE id = $1`, [req.vendor.id, await bcrypt.hash(newPassword, 10)]);
  await query(`UPDATE vendor_sessions SET logout_at = UTC_TIMESTAMP(6) WHERE vendor_user_id = $1 AND token_hash <> $2 AND logout_at IS NULL`, [req.vendor.id, req.vendor.sessionHash]);
  await vendorAudit(null, req, { action: 'change_password', entityType: 'vendor_user', entityId: req.vendor.id });
  res.json({ ok: true });
}));

// ─── Dashboard ──────────────────────────────────────────────────────────────
r.get('/dashboard', ah(async (req, res) => {
  const sid = req.vendor.supplierId;
  const { rows: [c] } = await query(
    `SELECT
       (SELECT COUNT(*) FROM rfq_invitations ri JOIN purchase_requisitions pr ON pr.id = ri.requisition_id
         WHERE ri.supplier_id = $1 AND pr.status = 'enquiry_open' AND ri.status IN ('invited','viewed','acknowledged')
           AND (pr.quote_deadline IS NULL OR pr.quote_deadline > UTC_TIMESTAMP(6))
           AND NOT EXISTS (SELECT 1 FROM vendor_quotations q WHERE q.invitation_id = ri.id AND q.status <> 'draft')) AS new_enquiries,
       (SELECT COUNT(*) FROM vendor_quotations WHERE supplier_id = $1 AND status = 'draft') AS drafts,
       (SELECT COUNT(*) FROM vendor_quotations WHERE supplier_id = $1 AND status = 'submitted') AS submitted,
       (SELECT COUNT(*) FROM vendor_quotations WHERE supplier_id = $1 AND status = 'revision_requested') AS revision_requests,
       (SELECT COUNT(*) FROM vendor_quotations WHERE supplier_id = $1 AND status IN ('won','partially_won')) AS won,
       (SELECT COUNT(*) FROM vendor_quotations WHERE supplier_id = $1 AND status = 'lost') AS lost,
       (SELECT COUNT(*) FROM purchase_orders WHERE supplier_id = $1 AND status IN ('issued','partially_received')) AS open_orders,
       (SELECT COUNT(*) FROM purchase_orders WHERE supplier_id = $1 AND status = 'issued' AND supplier_confirmed_at IS NULL) AS awaiting_ack,
       (SELECT COUNT(*) FROM vendor_notifications WHERE supplier_id = $1 AND is_read = 0) AS unread`, [sid]);
  const counts = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Number(v || 0)]));
  const { rows: notifications } = await query(
    `SELECT id, event_type, entity_type, entity_id, title, body, is_read, created_at FROM vendor_notifications
      WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 10`, [sid]);
  res.json({ data: { counts, notifications } });
}));

r.get('/notifications', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT id, event_type, entity_type, entity_id, title, body, is_read, created_at FROM vendor_notifications
      WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.vendor.supplierId]);
  res.json({ data: rows });
}));

r.post('/notifications/read', ah(async (req, res) => {
  await query(`UPDATE vendor_notifications SET is_read = 1 WHERE supplier_id = $1`, [req.vendor.supplierId]);
  res.json({ ok: true });
}));

// ─── Enquiries ──────────────────────────────────────────────────────────────
// Public fields of a requisition: no budget, target price, preferred vendors or requester identity.
const ENQUIRY_COLUMNS = `ri.id AS invitation_id, ri.status AS invitation_status, ri.invited_at, ri.acknowledged_at, ri.declined_at, ri.decline_reason,
       pr.id AS requisition_id, pr.pr_number, pr.title, pr.status AS requisition_status, pr.required_by, pr.quote_deadline,
       pr.enquiry_type, pr.category_label, d.code AS delivery_code, d.name AS delivery_location, loc.name AS delivery_address,
       loc.city AS delivery_city,
       (SELECT q.id FROM vendor_quotations q WHERE q.invitation_id = ri.id) AS quotation_id,
       (SELECT q.status FROM vendor_quotations q WHERE q.invitation_id = ri.id) AS quotation_status`;

async function loadInvitation(req, invitationId, executor = { query }, { lock = false } = {}) {
  const { rows: [inv] } = await executor.query(
    `SELECT ${ENQUIRY_COLUMNS}, ri.supplier_id
       FROM rfq_invitations ri
       JOIN purchase_requisitions pr ON pr.id = ri.requisition_id
       JOIN divisions d ON d.id = pr.division_id
       LEFT JOIN locations loc ON loc.id = pr.location_id
      WHERE ri.id = $1 AND ri.supplier_id = $2${lock ? ' FOR UPDATE' : ''}`, [invitationId, req.vendor.supplierId]);
  if (!inv) throw notFoundError('Enquiry not found');
  return inv;
}

async function enquiryItems(executor, requisitionId) {
  const { rows } = await executor.query(
    `SELECT i.id, i.line_no, i.product_name, i.product_type, i.brand_name, i.specifications, i.quality_specs,
            i.colour, i.size_label, i.variants, i.quantity, i.unit, i.reference_image_key,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = i.product_id ORDER BY pi.is_primary DESC, pi.sort_order LIMIT 1) AS product_image_key
       FROM purchase_requisition_items i WHERE i.requisition_id = $1 ORDER BY i.line_no`, [requisitionId]);
  return rows.map(({ reference_image_key: ref, product_image_key: img, ...i }) => ({ ...i, image_url: publicUrl(ref || img) || null }));
}

r.get('/enquiries', ah(async (req, res) => {
  const { status } = req.query; // open | closed | declined | all
  const clauses = ['ri.supplier_id = $1'];
  if (status === 'open') clauses.push(`pr.status = 'enquiry_open' AND ri.status <> 'declined'`);
  if (status === 'declined') clauses.push(`ri.status = 'declined'`);
  if (status === 'closed') clauses.push(`pr.status <> 'enquiry_open'`);
  const { rows } = await query(
    `SELECT ${ENQUIRY_COLUMNS},
            (SELECT COUNT(*) FROM purchase_requisition_items i WHERE i.requisition_id = pr.id) AS line_count,
            (SELECT COALESCE(SUM(i.quantity),0) FROM purchase_requisition_items i WHERE i.requisition_id = pr.id) AS total_quantity
       FROM rfq_invitations ri
       JOIN purchase_requisitions pr ON pr.id = ri.requisition_id
       JOIN divisions d ON d.id = pr.division_id
       LEFT JOIN locations loc ON loc.id = pr.location_id
      WHERE ${clauses.join(' AND ')} AND pr.status <> 'cancelled'
      ORDER BY ri.invited_at DESC LIMIT 200`, [req.vendor.supplierId]);
  res.json({ data: rows });
}));

r.get('/enquiries/:id', ah(async (req, res) => {
  const inv = await loadInvitation(req, req.params.id);
  if (inv.invitation_status === 'invited') {
    await query(`UPDATE rfq_invitations SET status='viewed', viewed_at=UTC_TIMESTAMP(6) WHERE id=$1 AND status='invited'`, [inv.invitation_id]);
    await vendorAudit(null, req, { action: 'view_enquiry', entityType: 'purchase_requisition', entityId: inv.requisition_id });
    inv.invitation_status = 'viewed';
  }
  const items = await enquiryItems({ query }, inv.requisition_id);
  const quotation = inv.quotation_id ? await loadQuotation(req, inv.quotation_id) : null;
  const { supplier_id: _s, ...pub } = inv;
  res.json({ data: { ...pub, items, quotation } });
}));

r.post('/enquiries/:id/acknowledge', ah(async (req, res) => {
  const inv = await loadInvitation(req, req.params.id);
  if (['declined', 'quoted'].includes(inv.invitation_status)) throw badRequest(`This enquiry is already ${inv.invitation_status}`);
  await query(`UPDATE rfq_invitations SET status='acknowledged', acknowledged_at=COALESCE(acknowledged_at, UTC_TIMESTAMP(6)),
                      viewed_at=COALESCE(viewed_at, UTC_TIMESTAMP(6)) WHERE id=$1`, [inv.invitation_id]);
  await vendorAudit(null, req, { action: 'acknowledge_enquiry', entityType: 'purchase_requisition', entityId: inv.requisition_id });
  res.json({ data: { status: 'acknowledged' } });
}));

r.post('/enquiries/:id/decline', ah(async (req, res) => {
  const reason = str(req.body?.reason, 1000);
  if (!reason) throw badRequest('Please give a reason for declining');
  await withTransaction(async (client) => {
    const inv = await loadInvitation(req, req.params.id, client, { lock: true });
    if (inv.requisition_status !== 'enquiry_open') throw badRequest('This enquiry is closed');
    if (inv.quotation_status && inv.quotation_status !== 'draft') throw badRequest('You have already submitted a quotation');
    await client.query(`UPDATE rfq_invitations SET status='declined', declined_at=UTC_TIMESTAMP(6), decline_reason=$2 WHERE id=$1`, [inv.invitation_id, reason]);
    await vendorAudit(client, req, { action: 'decline_enquiry', entityType: 'purchase_requisition', entityId: inv.requisition_id, reason });
    const { rows: [rq] } = await client.query(`SELECT created_by, pr_number FROM purchase_requisitions WHERE id = $1`, [inv.requisition_id]);
    await notifyUsers(client, [rq.created_by], {
      eventType: 'enquiry_declined', entityType: 'purchase_requisition', entityId: inv.requisition_id,
      title: `${req.vendor.companyName} declined enquiry ${rq.pr_number}`, body: reason,
    });
  });
  res.json({ data: { status: 'declined' } });
}));

// ─── Quotations ─────────────────────────────────────────────────────────────
async function loadQuotation(req, id, executor = { query }) {
  const { rows: [q] } = await executor.query(
    `SELECT q.*, pr.pr_number, pr.title AS requisition_title, pr.status AS requisition_status, pr.quote_deadline
       FROM vendor_quotations q JOIN purchase_requisitions pr ON pr.id = q.requisition_id
      WHERE q.id = $1 AND q.supplier_id = $2`, [id, req.vendor.supplierId]);
  if (!q) throw notFoundError('Quotation not found');
  const [{ rows: items }, { rows: versions }, { rows: documents }] = await Promise.all([
    executor.query(`SELECT qi.*, i.product_name AS requested_product, i.quantity AS requested_quantity, i.unit, i.line_no
                      FROM vendor_quotation_items qi JOIN purchase_requisition_items i ON i.id = qi.requisition_item_id
                     WHERE qi.quotation_id = $1 ORDER BY i.line_no`, [q.id]),
    executor.query(`SELECT version, created_at, JSON_EXTRACT(snapshot, '$.totals.grandTotal') AS grand_total
                      FROM vendor_quotation_versions WHERE quotation_id = $1 ORDER BY version`, [q.id]),
    executor.query(`SELECT id, entity_type, entity_id, doc_type, file_name, mime_type, size_bytes, storage_key, uploaded_at
                      FROM vendor_documents WHERE supplier_id = $1 AND removed_at IS NULL
                       AND ((entity_type = 'quotation' AND entity_id = $2)
                         OR (entity_type = 'quotation_item' AND entity_id IN (SELECT id FROM vendor_quotation_items WHERE quotation_id = $2)))
                     ORDER BY uploaded_at`, [req.vendor.supplierId, q.id]),
  ]);
  return { ...q, items, versions, documents: documents.map((d) => ({ ...d, url: publicUrl(d.storage_key) })) };
}

function canEditQuote(inv, existing) {
  if (existing?.status === 'revision_requested') return ['enquiry_open', 'evaluation'].includes(inv.requisition_status);
  if (inv.requisition_status !== 'enquiry_open') return false;
  if (inv.quote_deadline && new Date(inv.quote_deadline) <= new Date()) return false;
  return !existing || ['draft', 'submitted'].includes(existing.status);
}

function quoteHeader(body) {
  const h = {
    vendorReference: str(body.vendorReference, 100),
    paymentTerms: body.paymentTerms || null,
    creditDays: num(body.creditDays),
    leadTimeDays: num(body.leadTimeDays),
    expectedDispatchDate: body.expectedDispatchDate || null,
    validUntil: body.validUntil || null,
    warranty: str(body.warranty, 2000),
    remarks: str(body.remarks, 4000),
    freight: num(body.freight) || 0,
    otherCharges: num(body.otherCharges) || 0,
  };
  if (h.paymentTerms && !PAYMENT_TERMS.includes(h.paymentTerms)) throw badRequest(`Payment terms must be one of ${PAYMENT_TERMS.join(', ')}`);
  if (h.creditDays !== null && !(Number.isInteger(h.creditDays) && h.creditDays >= 0)) throw badRequest('Credit days must be whole days');
  if (h.leadTimeDays !== null && !(Number.isInteger(h.leadTimeDays) && h.leadTimeDays >= 0)) throw badRequest('Lead time must be whole days');
  if (h.expectedDispatchDate && !isDate(h.expectedDispatchDate)) throw badRequest('Expected dispatch date must be YYYY-MM-DD');
  if (h.validUntil && !isDate(h.validUntil)) throw badRequest('Validity date must be YYYY-MM-DD');
  return h;
}

async function saveQuotation(client, req, inv, body) {
  const { rows: [existing] } = await client.query(
    `SELECT * FROM vendor_quotations WHERE invitation_id = $1 FOR UPDATE`, [inv.invitation_id]);
  if (!canEditQuote(inv, existing)) throw badRequest('This enquiry is closed for quotations');
  if (existing && body.rowVersion !== undefined && Number(body.rowVersion) !== Number(existing.row_version)) {
    throw new ApiError(409, 'This quotation was changed in another window. Reload and try again.');
  }
  const h = quoteHeader(body);
  const { rows: reqItems } = await client.query(`SELECT id, quantity FROM purchase_requisition_items WHERE requisition_id = $1`, [inv.requisition_id]);
  const allowed = new Set(reqItems.map((i) => i.id));
  const lines = (Array.isArray(body.items) ? body.items : []).filter((l) => l && l.unitPrice !== '' && l.unitPrice !== null && l.unitPrice !== undefined);
  for (const l of lines) if (!allowed.has(String(l.requisitionItemId))) throw badRequest('A quoted line does not belong to this enquiry');
  const priced = priceQuotation(lines, { freight: h.freight, otherCharges: h.otherCharges });

  let id = existing?.id;
  if (!id) {
    id = newId();
    const number = await nextNumber(client, 'QT', null, new Date().getFullYear());
    await client.query(
      `INSERT INTO vendor_quotations (id, quotation_number, requisition_id, supplier_id, invitation_id, version, status)
       VALUES ($1,$2,$3,$4,$5,0,'draft')`, [id, number, inv.requisition_id, req.vendor.supplierId, inv.invitation_id]);
  }
  const t = priced.totals;
  await client.query(
    `UPDATE vendor_quotations SET vendor_reference=$2, subtotal=$3, discount_amount=$4, tax_amount=$5, freight_amount=$6, other_charges=$7,
            grand_total=$8, payment_terms=$9, credit_days=$10, lead_time_days=$11, expected_dispatch_date=$12, valid_until=$13,
            warranty=$14, remarks=$15, row_version=row_version+1
      WHERE id=$1`,
    [id, h.vendorReference, t.subtotal, t.discount, t.tax, t.freight, t.otherCharges, t.grandTotal, h.paymentTerms,
     h.creditDays, h.leadTimeDays, h.expectedDispatchDate, h.validUntil, h.warranty, h.remarks]);
  // Keep line ids stable (documents may be attached to them): upsert by requisition item.
  const keep = [];
  for (const l of priced.lines) {
    const { rows: [cur] } = await client.query(
      `SELECT id FROM vendor_quotation_items WHERE quotation_id = $1 AND requisition_item_id = $2`, [id, l.requisitionItemId]);
    const lineId = cur?.id || newId();
    keep.push(lineId);
    const values = [l.offeredProductName, l.brand, l.specifications, l.offeredQuantity, l.unitPrice, l.discountPercent, l.taxPercent,
      l.lineSubtotal, l.lineDiscount, l.lineTax, l.lineTotal, l.moq, l.availableStock, l.leadTimeDays, l.priceSlabs ? JSON.stringify(l.priceSlabs) : null];
    if (cur) {
      await client.query(
        `UPDATE vendor_quotation_items SET offered_product_name=$2, brand=$3, specifications=$4, offered_quantity=$5, unit_price=$6,
                discount_percent=$7, tax_percent=$8, line_subtotal=$9, line_discount=$10, line_tax=$11, line_total=$12, moq=$13,
                available_stock=$14, lead_time_days=$15, price_slabs=$16 WHERE id=$1`, [lineId, ...values]);
    } else {
      await client.query(
        `INSERT INTO vendor_quotation_items (id, quotation_id, requisition_item_id, offered_product_name, brand, specifications, offered_quantity,
            unit_price, discount_percent, tax_percent, line_subtotal, line_discount, line_tax, line_total, moq, available_stock, lead_time_days, price_slabs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`, [lineId, id, l.requisitionItemId, ...values]);
    }
  }
  await client.query(`DELETE FROM vendor_quotation_items WHERE quotation_id = $1 AND id NOT IN ($2)`, [id, keep]);
  return { id, existing, totals: t, header: h, lines: priced.lines };
}

r.put('/enquiries/:id/quotation', ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const inv = await loadInvitation(req, req.params.id, client, { lock: true });
    if (inv.invitation_status === 'declined') throw badRequest('You declined this enquiry');
    const saved = await saveQuotation(client, req, inv, req.body || {});
    // A submitted quotation that is edited goes back to draft until it is re-submitted (a new version).
    if (saved.existing?.status === 'submitted') {
      await client.query(`UPDATE vendor_quotations SET status='draft' WHERE id=$1`, [saved.id]);
    }
    if (['invited', 'viewed'].includes(inv.invitation_status)) {
      await client.query(`UPDATE rfq_invitations SET status='acknowledged', acknowledged_at=COALESCE(acknowledged_at, UTC_TIMESTAMP(6)) WHERE id=$1`, [inv.invitation_id]);
    }
    await vendorAudit(client, req, {
      action: saved.existing ? 'update_quotation_draft' : 'create_quotation_draft', entityType: 'vendor_quotation', entityId: saved.id,
      before: saved.existing ? { grand_total: Number(saved.existing.grand_total), status: saved.existing.status } : null,
      after: { grand_total: saved.totals.grandTotal, lines: saved.lines.length },
    });
    return loadQuotation(req, saved.id, client);
  });
  res.json({ data: out });
}));

r.post('/enquiries/:id/quotation/submit', ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const inv = await loadInvitation(req, req.params.id, client, { lock: true });
    if (inv.invitation_status === 'declined') throw badRequest('You declined this enquiry');
    // Saving and submitting happen in one transaction when the form sends its values.
    const saved = req.body?.items ? await saveQuotation(client, req, inv, req.body) : null;
    const { rows: [q] } = await client.query(`SELECT * FROM vendor_quotations WHERE invitation_id = $1 FOR UPDATE`, [inv.invitation_id]);
    if (!q) throw badRequest('Save your quotation first');
    if (!canEditQuote(inv, q)) throw badRequest('This enquiry is closed for quotations');
    if (q.status === 'submitted' && !saved) throw new ApiError(409, 'This version is already submitted');
    if (!q.valid_until) throw badRequest('Give a quotation validity date');
    if (String(q.valid_until instanceof Date ? q.valid_until.toISOString().slice(0, 10) : q.valid_until).slice(0, 10) < businessDate()) {
      throw badRequest('The validity date is in the past');
    }
    if (!q.payment_terms) throw badRequest('Choose payment terms');
    const { rows: items } = await client.query(`SELECT * FROM vendor_quotation_items WHERE quotation_id = $1`, [q.id]);
    if (!items.length) throw badRequest('Quote at least one item');
    if (items.some((i) => !(Number(i.unit_price) > 0))) throw badRequest('Every quoted item needs a unit price above zero');

    const version = Number(q.version) + 1;
    const snapshot = {
      quotation_number: q.quotation_number, version, submitted_at: new Date().toISOString(),
      header: {
        payment_terms: q.payment_terms, credit_days: q.credit_days, lead_time_days: q.lead_time_days,
        expected_dispatch_date: q.expected_dispatch_date, valid_until: q.valid_until, warranty: q.warranty, remarks: q.remarks,
        vendor_reference: q.vendor_reference,
      },
      totals: {
        subtotal: Number(q.subtotal), discount: Number(q.discount_amount), tax: Number(q.tax_amount),
        freight: Number(q.freight_amount), otherCharges: Number(q.other_charges), grandTotal: Number(q.grand_total),
      },
      items: items.map((i) => ({
        requisition_item_id: i.requisition_item_id, offered_product_name: i.offered_product_name, brand: i.brand,
        offered_quantity: Number(i.offered_quantity), unit_price: Number(i.unit_price), discount_percent: Number(i.discount_percent),
        tax_percent: Number(i.tax_percent), line_total: Number(i.line_total), moq: i.moq, available_stock: i.available_stock,
        lead_time_days: i.lead_time_days, price_slabs: i.price_slabs,
      })),
    };
    await client.query(
      `INSERT INTO vendor_quotation_versions (id, quotation_id, version, snapshot, submitted_by_vendor_user) VALUES ($1,$2,$3,$4,$5)`,
      [newId(), q.id, version, JSON.stringify(snapshot), req.vendor.id]);
    await client.query(
      `UPDATE vendor_quotations SET status='submitted', version=$2, submitted_at=UTC_TIMESTAMP(6), submitted_by=$3, row_version=row_version+1 WHERE id=$1`,
      [q.id, version, req.vendor.id]);
    await client.query(`UPDATE rfq_invitations SET status='quoted' WHERE id=$1`, [inv.invitation_id]);
    await vendorAudit(client, req, {
      action: version > 1 ? 'revise_quotation' : 'submit_quotation', entityType: 'vendor_quotation', entityId: q.id,
      before: version > 1 ? { version: version - 1 } : null, after: { version, grand_total: Number(q.grand_total) },
    });
    const { rows: [rq] } = await client.query(`SELECT created_by, published_by, pr_number, division_id FROM purchase_requisitions WHERE id = $1`, [inv.requisition_id]);
    await notifyUsers(client, [...new Set([rq.created_by, rq.published_by].filter(Boolean))], {
      eventType: version > 1 ? 'quotation_revised' : 'quotation_submitted', entityType: 'purchase_requisition', entityId: inv.requisition_id,
      title: `${req.vendor.companyName} ${version > 1 ? 'revised' : 'submitted'} a quotation for ${rq.pr_number}`,
      body: `${q.quotation_number} v${version}`,
    });
    return loadQuotation(req, q.id, client);
  });
  res.json({ data: out });
}));

r.get('/quotations', ah(async (req, res) => {
  const STATUS = { drafts: ['draft'], submitted: ['submitted'], revisions: ['revision_requested'], won: ['won', 'partially_won'], lost: ['lost'] };
  const list = STATUS[req.query.status] || null;
  const params = [req.vendor.supplierId];
  if (list) params.push(list);
  const { rows } = await query(
    `SELECT q.id, q.quotation_number, q.version, q.status, q.grand_total, q.valid_until, q.submitted_at, q.updated_at, q.revision_note,
            q.invitation_id, pr.pr_number, pr.title AS requisition_title, pr.quote_deadline
       FROM vendor_quotations q JOIN purchase_requisitions pr ON pr.id = q.requisition_id
      WHERE q.supplier_id = $1 ${list ? 'AND q.status IN ($2)' : ''}
      ORDER BY q.updated_at DESC LIMIT 200`, params);
  res.json({ data: rows });
}));

r.get('/quotations/:id', ah(async (req, res) => {
  res.json({ data: await loadQuotation(req, req.params.id) });
}));

// Documents and product images for a quotation (or one quoted line).
r.post('/quotations/:id/documents', upload.array('files', 10), validateUploadedFiles(), ah(async (req, res) => {
  if (!req.files?.length) throw badRequest('Choose at least one file');
  const q = await loadQuotation(req, req.params.id);
  const itemId = req.body?.quotationItemId ? String(req.body.quotationItemId) : null;
  if (itemId && !q.items.some((i) => i.id === itemId)) throw badRequest('Line does not belong to this quotation');
  const docType = req.body?.docType === 'product_image' ? 'product_image' : 'document';
  if (docType === 'product_image' && req.files.some((f) => !String(f.mimetype).startsWith('image/'))) {
    throw badRequest('Product images must be JPG, PNG or WEBP images');
  }
  const saved = [];
  await withTransaction(async (client) => {
    for (const f of req.files) {
      const id = newId();
      const key = fileStorageKey(f.path);
      await client.query(
        `INSERT INTO vendor_documents (id, supplier_id, vendor_user_id, entity_type, entity_id, doc_type, file_name, mime_type, size_bytes, storage_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, req.vendor.supplierId, req.vendor.id, itemId ? 'quotation_item' : 'quotation', itemId || q.id, docType,
         String(f.originalname).slice(0, 255), String(f.mimetype || 'application/octet-stream').slice(0, 120), f.size, key]);
      saved.push({ id, file_name: f.originalname, url: publicUrl(key), doc_type: docType });
    }
    await vendorAudit(client, req, { action: 'upload_document', entityType: 'vendor_quotation', entityId: q.id, after: { files: saved.map((s) => s.file_name), doc_type: docType } });
  });
  res.status(201).json({ data: saved });
}));

r.delete('/documents/:docId', ah(async (req, res) => {
  const { rows: [d] } = await query(`SELECT * FROM vendor_documents WHERE id = $1 AND supplier_id = $2 AND removed_at IS NULL`, [req.params.docId, req.vendor.supplierId]);
  if (!d) throw notFoundError('Document not found');
  await query(`UPDATE vendor_documents SET removed_at = UTC_TIMESTAMP(6) WHERE id = $1`, [d.id]);
  await vendorAudit(null, req, { action: 'remove_document', entityType: 'vendor_document', entityId: d.id, before: { file_name: d.file_name } });
  res.json({ ok: true });
}));

r.get('/documents', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT id, entity_type, entity_id, doc_type, file_name, mime_type, size_bytes, storage_key, uploaded_at
       FROM vendor_documents WHERE supplier_id = $1 AND removed_at IS NULL ORDER BY uploaded_at DESC LIMIT 300`, [req.vendor.supplierId]);
  res.json({ data: rows.map((d) => ({ ...d, url: publicUrl(d.storage_key) })) });
}));

// ─── Purchase orders (issued to this vendor only) ───────────────────────────
async function loadVendorPO(req, id, executor = { query }) {
  const { rows: [po] } = await executor.query(
    `SELECT po.id, po.po_number, po.po_date, po.status, po.expected_delivery_date, po.payment_terms, po.delivery_terms,
            po.currency, po.issued_at, po.supplier_confirmed_at, po.supplier_reference, po.lr_number, po.transporter_name, po.dispatch_date,
            po.subtotal, po.order_discount_amount, po.tax_amount, po.charges_amount, po.grand_total, po.division_id, po.created_by,
            d.code AS delivery_code, d.name AS delivery_location, loc.name AS delivery_address, loc.address AS delivery_street, loc.city AS delivery_city,
            pr.pr_number, q.quotation_number
       FROM purchase_orders po
       JOIN divisions d ON d.id = po.division_id
       LEFT JOIN locations loc ON loc.id = po.location_id
       LEFT JOIN purchase_requisitions pr ON pr.id = po.requisition_id
       LEFT JOIN vendor_quotations q ON q.id = po.quotation_id
      WHERE po.id = $1 AND po.supplier_id = $2 AND po.status IN ($3)`, [id, req.vendor.supplierId, VENDOR_PO_STATUSES]);
  if (!po) throw notFoundError('Purchase order not found');
  return po;
}

r.get('/orders', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT po.id, po.po_number, po.po_date, po.status, po.expected_delivery_date, po.grand_total, po.supplier_confirmed_at,
            po.lr_number, po.dispatch_date, d.code AS delivery_code,
            (SELECT COALESCE(SUM(total_quantity),0) FROM purchase_order_items i WHERE i.po_id = po.id) AS total_quantity
       FROM purchase_orders po JOIN divisions d ON d.id = po.division_id
      WHERE po.supplier_id = $1 AND po.status IN ($2)
      ORDER BY po.issued_at DESC, po.created_at DESC LIMIT 300`, [req.vendor.supplierId, VENDOR_PO_STATUSES]);
  res.json({ data: rows });
}));

r.get('/orders/:id', ah(async (req, res) => {
  const po = await loadVendorPO(req, req.params.id);
  const [{ rows: items }, { rows: dispatches }, { rows: taxes }, { rows: charges }] = await Promise.all([
    query(`SELECT i.id, i.line_no, i.description, i.purchase_price, i.discount_type, i.discount_value, i.total_quantity,
                  JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.name')) AS product_name,
                  JSON_UNQUOTE(JSON_EXTRACT(i.product_snapshot, '$.sku')) AS sku,
                  JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.brand_name')) AS brand_name,
                  (SELECT JSON_ARRAYAGG(JSON_OBJECT('size', q.size_label, 'quantity', q.quantity)) FROM purchase_order_quantities q WHERE q.po_item_id = i.id) AS sizes,
                  (SELECT COALESCE(SUM(ri.received_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                     WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS received_qty,
                  (SELECT COALESCE(SUM(ri.rejected_qty + ri.damaged_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                     WHERE ri.po_item_id = i.id AND rc.status = 'posted') AS rejected_qty
             FROM purchase_order_items i WHERE i.po_id = $1 ORDER BY i.line_no`, [po.id]),
    query(`SELECT id, dispatch_date, lr_number, transporter_name, vehicle_number, invoice_number, package_count, dispatched_quantity,
                  expected_delivery_date, remarks, created_at FROM vendor_dispatches WHERE po_id = $1 AND supplier_id = $2 ORDER BY created_at`,
          [po.id, req.vendor.supplierId]),
    query(`SELECT tax_name, rate, tax_amount FROM purchase_order_taxes WHERE po_id = $1`, [po.id]),
    query(`SELECT charge_type, description, amount FROM purchase_order_charges WHERE po_id = $1`, [po.id]),
  ]);
  const { division_id: _d, created_by: _c, ...pub } = po;
  res.json({ data: { ...pub, items, dispatches, taxes, charges } });
}));

r.post('/orders/:id/acknowledge', ah(async (req, res) => {
  const reference = str(req.body?.reference, 100);
  const out = await withTransaction(async (client) => {
    const po = await loadVendorPO(req, req.params.id, client);
    if (!['issued', 'partially_received'].includes(po.status)) throw badRequest('Only an open purchase order can be acknowledged');
    if (po.supplier_confirmed_at) return { acknowledgedAt: po.supplier_confirmed_at, alreadyAcknowledged: true };
    await client.query(
      `UPDATE purchase_orders SET supplier_confirmed_at = UTC_TIMESTAMP(6), supplier_reference = COALESCE($2, supplier_reference) WHERE id = $1`,
      [po.id, reference]);
    await logAudit(client, {
      userId: null, role: 'vendor', divisionId: po.division_id, actionType: 'supplier_confirmed', entityType: 'purchase_order', entityId: po.id,
      afterValue: { via: 'vendor_portal', vendor_user: req.vendor.email, reference },
    });
    await vendorAudit(client, req, { action: 'acknowledge_po', entityType: 'purchase_order', entityId: po.id, after: { reference } });
    await notifyUsers(client, [po.created_by], {
      eventType: 'po_acknowledged', entityType: 'purchase_order', entityId: po.id,
      title: `${req.vendor.companyName} acknowledged ${po.po_number}`, body: reference ? `Vendor reference ${reference}` : null,
    });
    return { acknowledgedAt: new Date().toISOString(), alreadyAcknowledged: false };
  });
  res.json({ data: out });
}));

r.post('/orders/:id/dispatch', ah(async (req, res) => {
  const b = req.body || {};
  const d = {
    dispatchDate: b.dispatchDate, lrNumber: str(b.lrNumber, 100), transporterName: str(b.transporterName, 150),
    vehicleNumber: str(b.vehicleNumber, 50), invoiceNumber: str(b.invoiceNumber, 100),
    packageCount: num(b.packageCount), dispatchedQuantity: num(b.dispatchedQuantity),
    expectedDeliveryDate: b.expectedDeliveryDate || null, remarks: str(b.remarks, 2000),
  };
  if (!isDate(d.dispatchDate)) throw badRequest('Dispatch date is required (YYYY-MM-DD)');
  if (d.expectedDeliveryDate && !isDate(d.expectedDeliveryDate)) throw badRequest('Expected delivery date must be YYYY-MM-DD');
  if (!d.lrNumber && !d.transporterName) throw badRequest('Give the LR number or the transporter');
  for (const [k, v] of [['Packages', d.packageCount], ['Dispatched quantity', d.dispatchedQuantity]]) {
    if (v !== null && !(Number.isInteger(v) && v >= 0)) throw badRequest(`${k} must be a whole number`);
  }
  const out = await withTransaction(async (client) => {
    const po = await loadVendorPO(req, req.params.id, client);
    if (!['issued', 'partially_received'].includes(po.status)) throw badRequest('Dispatch can be recorded only for an open purchase order');
    if (!po.supplier_confirmed_at) throw badRequest('Acknowledge the purchase order before recording a dispatch');
    const id = newId();
    await client.query(
      `INSERT INTO vendor_dispatches (id, po_id, supplier_id, vendor_user_id, dispatch_date, lr_number, transporter_name, vehicle_number,
          invoice_number, package_count, dispatched_quantity, expected_delivery_date, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, po.id, req.vendor.supplierId, req.vendor.id, d.dispatchDate, d.lrNumber, d.transporterName, d.vehicleNumber,
       d.invoiceNumber, d.packageCount, d.dispatchedQuantity, d.expectedDeliveryDate, d.remarks]);
    // The PO shows the vendor's LR details until the store's LR tracking record takes over.
    const { rows: [tracked] } = await client.query(
      `SELECT id FROM lr_tracking WHERE po_id = $1 AND record_state = 'active' LIMIT 1`, [po.id]);
    if (!tracked) {
      await client.query(
        `UPDATE purchase_orders SET lr_number = COALESCE($2, lr_number), transporter_name = COALESCE($3, transporter_name),
                dispatch_date = $4 WHERE id = $1`, [po.id, d.lrNumber, d.transporterName, d.dispatchDate]);
    }
    await logAudit(client, {
      userId: null, role: 'vendor', divisionId: po.division_id, actionType: 'vendor_dispatch', entityType: 'purchase_order', entityId: po.id,
      afterValue: { via: 'vendor_portal', vendor_user: req.vendor.email, ...d },
    });
    await vendorAudit(client, req, { action: 'record_dispatch', entityType: 'purchase_order', entityId: po.id, after: d });
    const n = {
      eventType: 'vendor_dispatch', entityType: 'purchase_order', entityId: po.id,
      title: `${req.vendor.companyName} dispatched goods for ${po.po_number}`,
      body: [d.lrNumber && `LR ${d.lrNumber}`, d.transporterName, d.packageCount !== null && `${d.packageCount} package(s)`].filter(Boolean).join(' · '),
    };
    await notifyUsers(client, [po.created_by], n);
    for (const role of ['receiving_user', 'store_manager']) await notifyRole(client, role, n, po.division_id);
    return { id };
  });
  res.status(201).json({ data: out });
}));

// ─── Company profile (contact fields only; tax and bank details change through BSC) ─
r.get('/profile', ah(async (req, res) => {
  const { rows: [s] } = await query(
    `SELECT code, company_name, contact_person, mobile, email, address, gstin, pan, payment_terms, logo_url FROM suppliers WHERE id = $1`,
    [req.vendor.supplierId]);
  const { rows: users } = await query(
    `SELECT id, full_name, email, mobile, status, last_login_at FROM vendor_users WHERE supplier_id = $1 ORDER BY full_name`, [req.vendor.supplierId]);
  res.json({ data: { ...s, users } });
}));

r.put('/profile', ah(async (req, res) => {
  const b = req.body || {};
  const next = { contact_person: str(b.contactPerson, 160), mobile: str(b.mobile, 30), email: str(b.email, 255), address: str(b.address, 1000) };
  if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) throw badRequest('Enter a valid email address');
  if (next.mobile && !/^[+\d][\d\s-]{6,20}$/.test(next.mobile)) throw badRequest('Enter a valid phone number');
  await withTransaction(async (client) => {
    const { rows: [before] } = await client.query(`SELECT contact_person, mobile, email, address FROM suppliers WHERE id = $1 FOR UPDATE`, [req.vendor.supplierId]);
    await client.query(`UPDATE suppliers SET contact_person=$2, mobile=$3, email=$4, address=$5, updated_at=UTC_TIMESTAMP(6) WHERE id=$1`,
      [req.vendor.supplierId, next.contact_person, next.mobile, next.email, next.address]);
    await vendorAudit(client, req, { action: 'update_profile', entityType: 'supplier', entityId: req.vendor.supplierId, before, after: next });
  });
  res.json({ ok: true });
}));

// Guard: nothing else under /api/vendor-portal.
r.use((req, res, next) => next(forbidden('Not available in the vendor portal')));

export default r;
