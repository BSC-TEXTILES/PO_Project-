// ============================================================================
// /api/logistics — LR Tracking & Logistics Management
//
// Location-wise (BEL / DAV / SHI / ALL) shipment register with auto-saved
// drafts, the full status workflow, documents, transporter API / webhook
// integration, goods-received posting (via the receipts module) and reports.
// Every query is limited to the locations the caller is assigned to.
// ============================================================================
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { query, withTransaction, newId, nextNumber } from '../config/db.js';
import { authenticate, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { ah, badRequest, notFound, forbidden, ApiError } from '../utils/httpError.js';
import { uploadsDir, publicUrl } from '../utils/storage.js';
import { renderReportPDF, generateCSV } from '../utils/pdfExport.js';
import { createReceipt } from './receipts.js';
import {
  STATUSES, STATUS_CODES, GROUPS, CLOSED, TERMINAL, RECEIPT_ONLY, LOCATION_CODES,
  statusLabel, groupSql, OVERDUE_SQL, hasPerm, userLocations, resolveLocationScope,
  assertTrackingAccess, locationByCode, getSettings, DEFAULT_SETTINGS, notifyLogistics,
  syncPurchaseOrder, broadcast, lrAudit, applyStatusChange, toStoreCode,
} from '../utils/logistics.js';
import { syncShipment, transporterConfig, adapterFor, applyWebhook } from '../utils/logisticsSync.js';

const r = Router();
const VIEW = requirePermission('lr.view');
const MANAGE = requirePermission('lr.manage');
const RECEIVE = requirePermission('receipt.create');
const SETTINGS = requirePermission('lr.settings');
const EXPORT = requireAnyPermission(['lr.export', 'reports.export']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRANSPORT_MODES = ['road', 'rail', 'air', 'sea', 'courier', 'hand_delivery'];
const DOC_TYPES = ['lr', 'transport_receipt', 'invoice', 'eway_bill', 'delivery_receipt', 'receiving_photo', 'other'];
const PO_STATUSES_FOR_LR = ['approved', 'issued', 'partially_received', 'received'];
const ip = (req) => String(req.ip || '').slice(0, 50);

// ─── Uploads ────────────────────────────────────────────────────────────────
const DOC_DIR = path.join(uploadsDir, 'logistics');
fs.mkdirSync(DOC_DIR, { recursive: true });
const ALLOWED_EXT = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, DOC_DIR),
    filename: (req, file, cb) => cb(null, `lg-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXT.includes(ext)) return cb(null, true);
    cb(new ApiError(400, `File type ${ext || '(none)'} is not allowed. Use PDF, JPG, JPEG, PNG, WEBP, HEIC, DOC(X), XLS(X), CSV or TXT.`));
  },
});
const fileUrl = (f) => `/uploads/logistics/${f.filename}`;
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cleanupFiles = (files = []) => files.forEach((f) => fs.promises.unlink(f.path).catch(() => {}));

// ─── Field model for auto-save ──────────────────────────────────────────────
const str = (max) => (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.length > max) throw badRequest(`Value is too long (max ${max} characters)`);
  return s;
};
const upper = (max, re, msg) => (v) => {
  const s = str(max)(v);
  if (!s) return null;
  const u = s.toUpperCase().replace(/\s+/g, ' ');
  if (re && !re.test(u)) throw badRequest(msg);
  return u;
};
const date = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!DATE_RE.test(s) || Number.isNaN(new Date(s).getTime())) throw badRequest('Dates must be YYYY-MM-DD');
  return s;
};
const num = ({ int = false, max = 1e12 } = {}) => (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) throw badRequest('Numbers must be zero or positive');
  if (int && !Number.isInteger(n)) throw badRequest('Use whole numbers for counts and quantities');
  return n;
};
const oneOf = (list) => (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (!list.includes(v)) throw badRequest(`Invalid value "${v}"`);
  return v;
};

const FIELDS = {
  lrNumber: ['lr_number', upper(100, /^[A-Z0-9][A-Z0-9/ \-]*$/, 'LR number may contain letters, digits, "/" and "-" only')],
  trackingNumber: ['tracking_number', upper(100, /^[A-Z0-9][A-Z0-9/ \-]*$/, 'Tracking number may contain letters, digits, "/" and "-" only')],
  transporterName: ['transporter_name', str(100)],
  transportCompany: ['transport_company', str(150)],
  transporterContact: ['transporter_contact', str(50)],
  driverName: ['driver_name', str(100)],
  vehicleNumber: ['vehicle_number', upper(50, /^[A-Z0-9][A-Z0-9 \-]*$/, 'Vehicle number may contain letters, digits, spaces and "-" only')],
  transportMode: ['transport_mode', oneOf(TRANSPORT_MODES)],
  lrDate: ['lr_date', date],
  invoiceNumber: ['invoice_number', str(100)],
  ewayBillNumber: ['eway_bill_number', upper(100, /^[A-Z0-9 \-]+$/, 'E-way bill number may contain letters and digits only')],
  dispatchDate: ['dispatch_date', date],
  dispatchLocation: ['dispatch_location', str(150)],
  destinationLocation: ['destination_location', str(150)],
  expectedDeliveryDate: ['expected_delivery_date', date],
  packageCount: ['package_count', num({ int: true, max: 1e6 })],
  totalQuantity: ['total_quantity', num({ int: true, max: 1e8 })],
  totalWeightKg: ['total_weight_kg', num({ max: 1e7 })],
  shippingCharges: ['shipping_charges', num({ max: 1e10 })],
  supplierName: ['supplier_name', str(255)],
  notes: ['notes', str(5000)],
};

// ─── Shared loaders ─────────────────────────────────────────────────────────
const DETAIL_SQL = `
  SELECT t.*,
         po.po_date, po.status AS po_status, po.grand_total AS po_grand_total, po.division_id AS po_division_id,
         po.expected_delivery_date AS po_expected_delivery,
         dep.name AS department_name, sec.name AS section_name, dv.name AS division_name,
         s.code AS supplier_code, s.company_name AS supplier_company, s.contact_person AS supplier_contact_person,
         s.mobile AS supplier_mobile, s.email AS supplier_email, s.address AS supplier_address, s.gstin AS supplier_gstin,
         pl.name AS po_delivery_location,
         cu.full_name AS created_by_name, uu.full_name AS updated_by_name, dc.full_name AS delivery_confirmed_by_name,
         sl.name AS location_name, sl.address AS location_address, sl.city AS location_city,
         ti.name AS transporter_display_name, ti.integration_type, ti.tracking_url_template,
         ti.phone AS transporter_phone, ti.contact_person AS transporter_contact_person
    FROM lr_tracking t
    LEFT JOIN purchase_orders po ON po.id = t.po_id
    LEFT JOIN departments dep ON dep.id = po.department_id
    LEFT JOIN sections sec ON sec.id = po.section_id
    LEFT JOIN divisions dv ON dv.id = po.division_id
    LEFT JOIN suppliers s ON s.id = COALESCE(t.supplier_id, po.supplier_id)
    LEFT JOIN locations pl ON pl.id = po.location_id
    LEFT JOIN users cu ON cu.id = t.created_by
    LEFT JOIN users uu ON uu.id = t.updated_by
    LEFT JOIN users dc ON dc.id = t.delivery_confirmed_by
    LEFT JOIN shipment_locations sl ON sl.code = t.destination_store
    LEFT JOIN transporter_integrations ti ON ti.code = t.transporter_code`;

async function loadTracking(id, executor = { query }) {
  if (!UUID_RE.test(String(id))) throw notFound('Tracking record not found');
  const { rows: [t] } = await executor.query(`${DETAIL_SQL} WHERE t.id = $1`, [id]);
  if (!t) throw notFound('Tracking record not found');
  const adapter = adapterFor(t.transporter_code, { tracking_url_template: t.tracking_url_template, integration_type: t.integration_type });
  return {
    ...t,
    status_label: statusLabel(t.current_status),
    portal_url: adapter.getTrackingUrl(t.lr_number),
    is_overdue: Boolean(t.expected_delivery_date && t.expected_delivery_date < new Date().toISOString().slice(0, 10) && !CLOSED.includes(t.current_status)),
  };
}

async function loadAccessible(req, id, executor) {
  const t = await loadTracking(id, executor);
  await assertTrackingAccess(req, t);
  return t;
}

async function poItems(poId) {
  const { rows } = await query(
    `SELECT i.id AS po_item_id, i.line_no, i.product_id, i.total_quantity AS ordered_qty, i.purchase_price,
            i.final_value_per_unit, i.line_total,
            p.name AS product_name, p.sku, c.name AS colour_name,
            JSON_UNQUOTE(JSON_EXTRACT(i.brand_snapshot, '$.name')) AS brand_name,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = p.id
              ORDER BY pi.is_primary DESC, pi.sort_order ASC LIMIT 1) AS image_key,
            COALESCE((SELECT SUM(ri.accepted_qty) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                       WHERE ri.po_item_id = i.id AND rc.status = 'posted'), 0) AS accepted_qty,
            COALESCE((SELECT SUM(ri.damaged_qty) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                       WHERE ri.po_item_id = i.id AND rc.status = 'posted'), 0) AS damaged_qty,
            COALESCE((SELECT SUM(ri.rejected_qty) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                       WHERE ri.po_item_id = i.id AND rc.status = 'posted'), 0) AS rejected_qty
       FROM purchase_order_items i
       JOIN products p ON p.id = i.product_id
       LEFT JOIN colours c ON c.id = i.colour_id
      WHERE i.po_id = $1 ORDER BY i.line_no`, [poId]);
  return rows.map(({ image_key, ...x }) => ({
    ...x,
    image_url: image_key ? publicUrl(image_key) : null,
    pending_qty: Math.max(0, Number(x.ordered_qty) - Number(x.accepted_qty)),
  }));
}

/** PO visible to the caller in a given location (division + collection scope). */
async function loadPoForLocation(req, poId, storeCode) {
  if (!UUID_RE.test(String(poId))) throw badRequest('Invalid purchase order');
  const loc = await locationByCode(storeCode);
  const { rows: [po] } = await query(
    `SELECT po.id, po.po_number, po.po_date, po.status, po.grand_total, po.subtotal, po.expected_delivery_date,
            po.division_id, po.section_id, po.supplier_id,
            dv.code AS division_code, dv.name AS division_name, dep.name AS department_name, sec.name AS section_name,
            s.code AS supplier_code, s.company_name AS supplier_name, s.contact_person AS supplier_contact_person,
            s.mobile AS supplier_mobile, s.email AS supplier_email, s.address AS supplier_address, s.gstin AS supplier_gstin,
            l.name AS delivery_location_name, l.address AS delivery_location_address,
            (SELECT COALESCE(SUM(i.total_quantity),0) FROM purchase_order_items i WHERE i.po_id = po.id) AS total_quantity
       FROM purchase_orders po
       JOIN divisions dv ON dv.id = po.division_id
       LEFT JOIN departments dep ON dep.id = po.department_id
       LEFT JOIN sections sec ON sec.id = po.section_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN locations l ON l.id = po.location_id
      WHERE po.id = $1`, [poId]);
  if (!po) throw notFound('Purchase order not found');
  if (!loc?.division_id || String(po.division_id) !== String(loc.division_id)) {
    throw badRequest(`PO ${po.po_number} belongs to ${po.division_name}, not ${loc?.city || storeCode}. Select it from the matching location.`);
  }
  if (!req.user.isSuperAdmin) {
    if (!(req.user.divisionIds || []).map(String).includes(String(po.division_id))) throw forbidden('PO is outside your division scope');
    const secs = (req.user.sectionIds || []).map(String);
    if (secs.length && !secs.includes(String(po.section_id))) throw forbidden('PO is outside your collection scope');
  }
  return po;
}

// ─── Meta / locations ───────────────────────────────────────────────────────
r.get('/meta', authenticate, VIEW, ah(async (req, res) => {
  const { locations, canAll } = await userLocations(req.user);
  res.json({
    statuses: STATUSES,
    groups: GROUPS,
    transportModes: TRANSPORT_MODES,
    docTypes: DOC_TYPES,
    locations, canAll,
    can: {
      manage: hasPerm(req.user, 'lr.manage'),
      receive: hasPerm(req.user, 'receipt.create'),
      confirmDelivery: hasPerm(req.user, 'lr.confirm_delivery'),
      settings: hasPerm(req.user, 'lr.settings'),
      export: hasPerm(req.user, 'lr.export') || hasPerm(req.user, 'reports.export'),
    },
  });
}));

r.get('/locations', authenticate, VIEW, ah(async (req, res) => {
  const { locations, canAll } = await userLocations(req.user);
  res.json({ locations, canAll });
}));

// Audit "who selected which location".
r.post('/location-selection', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req, req.body?.location);
  await lrAudit({ query }, { action: 'select_location', userId: req.user.id, details: { location: scope.label }, ip: ip(req) });
  res.json({ ok: true, location: scope.label, codes: scope.codes });
}));

// ─── Dashboard ──────────────────────────────────────────────────────────────
r.get('/dashboard', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  const { delayGraceDays } = await getSettings();
  const g = (name) => groupSql(name, 't', delayGraceDays);
  const W = `t.record_state = 'active' AND t.destination_store IN ($1)`;
  const { rows: [c] } = await query(`
    SELECT COUNT(*) AS total_shipments,
           SUM(t.lr_number IS NOT NULL) AS total_lr,
           SUM(${g('pending_dispatch')}) AS pending_dispatch,
           SUM(${g('dispatched')}) AS dispatched,
           SUM(${g('in_transit')}) AS in_transit,
           SUM(${g('out_for_delivery')}) AS out_for_delivery,
           SUM(${g('delivered_all')}) AS delivered,
           SUM(${g('delayed')}) AS delayed_count,
           SUM(${g('partially_received')}) AS partially_received,
           SUM(${g('fully_received')}) AS fully_received,
           SUM(t.current_status = 'delivered') AS pending_receipt,
           SUM(${g('exceptions')}) AS exceptions,
           SUM(t.expected_delivery_date = CURRENT_DATE AND t.current_status NOT IN (${CLOSED.map((x) => `'${x}'`).join(',')})) AS expected_today,
           COALESCE(SUM(CASE WHEN ${g('in_transit')} OR ${g('out_for_delivery')} THEN t.total_quantity END), 0) AS goods_in_transit_qty,
           SUM(${g('in_transit')} OR ${g('out_for_delivery')}) AS goods_in_transit_shipments
      FROM lr_tracking t WHERE ${W}`, [scope.codes]);
  const { rows: [v] } = await query(`
    SELECT COALESCE(SUM(x.v), 0) AS total_po_value FROM (
      SELECT MAX(COALESCE(t.po_value, po.grand_total)) AS v
        FROM lr_tracking t LEFT JOIN purchase_orders po ON po.id = t.po_id
       WHERE ${W} AND t.po_id IS NOT NULL GROUP BY t.po_id) x`, [scope.codes]);
  const { rows: [{ drafts }] } = await query(
    `SELECT COUNT(*) AS drafts FROM lr_tracking t WHERE t.record_state = 'draft' AND t.destination_store IN ($1)`, [scope.codes]);
  const { rows: byStatus } = await query(
    `SELECT t.current_status AS status, COUNT(*) AS n FROM lr_tracking t WHERE ${W} GROUP BY t.current_status`, [scope.codes]);
  const { rows: byLocation } = await query(`
    SELECT t.destination_store AS code, COUNT(*) AS total,
           SUM(${g('in_transit')}) AS in_transit, SUM(${g('delivered_all')}) AS delivered,
           SUM(${g('delayed')}) AS delayed_count, SUM(t.current_status = 'delivered') AS pending_receipt
      FROM lr_tracking t WHERE ${W} GROUP BY t.destination_store`, [scope.codes]);
  const { rows: recent } = await query(`
    SELECT e.id, e.event_time, e.status, e.status_code, e.location, e.remarks, e.source,
           t.id AS tracking_id, t.tracking_code, t.lr_number, t.destination_store, u.full_name AS updated_by
      FROM lr_tracking_events e JOIN lr_tracking t ON t.id = e.lr_tracking_id
      LEFT JOIN users u ON u.id = e.created_by
     WHERE ${W} ORDER BY e.event_time DESC, e.created_at DESC LIMIT 12`, [scope.codes]);
  const n = (x) => Number(x || 0);
  res.json({
    location: scope.label,
    cards: {
      totalShipments: n(c.total_shipments), totalLr: n(c.total_lr), pendingDispatch: n(c.pending_dispatch),
      dispatched: n(c.dispatched), inTransit: n(c.in_transit), outForDelivery: n(c.out_for_delivery),
      delivered: n(c.delivered), delayed: n(c.delayed_count), partiallyReceived: n(c.partially_received),
      fullyReceived: n(c.fully_received), pendingReceipt: n(c.pending_receipt), exceptions: n(c.exceptions),
      expectedToday: n(c.expected_today), totalPoValue: n(v.total_po_value),
      goodsInTransitQty: n(c.goods_in_transit_qty), goodsInTransitShipments: n(c.goods_in_transit_shipments),
      drafts: n(drafts),
    },
    byStatus: byStatus.map((s) => ({ status: s.status, label: statusLabel(s.status), count: n(s.n) })),
    byLocation: byLocation.map((l) => ({ code: l.code, total: n(l.total), inTransit: n(l.in_transit), delivered: n(l.delivered), delayed: n(l.delayed_count), pendingReceipt: n(l.pending_receipt) })),
    recentEvents: recent,
    generatedAt: new Date().toISOString(),
  });
}));

// ─── List / filters ─────────────────────────────────────────────────────────
const SORTS = {
  updated: 't.updated_at DESC', created: 't.created_at DESC', dispatch: 't.dispatch_date DESC',
  expected: 't.expected_delivery_date IS NULL, t.expected_delivery_date ASC', lr: 't.lr_number ASC',
};

async function buildListWhere(req, scopeCodes) {
  const q = req.query;
  const { delayGraceDays } = await getSettings();
  const params = [scopeCodes];
  const where = ['t.destination_store IN ($1)'];
  const add = (sql, ...vals) => {
    let s = sql;
    for (const v of vals) { params.push(v); s = s.replace('?', `$${params.length}`); }
    where.push(s);
  };
  if (q.drafts === 'only') where.push(`t.record_state = 'draft'`);
  else if (q.drafts !== 'include') where.push(`t.record_state = 'active'`);
  if (q.group) {
    const gs = groupSql(String(q.group), 't', delayGraceDays);
    if (!gs) throw badRequest(`Unknown status group "${q.group}"`);
    where.push(gs);
  }
  if (q.status) {
    const list = String(q.status).split(',').filter((s) => STATUS_CODES.includes(s));
    if (list.length) add('t.current_status IN (?)', list);
  }
  const like = (v) => `%${String(v).trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  if (q.q && String(q.q).trim()) {
    const s = like(q.q);
    add(`(t.lr_number LIKE ? OR t.tracking_number LIKE ? OR t.tracking_code LIKE ? OR t.po_number LIKE ? OR t.invoice_number LIKE ?
          OR t.supplier_name LIKE ? OR t.transporter_name LIKE ? OR t.vehicle_number LIKE ?)`, s, s, s, s, s, s, s, s);
  }
  if (q.supplier) {
    if (UUID_RE.test(String(q.supplier))) add('t.supplier_id = ?', String(q.supplier));
    else add('t.supplier_name LIKE ?', like(q.supplier));
  }
  if (q.transporter) add('t.transporter_code = ?', String(q.transporter).toLowerCase());
  if (q.po) add('t.po_number LIKE ?', like(q.po));
  if (q.lr) add('t.lr_number LIKE ?', like(q.lr));
  if (q.tracking) add('(t.tracking_number LIKE ? OR t.tracking_code LIKE ?)', like(q.tracking), like(q.tracking));
  if (q.departmentId && UUID_RE.test(String(q.departmentId))) add('po.department_id = ?', String(q.departmentId));
  if (q.sectionId && UUID_RE.test(String(q.sectionId))) add('po.section_id = ?', String(q.sectionId));
  const dateCol = { dispatch: 't.dispatch_date', lr: 't.lr_date', delivered: 'DATE(t.transporter_delivered_at)' }[q.dateField] || 'DATE(t.created_at)';
  if (q.from && DATE_RE.test(String(q.from))) add(`${dateCol} >= ?`, String(q.from));
  if (q.to && DATE_RE.test(String(q.to))) add(`${dateCol} <= ?`, String(q.to));
  if (q.deliveryFrom && DATE_RE.test(String(q.deliveryFrom))) add('t.expected_delivery_date >= ?', String(q.deliveryFrom));
  if (q.deliveryTo && DATE_RE.test(String(q.deliveryTo))) add('t.expected_delivery_date <= ?', String(q.deliveryTo));
  return { where: where.join(' AND '), params, delayGraceDays };
}

const LIST_COLUMNS = `
  t.id, t.tracking_code, t.record_state, t.lr_number, t.tracking_number, t.lr_date, t.transporter_code, t.transporter_name,
  t.vehicle_number, t.po_id, t.po_number, t.supplier_id, t.supplier_name, t.invoice_number, t.destination_store,
  t.current_status, t.current_location, t.dispatch_date, t.expected_delivery_date, t.total_quantity, t.package_count,
  t.po_value, t.shipping_charges, t.store_received_status, t.store_received_at, t.transporter_delivered_at,
  t.last_sync_at, t.sync_status, t.integration_mode, t.created_at, t.updated_at, t.status_changed_at,
  dep.name AS department_name, sec.name AS section_name`;
const LIST_FROM = `FROM lr_tracking t
  LEFT JOIN purchase_orders po ON po.id = t.po_id
  LEFT JOIN departments dep ON dep.id = po.department_id
  LEFT JOIN sections sec ON sec.id = po.section_id`;

r.get('/tracking', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  const { where, params, delayGraceDays } = await buildListWhere(req, scope.codes);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(5, parseInt(req.query.pageSize, 10) || 25));
  const order = SORTS[req.query.sort] || SORTS.updated;
  const { rows: [{ total }] } = await query(`SELECT COUNT(*) AS total ${LIST_FROM} WHERE ${where}`, params);
  const { rows } = await query(
    `SELECT ${LIST_COLUMNS}, ${OVERDUE_SQL('t', delayGraceDays)} AS is_overdue,
            (SELECT COUNT(*) FROM logistics_documents d WHERE d.lr_tracking_id = t.id AND d.removed_at IS NULL) AS documents
       ${LIST_FROM} WHERE ${where} ORDER BY ${order}, t.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, (page - 1) * pageSize]);
  res.json({
    data: rows.map((x) => ({ ...x, is_overdue: Boolean(Number(x.is_overdue)), status_label: statusLabel(x.current_status) })),
    total: Number(total), page, pageSize, totalPages: Math.max(1, Math.ceil(Number(total) / pageSize)), location: scope.label,
  });
}));

// Filter options = values actually used by this location's shipments.
r.get('/filters', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  const W = `t.record_state = 'active' AND t.destination_store IN ($1)`;
  const [sup, tr, dep, sec] = await Promise.all([
    query(`SELECT DISTINCT t.supplier_name AS name FROM lr_tracking t WHERE ${W} AND t.supplier_name IS NOT NULL ORDER BY name LIMIT 300`, [scope.codes]),
    query(`SELECT DISTINCT t.transporter_code AS code, t.transporter_name AS name FROM lr_tracking t WHERE ${W} AND t.transporter_name IS NOT NULL ORDER BY name`, [scope.codes]),
    query(`SELECT DISTINCT dep.id, dep.name FROM lr_tracking t JOIN purchase_orders po ON po.id = t.po_id JOIN departments dep ON dep.id = po.department_id WHERE ${W} ORDER BY dep.name`, [scope.codes]),
    query(`SELECT DISTINCT sec.id, sec.name FROM lr_tracking t JOIN purchase_orders po ON po.id = t.po_id JOIN sections sec ON sec.id = po.section_id WHERE ${W} ORDER BY sec.name`, [scope.codes]),
  ]);
  res.json({ suppliers: sup.rows.map((x) => x.name), transporters: tr.rows, departments: dep.rows, sections: sec.rows });
}));

// Unfinished drafts of the caller (draft recovery after refresh / navigation).
r.get('/tracking/drafts', authenticate, MANAGE, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  const { rows } = await query(
    `SELECT id, tracking_code, lr_number, po_number, supplier_name, transporter_name, destination_store, updated_at
       FROM lr_tracking WHERE record_state = 'draft' AND created_by = $1 AND destination_store IN ($2)
      ORDER BY updated_at DESC LIMIT 20`, [req.user.id, scope.codes]);
  res.json({ data: rows });
}));

// ─── Create (draft, idempotent) ─────────────────────────────────────────────
r.post('/tracking', authenticate, MANAGE, ah(async (req, res) => {
  const { clientKey, location, fields = {}, poId = null, transporterCode = null } = req.body || {};
  if (!clientKey || !UUID_RE.test(String(clientKey))) throw badRequest('clientKey (UUID) is required');
  const scope = await resolveLocationScope(req, location);
  if (scope.codes.length !== 1 || scope.label === 'ALL') throw badRequest('Choose one location (BEL, DAV or SHI) for a new tracking record');
  const store = scope.codes[0];

  // Duplicate submission: the same clientKey returns the record already created.
  const { rows: [existing] } = await query('SELECT id FROM lr_tracking WHERE client_key = $1', [clientKey]);
  if (existing) {
    const t = await loadAccessible(req, existing.id);
    return res.status(200).json({ data: t, created: false });
  }

  const loc = await locationByCode(store);
  const id = newId();
  try {
    await withTransaction(async (tx) => {
      const code = await nextNumber(tx, `LRT-${store}`, loc?.division_id || null, new Date().getFullYear());
      await tx.query(
        `INSERT INTO lr_tracking (id, tracking_code, client_key, record_state, destination_store, destination_location,
                                  origin, current_status, transporter_code, created_by, updated_by, status_changed_at)
         VALUES ($1,$2,$3,'draft',$4,$5,'Origin','lr_created','other',$6,$6,UTC_TIMESTAMP(6))`,
        [id, code, clientKey, store, loc?.city || store, req.user.id]);
      await lrAudit(tx, { trackingId: id, action: 'create_draft', userId: req.user.id, details: { location: store, trackingCode: code }, ip: ip(req) });
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY' && /client_key/.test(e.message)) {
      const { rows: [again] } = await query('SELECT id FROM lr_tracking WHERE client_key = $1', [clientKey]);
      if (again) return res.json({ data: await loadAccessible(req, again.id), created: false });
    }
    throw e;
  }
  const saved = await saveChanges(req, id, { fields, poId, transporterCode, version: null });
  res.status(201).json({ data: saved, created: true });
}));

r.get('/tracking/:id', authenticate, VIEW, ah(async (req, res) => {
  const t = await loadAccessible(req, req.params.id);
  const [{ rows: events }, { rows: documents }, { rows: receipts }, { rows: shipmentReceipts }, { rows: syncLogs }] = await Promise.all([
    query(`SELECT e.id, e.event_time, e.status, e.status_code, e.previous_status, e.location, e.previous_location,
                  e.remarks, e.source, e.document_id, e.created_at, u.full_name AS updated_by
             FROM lr_tracking_events e LEFT JOIN users u ON u.id = e.created_by
            WHERE e.lr_tracking_id = $1 ORDER BY e.event_time ASC, e.created_at ASC`, [t.id]),
    query(`SELECT d.id, d.doc_type, d.file_url, d.original_filename, d.mime_type, d.file_size, d.created_at, u.full_name AS uploaded_by
             FROM logistics_documents d LEFT JOIN users u ON u.id = d.uploaded_by
            WHERE d.lr_tracking_id = $1 AND d.removed_at IS NULL ORDER BY d.created_at DESC`, [t.id]),
    query(`SELECT rc.id, rc.receipt_number, rc.delivery_date, rc.status, rc.created_at, u.full_name AS received_by_name,
                  (SELECT COALESCE(SUM(ri.received_qty),0) FROM receipt_items ri WHERE ri.receipt_id = rc.id) AS received_qty,
                  (SELECT COALESCE(SUM(ri.damaged_qty),0) FROM receipt_items ri WHERE ri.receipt_id = rc.id) AS damaged_qty,
                  (SELECT COALESCE(SUM(ri.rejected_qty),0) FROM receipt_items ri WHERE ri.receipt_id = rc.id) AS rejected_qty,
                  (SELECT COALESCE(SUM(ri.accepted_qty),0) FROM receipt_items ri WHERE ri.receipt_id = rc.id) AS accepted_qty
             FROM receipts rc LEFT JOIN users u ON u.id = rc.received_by
            WHERE rc.lr_tracking_id = $1 ORDER BY rc.created_at DESC`, [t.id]),
    query(`SELECT id, receipt_id, receiving_employee_name, received_at, packages_expected, packages_received,
                  packages_damaged, packages_missing, condition_status, remarks, pod_number
             FROM shipment_receipts WHERE lr_tracking_id = $1 ORDER BY received_at DESC`, [t.id]),
    query(`SELECT id, sync_type, status, error_message, duration_ms, created_at
             FROM shipment_sync_logs WHERE lr_tracking_id = $1 ORDER BY created_at DESC LIMIT 10`, [t.id]),
  ]);
  // Legacy (pre-011) LR scan document
  if (t.lr_document_id) {
    const { rows: [legacy] } = await query('SELECT id, file_url, original_filename, mime_type, file_size, created_at FROM lr_documents WHERE id = $1', [t.lr_document_id]);
    if (legacy) documents.push({ ...legacy, doc_type: 'lr', legacy: true });
  }
  const items = t.po_id ? await poItems(t.po_id) : [];
  res.json({ data: t, events, documents, receipts, shipmentReceipts, syncLogs, items });
}));

// ─── Auto-save ──────────────────────────────────────────────────────────────
async function saveChanges(req, id, { fields = {}, poId, transporterCode, version }) {
  const result = await withTransaction(async (tx) => {
    const { rows: [row] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1 FOR UPDATE', [id]);
    if (!row) throw notFound('Tracking record not found');
    await assertTrackingAccess(req, row);
    if (version !== null && version !== undefined && Number(version) !== Number(row.row_version)) {
      throw new ApiError(409, 'This record was changed elsewhere. The latest version has been loaded.', { code: 'VERSION_CONFLICT' });
    }
    if (TERMINAL.includes(row.current_status)) throw badRequest(`A ${statusLabel(row.current_status)} shipment can no longer be edited`);

    const sets = [];
    const vals = [];
    const changed = {};
    const set = (col, val) => {
      if (String(row[col] ?? '') === String(val ?? '')) return;
      vals.push(val); sets.push(`\`${col}\` = $${vals.length + 1}`); changed[col] = { from: row[col] ?? null, to: val };
    };
    for (const [key, value] of Object.entries(fields || {})) {
      const def = FIELDS[key];
      if (!def) continue; // unknown keys ignored (forward compatible)
      try { set(def[0], def[1](value)); } catch (e) { throw new ApiError(400, e.message, { field: key }); }
    }
    if (transporterCode !== undefined && transporterCode !== null) {
      const code = String(transporterCode).trim().toLowerCase();
      const cfg = code ? await transporterConfig(code) : null;
      if (code && !cfg) throw new ApiError(400, 'Unknown transporter. Add it under Logistics → Transporters first.', { field: 'transporterCode' });
      set('transporter_code', code || 'other');
      if (cfg && !(fields && fields.transporterName) && !(code === 'other' && row.transporter_name)) set('transporter_name', cfg.name);
      if (cfg && !(fields && 'transporterContact' in fields) && !row.transporter_contact && cfg.phone) set('transporter_contact', cfg.phone);
      if (cfg && !(fields && 'transportCompany' in fields) && !row.transport_company && cfg.company_name) set('transport_company', cfg.company_name);
    }
    if (poId !== undefined) {
      if (poId === null || poId === '') {
        if (row.po_id && row.store_received_status !== 'pending') throw badRequest('Goods were already received against this PO; it cannot be unlinked');
        set('po_id', null); set('po_number', null); set('po_value', null); set('supplier_id', null);
      } else if (String(poId) !== String(row.po_id || '')) {
        if (row.store_received_status !== 'pending') throw badRequest('Goods were already received; the PO cannot be changed');
        const po = await loadPoForLocation(req, poId, row.destination_store);
        if (!PO_STATUSES_FOR_LR.includes(po.status)) throw badRequest(`PO ${po.po_number} is ${po.status.replace(/_/g, ' ')}; only approved or issued POs can be shipped`);
        set('po_id', po.id); set('po_number', po.po_number); set('po_value', po.grand_total);
        set('supplier_id', po.supplier_id); set('supplier_name', po.supplier_name);
        if (!row.total_quantity && !(fields && fields.totalQuantity)) set('total_quantity', Number(po.total_quantity) || null);
        if (!row.expected_delivery_date && !(fields && fields.expectedDeliveryDate) && po.expected_delivery_date) set('expected_delivery_date', po.expected_delivery_date);
      }
    }
    if (sets.length) {
      try {
        await tx.query(
          `UPDATE lr_tracking SET ${sets.join(', ')}, updated_by = $${vals.length + 2}, row_version = row_version + 1 WHERE id = $1`,
          [id, ...vals, req.user.id]);
      } catch (e) {
        if (e.code === 'ER_DUP_ENTRY' && /uq_transporter_lr/.test(e.message)) {
          const lr = changed.lr_number?.to || row.lr_number;
          const { rows: [dup] } = await tx.query('SELECT tracking_code FROM lr_tracking WHERE lr_number = $1 AND transporter_code = $2 AND id <> $3', [lr, changed.transporter_code?.to || row.transporter_code, id]);
          throw new ApiError(409, `LR ${lr} for this transporter already exists${dup ? ` (${dup.tracking_code})` : ''}.`, { code: 'DUPLICATE_LR', field: 'lrNumber' });
        }
        throw e;
      }
      await lrAudit(tx, { trackingId: id, action: 'update_fields', userId: req.user.id, details: changed, ip: ip(req) });
    }

    // Activation: a draft becomes a live shipment once LR number + transporter exist.
    const { rows: [now] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1', [id]);
    let activated = false;
    if (now.record_state === 'draft' && now.lr_number && now.transporter_name) {
      await tx.query(`UPDATE lr_tracking SET record_state = 'active', row_version = row_version + 1 WHERE id = $1`, [id]);
      await tx.query(
        `INSERT INTO lr_tracking_events (id, lr_tracking_id, event_time, status, status_code, location, remarks, source, created_by)
         VALUES ($1,$2,UTC_TIMESTAMP(6),$3,'lr_created',$4,$5,'manual_update',$6)`,
        [newId(), id, statusLabel('lr_created'), now.dispatch_location || null, `LR ${now.lr_number} registered with ${now.transporter_name}`, req.user.id]);
      await lrAudit(tx, { trackingId: id, action: 'create_lr', userId: req.user.id, details: { lrNumber: now.lr_number, transporter: now.transporter_name, location: now.destination_store, poId: now.po_id }, ip: ip(req) });
      await notifyLogistics(tx, now, 'lr_created', {
        title: `New LR ${now.lr_number} — ${now.destination_store}`,
        body: [now.po_number && `PO ${now.po_number}`, now.supplier_name, now.transporter_name].filter(Boolean).join(' · '),
        excludeUserId: req.user.id,
      });
      activated = true;
    }
    if (row.po_id && row.po_id !== now.po_id) await syncPurchaseOrder(tx, row.po_id);
    if (now.po_id) await syncPurchaseOrder(tx, now.po_id);
    return { activated, changedCount: Object.keys(changed).length };
  });
  if (result.changedCount || result.activated) broadcast('purchase_orders');
  const t = await loadTracking(id);
  return { ...t, activated: result.activated };
}

r.patch('/tracking/:id', authenticate, MANAGE, ah(async (req, res) => {
  const { fields = {}, poId, transporterCode, version } = req.body || {};
  const saved = await saveChanges(req, req.params.id, { fields, poId, transporterCode, version });
  res.json({ data: saved });
}));

// ─── Status workflow ────────────────────────────────────────────────────────
r.post('/tracking/:id/status', authenticate, MANAGE, ah(async (req, res) => {
  const { status, location = null, remarks = null, eventTime = null, confirmDelivery = false } = req.body || {};
  if (!STATUS_CODES.includes(status)) throw badRequest('Choose a valid shipment status');
  if (RECEIPT_ONLY.includes(status)) throw badRequest('Use "Record Goods Received" to mark goods received — quantities are needed');
  if (eventTime && Number.isNaN(new Date(eventTime).getTime())) throw badRequest('Invalid event date/time');
  if (eventTime && new Date(eventTime).getTime() > Date.now() + 5 * 60_000) throw badRequest('Event time cannot be in the future');
  const result = await withTransaction(async (tx) => {
    const { rows: [t] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!t) throw notFound('Tracking record not found');
    await assertTrackingAccess(req, t);
    if (t.record_state !== 'active') throw badRequest('Add the LR number and transporter first — the record is still a draft');
    if (TERMINAL.includes(t.current_status)) throw badRequest(`Shipment is ${statusLabel(t.current_status)}; its status can no longer change`);
    if (status === 'completed' && !['goods_received', 'partially_received'].includes(t.current_status)) {
      throw badRequest('A shipment can be completed only after goods are received');
    }
    if (status === 'delivered') {
      if (!hasPerm(req.user, 'lr.confirm_delivery')) throw forbidden('Only users allowed to confirm deliveries can mark a shipment delivered manually');
      if (!confirmDelivery) throw badRequest('Confirm that the delivery is verified (delivery receipt / POD seen) before marking Delivered');
    }
    const r2 = await applyStatusChange(tx, t, {
      status, location: location ? String(location).slice(0, 255) : null,
      remarks: remarks ? String(remarks).slice(0, 2000) : (status === 'delivered' ? 'Delivery confirmed manually' : null),
      eventTime, source: 'manual_update', userId: req.user.id,
    });
    await lrAudit(tx, { trackingId: t.id, action: status === 'delivered' ? 'confirm_delivery' : 'status_change', userId: req.user.id, details: { from: t.current_status, to: status, location, remarks }, ip: ip(req) });
    return r2;
  });
  broadcast('purchase_orders');
  res.json({ data: await loadTracking(req.params.id), changed: result.changed });
}));

// ─── External tracking ──────────────────────────────────────────────────────
r.post('/tracking/:id/sync', authenticate, MANAGE, ah(async (req, res) => {
  const t = await loadAccessible(req, req.params.id);
  if (t.record_state !== 'active') throw badRequest('Save the LR number and transporter first');
  const outcome = await syncShipment(t.id, { syncType: 'on_demand', userId: req.user.id });
  res.json({ ...outcome, data: await loadTracking(t.id) });
}));

// ─── Documents ──────────────────────────────────────────────────────────────
r.post('/tracking/:id/documents', authenticate, MANAGE, upload.array('files', 10), ah(async (req, res) => {
  const files = req.files || [];
  try {
    if (!files.length) throw badRequest('Choose at least one file');
    const docType = DOC_TYPES.includes(req.body?.docType) ? req.body.docType : 'other';
    const t = await loadAccessible(req, req.params.id);
    const ids = [];
    await withTransaction(async (tx) => {
      for (const f of files) {
        const docId = newId();
        await tx.query(
          `INSERT INTO logistics_documents (id, lr_tracking_id, doc_type, file_url, original_filename, mime_type, file_size, sha256_hash, uploaded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [docId, t.id, docType, fileUrl(f), f.originalname.slice(0, 255), f.mimetype || 'application/octet-stream', f.size, sha256(f.path), req.user.id]);
        ids.push(docId);
      }
      await lrAudit(tx, { trackingId: t.id, action: 'upload_document', userId: req.user.id, details: { docType, files: files.map((f) => f.originalname) }, ip: ip(req) });
      await tx.query('UPDATE lr_tracking SET updated_by = $2 WHERE id = $1', [t.id, req.user.id]);
    });
    res.status(201).json({ ok: true, ids });
  } catch (e) {
    cleanupFiles(files);
    throw e;
  }
}));

// Documents are never physically deleted (audit); they are hidden.
r.delete('/tracking/:id/documents/:docId', authenticate, MANAGE, ah(async (req, res) => {
  const t = await loadAccessible(req, req.params.id);
  const { rowCount } = await query(
    `UPDATE logistics_documents SET removed_at = UTC_TIMESTAMP(6), removed_by = $3
      WHERE id = $1 AND lr_tracking_id = $2 AND removed_at IS NULL`, [req.params.docId, t.id, req.user.id]);
  if (!rowCount) throw notFound('Document not found');
  await lrAudit({ query }, { trackingId: t.id, action: 'remove_document', userId: req.user.id, details: { documentId: req.params.docId }, ip: ip(req) });
  res.json({ ok: true });
}));

// ─── Goods received ─────────────────────────────────────────────────────────
r.get('/tracking/:id/receiving', authenticate, VIEW, ah(async (req, res) => {
  const t = await loadAccessible(req, req.params.id);
  const items = t.po_id ? await poItems(t.po_id) : [];
  const { rows: [{ received }] } = await query(
    `SELECT COALESCE(SUM(ri.received_qty),0) AS received FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
      WHERE rc.lr_tracking_id = $1 AND rc.status = 'posted'`, [t.id]);
  res.json({ data: t, items, receivedForShipment: Number(received) });
}));

r.post('/tracking/:id/receive', authenticate, RECEIVE, upload.fields([{ name: 'photos', maxCount: 8 }, { name: 'documents', maxCount: 4 }]), ah(async (req, res) => {
  const photos = req.files?.photos || [];
  const docs = req.files?.documents || [];
  const all = [...photos, ...docs];
  try {
    let payload;
    try { payload = typeof req.body?.data === 'string' ? JSON.parse(req.body.data) : (req.body || {}); }
    catch { throw badRequest('Invalid receiving data'); }
    const {
      lines = [], packagesReceived = null, packagesDamaged = 0, packagesMissing = 0,
      conditionStatus = 'good', remarks = '', podNumber = '', receivedAt = null,
    } = payload;
    if (!['good', 'damaged', 'partial', 'excess'].includes(conditionStatus)) throw badRequest('Invalid condition');
    if (receivedAt && (Number.isNaN(new Date(receivedAt).getTime()) || new Date(receivedAt).getTime() > Date.now() + 5 * 60_000)) {
      throw badRequest('Received date/time is invalid or in the future');
    }
    const t0 = await loadAccessible(req, req.params.id);
    if (t0.record_state !== 'active') throw badRequest('Complete the LR details before receiving goods');
    if (TERMINAL.includes(t0.current_status)) throw badRequest(`Shipment is ${statusLabel(t0.current_status)}`);
    const cleanLines = (Array.isArray(lines) ? lines : []).map((l) => ({
      poItemId: String(l.poItemId || ''),
      receivedQty: Number(l.receivedQty) || 0, damagedQty: Number(l.damagedQty) || 0, rejectedQty: Number(l.rejectedQty) || 0,
      remarks: l.remarks ? String(l.remarks).slice(0, 500) : null,
    })).filter((l) => l.receivedQty > 0 || l.damagedQty > 0 || l.rejectedQty > 0);
    for (const l of cleanLines) {
      if ([l.receivedQty, l.damagedQty, l.rejectedQty].some((x) => !Number.isInteger(x) || x < 0)) throw badRequest('Quantities must be whole numbers');
    }
    if (t0.po_id && !cleanLines.length) throw badRequest('Enter the received quantity for at least one product');
    if (!t0.po_id && packagesReceived === null) throw badRequest('Enter the number of packages received');

    const receivedQty = cleanLines.reduce((a, l) => a + l.receivedQty, 0);
    const damagedQty = cleanLines.reduce((a, l) => a + l.damagedQty, 0);
    const rejectedQty = cleanLines.reduce((a, l) => a + l.rejectedQty, 0);
    const when = receivedAt ? new Date(receivedAt) : new Date();
    const attachments = all.map((f) => ({ url: fileUrl(f), name: f.originalname, type: photos.includes(f) ? 'receiving_photo' : 'delivery_receipt' }));

    const out = await withTransaction(async (tx) => {
      const { rows: [t] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1 FOR UPDATE', [t0.id]);
      let receipt = null;
      if (t.po_id) {
        receipt = await createReceipt(tx, req, {
          poId: t.po_id, deliveryDate: when.toISOString().slice(0, 10), invoiceNumber: t.invoice_number,
          remarks: [`LR ${t.lr_number}`, remarks].filter(Boolean).join(' — '), lines: cleanLines, post: true,
          lrTrackingId: t.id, attachments,
        });
      }
      const pkgsExpected = Number(t.package_count) || 0;
      const pkgsReceived = packagesReceived === null ? pkgsExpected : Math.max(0, parseInt(packagesReceived, 10) || 0);
      await tx.query(
        `INSERT INTO shipment_receipts (id, lr_tracking_id, po_id, receipt_id, received_by, receiving_employee_name, received_at,
                                        packages_expected, packages_received, packages_damaged, packages_missing, condition_status, remarks, pod_number)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [newId(), t.id, t.po_id, receipt?.id || null, req.user.id, req.user.fullName || req.user.username, when,
         pkgsExpected, pkgsReceived, Math.max(0, parseInt(packagesDamaged, 10) || 0), Math.max(0, parseInt(packagesMissing, 10) || 0),
         conditionStatus, remarks ? String(remarks).slice(0, 2000) : null, podNumber ? String(podNumber).slice(0, 100) : null]);
      for (const f of all) {
        await tx.query(
          `INSERT INTO logistics_documents (id, lr_tracking_id, doc_type, file_url, original_filename, mime_type, file_size, sha256_hash, uploaded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [newId(), t.id, photos.includes(f) ? 'receiving_photo' : 'delivery_receipt', fileUrl(f), f.originalname.slice(0, 255), f.mimetype, f.size, sha256(f.path), req.user.id]);
      }

      // Shipment-level outcome: cumulative quantity received for this LR vs. quantity shipped.
      const { rows: [{ cum }] } = await tx.query(
        `SELECT COALESCE(SUM(ri.received_qty),0) AS cum FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
          WHERE rc.lr_tracking_id = $1 AND rc.status = 'posted'`, [t.id]);
      const shortQty = t.po_id && t.total_quantity && Number(cum) < Number(t.total_quantity);
      const shortPkgs = !t.po_id && pkgsExpected && pkgsReceived < pkgsExpected;
      const discrepancy = damagedQty > 0 || rejectedQty > 0 || Number(packagesDamaged) > 0 || Number(packagesMissing) > 0 || conditionStatus !== 'good';
      const newStatus = shortQty || shortPkgs ? 'partially_received' : 'goods_received';
      const storeStatus = discrepancy ? 'discrepancy' : (newStatus === 'partially_received' ? 'partially_received' : 'received_verified');

      await applyStatusChange(tx, t, {
        status: newStatus, location: t.destination_location || t.destination_store, eventTime: when.toISOString(),
        remarks: t.po_id
          ? `Received ${receivedQty} pcs (damaged ${damagedQty}, rejected ${rejectedQty}) — receipt ${receipt?.receipt_number}`
          : `Received ${pkgsReceived}/${pkgsExpected || '?'} packages — condition ${conditionStatus}`,
        source: 'store_receiving', userId: req.user.id,
      });
      await tx.query(
        `UPDATE lr_tracking SET store_received_status = $2, store_received_at = $3,
                transporter_delivered_at = COALESCE(transporter_delivered_at, $3) WHERE id = $1`,
        [t.id, storeStatus, when]);
      await syncPurchaseOrder(tx, t.po_id);
      await lrAudit(tx, {
        trackingId: t.id, action: 'goods_received', userId: req.user.id, ip: ip(req),
        details: { receipt: receipt?.receipt_number || null, receivedQty, damagedQty, rejectedQty, packagesReceived: pkgsReceived, conditionStatus, status: newStatus },
      });
      return { receipt, status: newStatus };
    });
    broadcast('purchase_orders', 'receipts', 'inventory');
    res.status(201).json({ ok: true, receipt: out.receipt, status: out.status, data: await loadTracking(t0.id) });
  } catch (e) {
    cleanupFiles(all);
    throw e;
  }
}));

// ─── PO lookup ──────────────────────────────────────────────────────────────
r.get('/po-search', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  if (scope.codes.length !== 1) throw badRequest('Select a single location to search its purchase orders');
  const loc = await locationByCode(scope.codes[0]);
  const params = [loc?.division_id || '00000000-0000-0000-0000-000000000000', PO_STATUSES_FOR_LR];
  let extra = '';
  const secs = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []).map(String);
  if (secs.length) { params.push(secs); extra += ` AND po.section_id IN ($${params.length})`; }
  const q = String(req.query.q || '').trim();
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    extra += ` AND (po.po_number LIKE $${params.length} OR s.company_name LIKE $${params.length} OR s.code LIKE $${params.length})`;
  }
  const { rows } = await query(
    `SELECT po.id, po.po_number, po.po_date, po.status, po.grand_total, po.expected_delivery_date,
            s.company_name AS supplier_name, s.code AS supplier_code, sec.name AS section_name,
            (SELECT COUNT(*) FROM lr_tracking t WHERE t.po_id = po.id AND t.record_state = 'active') AS lr_count
       FROM purchase_orders po
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN sections sec ON sec.id = po.section_id
      WHERE po.division_id = $1 AND po.status IN ($2) ${extra}
      ORDER BY po.created_at DESC LIMIT 25`, params);
  res.json({ data: rows });
}));

r.get('/po/:id', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  if (scope.codes.length !== 1) throw badRequest('Select a single location first');
  const po = await loadPoForLocation(req, req.params.id, scope.codes[0]);
  const items = await poItems(po.id);
  const { rows: shipments } = await query(
    `SELECT id, tracking_code, lr_number, transporter_name, current_status, total_quantity, dispatch_date, record_state
       FROM lr_tracking WHERE po_id = $1 ORDER BY created_at DESC`, [po.id]);
  res.json({ data: po, items, shipments: shipments.map((s) => ({ ...s, status_label: statusLabel(s.current_status) })) });
}));

// ─── History ────────────────────────────────────────────────────────────────
r.get('/history', authenticate, VIEW, ah(async (req, res) => {
  const scope = await resolveLocationScope(req);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(10, parseInt(req.query.pageSize, 10) || 50));
  const params = [scope.codes];
  let where = 't.destination_store IN ($1)';
  if (req.query.from && DATE_RE.test(req.query.from)) { params.push(req.query.from); where += ` AND DATE(x.at) >= $${params.length}`; }
  if (req.query.to && DATE_RE.test(req.query.to)) { params.push(req.query.to); where += ` AND DATE(x.at) <= $${params.length}`; }
  if (req.query.q) {
    params.push(`%${String(req.query.q).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where += ` AND (t.lr_number LIKE $${params.length} OR t.tracking_code LIKE $${params.length} OR t.po_number LIKE $${params.length})`;
  }
  const kind = req.query.kind === 'audit' ? 'audit' : 'events';
  const inner = kind === 'audit'
    ? `SELECT a.id, a.lr_tracking_id, a.created_at AS at, a.action_type AS title, CAST(a.details AS CHAR) AS detail,
              NULL AS location, 'audit' AS source, a.performed_by AS user_id, NULL AS previous_status, NULL AS status_code
         FROM lr_audit_logs a WHERE a.lr_tracking_id IS NOT NULL`
    : `SELECT e.id, e.lr_tracking_id, e.event_time AS at, e.status AS title, e.remarks AS detail, e.location, e.source,
              e.created_by AS user_id, e.previous_status, e.status_code
         FROM lr_tracking_events e`;
  const base = `FROM (${inner}) x JOIN lr_tracking t ON t.id = x.lr_tracking_id LEFT JOIN users u ON u.id = x.user_id WHERE ${where}`;
  const { rows: [{ total }] } = await query(`SELECT COUNT(*) AS total ${base}`, params);
  const { rows } = await query(
    `SELECT x.*, t.tracking_code, t.lr_number, t.po_number, t.destination_store, t.transporter_name, u.full_name AS user_name
       ${base} ORDER BY x.at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, (page - 1) * pageSize]);
  res.json({
    data: rows.map((x) => ({ ...x, previous_label: x.previous_status ? statusLabel(x.previous_status) : null })),
    total: Number(total), page, pageSize, totalPages: Math.max(1, Math.ceil(Number(total) / pageSize)), kind,
  });
}));

// ─── Transporters ───────────────────────────────────────────────────────────
const TRANSPORTER_OUT = `SELECT ti.code, ti.name, ti.company_name, ti.contact_person, ti.phone, ti.email, ti.tracking_url_template,
       ti.integration_type, ti.api_endpoint, ti.auth_type, (ti.api_key IS NOT NULL AND ti.api_key <> '') AS has_api_key,
       ti.response_mapping, (ti.webhook_secret IS NOT NULL AND ti.webhook_secret <> '') AS has_webhook_secret,
       ti.poll_interval_minutes, ti.is_active, ti.last_sync_at, ti.last_error, ti.updated_at,
       (SELECT COUNT(*) FROM lr_tracking t WHERE t.transporter_code = ti.code AND t.record_state = 'active') AS shipments
  FROM transporter_integrations ti`;

const outTransporter = (x) => ({ ...x, has_api_key: Boolean(Number(x.has_api_key)), has_webhook_secret: Boolean(Number(x.has_webhook_secret)) });

r.get('/transporters', authenticate, VIEW, ah(async (req, res) => {
  const { rows } = await query(`${TRANSPORTER_OUT} ORDER BY ti.is_active DESC, ti.name ASC`);
  res.json({ data: rows.map(outTransporter) });
}));

function transporterInput(body, { creating }) {
  const b = body || {};
  const out = {};
  if (creating) {
    const code = String(b.code || b.name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
    if (!code) throw badRequest('Transporter code or name is required');
    out.code = code;
  }
  if (creating || b.name !== undefined) {
    out.name = str(100)(b.name);
    if (!out.name) throw badRequest('Transporter name is required');
  }
  for (const [k, max] of [['company_name', 150], ['contact_person', 100], ['phone', 50], ['email', 150]]) {
    if (b[k] !== undefined) out[k] = str(max)(b[k]);
  }
  if (b.tracking_url_template !== undefined) {
    const u = str(255)(b.tracking_url_template);
    if (u && !/^https:\/\//i.test(u)) throw badRequest('Tracking portal URL must start with https://');
    out.tracking_url_template = u || '';
  }
  if (b.integration_type !== undefined) out.integration_type = oneOf(['manual', 'rest_api', 'webhook'])(b.integration_type) || 'manual';
  if (b.api_endpoint !== undefined) {
    const u = str(255)(b.api_endpoint);
    if (u && !/^https?:\/\//i.test(u)) throw badRequest('API endpoint must be an http(s) URL');
    out.api_endpoint = u;
  }
  if (b.auth_type !== undefined) out.auth_type = oneOf(['none', 'api_key', 'oauth', 'basic'])(b.auth_type) || 'none';
  if (b.api_key !== undefined && b.api_key !== '' && b.api_key !== null) out.api_key = String(b.api_key).slice(0, 2000);
  if (b.clear_api_key) out.api_key = null;
  if (b.response_mapping !== undefined) {
    if (b.response_mapping === '' || b.response_mapping === null) out.response_mapping = null;
    else {
      let m = b.response_mapping;
      if (typeof m === 'string') { try { m = JSON.parse(m); } catch { throw badRequest('Response mapping must be valid JSON'); } }
      if (typeof m !== 'object' || Array.isArray(m)) throw badRequest('Response mapping must be a JSON object');
      out.response_mapping = JSON.stringify(m);
    }
  }
  if (b.poll_interval_minutes !== undefined) {
    const n = parseInt(b.poll_interval_minutes, 10);
    if (!(n >= 5 && n <= 1440)) throw badRequest('Polling interval must be 5–1440 minutes');
    out.poll_interval_minutes = n;
  }
  if (b.is_active !== undefined) out.is_active = Boolean(b.is_active);
  if (b.regenerate_webhook_secret) out.webhook_secret = crypto.randomBytes(24).toString('hex');
  return out;
}

r.post('/transporters', authenticate, SETTINGS, ah(async (req, res) => {
  const data = transporterInput(req.body, { creating: true });
  if (data.integration_type === 'webhook' && !data.webhook_secret) data.webhook_secret = crypto.randomBytes(24).toString('hex');
  const cols = Object.keys(data);
  try {
    await query(`INSERT INTO transporter_integrations (id, ${cols.map((c) => `\`${c}\``).join(',')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(',')})`,
      [newId(), ...cols.map((c) => data[c])]);
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new ApiError(409, `A transporter with code "${data.code}" already exists`);
    throw e;
  }
  await lrAudit({ query }, { action: 'transporter_create', userId: req.user.id, details: { code: data.code, name: data.name }, ip: ip(req) });
  const { rows: [row] } = await query(`${TRANSPORTER_OUT} WHERE ti.code = $1`, [data.code]);
  res.status(201).json({ data: outTransporter(row), webhookSecret: data.webhook_secret || null });
}));

r.put('/transporters/:code', authenticate, SETTINGS, ah(async (req, res) => {
  const { rows: [cur] } = await query('SELECT * FROM transporter_integrations WHERE code = $1', [req.params.code]);
  if (!cur) throw notFound('Transporter not found');
  const data = transporterInput(req.body, { creating: false });
  if (data.integration_type === 'webhook' && !cur.webhook_secret && !data.webhook_secret) data.webhook_secret = crypto.randomBytes(24).toString('hex');
  const cols = Object.keys(data);
  if (cols.length) {
    await query(`UPDATE transporter_integrations SET ${cols.map((c, i) => `\`${c}\` = $${i + 2}`).join(', ')} WHERE code = $1`,
      [req.params.code, ...cols.map((c) => data[c])]);
  }
  const safe = Object.fromEntries(cols.map((c) => [c, ['api_key', 'webhook_secret'].includes(c) ? '(changed)' : data[c]]));
  await lrAudit({ query }, { action: 'transporter_update', userId: req.user.id, details: { code: req.params.code, ...safe }, ip: ip(req) });
  const { rows: [row] } = await query(`${TRANSPORTER_OUT} WHERE ti.code = $1`, [req.params.code]);
  res.json({ data: outTransporter(row), webhookSecret: data.webhook_secret || null });
}));

// Dry-run the configured API for an LR number (nothing is saved).
r.post('/transporters/:code/test', authenticate, SETTINGS, ah(async (req, res) => {
  const cfg = await transporterConfig(req.params.code);
  if (!cfg) throw notFound('Transporter not found');
  const lr = String(req.body?.lrNumber || '').trim();
  if (!lr) throw badRequest('Enter an LR number to test with');
  const adapter = adapterFor(cfg.code, cfg);
  if (!adapter.isApiConfigured()) return res.json({ ok: false, message: 'No REST API endpoint configured for this transporter (manual updates only).' });
  try {
    const result = await adapter.trackShipment(lr, {});
    res.json({ ok: true, result });
  } catch (e) {
    res.json({ ok: false, message: e.message });
  }
}));

// ─── Settings ───────────────────────────────────────────────────────────────
r.get('/settings', authenticate, VIEW, ah(async (req, res) => {
  res.json({ data: await getSettings(), canEdit: hasPerm(req.user, 'lr.settings') });
}));

r.put('/settings', authenticate, SETTINGS, ah(async (req, res) => {
  const b = req.body || {};
  const cur = await getSettings();
  const next = { ...cur };
  if (b.pollingEnabled !== undefined) next.pollingEnabled = Boolean(b.pollingEnabled);
  if (b.pollIntervalMinutes !== undefined) {
    const n = parseInt(b.pollIntervalMinutes, 10);
    if (!(n >= 5 && n <= 1440)) throw badRequest('Polling interval must be 5–1440 minutes');
    next.pollIntervalMinutes = n;
  }
  if (b.delayGraceDays !== undefined) {
    const n = parseInt(b.delayGraceDays, 10);
    if (!(n >= 0 && n <= 30)) throw badRequest('Delay grace must be 0–30 days');
    next.delayGraceDays = n;
  }
  if (b.outboundWebhookUrl !== undefined) {
    const u = String(b.outboundWebhookUrl || '').trim();
    if (u && !/^https:\/\//i.test(u)) throw badRequest('Notification webhook must be an https:// URL');
    next.outboundWebhookUrl = u;
  }
  if (b.notifyEvents && typeof b.notifyEvents === 'object') {
    next.notifyEvents = { ...cur.notifyEvents };
    for (const k of Object.keys(DEFAULT_SETTINGS.notifyEvents)) {
      if (b.notifyEvents[k] !== undefined) next.notifyEvents[k] = Boolean(b.notifyEvents[k]);
    }
  }
  await query(
    `INSERT INTO settings (\`key\`, value, description, updated_by, updated_at) VALUES ('logistics', $1, 'LR Tracking & logistics settings', $2, UTC_TIMESTAMP(6))
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
    [JSON.stringify(next), req.user.id]);
  await lrAudit({ query }, { action: 'settings_update', userId: req.user.id, details: next, ip: ip(req) });
  res.json({ data: next });
}));

// ─── Reports ────────────────────────────────────────────────────────────────
const REPORTS = {
  daily: 'Daily Logistics Report', weekly: 'Weekly Logistics Report', monthly: 'Monthly Logistics Report',
  location: 'Location-wise Logistics Report', supplier: 'Supplier-wise Tracking Report', transporter: 'Transporter-wise Report',
  delayed: 'Delayed Shipments Report', delivered: 'Delivered Shipments Report', pending_receipt: 'Pending Goods Receipt Report',
  po_wise: 'PO-wise Delivery Report',
};
const LIST_REPORT_COLUMNS = [
  { key: 'tracking_code', label: 'Tracking ID', width: 70 }, { key: 'destination_store', label: 'Loc', width: 26 },
  { key: 'lr_number', label: 'LR No.', width: 62 }, { key: 'po_number', label: 'PO No.', width: 72 },
  { key: 'supplier_name', label: 'Supplier', width: 80 }, { key: 'transporter_name', label: 'Transporter', width: 64 },
  { key: 'dispatch_date', label: 'Dispatched', width: 52 }, { key: 'expected_delivery_date', label: 'Expected', width: 52 },
  { key: 'status_label', label: 'Status', width: 62 }, { key: 'total_quantity', label: 'Qty', width: 30, num: true },
];

async function buildReport(type, scope, from, to, delayGraceDays) {
  const g = (name) => groupSql(name, 't', delayGraceDays);
  const params = [scope.codes, from, to];
  const W = `t.record_state = 'active' AND t.destination_store IN ($1) AND DATE(t.created_at) BETWEEN $2 AND $3`;
  const agg = `COUNT(*) AS shipments, SUM(t.dispatch_date IS NOT NULL) AS dispatched,
               SUM(${g('delivered_all')}) AS delivered, SUM(${g('fully_received')} OR ${g('partially_received')}) AS received,
               SUM(${g('delayed')}) AS delayed_count, COALESCE(SUM(t.total_quantity),0) AS quantity,
               COALESCE(SUM(t.shipping_charges),0) AS shipping_charges`;
  const aggCols = [
    { key: 'shipments', label: 'Shipments', num: true, width: 50 }, { key: 'dispatched', label: 'Dispatched', num: true, width: 50 },
    { key: 'delivered', label: 'Delivered', num: true, width: 50 }, { key: 'received', label: 'Received', num: true, width: 50 },
    { key: 'delayed_count', label: 'Delayed', num: true, width: 45 }, { key: 'quantity', label: 'Quantity', num: true, width: 50 },
    { key: 'shipping_charges', label: 'Freight', money: true, width: 70 },
  ];
  const period = { daily: `DATE_FORMAT(t.created_at, '%Y-%m-%d')`, weekly: `DATE_FORMAT(t.created_at, '%x-W%v')`, monthly: `DATE_FORMAT(t.created_at, '%Y-%m')` }[type];
  if (period) {
    const { rows } = await query(`SELECT ${period} AS period, ${agg} FROM lr_tracking t WHERE ${W} GROUP BY ${period} ORDER BY period`, params);
    return { columns: [{ key: 'period', label: type === 'daily' ? 'Date' : type === 'weekly' ? 'Week' : 'Month', width: 70 }, ...aggCols], rows };
  }
  if (type === 'location' || type === 'supplier') {
    const col = type === 'location' ? 't.destination_store' : `COALESCE(t.supplier_name, '(No supplier)')`;
    const { rows } = await query(
      `SELECT ${col} AS name, ${agg}, COALESCE(SUM(t.po_value),0) AS po_value FROM lr_tracking t WHERE ${W} GROUP BY ${col} ORDER BY shipments DESC`, params);
    return { columns: [{ key: 'name', label: type === 'location' ? 'Location' : 'Supplier', width: 110 }, ...aggCols, { key: 'po_value', label: 'PO Value', money: true, width: 80 }], rows };
  }
  if (type === 'transporter') {
    const { rows } = await query(
      `SELECT COALESCE(t.transporter_name, '(Not set)') AS name, ${agg},
              ROUND(AVG(CASE WHEN t.transporter_delivered_at IS NOT NULL AND t.dispatch_date IS NOT NULL
                             THEN DATEDIFF(t.transporter_delivered_at, t.dispatch_date) END), 1) AS avg_transit_days
         FROM lr_tracking t WHERE ${W} GROUP BY COALESCE(t.transporter_name, '(Not set)') ORDER BY shipments DESC`, params);
    return { columns: [{ key: 'name', label: 'Transporter', width: 100 }, ...aggCols, { key: 'avg_transit_days', label: 'Avg days', num: true, width: 45 }], rows };
  }
  if (type === 'po_wise') {
    const { rows } = await query(
      `SELECT t.po_number, MAX(t.supplier_name) AS supplier_name, COUNT(*) AS shipments,
              (SELECT COALESCE(SUM(i.total_quantity),0) FROM purchase_order_items i WHERE i.po_id = t.po_id) AS ordered_qty,
              COALESCE(SUM(t.total_quantity),0) AS shipped_qty,
              (SELECT COALESCE(SUM(ri.accepted_qty),0) FROM receipt_items ri JOIN receipts rc ON rc.id = ri.receipt_id
                WHERE rc.po_id = t.po_id AND rc.status = 'posted') AS accepted_qty,
              MAX(po.status) AS po_status, MAX(po.shipment_status) AS logistics_status, MAX(COALESCE(t.po_value, po.grand_total)) AS po_value
         FROM lr_tracking t JOIN purchase_orders po ON po.id = t.po_id
        WHERE ${W} GROUP BY t.po_id, t.po_number ORDER BY t.po_number`, params);
    return {
      columns: [
        { key: 'po_number', label: 'PO No.', width: 85 }, { key: 'supplier_name', label: 'Supplier', width: 95 },
        { key: 'shipments', label: 'LRs', num: true, width: 30 }, { key: 'ordered_qty', label: 'Ordered', num: true, width: 45 },
        { key: 'shipped_qty', label: 'Shipped', num: true, width: 45 }, { key: 'accepted_qty', label: 'Accepted', num: true, width: 45 },
        { key: 'pending_qty', label: 'Pending', num: true, width: 45 }, { key: 'logistics_status', label: 'Logistics', width: 60 },
        { key: 'po_value', label: 'PO Value', money: true, width: 70 },
      ],
      rows: rows.map((x) => ({ ...x, pending_qty: Math.max(0, Number(x.ordered_qty) - Number(x.accepted_qty)), logistics_status: String(x.logistics_status || '').replace(/_/g, ' ') })),
    };
  }
  const listWhere = { delayed: g('delayed'), delivered: g('delivered_all'), pending_receipt: `t.current_status = 'delivered'` }[type];
  const { rows } = await query(
    `SELECT t.tracking_code, t.destination_store, t.lr_number, t.po_number, t.supplier_name, t.transporter_name,
            t.dispatch_date, t.expected_delivery_date, t.current_status, t.total_quantity, t.current_location,
            DATE(t.transporter_delivered_at) AS delivered_on
       FROM lr_tracking t WHERE ${W} AND ${listWhere} ORDER BY t.expected_delivery_date, t.tracking_code`, params);
  const columns = [...LIST_REPORT_COLUMNS];
  if (type === 'delivered') columns.splice(8, 0, { key: 'delivered_on', label: 'Delivered', width: 52 });
  return { columns, rows: rows.map((x) => ({ ...x, status_label: statusLabel(x.current_status) })) };
}

function defaultRange(type) {
  const to = new Date();
  const from = new Date(to);
  if (type === 'weekly') from.setDate(from.getDate() - 7 * 12);
  else if (type === 'monthly') from.setMonth(from.getMonth() - 12);
  else from.setDate(from.getDate() - 30);
  return [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)];
}

r.get('/reports/:type', authenticate, VIEW, ah(async (req, res, next) => {
  const type = req.params.type;
  if (!REPORTS[type]) throw notFound('Unknown report');
  const format = String(req.query.format || 'json').toLowerCase();
  if (format !== 'json') {
    await new Promise((resolve, reject) => EXPORT(req, res, (err) => (err ? reject(err) : resolve())));
  }
  const scope = await resolveLocationScope(req);
  const [dFrom, dTo] = defaultRange(type);
  const from = DATE_RE.test(String(req.query.from || '')) ? req.query.from : dFrom;
  const to = DATE_RE.test(String(req.query.to || '')) ? req.query.to : dTo;
  const { delayGraceDays } = await getSettings();
  const { columns, rows } = await buildReport(type, scope, from, to, delayGraceDays);
  const title = `BSC Textiles — ${REPORTS[type]}`;
  const filters = [
    { label: 'Location', value: scope.label === 'ALL' ? `All (${scope.codes.join(', ')})` : scope.label },
    { label: 'Period', value: `${from} to ${to}` },
  ];
  const summary = [`Rows: ${rows.length}`];
  const totalOf = (k) => rows.reduce((a, x) => a + Number(x[k] || 0), 0);
  if (columns.some((c) => c.key === 'shipments')) summary.push(`Total shipments: ${totalOf('shipments')}`);
  if (format === 'json') return res.json({ title, type, from, to, location: scope.label, columns, rows, summary });

  await lrAudit({ query }, { action: 'report_export', userId: req.user.id, details: { type, format, location: scope.label, from, to }, ip: ip(req) });
  const fname = `bsc-logistics-${type}-${scope.label}-${from}_${to}`;
  const cell = (c, x) => {
    const v = x[c.key];
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return v;
  };
  if (format === 'csv') {
    const csv = generateCSV(columns.map((c) => c.label), rows.map((x) => columns.map((c) => cell(c, x))));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.csv"`);
    return res.send(`${title}\n${filters.map((f) => `${f.label}: ${f.value}`).join(' | ')}\n\n${csv.replace(/^﻿/, '')}`.replace(/^/, '﻿'));
  }
  if (format === 'xlsx') {
    const aoa = [[title], ...filters.map((f) => [`${f.label}: ${f.value}`]), [`Generated ${new Date().toLocaleString('en-IN')} by ${req.user.fullName || req.user.username}`], [],
      columns.map((c) => c.label), ...rows.map((x) => columns.map((c) => cell(c, x)))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = columns.map((c) => ({ wch: Math.max(10, Math.round((c.width || 60) / 4)) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Report');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.xlsx"`);
    return res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }
  if (format === 'pdf') {
    const pdf = renderReportPDF({
      title, generatedBy: req.user.fullName || req.user.username, filters,
      columns: columns.map((c) => ({ ...c })), rows: rows.map((x) => Object.fromEntries(columns.map((c) => [c.key, cell(c, x)]))), summary,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.pdf"`);
    return res.send(Buffer.from(pdf));
  }
  next(badRequest('format must be json, csv, xlsx or pdf'));
}));

// ─── Transporter webhooks (no user session; shared secret) ──────────────────
r.post('/webhooks/:code', ah(async (req, res) => {
  const cfg = await transporterConfig(String(req.params.code || '').toLowerCase());
  const given = String(req.get('x-webhook-secret') || '');
  const ok = cfg && cfg.is_active && cfg.webhook_secret && given.length === cfg.webhook_secret.length
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(cfg.webhook_secret));
  if (!ok) throw new ApiError(401, 'Invalid webhook credentials');
  const out = await applyWebhook(cfg, req.body || {});
  res.json({ ok: true, ...out });
}));

export default r;
export { LOCATION_CODES, toStoreCode };
