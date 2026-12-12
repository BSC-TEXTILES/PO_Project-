import { Router } from 'express';
import { query } from '../config/db.js';
import { authenticate, requireAnyPermission } from '../middleware/auth.js';
import { badRequest, forbidden, notFoundError, ah } from '../utils/httpError.js';
import { publicUrl } from '../utils/storage.js';

// Live procurement workflow: one stage per step from purchase request to
// completed order. Counts and records come straight from the database and use
// the same division / collection scope as the rest of the API.
const r = Router();
r.use(authenticate, requireAnyPermission(['requisitions.view', 'po.view', 'invoices.view', 'approvals.view', 'receipt.view']));

const has = (u, p) => u.isSuperAdmin || u.permissions.includes(p);

/** Division (+ collection) scope for an alias; returns SQL and params appended to `params`. */
function scope(req, alias, params, { sections = true } = {}) {
  if (req.user.isSuperAdmin) return 'TRUE';
  params.push(req.user.divisionIds || []);
  let sql = `${alias}.division_id IN ($${params.length})`;
  if (sections && (req.user.sectionIds || []).length) {
    params.push(req.user.sectionIds);
    sql += ` AND (${alias}.section_id IS NULL OR ${alias}.section_id IN ($${params.length}))`;
  }
  return sql;
}

const DELIVERED_LR = `EXISTS (SELECT 1 FROM lr_tracking t WHERE t.po_id = po.id AND t.record_state = 'active' AND t.current_status IN ('delivered','out_for_delivery'))`;
const HAS_DISPATCH = `(po.dispatch_date IS NOT NULL OR po.lr_number IS NOT NULL
   OR EXISTS (SELECT 1 FROM vendor_dispatches vd WHERE vd.po_id = po.id)
   OR EXISTS (SELECT 1 FROM lr_tracking t WHERE t.po_id = po.id AND t.record_state = 'active'))`;
const ACCEPTED = `(SELECT COALESCE(SUM(GREATEST(ri.received_qty - ri.damaged_qty - ri.rejected_qty,0)),0)
   FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id WHERE rc.po_id = po.id AND rc.status = 'posted')`;
const INVOICED = `(SELECT COALESCE(SUM(sii.quantity),0) FROM supplier_invoice_items sii JOIN supplier_invoices si ON si.id = sii.invoice_id
   WHERE si.po_id = po.id AND si.status <> 'cancelled')`;
const UNPAID = `EXISTS (SELECT 1 FROM supplier_invoices si WHERE si.po_id = po.id AND si.status NOT IN ('paid','cancelled'))`;

// kind: pr (requisitions), quote, approval, po, receipt, invoice
const STAGES = [
  { key: 'requests', label: 'Purchase Requests', perm: 'requisitions.view', kind: 'pr', where: `pr.status IN ('draft','submitted')` },
  { key: 'enquiries', label: 'Vendor Enquiries', perm: 'requisitions.view', kind: 'pr', where: `pr.status = 'enquiry_open'`,
    alert: `pr.quote_deadline < UTC_TIMESTAMP(6)` },
  { key: 'quotations', label: 'Vendor Quotations', perm: 'requisitions.view', kind: 'quote',
    where: `q.status IN ('submitted','revision_requested') AND pr.status IN ('enquiry_open','evaluation')`,
    alert: `q.valid_until < CURRENT_DATE` },
  { key: 'comparison', label: 'Quotation Comparison', perm: 'quotations.compare', kind: 'pr', where: `pr.status = 'evaluation'` },
  { key: 'recommendation', label: 'Vendor Recommendation', perm: 'requisitions.view', kind: 'pr', where: `pr.status = 'recommended'` },
  { key: 'approvals', label: 'Pending Approvals', perm: 'approvals.view', kind: 'approval' },
  { key: 'approved', label: 'Approved Quotations', perm: 'requisitions.view', kind: 'pr', where: `pr.status = 'approved'` },
  { key: 'orders', label: 'Purchase Orders', perm: 'po.view', kind: 'po', where: `po.status IN ('draft','approved')` },
  { key: 'acknowledgement', label: 'Vendor Acknowledgement', perm: 'po.view', kind: 'po',
    where: `po.status = 'issued' AND po.supplier_confirmed_at IS NULL`,
    alert: `po.issued_at < (UTC_TIMESTAMP(6) - INTERVAL 3 DAY)` },
  { key: 'dispatch', label: 'Dispatch & LR Tracking', perm: 'po.view', kind: 'po',
    where: `po.status = 'issued' AND ${HAS_DISPATCH} AND NOT ${DELIVERED_LR}`,
    alert: `po.expected_delivery_date < CURRENT_DATE` },
  { key: 'receiving', label: 'Goods Receiving', perm: 'receipt.view', kind: 'po',
    where: `(po.status = 'partially_received' OR (po.status = 'issued' AND ${DELIVERED_LR}))` },
  { key: 'grn', label: 'GRN & Quality Verification', perm: 'receipt.view', kind: 'receipt',
    where: `(rc.status = 'draft' OR (rc.status = 'posted' AND rc.created_at > (UTC_TIMESTAMP(6) - INTERVAL 30 DAY)
             AND EXISTS (SELECT 1 FROM receipt_items ri WHERE ri.receipt_id = rc.id AND (ri.rejected_qty + ri.damaged_qty) > 0)))` },
  { key: 'invoices', label: 'Invoice Matching', perm: 'invoices.view', kind: 'po',
    where: `po.status IN ('partially_received','received','closed') AND (${ACCEPTED} > ${INVOICED} OR ${UNPAID})` },
  { key: 'completed', label: 'Completed Orders', perm: 'po.view', kind: 'po',
    where: `(po.status = 'closed' OR (po.status = 'received' AND ${ACCEPTED} <= ${INVOICED} AND NOT ${UNPAID}))` },
];

async function countStage(req, st) {
  const params = [];
  let sql;
  if (st.kind === 'pr') {
    sql = `SELECT COUNT(*) AS c${st.alert ? `, SUM(${st.alert}) AS a` : ''} FROM purchase_requisitions pr WHERE ${st.where} AND ${scope(req, 'pr', params)}`;
  } else if (st.kind === 'quote') {
    sql = `SELECT COUNT(*) AS c${st.alert ? `, SUM(${st.alert}) AS a` : ''} FROM vendor_quotations q JOIN purchase_requisitions pr ON pr.id = q.requisition_id
            WHERE ${st.where} AND ${scope(req, 'pr', params)}`;
  } else if (st.kind === 'po') {
    sql = `SELECT COUNT(*) AS c${st.alert ? `, SUM(${st.alert}) AS a` : ''} FROM purchase_orders po WHERE ${st.where} AND ${scope(req, 'po', params)}`;
  } else if (st.kind === 'receipt') {
    sql = `SELECT COUNT(*) AS c FROM receipts rc JOIN purchase_orders po ON po.id = rc.po_id WHERE ${st.where} AND ${scope(req, 'po', params)}`;
  } else if (st.kind === 'approval') {
    const p2 = [];
    const [{ rows: [a] }, { rows: [b] }] = await Promise.all([
      query(`SELECT COUNT(*) AS c, SUM(ra.created_at < (UTC_TIMESTAMP(6) - INTERVAL 2 DAY)) AS a FROM requisition_approvals ra
               JOIN purchase_requisitions pr ON pr.id = ra.requisition_id WHERE ra.status = 'pending' AND ${scope(req, 'pr', params)}`, params),
      query(`SELECT COUNT(*) AS c, SUM(po.submitted_at < (UTC_TIMESTAMP(6) - INTERVAL 2 DAY)) AS a FROM purchase_orders po
              WHERE po.status IN ('submitted','under_review') AND ${scope(req, 'po', p2)}`, p2),
    ]);
    return { count: Number(a.c) + Number(b.c), attention: Number(a.a || 0) + Number(b.a || 0) };
  }
  const { rows: [row] } = await query(sql, params);
  return { count: Number(row.c || 0), attention: Number(row.a || 0) };
}

r.get('/summary', ah(async (req, res) => {
  const visible = STAGES.filter((s) => has(req.user, s.perm));
  const counts = await Promise.all(visible.map((s) => countStage(req, s)));
  res.json({
    data: visible.map((s, i) => ({ key: s.key, label: s.label, step: STAGES.indexOf(s) + 1, ...counts[i] })),
    generatedAt: new Date().toISOString(),
  });
}));

r.get('/stage/:key', ah(async (req, res) => {
  const st = STAGES.find((s) => s.key === req.params.key);
  if (!st) throw notFoundError('Unknown workflow stage');
  if (!has(req.user, st.perm)) throw forbidden(`Missing permission: ${st.perm}`);
  const params = [];
  let rows;
  if (st.kind === 'pr') {
    ({ rows } = await query(
      `SELECT pr.id, pr.pr_number AS number, pr.title, d.code AS location, pr.status, pr.created_at AS date, pr.quote_deadline AS due,
              u.full_name AS party, NULL AS value,
              (SELECT COUNT(*) FROM vendor_quotations q WHERE q.requisition_id = pr.id AND q.status <> 'draft') AS quotes
         FROM purchase_requisitions pr JOIN divisions d ON d.id = pr.division_id LEFT JOIN users u ON u.id = pr.created_by
        WHERE ${st.where} AND ${scope(req, 'pr', params)} ORDER BY pr.created_at DESC LIMIT 200`, params));
    rows = rows.map((x) => ({ ...x, link: `/requisitions/${x.id}` }));
  } else if (st.kind === 'quote') {
    ({ rows } = await query(
      `SELECT q.id, q.quotation_number AS number, pr.title, d.code AS location, q.status, q.submitted_at AS date, q.valid_until AS due,
              s.company_name AS party, q.grand_total AS value, pr.id AS requisition_id
         FROM vendor_quotations q JOIN purchase_requisitions pr ON pr.id = q.requisition_id JOIN divisions d ON d.id = pr.division_id
         JOIN suppliers s ON s.id = q.supplier_id
        WHERE ${st.where} AND ${scope(req, 'pr', params)} ORDER BY q.submitted_at DESC LIMIT 200`, params));
    if (!has(req.user, 'quotations.compare')) rows = rows.map((x) => ({ ...x, value: null }));
    rows = rows.map((x) => ({ ...x, link: `/requisitions/${x.requisition_id}?tab=comparison` }));
  } else if (st.kind === 'approval') {
    const p2 = [];
    const [{ rows: a }, { rows: b }] = await Promise.all([
      query(`SELECT pr.id, pr.pr_number AS number, pr.title, d.code AS location, 'vendor recommendation' AS status, ra.created_at AS date,
                    NULL AS due, u.full_name AS party, ra.total_value AS value, ra.current_level AS level
               FROM requisition_approvals ra JOIN purchase_requisitions pr ON pr.id = ra.requisition_id
               JOIN divisions d ON d.id = pr.division_id LEFT JOIN users u ON u.id = ra.created_by
              WHERE ra.status = 'pending' AND ${scope(req, 'pr', params)} ORDER BY ra.created_at`, params),
      query(`SELECT po.id, po.po_number AS number, s.company_name AS title, d.code AS location, po.status, po.submitted_at AS date,
                    po.expected_delivery_date AS due, s.company_name AS party, po.grand_total AS value
               FROM purchase_orders po JOIN divisions d ON d.id = po.division_id JOIN suppliers s ON s.id = po.supplier_id
              WHERE po.status IN ('submitted','under_review') AND ${scope(req, 'po', p2)} ORDER BY po.submitted_at`, p2),
    ]);
    rows = [...a.map((x) => ({ ...x, link: `/requisitions/${x.id}?tab=approval` })), ...b.map((x) => ({ ...x, link: `/purchase-orders/${x.id}` }))];
  } else if (st.kind === 'receipt') {
    ({ rows } = await query(
      `SELECT rc.id, rc.receipt_number AS number, po.po_number AS title, d.code AS location, rc.status, rc.created_at AS date, NULL AS due,
              s.company_name AS party, NULL AS value, po.id AS po_id,
              (SELECT COALESCE(SUM(ri.rejected_qty + ri.damaged_qty),0) FROM receipt_items ri WHERE ri.receipt_id = rc.id) AS rejected_qty
         FROM receipts rc JOIN purchase_orders po ON po.id = rc.po_id JOIN divisions d ON d.id = po.division_id
         JOIN suppliers s ON s.id = po.supplier_id
        WHERE ${st.where} AND ${scope(req, 'po', params)} ORDER BY rc.created_at DESC LIMIT 200`, params));
    rows = rows.map((x) => ({ ...x, link: `/purchase-orders/${x.po_id}` }));
  } else {
    ({ rows } = await query(
      `SELECT po.id, po.po_number AS number, s.company_name AS title, d.code AS location, po.status, po.po_date AS date,
              po.expected_delivery_date AS due, s.company_name AS party, po.grand_total AS value, s.logo_url AS logo_url,
              po.supplier_confirmed_at, po.lr_number
         FROM purchase_orders po JOIN divisions d ON d.id = po.division_id JOIN suppliers s ON s.id = po.supplier_id
        WHERE ${st.where} AND ${scope(req, 'po', params)} ORDER BY po.created_at DESC LIMIT 200`, params));
    rows = rows.map((x) => ({ ...x, link: st.key === 'invoices' ? `/invoices?poId=${x.id}` : `/purchase-orders/${x.id}` }));
  }
  res.json({ data: { stage: { key: st.key, label: st.label, step: STAGES.indexOf(st) + 1 }, rows } });
}));

/** Complete requisition-to-payment history of one purchase order. */
r.get('/po/:id/chain', requireAnyPermission(['po.view']), ah(async (req, res) => {
  const { rows: [po] } = await query(`SELECT * FROM purchase_orders WHERE id = $1 OR po_number = $1`, [req.params.id]);
  if (!po) throw notFoundError('Purchase order not found');
  if (!req.user.isSuperAdmin && !req.user.divisionIds.includes(String(po.division_id))) throw forbidden('PO is outside your division scope');
  const sections = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []);
  if (sections.length && !sections.includes(String(po.section_id))) throw forbidden('PO belongs to a collection you are not assigned to');

  const ids = [po.id];
  let requisition = null; let quotation = null; let approvals = [];
  if (po.requisition_id) {
    ({ rows: [requisition] } = await query(`SELECT id, pr_number, title, status, created_at FROM purchase_requisitions WHERE id = $1`, [po.requisition_id]));
    ids.push(po.requisition_id);
    ({ rows: approvals } = await query(
      `SELECT a.action, a.level_no, a.comments, a.created_at, u.full_name AS approver
         FROM requisition_approval_actions a JOIN requisition_approvals ra ON ra.id = a.approval_id JOIN users u ON u.id = a.approver_id
        WHERE ra.requisition_id = $1 ORDER BY a.created_at`, [po.requisition_id]));
  }
  if (po.quotation_id) {
    ({ rows: [quotation] } = await query(`SELECT id, quotation_number, version, status, submitted_at, grand_total FROM vendor_quotations WHERE id = $1`, [po.quotation_id]));
    if (quotation) ids.push(quotation.id);
  }
  const { rows: invoices } = await query(`SELECT id, invoice_ref, invoice_number, status, grand_total, paid_amount, created_at FROM supplier_invoices WHERE po_id = $1`, [po.id]);
  ids.push(...invoices.map((i) => i.id));
  const [{ rows: audit }, { rows: vendor }, { rows: lr }, { rows: receipts }, { rows: payments }] = await Promise.all([
    query(`SELECT a.occurred_at AS at, a.action_type AS action, a.entity_type, a.reason, a.user_role AS role, u.full_name AS actor, a.ip_address
             FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE a.entity_id IN ($1) ORDER BY a.occurred_at`, [ids]),
    query(`SELECT v.created_at AS at, v.action_type AS action, v.entity_type, v.reason, 'vendor' AS role,
                  CONCAT(vu.full_name, ' (', s.company_name, ')') AS actor, v.ip_address
             FROM vendor_audit_logs v JOIN suppliers s ON s.id = v.supplier_id LEFT JOIN vendor_users vu ON vu.id = v.vendor_user_id
            WHERE v.entity_id IN ($1) ORDER BY v.created_at`, [ids]),
    query(`SELECT e.event_time AS at, CONCAT('lr_', e.status) AS action, 'lr_tracking' AS entity_type, e.remarks AS reason, 'logistics' AS role,
                  COALESCE(u.full_name, e.source) AS actor, NULL AS ip_address, t.lr_number
             FROM lr_tracking_events e JOIN lr_tracking t ON t.id = e.lr_tracking_id LEFT JOIN users u ON u.id = e.created_by
            WHERE t.po_id = $1 ORDER BY e.event_time`, [po.id]),
    query(`SELECT id, receipt_number, status, delivery_date, created_at FROM receipts WHERE po_id = $1 ORDER BY created_at`, [po.id]),
    invoices.length ? query(`SELECT payment_ref, amount, payment_date, mode, created_at FROM supplier_payments WHERE invoice_id IN ($1) ORDER BY created_at`, [invoices.map((i) => i.id)]) : Promise.resolve({ rows: [] }),
  ]);
  const timeline = [...audit, ...vendor, ...lr].sort((a, b) => new Date(a.at) - new Date(b.at));
  res.json({
    data: {
      po: { id: po.id, po_number: po.po_number, status: po.status },
      requisition, quotation, approvals, receipts, invoices, payments, timeline,
    },
  });
}));

export { STAGES };
export default r;
