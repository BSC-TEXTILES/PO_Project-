import { Router } from 'express';
import { query, withTransaction, newId, nextNumber, businessDate } from '../config/db.js';
import { authenticate, requirePermission, scopeDivision } from '../middleware/auth.js';
import { badRequest, forbidden, notFoundError, ApiError, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import { notifyUsers, notifyRole } from '../utils/notify.js';
import { publicUrl } from '../utils/storage.js';
import { round2 } from '../utils/pricing.js';
import {
  PAYMENT_TERMS, isDate, str, num, netUnitPrice, quoteLine, eligibleVendors, notifyVendor, settingValue,
} from '../utils/sourcing.js';
import {
  persistLines, writeSnapshots, nextPoNumber, getSetting, PO_POLICY_DEFAULTS,
} from './purchaseOrders.js';
import { generatePOQR } from '../utils/qrCode.js';

// Sourcing workflow (internal side):
//   requisition → publish enquiry → vendor quotations → comparison →
//   recommendation → approval on the configured hierarchy → PO generation.
// Vendors work through /api/vendor-portal; nothing here is reachable with a
// vendor session.
const r = Router();
r.use(authenticate);

const VIEW = requirePermission('requisitions.view');
const CREATE = requirePermission('requisitions.create');
const PUBLISH = requirePermission('requisitions.publish');
const COMPARE = requirePermission('quotations.compare');
const RECOMMEND = requirePermission('quotations.recommend');
const CONVERT = requirePermission('requisitions.convert');
const ACT = requirePermission('approvals.act');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ['draft', 'submitted', 'enquiry_open', 'evaluation', 'recommended', 'approved', 'po_created', 'rejected', 'cancelled', 'closed'];
const has = (user, code) => user.isSuperAdmin || user.permissions.includes(code);
const roleOf = (req) => req.user.roles.join(',');

async function audit(client, req, rq, actionType, { before = null, after = null, reason = null, entityType = 'purchase_requisition', entityId = null } = {}) {
  await logAudit(client, {
    userId: req.user.id, role: roleOf(req), divisionId: rq.division_id, sectionId: rq.section_id || null,
    actionType, entityType, entityId: entityId || rq.id, beforeValue: before, afterValue: after, reason,
  });
}

async function loadRequisition(idOrNumber, executor = { query }, { lock = false } = {}) {
  const v = String(idOrNumber || '');
  const { rows: [rq] } = await executor.query(
    `SELECT * FROM purchase_requisitions WHERE ${UUID_RE.test(v) ? 'id' : 'pr_number'} = $1${lock ? ' FOR UPDATE' : ''}`, [v]);
  if (!rq) throw notFoundError('Purchase requisition not found');
  return rq;
}

function assertScope(req, rq) {
  scopeDivision(req, rq.division_id);
  const sections = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []);
  if (sections.length && rq.section_id && !sections.includes(String(rq.section_id))) {
    throw forbidden('This requisition belongs to a collection you are not assigned to');
  }
}

/** Optimistic concurrency: a stale rowVersion from the browser is a 409, never a silent overwrite. */
function assertRowVersion(rq, body) {
  const sent = body?.rowVersion;
  if (sent !== undefined && sent !== null && Number(sent) !== Number(rq.row_version)) {
    throw new ApiError(409, 'This requisition was changed by someone else. Reload it and try again.');
  }
}

async function loadItems(executor, requisitionId) {
  const { rows } = await executor.query(
    `SELECT i.*, p.sku, p.barcode, p.section_id, p.name AS catalogue_name, b.brand_name AS catalogue_brand,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = i.product_id
              ORDER BY pi.is_primary DESC, pi.sort_order LIMIT 1) AS product_image_key
       FROM purchase_requisition_items i
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN brands b ON b.id = p.brand_id
      WHERE i.requisition_id = $1 ORDER BY i.line_no`, [requisitionId]);
  return rows.map((i) => ({
    ...i,
    image_url: publicUrl(i.reference_image_key || i.product_image_key) || null,
  }));
}

// ─── Validation of requisition input ─────────────────────────────────────────
async function validateHeader(client, req, body, { partial = false } = {}) {
  const h = {
    title: str(body.title),
    divisionId: body.divisionId || null,
    departmentId: body.departmentId || null,
    sectionId: body.sectionId || null,
    locationId: body.locationId || null,
    categoryLabel: str(body.categoryLabel, 120),
    requiredBy: body.requiredBy || null,
    quoteDeadline: body.quoteDeadline || null,
    enquiryType: body.enquiryType === 'private' ? 'private' : 'broadcast',
    preferredSupplierIds: Array.isArray(body.preferredSupplierIds) ? [...new Set(body.preferredSupplierIds.map(String))] : [],
    budgetAmount: num(body.budgetAmount),
    remarks: str(body.remarks, 4000),
  };
  if (!partial || body.title !== undefined) if (!h.title) throw badRequest('A short title is required (for example "Men\'s white formal shirts")');
  if (!h.divisionId) throw badRequest('Choose the delivery location (BEL, DAV or SHI)');
  const { rows: [div] } = await client.query(`SELECT id, code, status FROM divisions WHERE id = $1`, [h.divisionId]);
  if (!div || div.status !== 'active') throw badRequest('Delivery location not found or inactive');
  scopeDivision(req, div.id);
  if (h.requiredBy && !isDate(String(h.requiredBy).slice(0, 10))) throw badRequest('Required-by must be a date (YYYY-MM-DD)');
  if (h.quoteDeadline && Number.isNaN(Date.parse(h.quoteDeadline))) throw badRequest('Quotation deadline must be a date and time');
  if (h.budgetAmount !== null && !(h.budgetAmount >= 0)) throw badRequest('Budget cannot be negative');
  if (h.sectionId) {
    const { rows: [sec] } = await client.query(`SELECT id, department_id, status FROM sections WHERE id = $1`, [h.sectionId]);
    if (!sec || sec.status !== 'active') throw badRequest('Collection not found or inactive');
    if (!h.departmentId) h.departmentId = sec.department_id;
  }
  if (h.locationId) {
    const { rows: [loc] } = await client.query(`SELECT id, status FROM locations WHERE id = $1`, [h.locationId]);
    if (!loc || loc.status === 'archived') throw badRequest('Delivery address not found');
  }
  if (h.preferredSupplierIds.length) {
    const { rows } = await client.query(`SELECT id FROM suppliers WHERE id IN ($1) AND status = 'active'`, [h.preferredSupplierIds]);
    if (rows.length !== h.preferredSupplierIds.length) throw badRequest('A preferred vendor is unknown or inactive');
  }
  if (h.enquiryType === 'private' && !h.preferredSupplierIds.length) {
    throw badRequest('A private enquiry needs at least one selected vendor');
  }
  return { h, div };
}

async function validateItems(client, items) {
  if (!Array.isArray(items) || !items.length) throw badRequest('Add at least one product line');
  if (items.length > 200) throw badRequest('A requisition can have at most 200 lines');
  const out = [];
  for (const [idx, it] of items.entries()) {
    const n = idx + 1;
    let product = null;
    if (it.productId) {
      const { rows: [p] } = await client.query(
        `SELECT p.id, p.name, p.brand_id, p.category_id, p.section_id, b.brand_name
           FROM products p LEFT JOIN brands b ON b.id = p.brand_id WHERE p.id = $1`, [it.productId]);
      if (!p) throw badRequest(`Line ${n}: catalogue product not found`);
      product = p;
    }
    const quantity = Number(it.quantity);
    if (!(quantity > 0) || !Number.isFinite(quantity)) throw badRequest(`Line ${n}: quantity must be more than zero`);
    const targetPrice = num(it.targetPrice);
    if (targetPrice !== null && !(targetPrice >= 0)) throw badRequest(`Line ${n}: target price cannot be negative`);
    const name = str(it.productName) || product?.name;
    if (!name) throw badRequest(`Line ${n}: product name is required`);
    out.push({
      productId: product?.id || null,
      productName: name,
      productType: str(it.productType, 120),
      brandId: it.brandId || product?.brand_id || null,
      brandName: str(it.brandName, 160) || product?.brand_name || null,
      categoryId: it.categoryId || product?.category_id || null,
      specifications: str(it.specifications, 4000),
      qualitySpecs: str(it.qualitySpecs, 4000),
      colour: str(it.colour, 80),
      sizeLabel: str(it.sizeLabel, 40),
      variants: str(it.variants),
      quantity,
      unit: str(it.unit, 20) || 'pcs',
      targetPrice,
      referenceImageKey: str(it.referenceImageKey, 500),
    });
  }
  return out;
}

async function writeItems(client, requisitionId, items) {
  await client.query(`DELETE FROM purchase_requisition_items WHERE requisition_id = $1`, [requisitionId]);
  let line = 0;
  for (const it of items) {
    line += 1;
    await client.query(
      `INSERT INTO purchase_requisition_items (id, requisition_id, line_no, product_id, product_name, product_type, brand_id,
          brand_name, category_id, specifications, quality_specs, colour, size_label, variants, quantity, unit, target_price, reference_image_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [newId(), requisitionId, line, it.productId, it.productName, it.productType, it.brandId, it.brandName, it.categoryId,
       it.specifications, it.qualitySpecs, it.colour, it.sizeLabel, it.variants, it.quantity, it.unit, it.targetPrice, it.referenceImageKey]);
  }
}

// ─── List ────────────────────────────────────────────────────────────────────
function listScope(req) {
  const clauses = []; const params = [];
  if (!req.user.isSuperAdmin) {
    params.push(req.user.divisionIds || []); clauses.push(`pr.division_id IN ($${params.length})`);
    if ((req.user.sectionIds || []).length) {
      params.push(req.user.sectionIds); clauses.push(`(pr.section_id IS NULL OR pr.section_id IN ($${params.length}))`);
    }
  }
  return { clauses, params };
}

r.get('/', VIEW, ah(async (req, res) => {
  const { clauses, params } = listScope(req);
  const { status, search, mine } = req.query;
  if (status) {
    const list = String(status).split(',').map((s) => s.trim()).filter((s) => STATUSES.includes(s));
    if (!list.length) throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
    params.push(list); clauses.push(`pr.status IN ($${params.length})`);
  }
  if (/^(1|true)$/i.test(String(mine || ''))) { params.push(req.user.id); clauses.push(`pr.created_by = $${params.length}`); }
  if (search) {
    params.push(`%${String(search).trim()}%`);
    const n = params.length;
    clauses.push(`(pr.pr_number LIKE $${n} OR pr.title LIKE $${n}
      OR EXISTS (SELECT 1 FROM purchase_requisition_items i WHERE i.requisition_id = pr.id AND (i.product_name LIKE $${n} OR i.brand_name LIKE $${n})))`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const { rows } = await query(
    `SELECT pr.id, pr.pr_number, pr.title, pr.status, pr.required_by, pr.quote_deadline, pr.enquiry_type,
            pr.created_at, pr.budget_amount, d.code AS division_code, d.name AS division_name,
            s.name AS section_name, u.full_name AS created_by_name,
            (SELECT COUNT(*) FROM purchase_requisition_items i WHERE i.requisition_id = pr.id) AS line_count,
            (SELECT COALESCE(SUM(i.quantity),0) FROM purchase_requisition_items i WHERE i.requisition_id = pr.id) AS total_quantity,
            (SELECT COUNT(*) FROM rfq_invitations ri WHERE ri.requisition_id = pr.id) AS invited_count,
            (SELECT COUNT(*) FROM vendor_quotations q WHERE q.requisition_id = pr.id AND q.status IN ('submitted','won','partially_won','lost')) AS quote_count
       FROM purchase_requisitions pr
       JOIN divisions d ON d.id = pr.division_id
       LEFT JOIN sections s ON s.id = pr.section_id
       LEFT JOIN users u ON u.id = pr.created_by
       ${where} ORDER BY pr.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit]);
  const { rows: [{ c }] } = await query(`SELECT COUNT(*) AS c FROM purchase_requisitions pr ${where}`, params);
  res.json({ data: rows, total: Number(c), page, pageSize: limit });
}));

// ─── Recommendation approvals waiting for me ────────────────────────────────
r.get('/approvals/queue', requirePermission('approvals.view'), ah(async (req, res) => {
  const { clauses, params } = listScope(req);
  const allowSelf = String(await settingValue('sourcing_allow_self_approval', false)) === 'true';
  let mine = '';
  if (!req.user.isSuperAdmin) {
    params.push(req.user.roles); const a = params.length;
    params.push(req.user.id); const b = params.length;
    mine = `AND ((ra.rule_id IS NOT NULL AND (ro.code IN ($${a}) OR l.approver_user_id = $${b})) OR ra.delegated_to = $${b})`;
  }
  const { rows } = await query(
    `SELECT ra.id AS approval_id, ra.current_level, ra.total_value, ra.created_at AS submitted_at, ra.delegated_to,
            pr.id AS requisition_id, pr.pr_number, pr.title, d.code AS division_code, u.full_name AS recommended_by_name,
            ro.code AS approver_role_code, ra.created_by
       FROM requisition_approvals ra
       JOIN purchase_requisitions pr ON pr.id = ra.requisition_id
       JOIN divisions d ON d.id = pr.division_id
       LEFT JOIN users u ON u.id = ra.created_by
       LEFT JOIN approval_levels l ON l.rule_id = ra.rule_id AND l.level_no = ra.current_level
       LEFT JOIN roles ro ON ro.id = l.approver_role_id
      WHERE ra.status = 'pending' ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''} ${mine}
      ORDER BY ra.created_at ASC`, params);
  // Separation of duties: a recommendation never shows up in its author's own queue unless policy allows it.
  res.json({ data: rows.filter((x) => allowSelf || x.created_by !== req.user.id) });
}));

// ─── Detail ─────────────────────────────────────────────────────────────────
r.get('/:id', VIEW, ah(async (req, res) => {
  const rq = await loadRequisition(req.params.id);
  assertScope(req, rq);
  const canCompare = has(req.user, 'quotations.compare');
  const [{ rows: [header] }, items, { rows: invitations }, { rows: quotations }, { rows: awards }, { rows: approvals }, { rows: pos }, { rows: attachments }] = await Promise.all([
    query(`SELECT pr.*, d.code AS division_code, d.name AS division_name, dep.name AS department_name, s.name AS section_name,
                  loc.name AS location_name, u.full_name AS created_by_name, u.employee_id AS created_by_employee_id,
                  pu.full_name AS published_by_name
             FROM purchase_requisitions pr
             JOIN divisions d ON d.id = pr.division_id
             LEFT JOIN departments dep ON dep.id = pr.department_id
             LEFT JOIN sections s ON s.id = pr.section_id
             LEFT JOIN locations loc ON loc.id = pr.location_id
             LEFT JOIN users u ON u.id = pr.created_by
             LEFT JOIN users pu ON pu.id = pr.published_by
            WHERE pr.id = $1`, [rq.id]),
    loadItems({ query }, rq.id),
    query(`SELECT ri.*, s.code AS supplier_code, s.company_name AS supplier_name, s.logo_url AS supplier_logo_url
             FROM rfq_invitations ri JOIN suppliers s ON s.id = ri.supplier_id
            WHERE ri.requisition_id = $1 ORDER BY s.company_name`, [rq.id]),
    query(`SELECT q.*, s.company_name AS supplier_name, s.code AS supplier_code, s.internal_rating, s.logo_url AS supplier_logo_url
             FROM vendor_quotations q JOIN suppliers s ON s.id = q.supplier_id
            WHERE q.requisition_id = $1 AND q.status <> 'draft' ORDER BY q.grand_total`, [rq.id]),
    query(`SELECT a.*, s.company_name AS supplier_name, q.quotation_number, u.full_name AS recommended_by_name, po.po_number
             FROM quotation_awards a
             JOIN suppliers s ON s.id = a.supplier_id
             JOIN vendor_quotations q ON q.id = a.quotation_id
             LEFT JOIN users u ON u.id = a.recommended_by
             LEFT JOIN purchase_orders po ON po.id = a.po_id
            WHERE a.requisition_id = $1 ORDER BY a.recommended_at DESC`, [rq.id]),
    query(`SELECT ra.*, u.full_name AS created_by_name, du.full_name AS delegated_to_name, ar.name AS rule_name
             FROM requisition_approvals ra
             LEFT JOIN users u ON u.id = ra.created_by
             LEFT JOIN users du ON du.id = ra.delegated_to
             LEFT JOIN approval_rules ar ON ar.id = ra.rule_id
            WHERE ra.requisition_id = $1 ORDER BY ra.created_at`, [rq.id]),
    query(`SELECT po.id, po.po_number, po.status, po.grand_total, po.po_date, s.company_name AS supplier_name
             FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id
            WHERE po.requisition_id = $1 ORDER BY po.po_number`, [rq.id]),
    query(`SELECT id, file_name, mime_type, size_bytes, storage_key, uploaded_at FROM attachments
            WHERE entity_type = 'purchase_requisition' AND entity_id = $1 ORDER BY uploaded_at`, [rq.id]),
  ]);

  const approvalIds = approvals.map((a) => a.id);
  const { rows: actions } = approvalIds.length
    ? await query(`SELECT a.*, u.full_name AS approver_name, du.full_name AS delegated_to_name
                     FROM requisition_approval_actions a
                     JOIN users u ON u.id = a.approver_id
                     LEFT JOIN users du ON du.id = a.delegated_to
                    WHERE a.approval_id IN ($1) ORDER BY a.created_at`, [approvalIds])
    : { rows: [] };

  // Levels of the open approval, so the page can show who decides next.
  let levels = [];
  const open = approvals.find((a) => a.status === 'pending');
  if (open?.rule_id) {
    ({ rows: levels } = await query(
      `SELECT l.level_no, ro.code AS role_code, ro.name AS role_name, u.full_name AS user_name
         FROM approval_levels l LEFT JOIN roles ro ON ro.id = l.approver_role_id LEFT JOIN users u ON u.id = l.approver_user_id
        WHERE l.rule_id = $1 ORDER BY l.level_no`, [open.rule_id]));
  }

  // Quotation lines only for users allowed to compare competing prices.
  let quoteItems = [];
  if (canCompare && quotations.length) {
    ({ rows: quoteItems } = await query(
      `SELECT * FROM vendor_quotation_items WHERE quotation_id IN ($1)`, [quotations.map((q) => q.id)]));
  }
  const safeQuotations = quotations.map((q) => (canCompare
    ? { ...q, items: quoteItems.filter((i) => i.quotation_id === q.id) }
    : { id: q.id, quotation_number: q.quotation_number, supplier_name: q.supplier_name, status: q.status, submitted_at: q.submitted_at, version: q.version }));

  const timeline = await requisitionTimeline(rq, quotations.map((q) => q.id), pos.map((p) => p.id));
  const isOwner = rq.created_by === req.user.id;
  res.json({
    data: {
      ...header,
      items,
      invitations,
      quotations: safeQuotations,
      awards,
      approvals: approvals.map((a) => ({ ...a, actions: actions.filter((x) => x.approval_id === a.id) })),
      approvalLevels: levels,
      purchaseOrders: pos,
      attachments: attachments.map((a) => ({ ...a, url: publicUrl(a.storage_key) })),
      timeline,
      can: {
        edit: ['draft', 'rejected'].includes(rq.status) && (isOwner || has(req.user, 'requisitions.publish')) && has(req.user, 'requisitions.create'),
        submit: rq.status === 'draft' && has(req.user, 'requisitions.create'),
        publish: ['draft', 'submitted'].includes(rq.status) && has(req.user, 'requisitions.publish'),
        invite: rq.status === 'enquiry_open' && has(req.user, 'requisitions.publish'),
        closeQuotes: rq.status === 'enquiry_open' && has(req.user, 'requisitions.publish'),
        compare: canCompare,
        recommend: ['enquiry_open', 'evaluation'].includes(rq.status) && has(req.user, 'quotations.recommend'),
        approve: rq.status === 'recommended' && has(req.user, 'approvals.act'),
        generatePo: rq.status === 'approved' && has(req.user, 'requisitions.convert'),
        cancel: !['po_created', 'cancelled', 'closed'].includes(rq.status) && (isOwner || has(req.user, 'requisitions.publish')),
      },
    },
  });
}));

async function requisitionTimeline(rq, quotationIds, poIds) {
  const ids = [rq.id, ...quotationIds, ...poIds];
  const [{ rows: internal }, { rows: vendor }] = await Promise.all([
    query(`SELECT a.occurred_at AS at, a.action_type AS action, a.entity_type, a.entity_id, a.reason, a.user_role AS role,
                  a.after_value, u.full_name AS actor, a.ip_address
             FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
            WHERE a.entity_id IN ($1) ORDER BY a.occurred_at`, [ids]),
    query(`SELECT v.created_at AS at, v.action_type AS action, v.entity_type, v.entity_id, v.reason, 'vendor' AS role,
                  v.after_value, CONCAT(vu.full_name, ' (', s.company_name, ')') AS actor, v.ip_address
             FROM vendor_audit_logs v
             JOIN suppliers s ON s.id = v.supplier_id
             LEFT JOIN vendor_users vu ON vu.id = v.vendor_user_id
            WHERE v.entity_id IN ($1) ORDER BY v.created_at`, [ids]),
  ]);
  return [...internal, ...vendor].sort((a, b) => new Date(a.at) - new Date(b.at));
}

// ─── Create / edit ──────────────────────────────────────────────────────────
r.post('/', CREATE, ah(async (req, res) => {
  const body = req.body || {};
  const idem = body.idempotencyKey && UUID_RE.test(String(body.idempotencyKey)) ? String(body.idempotencyKey) : null;
  if (idem) {
    const { rows: [existing] } = await query(
      `SELECT * FROM purchase_requisitions WHERE created_by = $1 AND idempotency_key = $2`, [req.user.id, idem]);
    if (existing) return res.json({ data: existing, created: false });
  }
  try {
    const created = await withTransaction(async (client) => {
      const { h, div } = await validateHeader(client, req, body);
      const items = await validateItems(client, body.items);
      const id = newId();
      const prNumber = await nextNumber(client, `PR-${div.code}`, div.id, new Date().getFullYear());
      await client.query(
        `INSERT INTO purchase_requisitions (id, pr_number, idempotency_key, title, division_id, department_id, section_id, location_id,
            category_label, required_by, quote_deadline, enquiry_type, preferred_supplier_ids, budget_amount, remarks, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [id, prNumber, idem, h.title, h.divisionId, h.departmentId, h.sectionId, h.locationId, h.categoryLabel,
         h.requiredBy, h.quoteDeadline ? new Date(h.quoteDeadline) : null, h.enquiryType,
         JSON.stringify(h.preferredSupplierIds), h.budgetAmount, h.remarks, req.user.id]);
      await writeItems(client, id, items);
      const rq = await loadRequisition(id, client);
      await audit(client, req, rq, 'create', { after: { pr_number: prNumber, title: h.title, lines: items.length } });
      return rq;
    });
    res.status(201).json({ data: created, created: true });
  } catch (e) {
    if (idem && e.code === 'ER_DUP_ENTRY') {
      const { rows: [winner] } = await query(
        `SELECT * FROM purchase_requisitions WHERE created_by = $1 AND idempotency_key = $2`, [req.user.id, idem]);
      if (winner) return res.json({ data: winner, created: false });
    }
    throw e;
  }
}));

r.put('/:id', CREATE, ah(async (req, res) => {
  const saved = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    assertRowVersion(rq, req.body);
    if (!['draft', 'rejected'].includes(rq.status)) throw badRequest(`Only draft requisitions can be edited (current: ${rq.status})`);
    if (rq.created_by !== req.user.id && !has(req.user, 'requisitions.publish')) throw forbidden('Only the requester or a purchase manager can edit this requisition');
    const { h } = await validateHeader(client, req, { ...req.body, divisionId: req.body?.divisionId || rq.division_id });
    const items = await validateItems(client, req.body?.items);
    await client.query(
      `UPDATE purchase_requisitions SET title=$2, division_id=$3, department_id=$4, section_id=$5, location_id=$6, category_label=$7,
              required_by=$8, quote_deadline=$9, enquiry_type=$10, preferred_supplier_ids=$11, budget_amount=$12, remarks=$13,
              status='draft', row_version = row_version + 1
        WHERE id=$1`,
      [rq.id, h.title, h.divisionId, h.departmentId, h.sectionId, h.locationId, h.categoryLabel, h.requiredBy,
       h.quoteDeadline ? new Date(h.quoteDeadline) : null, h.enquiryType, JSON.stringify(h.preferredSupplierIds),
       h.budgetAmount, h.remarks]);
    await writeItems(client, rq.id, items);
    await audit(client, req, rq, 'update', {
      before: { title: rq.title, status: rq.status, row_version: rq.row_version },
      after: { title: h.title, lines: items.length },
    });
    return loadRequisition(rq.id, client);
  });
  res.json({ data: saved });
}));

// Link a free-text line to a catalogue product (needed before a PO can be generated).
r.patch('/:id/items/:itemId', CREATE, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (['po_created', 'cancelled', 'closed'].includes(rq.status)) throw badRequest('This requisition can no longer be changed');
    const { rows: [item] } = await client.query(
      `SELECT * FROM purchase_requisition_items WHERE id = $1 AND requisition_id = $2`, [req.params.itemId, rq.id]);
    if (!item) throw notFoundError('Requisition line not found');
    const { rows: [p] } = await client.query(`SELECT id, name, brand_id, category_id FROM products WHERE id = $1 AND status = 'active'`, [req.body?.productId || null]);
    if (!p) throw badRequest('Choose an active catalogue product');
    await client.query(`UPDATE purchase_requisition_items SET product_id = $2 WHERE id = $1`, [item.id, p.id]);
    await audit(client, req, rq, 'link_product', { before: { line: item.line_no, product_id: item.product_id }, after: { line: item.line_no, product_id: p.id } });
    return { ...item, product_id: p.id };
  });
  res.json({ data: out });
}));

// ─── Submit → publish (approval of the request + enquiry distribution) ──────
r.post('/:id/submit', CREATE, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    assertRowVersion(rq, req.body);
    if (rq.status !== 'draft') throw badRequest(`Only a draft can be submitted (current: ${rq.status})`);
    await client.query(`UPDATE purchase_requisitions SET status='submitted', submitted_at=UTC_TIMESTAMP(6), row_version=row_version+1 WHERE id=$1`, [rq.id]);
    await audit(client, req, rq, 'submit', { before: { status: rq.status }, after: { status: 'submitted' } });
    for (const role of ['purchase_manager', 'domain_admin']) {
      await notifyRole(client, role, {
        eventType: 'requisition_submitted', entityType: 'purchase_requisition', entityId: rq.id,
        title: `Requisition ${rq.pr_number} needs review`, body: `${rq.title} — submitted by ${req.user.fullName}`,
      }, rq.division_id);
    }
    return { status: 'submitted' };
  });
  res.json({ data: out });
}));

// People an approver may delegate this decision to: active, allowed to approve,
// working in the requisition's location, and not the person who recommended it.
r.get('/:id/delegates', ACT, ah(async (req, res) => {
  const rq = await loadRequisition(req.params.id);
  assertScope(req, rq);
  const { rows: [appr] } = await query(
    `SELECT created_by FROM requisition_approvals WHERE requisition_id = $1 AND status = 'pending'`, [rq.id]);
  if (!appr) return res.json({ data: [] });
  const allowSelf = String(await settingValue('sourcing_allow_self_approval', false)) === 'true';
  const { rows } = await query(
    `SELECT u.id, u.full_name, u.employee_id, u.designation
       FROM users u
      WHERE u.status = 'active' AND u.id <> $1 AND ($3 OR u.id <> $4)
        AND EXISTS (SELECT 1 FROM user_divisions ud WHERE ud.user_id = u.id AND ud.division_id = $2)
        AND (EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                      WHERE ur.user_id = u.id AND p.code = 'approvals.act')
          OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.user_id = u.id AND ro.code = 'super_admin'))
      ORDER BY u.full_name LIMIT 200`, [req.user.id, rq.division_id, allowSelf, appr.created_by]);
  res.json({ data: rows });
}));

r.get('/:id/eligible-vendors', PUBLISH, ah(async (req, res) => {
  const rq = await loadRequisition(req.params.id);
  assertScope(req, rq);
  const items = await loadItems({ query }, rq.id);
  res.json({ data: await eligibleVendors({ query }, rq, items) });
}));

async function invite(client, req, rq, supplierIds, reasonsById) {
  const { rows: active } = supplierIds.length
    ? await client.query(`SELECT id, company_name FROM suppliers WHERE id IN ($1) AND status = 'active' AND is_approved = 1`, [supplierIds])
    : { rows: [] };
  if (active.length !== supplierIds.length) throw badRequest('Every invited vendor must be active and approved');
  const added = [];
  for (const s of active) {
    const { rows: [exists] } = await client.query(
      `SELECT id FROM rfq_invitations WHERE requisition_id = $1 AND supplier_id = $2`, [rq.id, s.id]);
    if (exists) continue;
    await client.query(
      `INSERT INTO rfq_invitations (id, requisition_id, supplier_id, invited_by, invite_reason) VALUES ($1,$2,$3,$4,$5)`,
      [newId(), rq.id, s.id, req.user.id, (reasonsById[s.id] || ['selected by purchaser']).join('; ').slice(0, 255)]);
    await notifyVendor(client, s.id, {
      eventType: 'enquiry_invited', entityType: 'purchase_requisition', entityId: rq.id,
      title: `New purchase enquiry ${rq.pr_number}`,
      body: `${rq.title}${rq.quote_deadline ? ` — quote by ${new Date(rq.quote_deadline).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`,
    });
    added.push({ id: s.id, company_name: s.company_name });
  }
  return added;
}

r.post('/:id/publish', PUBLISH, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    assertRowVersion(rq, req.body);
    if (!['draft', 'submitted'].includes(rq.status)) throw badRequest(`Only a draft or submitted requisition can be published (current: ${rq.status})`);
    let deadline = req.body?.quoteDeadline ? new Date(req.body.quoteDeadline) : (rq.quote_deadline ? new Date(rq.quote_deadline) : null);
    if (!deadline) deadline = new Date(Date.now() + 7 * 86400000);
    if (Number.isNaN(deadline.getTime()) || deadline.getTime() <= Date.now()) throw badRequest('The quotation deadline must be in the future');
    const items = await loadItems(client, rq.id);
    if (!items.length) throw badRequest('The requisition has no lines');

    const preferred = Array.isArray(rq.preferred_supplier_ids) ? rq.preferred_supplier_ids
      : (rq.preferred_supplier_ids ? JSON.parse(rq.preferred_supplier_ids) : []);
    const extra = Array.isArray(req.body?.supplierIds) ? req.body.supplierIds.map(String) : [];
    const reasons = {};
    let targets;
    if (rq.enquiry_type === 'private') {
      targets = [...new Set([...preferred, ...extra])];
    } else {
      const eligible = await eligibleVendors(client, rq, items);
      for (const v of eligible) reasons[v.id] = v.reasons;
      targets = [...new Set([...eligible.map((v) => v.id), ...preferred, ...extra])];
    }
    if (!targets.length) throw badRequest('No eligible vendor was found. Select vendors for a private enquiry or register vendor capabilities.');

    await client.query(
      `UPDATE purchase_requisitions SET status='enquiry_open', quote_deadline=$2, published_by=$3, published_at=UTC_TIMESTAMP(6),
              submitted_at=COALESCE(submitted_at, UTC_TIMESTAMP(6)), row_version=row_version+1 WHERE id=$1`,
      [rq.id, deadline, req.user.id]);
    const fresh = await loadRequisition(rq.id, client);
    const added = await invite(client, req, fresh, targets, reasons);
    await audit(client, req, rq, 'publish_enquiry', {
      before: { status: rq.status }, after: { status: 'enquiry_open', enquiry_type: rq.enquiry_type, invited: added.map((a) => a.company_name), quote_deadline: deadline },
    });
    if (rq.created_by !== req.user.id) {
      await notifyUsers(client, [rq.created_by], {
        eventType: 'requisition_published', entityType: 'purchase_requisition', entityId: rq.id,
        title: `Enquiry ${rq.pr_number} published to ${added.length} vendor(s)`, body: null,
      });
    }
    return { status: 'enquiry_open', invited: added, quoteDeadline: deadline };
  });
  res.json({ data: out });
}));

r.post('/:id/invite', PUBLISH, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status !== 'enquiry_open') throw badRequest('Vendors can be added only while the enquiry is open');
    const ids = Array.isArray(req.body?.supplierIds) ? [...new Set(req.body.supplierIds.map(String))] : [];
    if (!ids.length) throw badRequest('Choose at least one vendor');
    const added = await invite(client, req, rq, ids, {});
    await audit(client, req, rq, 'invite_vendors', { after: { invited: added.map((a) => a.company_name) } });
    return { invited: added };
  });
  res.json({ data: out });
}));

r.post('/:id/reject', PUBLISH, ah(async (req, res) => {
  const reason = str(req.body?.reason, 2000);
  const sendBack = req.body?.sendBack === true;
  if (!reason) throw badRequest('A reason is required');
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status !== 'submitted') throw badRequest(`Only a submitted requisition can be ${sendBack ? 'sent back' : 'rejected'}`);
    const next = sendBack ? 'draft' : 'rejected';
    await client.query(
      `UPDATE purchase_requisitions SET status=$2, rejected_at=IF($2='rejected', UTC_TIMESTAMP(6), rejected_at), rejection_reason=$3, row_version=row_version+1 WHERE id=$1`,
      [rq.id, next, reason]);
    await audit(client, req, rq, sendBack ? 'send_back' : 'reject', { before: { status: rq.status }, after: { status: next }, reason });
    await notifyUsers(client, [rq.created_by], {
      eventType: sendBack ? 'requisition_sent_back' : 'requisition_rejected', entityType: 'purchase_requisition', entityId: rq.id,
      title: `Requisition ${rq.pr_number} ${sendBack ? 'sent back for changes' : 'rejected'}`, body: reason,
    });
    return { status: next };
  });
  res.json({ data: out });
}));

r.post('/:id/close-quotes', PUBLISH, ah(async (req, res) => {
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status !== 'enquiry_open') throw badRequest('The enquiry is not open');
    await client.query(`UPDATE purchase_requisitions SET status='evaluation', evaluation_at=UTC_TIMESTAMP(6), row_version=row_version+1 WHERE id=$1`, [rq.id]);
    await audit(client, req, rq, 'close_quotations', { before: { status: rq.status }, after: { status: 'evaluation' } });
    return { status: 'evaluation' };
  });
  res.json({ data: out });
}));

r.post('/:id/quotations/:quotationId/request-revision', COMPARE, ah(async (req, res) => {
  const note = str(req.body?.note, 2000);
  if (!note) throw badRequest('Tell the vendor what to revise');
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (!['enquiry_open', 'evaluation'].includes(rq.status)) throw badRequest('Revisions can be requested only before a recommendation');
    const { rows: [q] } = await client.query(
      `SELECT * FROM vendor_quotations WHERE id = $1 AND requisition_id = $2 FOR UPDATE`, [req.params.quotationId, rq.id]);
    if (!q) throw notFoundError('Quotation not found');
    if (q.status !== 'submitted') throw badRequest('Only a submitted quotation can be sent back for revision');
    await client.query(`UPDATE vendor_quotations SET status='revision_requested', revision_note=$2, row_version=row_version+1 WHERE id=$1`, [q.id, note]);
    await notifyVendor(client, q.supplier_id, {
      eventType: 'revision_requested', entityType: 'vendor_quotation', entityId: q.id,
      title: `Revision requested on ${q.quotation_number}`, body: note,
    });
    await audit(client, req, rq, 'request_revision', { entityType: 'vendor_quotation', entityId: q.id, reason: note, after: { quotation: q.quotation_number } });
    return { status: 'revision_requested' };
  });
  res.json({ data: out });
}));

// ─── Comparison ─────────────────────────────────────────────────────────────
async function buildComparison(rq) {
  const items = await loadItems({ query }, rq.id);
  const today = businessDate();
  const { rows: quotes } = await query(
    `SELECT q.*, s.company_name AS supplier_name, s.code AS supplier_code, s.internal_rating, s.logo_url AS supplier_logo_url
       FROM vendor_quotations q JOIN suppliers s ON s.id = q.supplier_id
      WHERE q.requisition_id = $1 AND q.status IN ('submitted','won','partially_won','lost')`, [rq.id]);
  const quoteIds = quotes.map((q) => q.id);
  const supplierIds = [...new Set(quotes.map((q) => q.supplier_id))];
  const { rows: lines } = quoteIds.length
    ? await query(`SELECT * FROM vendor_quotation_items WHERE quotation_id IN ($1)`, [quoteIds]) : { rows: [] };
  const { rows: docs } = quoteIds.length
    ? await query(`SELECT entity_type, entity_id, storage_key FROM vendor_documents
                    WHERE removed_at IS NULL AND doc_type = 'product_image'
                      AND ((entity_type = 'quotation' AND entity_id IN ($1)) OR (entity_type = 'quotation_item' AND entity_id IN ($2)))`,
      [quoteIds, lines.length ? lines.map((l) => l.id) : ['00000000-0000-0000-0000-000000000000']]) : { rows: [] };

  // Vendor performance from real records: completed POs and on-time delivery.
  const { rows: perf } = supplierIds.length ? await query(
    `SELECT po.supplier_id,
            COUNT(*) AS po_count,
            SUM(po.status IN ('received','closed')) AS completed,
            SUM(po.status IN ('received','closed') AND po.expected_delivery_date IS NOT NULL
                AND (SELECT MIN(rc.delivery_date) FROM receipts rc WHERE rc.po_id = po.id AND rc.status = 'posted') <= po.expected_delivery_date) AS on_time,
            (SELECT COALESCE(SUM(ri.rejected_qty + ri.damaged_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
               JOIN purchase_orders p2 ON p2.id = rc.po_id WHERE p2.supplier_id = po.supplier_id AND rc.status = 'posted') AS rejected_units,
            (SELECT COALESCE(SUM(ri.received_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
               JOIN purchase_orders p2 ON p2.id = rc.po_id WHERE p2.supplier_id = po.supplier_id AND rc.status = 'posted') AS received_units
       FROM purchase_orders po WHERE po.supplier_id IN ($1) AND po.status <> 'cancelled' GROUP BY po.supplier_id`, [supplierIds]) : { rows: [] };

  // Previous purchase price per catalogue product (last PO line, any supplier).
  const productIds = items.map((i) => i.product_id).filter(Boolean);
  const { rows: lastPrices } = productIds.length ? await query(
    `SELECT i.product_id, i.purchase_price, po.po_number, po.po_date, s.company_name AS supplier_name
       FROM purchase_order_items i JOIN purchase_orders po ON po.id = i.po_id JOIN suppliers s ON s.id = po.supplier_id
      WHERE i.product_id IN ($1) AND po.status NOT IN ('draft','cancelled')
      ORDER BY po.po_date DESC, po.created_at DESC`, [productIds]) : { rows: [] };

  const performance = Object.fromEntries(perf.map((p) => {
    const completed = Number(p.completed || 0);
    const received = Number(p.received_units || 0);
    return [p.supplier_id, {
      poCount: Number(p.po_count || 0),
      completed,
      onTimePercent: completed ? Math.round((Number(p.on_time || 0) / completed) * 100) : null,
      rejectionPercent: received ? round2((Number(p.rejected_units || 0) / received) * 100) : null,
    }];
  }));

  const rows = items.map((it) => {
    const offers = lines.filter((l) => l.requisition_item_id === it.id).map((l) => {
      const q = quotes.find((x) => x.id === l.quotation_id);
      const valid = !q.valid_until || String(q.valid_until instanceof Date ? q.valid_until.toISOString().slice(0, 10) : q.valid_until).slice(0, 10) >= today;
      const img = docs.find((d) => d.entity_type === 'quotation_item' && d.entity_id === l.id)
        || docs.find((d) => d.entity_type === 'quotation' && d.entity_id === q.id);
      return {
        quotationId: q.id, quotationItemId: l.id, quotationNumber: q.quotation_number, version: q.version,
        supplierId: q.supplier_id, supplierName: q.supplier_name, supplierCode: q.supplier_code, supplierLogoUrl: q.supplier_logo_url,
        imageUrl: img ? publicUrl(img.storage_key) : null,
        offeredProductName: l.offered_product_name, brand: l.brand, specifications: l.specifications,
        unitPrice: Number(l.unit_price), discountPercent: Number(l.discount_percent), taxPercent: Number(l.tax_percent),
        netUnitPrice: netUnitPrice(l.unit_price, l.discount_percent),
        offeredQuantity: Number(l.offered_quantity), availableStock: l.available_stock === null ? null : Number(l.available_stock),
        moq: l.moq === null ? null : Number(l.moq), leadTimeDays: l.lead_time_days ?? q.lead_time_days,
        lineTotal: Number(l.line_total), lineTax: Number(l.line_tax),
        freight: Number(q.freight_amount), otherCharges: Number(q.other_charges), quotationTotal: Number(q.grand_total),
        expectedDispatchDate: q.expected_dispatch_date, paymentTerms: q.payment_terms, creditDays: q.credit_days,
        validUntil: q.valid_until, valid, status: q.status, priceSlabs: l.price_slabs,
        internalRating: q.internal_rating === null ? null : Number(q.internal_rating),
        performance: performance[q.supplier_id] || { poCount: 0, completed: 0, onTimePercent: null, rejectionPercent: null },
      };
    });
    const eligible = offers.filter((o) => o.valid && ['submitted', 'won', 'partially_won', 'lost'].includes(o.status));
    const lowest = eligible.length ? Math.min(...eligible.map((o) => o.netUnitPrice)) : null;
    for (const o of offers) o.isLowest = o.valid && lowest !== null && o.netUnitPrice === lowest;
    const last = it.product_id ? lastPrices.find((p) => p.product_id === it.product_id) : null;
    return {
      item: it,
      previousPurchase: last ? { unitPrice: Number(last.purchase_price), poNumber: last.po_number, poDate: last.po_date, supplierName: last.supplier_name } : null,
      lowestNetUnitPrice: lowest,
      offers: offers.sort((a, b) => a.netUnitPrice - b.netUnitPrice),
    };
  });
  return { rows, quotations: quotes.length };
}

r.get('/:id/comparison', COMPARE, ah(async (req, res) => {
  const rq = await loadRequisition(req.params.id);
  assertScope(req, rq);
  res.json({ data: await buildComparison(rq) });
}));

// ─── Recommendation → approval instance ─────────────────────────────────────
async function matchRule(client, rq, { value, supplierIds, maxDiscount, sectionId }) {
  const { rows: [rule] } = await client.query(
    `SELECT * FROM approval_rules
      WHERE is_active
        AND (division_id IS NULL OR division_id = $1)
        AND (department_id IS NULL OR department_id = $2)
        AND (section_id IS NULL OR section_id = $3)
        AND (supplier_id IS NULL OR ($4 = 1 AND supplier_id = $5))
        AND (min_value IS NULL OR $6 >= min_value)
        AND (max_value IS NULL OR $6 <= max_value)
        AND (min_discount_percent IS NULL OR $7 >= min_discount_percent)
      ORDER BY priority ASC, min_value IS NULL, min_value DESC
      LIMIT 1`,
    [rq.division_id, rq.department_id, sectionId || rq.section_id, supplierIds.length === 1 ? 1 : 0, supplierIds[0] || null, value, maxDiscount]);
  return rule || null;
}

async function notifyLevel(client, rq, appr, level) {
  const { rows: [lvl] } = appr.rule_id ? await client.query(
    `SELECT l.approver_user_id, ro.code AS role_code FROM approval_levels l LEFT JOIN roles ro ON ro.id = l.approver_role_id
      WHERE l.rule_id = $1 AND l.level_no = $2`, [appr.rule_id, level]) : { rows: [] };
  const n = {
    eventType: 'recommendation_pending', entityType: 'purchase_requisition', entityId: rq.id,
    title: `Vendor recommendation for ${rq.pr_number} awaits your approval (level ${level})`,
    body: `${rq.title} — value ₹${Number(appr.total_value).toLocaleString('en-IN')}`,
  };
  if (!appr.rule_id) return notifyRole(client, 'super_admin', n);
  if (lvl?.approver_user_id) await notifyUsers(client, [lvl.approver_user_id], n);
  if (lvl?.role_code) await notifyRole(client, lvl.role_code, n, rq.division_id);
}

r.post('/:id/recommend', RECOMMEND, ah(async (req, res) => {
  const allocations = Array.isArray(req.body?.allocations) ? req.body.allocations : [];
  const comments = str(req.body?.comments, 2000);
  if (!allocations.length) throw badRequest('Allocate each requested item to at least one vendor quotation');
  const result = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    assertRowVersion(rq, req.body);
    if (!['enquiry_open', 'evaluation'].includes(rq.status)) throw badRequest(`A recommendation can be made while quotations are being evaluated (current: ${rq.status})`);
    const { rows: [pending] } = await client.query(
      `SELECT id FROM requisition_approvals WHERE requisition_id = $1 AND status = 'pending'`, [rq.id]);
    if (pending) throw new ApiError(409, 'A recommendation is already awaiting approval');

    const comparison = await buildComparison(rq);
    const offerById = new Map(comparison.rows.flatMap((row) => row.offers.map((o) => [o.quotationItemId, { ...o, row }])));
    const allocatedByItem = new Map();
    const usedByQuoteItem = new Map();
    const awards = [];
    for (const a of allocations) {
      const offer = offerById.get(String(a.quotationItemId || ''));
      if (!offer) throw badRequest('An allocation refers to a quotation line that is not part of this enquiry');
      if (offer.row.item.id !== String(a.requisitionItemId || offer.row.item.id)) throw badRequest('Allocation line mismatch');
      if (!offer.valid) throw badRequest(`${offer.quotationNumber} has expired (valid until ${String(offer.validUntil).slice(0, 10)})`);
      if (offer.status !== 'submitted') throw badRequest(`${offer.quotationNumber} is not a submitted quotation`);
      const qty = Number(a.quantity);
      if (!(qty > 0)) throw badRequest('Allocated quantity must be more than zero');
      const used = (usedByQuoteItem.get(offer.quotationItemId) || 0) + qty;
      if (used > offer.offeredQuantity) throw badRequest(`${offer.supplierName} offered only ${offer.offeredQuantity} of "${offer.row.item.product_name}"`);
      usedByQuoteItem.set(offer.quotationItemId, used);
      allocatedByItem.set(offer.row.item.id, (allocatedByItem.get(offer.row.item.id) || 0) + qty);
      const isLowest = offer.isLowest;
      const reason = str(a.reason, 2000);
      if (!isLowest && !reason) {
        throw badRequest(`"${offer.row.item.product_name}": ${offer.supplierName} is not the lowest eligible price — record the reason for choosing it`);
      }
      const t = quoteLine({ unitPrice: offer.unitPrice, discountPercent: offer.discountPercent, taxPercent: offer.taxPercent, quantity: qty });
      awards.push({ offer, qty, isLowest, reason, value: t.total });
    }
    for (const row of comparison.rows) {
      const got = allocatedByItem.get(row.item.id) || 0;
      if (Math.abs(got - Number(row.item.quantity)) > 1e-9) {
        throw badRequest(`"${row.item.product_name}": allocate exactly ${Number(row.item.quantity)} ${row.item.unit} (allocated ${got})`);
      }
    }

    // Charges are prorated by the share of each quotation that is awarded.
    const byQuote = new Map();
    for (const a of awards) {
      const k = a.offer.quotationId;
      byQuote.set(k, (byQuote.get(k) || 0) + quoteLine({ unitPrice: a.offer.unitPrice, discountPercent: a.offer.discountPercent, quantity: a.qty }).taxable);
    }
    let charges = 0;
    for (const [qid, awardedTaxable] of byQuote) {
      const { rows: [q] } = await client.query(`SELECT subtotal, discount_amount, freight_amount, other_charges FROM vendor_quotations WHERE id = $1`, [qid]);
      const quotedTaxable = Number(q.subtotal) - Number(q.discount_amount);
      const share = quotedTaxable > 0 ? Math.min(1, awardedTaxable / quotedTaxable) : 1;
      charges = round2(charges + (Number(q.freight_amount) + Number(q.other_charges)) * share);
    }
    const totalValue = round2(awards.reduce((s, a) => s + a.value, 0) + charges);

    await client.query(`UPDATE quotation_awards SET status='superseded' WHERE requisition_id = $1 AND status IN ('recommended','rejected')`, [rq.id]);
    for (const a of awards) {
      await client.query(
        `INSERT INTO quotation_awards (id, requisition_id, requisition_item_id, quotation_id, quotation_item_id, supplier_id, quotation_version,
            allocated_quantity, unit_price, discount_percent, tax_percent, award_value, is_lowest, reason, recommended_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [newId(), rq.id, a.offer.row.item.id, a.offer.quotationId, a.offer.quotationItemId, a.offer.supplierId, a.offer.version,
         a.qty, a.offer.unitPrice, a.offer.discountPercent, a.offer.taxPercent, a.value, a.isLowest ? 1 : 0, a.reason, req.user.id]);
    }
    const supplierIds = [...new Set(awards.map((a) => a.offer.supplierId))];
    const maxDiscount = Math.max(0, ...awards.map((a) => a.offer.discountPercent));
    const rule = await matchRule(client, rq, { value: totalValue, supplierIds, maxDiscount });
    const approvalId = newId();
    await client.query(
      `INSERT INTO requisition_approvals (id, requisition_id, rule_id, current_level, total_value, status, created_by)
       VALUES ($1,$2,$3,1,$4,'pending',$5)`, [approvalId, rq.id, rule?.id || null, totalValue, req.user.id]);
    await client.query(
      `UPDATE purchase_requisitions SET status='recommended', recommended_at=UTC_TIMESTAMP(6), row_version=row_version+1 WHERE id=$1`, [rq.id]);
    await audit(client, req, rq, 'recommend_vendor', {
      before: { status: rq.status },
      after: {
        status: 'recommended', total_value: totalValue, rule: rule?.name || 'EXCEPTION_QUEUE',
        allocations: awards.map((a) => ({ item: a.offer.row.item.product_name, supplier: a.offer.supplierName, quantity: a.qty, net_unit_price: a.offer.netUnitPrice, lowest: a.isLowest, reason: a.reason })),
      },
      reason: comments,
    });
    await notifyLevel(client, rq, { id: approvalId, rule_id: rule?.id || null, total_value: totalValue }, 1);
    return { status: 'recommended', approvalId, totalValue, rule: rule?.name || null, exceptionQueue: !rule };
  });
  res.json({ data: result });
}));

// ─── Approval actions on the recommendation ─────────────────────────────────
const APPROVAL_ACTIONS = ['approved', 'conditional', 'rejected', 'clarification', 'delegated'];

r.post('/:id/approval-action', ACT, ah(async (req, res) => {
  const { action } = req.body || {};
  const comments = str(req.body?.comments, 2000);
  if (!APPROVAL_ACTIONS.includes(action)) throw badRequest(`action must be one of ${APPROVAL_ACTIONS.join(', ')}`);
  if (['rejected', 'clarification', 'conditional'].includes(action) && !comments) {
    throw badRequest(action === 'conditional' ? 'Write the conditions of this approval' : 'A reason is required');
  }
  const allowSelf = String(await settingValue('sourcing_allow_self_approval', false)) === 'true';

  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status !== 'recommended') throw badRequest(`Nothing is awaiting approval (current: ${rq.status})`);
    const { rows: [appr] } = await client.query(
      `SELECT * FROM requisition_approvals WHERE requisition_id = $1 AND status = 'pending' FOR UPDATE`, [rq.id]);
    if (!appr) throw badRequest('No open approval for this requisition');

    // Separation of duties: nobody approves their own recommendation unless policy allows it.
    if (!allowSelf && appr.created_by === req.user.id) {
      throw forbidden('You recommended this vendor selection, so another approver must decide (self-approval is disabled)');
    }

    let level = null;
    if (appr.rule_id) {
      ({ rows: [level] } = await client.query(
        `SELECT l.*, ro.code AS role_code FROM approval_levels l LEFT JOIN roles ro ON ro.id = l.approver_role_id
          WHERE l.rule_id = $1 AND l.level_no = $2`, [appr.rule_id, appr.current_level]));
    }
    const authorized = req.user.isSuperAdmin
      || (appr.delegated_to && appr.delegated_to === req.user.id)
      || (level && ((level.role_code && req.user.roles.includes(level.role_code)) || (level.approver_user_id && level.approver_user_id === req.user.id)));
    if (!authorized) {
      throw forbidden(appr.rule_id ? 'You are not the approver for the current level' : 'Recommendations with no matching approval rule are decided by a Super Admin');
    }

    let delegateTo = null;
    if (action === 'delegated') {
      delegateTo = String(req.body?.delegateToUserId || '');
      if (!delegateTo || delegateTo === req.user.id) throw badRequest('Choose another user to delegate to');
      const { rows: [target] } = await client.query(
        `SELECT u.id, u.status,
                EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                         WHERE ur.user_id = u.id AND p.code = 'approvals.act')
             OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.user_id = u.id AND ro.code = 'super_admin') AS can_act,
                EXISTS (SELECT 1 FROM user_divisions ud WHERE ud.user_id = u.id AND ud.division_id = $2) AS in_division
           FROM users u WHERE u.id = $1`, [delegateTo, rq.division_id]);
      if (!target || target.status !== 'active') throw badRequest('Delegate not found or inactive');
      if (!Number(target.can_act)) throw badRequest('The delegate is not allowed to approve');
      if (!Number(target.in_division)) throw badRequest('The delegate does not work in this location');
      if (target.id === appr.created_by && !allowSelf) throw badRequest('Cannot delegate to the person who made the recommendation');
    }

    await client.query(
      `INSERT INTO requisition_approval_actions (id, approval_id, level_no, approver_id, action, comments, delegated_to)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [newId(), appr.id, appr.current_level, req.user.id, action, comments, delegateTo]);

    if (action === 'delegated') {
      await client.query(`UPDATE requisition_approvals SET delegated_to = $2 WHERE id = $1`, [appr.id, delegateTo]);
      await notifyUsers(client, [delegateTo], {
        eventType: 'recommendation_delegated', entityType: 'purchase_requisition', entityId: rq.id,
        title: `${req.user.fullName} delegated the approval of ${rq.pr_number} to you`, body: comments,
      });
      await audit(client, req, rq, 'approval_delegated', { after: { level: appr.current_level, delegated_to: delegateTo }, reason: comments });
      return { status: 'recommended', level: appr.current_level, delegatedTo: delegateTo };
    }

    if (action === 'approved' || action === 'conditional') {
      if (action === 'conditional') {
        await client.query(`UPDATE requisition_approvals SET conditions = CONCAT_WS('\n', conditions, $2) WHERE id = $1`,
          [appr.id, `Level ${appr.current_level}: ${comments}`]);
      }
      const { rows: [nextLevel] } = appr.rule_id ? await client.query(
        `SELECT level_no FROM approval_levels WHERE rule_id = $1 AND level_no = $2`, [appr.rule_id, appr.current_level + 1]) : { rows: [] };
      if (nextLevel) {
        await client.query(`UPDATE requisition_approvals SET current_level = current_level + 1, delegated_to = NULL WHERE id = $1`, [appr.id]);
        await audit(client, req, rq, action === 'approved' ? 'level_approved' : 'level_approved_conditional', {
          after: { level: appr.current_level, next_level: appr.current_level + 1 }, reason: comments,
        });
        await notifyLevel(client, rq, appr, appr.current_level + 1);
        return { status: 'recommended', level: appr.current_level + 1 };
      }
      await client.query(`UPDATE requisition_approvals SET status='approved', resolved_at=UTC_TIMESTAMP(6) WHERE id = $1`, [appr.id]);
      await client.query(`UPDATE quotation_awards SET status='approved' WHERE requisition_id = $1 AND status = 'recommended'`, [rq.id]);
      await client.query(`UPDATE purchase_requisitions SET status='approved', approved_at=UTC_TIMESTAMP(6), row_version=row_version+1 WHERE id = $1`, [rq.id]);
      await audit(client, req, rq, action === 'approved' ? 'approve' : 'approve_conditional', { before: { status: 'recommended' }, after: { status: 'approved', value: Number(appr.total_value) }, reason: comments });
      await notifyUsers(client, [...new Set([rq.created_by, appr.created_by])], {
        eventType: 'recommendation_approved', entityType: 'purchase_requisition', entityId: rq.id,
        title: `Vendor selection for ${rq.pr_number} approved`, body: 'Purchase orders can now be generated',
      });
      return { status: 'approved' };
    }

    // rejected / clarification → back to evaluation, decision history kept.
    await client.query(`UPDATE requisition_approvals SET status=$2, resolved_at=UTC_TIMESTAMP(6) WHERE id = $1`,
      [appr.id, action === 'rejected' ? 'rejected' : 'clarification']);
    if (action === 'rejected') {
      await client.query(`UPDATE quotation_awards SET status='rejected' WHERE requisition_id = $1 AND status = 'recommended'`, [rq.id]);
    }
    await client.query(`UPDATE purchase_requisitions SET status='evaluation', row_version=row_version+1 WHERE id = $1`, [rq.id]);
    await audit(client, req, rq, action === 'rejected' ? 'recommendation_rejected' : 'clarification_requested', {
      before: { status: 'recommended' }, after: { status: 'evaluation' }, reason: comments,
    });
    await notifyUsers(client, [...new Set([rq.created_by, appr.created_by])], {
      eventType: action === 'rejected' ? 'recommendation_rejected' : 'clarification_requested',
      entityType: 'purchase_requisition', entityId: rq.id,
      title: action === 'rejected' ? `Vendor selection for ${rq.pr_number} rejected` : `Clarification requested on ${rq.pr_number}`,
      body: comments,
    });
    return { status: 'evaluation' };
  });
  res.json({ data: out });
}));

// Resubmit the same allocation after a clarification (a new approval round).
r.post('/:id/resubmit', RECOMMEND, ah(async (req, res) => {
  const comments = str(req.body?.comments, 2000);
  if (!comments) throw badRequest('Explain what was clarified');
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status !== 'evaluation') throw badRequest('Only a recommendation returned for clarification can be resubmitted');
    const { rows: [last] } = await client.query(
      `SELECT * FROM requisition_approvals WHERE requisition_id = $1 ORDER BY created_at DESC LIMIT 1`, [rq.id]);
    if (!last || last.status !== 'clarification') throw badRequest('The last approval round did not ask for clarification — make a new recommendation instead');
    const { rows: awards } = await client.query(`SELECT * FROM quotation_awards WHERE requisition_id = $1 AND status = 'recommended'`, [rq.id]);
    if (!awards.length) throw badRequest('No recommended allocation to resubmit');
    const { rows: stale } = await client.query(
      `SELECT q.quotation_number FROM vendor_quotations q WHERE q.id IN ($1) AND (q.status <> 'submitted' OR (q.valid_until IS NOT NULL AND q.valid_until < $2))`,
      [[...new Set(awards.map((a) => a.quotation_id))], businessDate()]);
    if (stale.length) throw badRequest(`Quotation ${stale[0].quotation_number} changed or expired — make a new recommendation`);
    const approvalId = newId();
    await client.query(
      `INSERT INTO requisition_approvals (id, requisition_id, rule_id, current_level, total_value, status, created_by)
       VALUES ($1,$2,$3,1,$4,'pending',$5)`, [approvalId, rq.id, last.rule_id, last.total_value, req.user.id]);
    await client.query(
      `INSERT INTO requisition_approval_actions (id, approval_id, level_no, approver_id, action, comments) VALUES ($1,$2,1,$3,'resubmitted',$4)`,
      [newId(), approvalId, req.user.id, comments]);
    await client.query(`UPDATE purchase_requisitions SET status='recommended', row_version=row_version+1 WHERE id = $1`, [rq.id]);
    await audit(client, req, rq, 'resubmit_recommendation', { after: { status: 'recommended' }, reason: comments });
    await notifyLevel(client, rq, { id: approvalId, rule_id: last.rule_id, total_value: last.total_value }, 1);
    return { status: 'recommended', approvalId };
  });
  res.json({ data: out });
}));

// ─── Approved recommendation → purchase orders ──────────────────────────────
async function resolveSize(client, sectionId, label) {
  if (!label) return { sizeLabel: 'Assorted' };
  const { rows: [z] } = await client.query(
    `SELECT z.id, z.label FROM sizes z JOIN sections s ON s.sizing_method_id = z.size_method_id
      WHERE s.id = $1 AND z.label = $2 LIMIT 1`, [sectionId, label]);
  return z ? { sizeId: z.id, sizeLabel: z.label } : { sizeLabel: label };
}

r.post('/:id/generate-po', CONVERT, ah(async (req, res) => {
  const result = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (rq.status === 'po_created') {
      const { rows } = await client.query(`SELECT id, po_number, status, grand_total FROM purchase_orders WHERE requisition_id = $1`, [rq.id]);
      return { alreadyGenerated: true, purchaseOrders: rows };
    }
    if (rq.status !== 'approved') throw badRequest('Purchase orders can be generated only after every approval level has approved the vendor selection');
    const { rows: [appr] } = await client.query(
      `SELECT * FROM requisition_approvals WHERE requisition_id = $1 AND status = 'approved' ORDER BY resolved_at DESC LIMIT 1`, [rq.id]);
    if (!appr) throw badRequest('No completed approval found');

    const { rows: awards } = await client.query(
      `SELECT a.*, i.product_id, i.product_name, i.size_label, i.colour, i.line_no, i.unit,
              p.section_id AS product_section_id, p.status AS product_status,
              q.quotation_number, q.payment_terms, q.expected_dispatch_date, q.lead_time_days, q.status AS quotation_status,
              q.version AS current_quote_version, q.subtotal AS q_subtotal, q.discount_amount AS q_discount,
              q.freight_amount, q.other_charges
         FROM quotation_awards a
         JOIN purchase_requisition_items i ON i.id = a.requisition_item_id
         JOIN vendor_quotations q ON q.id = a.quotation_id
         LEFT JOIN products p ON p.id = i.product_id
        WHERE a.requisition_id = $1 AND a.status = 'approved'
        ORDER BY i.line_no`, [rq.id]);
    if (!awards.length) throw badRequest('No approved allocations');

    // Only approved values flow into the PO: the quotation must not have been revised since approval.
    const changed = awards.find((a) => Number(a.current_quote_version) !== Number(a.quotation_version));
    if (changed) throw badRequest(`${changed.quotation_number} was revised after approval — recommend again`);
    const unlinked = awards.filter((a) => !a.product_id || a.product_status !== 'active');
    if (unlinked.length) {
      throw badRequest(`Link line(s) ${[...new Set(unlinked.map((a) => a.line_no))].join(', ')} to an active catalogue product before generating the PO`);
    }
    const fractional = awards.find((a) => !Number.isInteger(Number(a.allocated_quantity)));
    if (fractional) throw badRequest(`"${fractional.product_name}": PO quantities must be whole units`);

    // One PO per supplier + collection + GST rate (a PO carries one tax rate).
    const groups = new Map();
    for (const a of awards) {
      const key = `${a.supplier_id}|${a.product_section_id}|${Number(a.tax_percent)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }
    const { rows: [div] } = await client.query(`SELECT id, code FROM divisions WHERE id = $1`, [rq.division_id]);
    const baseDiscountCap = Number(await getSetting('max_discount_percent', PO_POLICY_DEFAULTS.max_discount_percent));

    // Charges per quotation, split across the groups of that quotation by awarded taxable value.
    const quoteTaxableAwarded = new Map();
    for (const a of awards) {
      const t = quoteLine({ unitPrice: a.unit_price, discountPercent: a.discount_percent, quantity: a.allocated_quantity }).taxable;
      quoteTaxableAwarded.set(a.quotation_id, (quoteTaxableAwarded.get(a.quotation_id) || 0) + t);
    }

    const created = [];
    for (const [, lines] of groups) {
      const first = lines[0];
      const { rows: [sec] } = await client.query(`SELECT id, department_id FROM sections WHERE id = $1`, [first.product_section_id]);
      let freight = 0; let other = 0;
      for (const a of lines) {
        const taxable = quoteLine({ unitPrice: a.unit_price, discountPercent: a.discount_percent, quantity: a.allocated_quantity }).taxable;
        const quotedTaxable = Number(a.q_subtotal) - Number(a.q_discount);
        const share = quotedTaxable > 0 ? Math.min(1, taxable / quotedTaxable) : (1 / lines.length);
        freight += Number(a.freight_amount) * share;
        other += Number(a.other_charges) * share;
      }
      const charges = [];
      if (round2(freight) > 0) charges.push({ type: 'freight', description: 'Freight as quoted', amount: round2(freight) });
      if (round2(other) > 0) charges.push({ type: 'other', description: 'Other charges as quoted', amount: round2(other) });

      const expected = rq.required_by || first.expected_dispatch_date || null;
      const poId = newId();
      const poNumber = await nextPoNumber(client, div.id, div.code);
      const quoteNumbers = [...new Set(lines.map((l) => l.quotation_number))].join(', ');
      await client.query(
        `INSERT INTO purchase_orders (id, po_number, po_date, division_id, department_id, section_id, supplier_id, created_by, status,
            payment_terms, delivery_terms, tax_scheme, expected_delivery_date, remarks, location_id, requisition_id, quotation_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,'GST_INTRA',$11,$12,$13,$14,$15)`,
        [poId, poNumber, businessDate(), div.id, sec.department_id, sec.id, first.supplier_id, req.user.id,
         PAYMENT_TERMS.includes(first.payment_terms) ? first.payment_terms : null,
         first.lead_time_days ? `Lead time ${first.lead_time_days} day(s) as quoted` : null,
         expected, `Generated from requisition ${rq.pr_number}, quotation ${quoteNumbers}`, rq.location_id, rq.id, first.quotation_id]);
      const { rows: [po] } = await client.query(`SELECT * FROM purchase_orders WHERE id = $1`, [poId]);
      const poLines = [];
      for (const a of lines) {
        const size = await resolveSize(client, sec.id, a.size_label);
        poLines.push({
          productId: a.product_id,
          purchasePrice: Number(a.unit_price),
          marginPercent: 0,
          discountType: Number(a.discount_percent) > 0 ? 'percent' : null,
          discountValue: Number(a.discount_percent),
          commercialReason: Number(a.discount_percent) > baseDiscountCap ? `Vendor discount approved on ${rq.pr_number}` : undefined,
          description: [a.product_name, a.colour].filter(Boolean).join(' — '),
          quantities: [{ ...size, quantity: Number(a.allocated_quantity) }],
        });
      }
      // The approved vendor discount is the ceiling for these lines; the approval hierarchy already accepted it.
      const policy = {
        gst_percent: Number(first.tax_percent),
        max_discount_percent: Math.max(baseDiscountCap, ...lines.map((a) => Number(a.discount_percent))),
        max_margin_percent: Number(await getSetting('max_margin_percent', PO_POLICY_DEFAULTS.max_margin_percent)),
      };
      const totals = await persistLines(client, { ...po, orderDiscount: null, charges }, poLines, req, policy);
      await writeSnapshots(client, poId);
      await client.query(`UPDATE purchase_orders SET status='approved', submitted_at=UTC_TIMESTAMP(6), approved_at=UTC_TIMESTAMP(6) WHERE id=$1`, [poId]);
      await client.query(`UPDATE quotation_awards SET status='converted', po_id=$2 WHERE id IN ($1)`, [lines.map((l) => l.id), poId]);
      await logAudit(client, {
        userId: req.user.id, role: roleOf(req), divisionId: div.id, sectionId: sec.id,
        actionType: 'create_from_quotation', entityType: 'purchase_order', entityId: poId,
        afterValue: { po_number: poNumber, requisition: rq.pr_number, quotations: quoteNumbers, approval_id: appr.id, ...totals, status: 'approved' },
      });
      created.push({ id: poId, po_number: poNumber, supplier_id: first.supplier_id, grand_total: totals.grandTotal });
    }

    // Quotation outcomes (vendors only learn their own result).
    const { rows: allQuotes } = await client.query(
      `SELECT id, supplier_id, quotation_number, status FROM vendor_quotations WHERE requisition_id = $1 AND status IN ('submitted','revision_requested')`, [rq.id]);
    for (const q of allQuotes) {
      const mine = awards.filter((a) => a.quotation_id === q.id);
      const { rows: [{ c }] } = await client.query(`SELECT COUNT(*) AS c FROM vendor_quotation_items WHERE quotation_id = $1`, [q.id]);
      const outcome = !mine.length ? 'lost' : (mine.length >= Number(c) ? 'won' : 'partially_won');
      await client.query(`UPDATE vendor_quotations SET status=$2 WHERE id=$1`, [q.id, outcome]);
      await notifyVendor(client, q.supplier_id, {
        eventType: `quotation_${outcome}`, entityType: 'vendor_quotation', entityId: q.id,
        title: outcome === 'lost' ? `${q.quotation_number}: not selected this time` : `${q.quotation_number}: your quotation was selected`,
        body: outcome === 'lost' ? 'Thank you for quoting.' : 'A purchase order will be issued to you.',
      });
    }
    await client.query(`UPDATE purchase_requisitions SET status='po_created', row_version=row_version+1 WHERE id = $1`, [rq.id]);
    await audit(client, req, rq, 'generate_po', { before: { status: 'approved' }, after: { status: 'po_created', purchase_orders: created.map((c) => c.po_number) } });
    await notifyUsers(client, [rq.created_by], {
      eventType: 'po_generated', entityType: 'purchase_requisition', entityId: rq.id,
      title: `${created.length} purchase order(s) generated for ${rq.pr_number}`, body: created.map((c) => c.po_number).join(', '),
    });
    return { alreadyGenerated: false, purchaseOrders: created };
  });

  // QR codes after commit (best-effort, same as manual PO creation).
  for (const po of result.purchaseOrders) {
    try {
      const qr = await generatePOQR(po.po_number, process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get('host')}`);
      await query(`UPDATE purchase_orders SET qr_code=$2 WHERE id=$1 AND qr_code IS NULL`, [po.id, qr]);
    } catch { /* regenerated on demand */ }
  }
  res.status(result.alreadyGenerated ? 200 : 201).json({ data: result });
}));

r.post('/:id/cancel', VIEW, ah(async (req, res) => {
  const reason = str(req.body?.reason, 2000);
  if (!reason) throw badRequest('A reason is required');
  const out = await withTransaction(async (client) => {
    const rq = await loadRequisition(req.params.id, client, { lock: true });
    assertScope(req, rq);
    if (['po_created', 'cancelled', 'closed'].includes(rq.status)) throw badRequest(`This requisition cannot be cancelled (current: ${rq.status})`);
    if (rq.created_by !== req.user.id && !has(req.user, 'requisitions.publish')) throw forbidden('Only the requester or a purchase manager can cancel');
    await client.query(`UPDATE purchase_requisitions SET status='cancelled', cancelled_at=UTC_TIMESTAMP(6), cancel_reason=$2, row_version=row_version+1 WHERE id=$1`, [rq.id, reason]);
    await client.query(`UPDATE requisition_approvals SET status='superseded', resolved_at=UTC_TIMESTAMP(6) WHERE requisition_id=$1 AND status='pending'`, [rq.id]);
    const { rows: invited } = await client.query(`SELECT supplier_id FROM rfq_invitations WHERE requisition_id = $1 AND status <> 'declined'`, [rq.id]);
    for (const v of invited) {
      await notifyVendor(client, v.supplier_id, { eventType: 'enquiry_cancelled', entityType: 'purchase_requisition', entityId: rq.id, title: `Enquiry ${rq.pr_number} was cancelled`, body: null });
    }
    await audit(client, req, rq, 'cancel', { before: { status: rq.status }, after: { status: 'cancelled' }, reason });
    return { status: 'cancelled' };
  });
  res.json({ data: out });
}));

export default r;
