// Role-based dashboards.
//   GET    /api/dashboard/me      profile + permitted widget layout for the caller
//   GET    /api/dashboard/data    ?widgets=a,b&from=&to=&location=  live widget data
//   PUT    /api/dashboard/layout  { order: [...], hidden: [...] }  (dashboard.customize)
//   DELETE /api/dashboard/layout  reset to the profile default    (dashboard.customize)
//
// Every widget is gated by its own permission (utils/dashboardCatalog.js) and every
// query applies the same division / collection scope as the reports API
// (utils/scope.js). Numbers come straight from the database — nothing is synthetic.
import { Router } from 'express';
import { query, ping, APP_UTC_OFFSET, SQL_BUSINESS_DATE, SQL_TODAY_START_UTC } from '../config/db.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { ah, badRequest } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import {
  WIDGETS, PROFILES, resolveProfile, buildLayout, canSeeWidget, availableWidgets, sanitizeLayoutInput, hasPerm,
} from '../utils/dashboardCatalog.js';
import { poScope, effectiveDivisionIds, lrStoreCodes } from '../utils/scope.js';

const r = Router();
r.use(authenticate, requirePermission('dashboard.view'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v) => Number(v || 0);

// Business-day date filter for a UTC DATETIME column. Appends to params.
function dateTimeRange(col, req, params) {
  const out = [];
  const { from, to } = req.query;
  if (from && DATE_RE.test(String(from))) {
    params.push(String(from));
    out.push(`${col} >= CONVERT_TZ($${params.length}, '${APP_UTC_OFFSET}', '+00:00')`);
  }
  if (to && DATE_RE.test(String(to))) {
    params.push(String(to));
    out.push(`${col} < CONVERT_TZ(DATE_ADD($${params.length}, INTERVAL 1 DAY), '${APP_UTC_OFFSET}', '+00:00')`);
  }
  return out.length ? out.join(' AND ') : 'TRUE';
}

async function roleOverrides() {
  try {
    const { rows } = await query(`SELECT code, dashboard_profile FROM roles WHERE dashboard_profile IS NOT NULL`);
    return Object.fromEntries(rows.map((x) => [x.code, x.dashboard_profile]));
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') return {}; // migration 009 pending
    throw e;
  }
}

async function savedLayout(userId) {
  try {
    const { rows } = await query(`SELECT widget_order, hidden_widgets FROM user_dashboard_layouts WHERE user_id = $1`, [userId]);
    if (!rows[0]) return null;
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v) || [];
    return { order: parse(rows[0].widget_order), hidden: parse(rows[0].hidden_widgets) };
  } catch (e) {
    if (e.code === 'ER_NO_SUCH_TABLE') return null;
    throw e;
  }
}

// ─── Widget loaders ─────────────────────────────────────────────────────────

const loaders = {
  async company_overview(req) {
    const divIds = await effectiveDivisionIds(req);
    const scoped = divIds !== null;
    const userScope = scoped
      ? 'EXISTS (SELECT 1 FROM user_divisions ud WHERE ud.user_id = u.id AND ud.division_id IN ($1))'
      : 'TRUE';
    const p = scoped ? [divIds] : [];
    const { rows: [row] } = await query(
      `SELECT
         (SELECT COUNT(*) FROM users u WHERE ${userScope}) AS total_users,
         (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND ${userScope}) AS active_users,
         (SELECT COUNT(DISTINCT s.user_id) FROM user_sessions s JOIN users u ON u.id = s.user_id
           WHERE s.logout_at IS NULL AND s.last_seen_at > UTC_TIMESTAMP(6) - INTERVAL 5 MINUTE AND ${userScope}) AS online_users,
         (SELECT COUNT(*) FROM divisions d WHERE d.status = 'active' ${scoped ? 'AND d.id IN ($1)' : ''}) AS locations,
         (SELECT COUNT(*) FROM products WHERE status = 'active') AS active_products,
         (SELECT COUNT(*) FROM products) AS total_products,
         (SELECT COUNT(*) FROM sections WHERE status = 'active') AS collections,
         (SELECT COUNT(*) FROM brands WHERE status = 'active') AS brands,
         (SELECT COUNT(*) FROM suppliers WHERE status = 'active') AS suppliers`, p);
    const { rows: locationList } = await query(
      `SELECT d.id, d.code, d.name,
              (SELECT COUNT(*) FROM user_divisions ud JOIN users u ON u.id = ud.user_id
                WHERE ud.division_id = d.id AND u.status = 'active') AS users
         FROM divisions d WHERE d.status = 'active' ${scoped ? 'AND d.id IN ($1)' : ''} ORDER BY d.code`, p);
    return {
      ...Object.fromEntries(Object.entries(row).map(([k, v]) => [k, num(v)])),
      locationList: locationList.map((l) => ({ ...l, users: num(l.users) })),
    };
  },

  async system_health() {
    const db = await ping();
    const { rows: [m] } = await query(`SELECT COUNT(*) AS applied, MAX(version) AS latest FROM schema_migrations`);
    const { rows: [a] } = await query(
      `SELECT
         (SELECT COUNT(*) FROM audit_logs WHERE occurred_at > UTC_TIMESTAMP(6) - INTERVAL 1 DAY) AS audit_24h,
         (SELECT COUNT(*) FROM users WHERE locked_until IS NOT NULL AND locked_until > UTC_TIMESTAMP(6)) AS locked_accounts,
         (SELECT COUNT(*) FROM users WHERE COALESCE(failed_attempts, 0) > 0) AS users_with_failed_logins,
         (SELECT COUNT(*) FROM user_sessions WHERE logout_at IS NULL AND last_seen_at > UTC_TIMESTAMP(6) - INTERVAL 30 MINUTE) AS active_sessions`);
    let lrSyncErrors = 0;
    try {
      lrSyncErrors = num((await query(`SELECT COUNT(*) AS n FROM lr_tracking WHERE sync_error IS NOT NULL AND sync_error <> ''`)).rows[0].n);
    } catch { /* LR module not migrated */ }
    return {
      database: { ok: true, latency_ms: db.ms, version: db.version },
      migrations: { applied: num(m.applied), latest: m.latest },
      audit_events_24h: num(a.audit_24h),
      locked_accounts: num(a.locked_accounts),
      users_with_failed_logins: num(a.users_with_failed_logins),
      active_sessions: num(a.active_sessions),
      lr_sync_errors: lrSyncErrors,
      server: { uptime_s: Math.round(process.uptime()), memory_mb: Math.round(process.memoryUsage().rss / 1048576), node: process.version },
    };
  },

  async po_summary(req) {
    const { params, W } = await poScope(req);
    const { rows: [k] } = await query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN po.status <> 'cancelled' THEN po.grand_total ELSE 0 END),0) AS value,
              SUM(po.status = 'draft') AS draft,
              SUM(po.status IN ('submitted','under_review')) AS pending_approval,
              SUM(po.status = 'approved') AS approved,
              SUM(po.status = 'issued') AS issued,
              SUM(po.status = 'partially_received') AS partially_received,
              SUM(po.status IN ('received','closed')) AS completed,
              SUM(po.status = 'cancelled') AS cancelled
         FROM purchase_orders po WHERE ${W}`, params);
    const { rows: recent } = await query(
      `SELECT po.id, po.po_number, po.po_date, po.status, po.grand_total, d.name AS division_name, sup.company_name AS supplier_name
         FROM purchase_orders po JOIN divisions d ON d.id = po.division_id JOIN suppliers sup ON sup.id = po.supplier_id
        WHERE ${W} ORDER BY po.created_at DESC LIMIT 6`, params);
    return { ...Object.fromEntries(Object.entries(k).map(([key, v]) => [key, num(v)])), recent };
  },

  async my_orders(req) {
    const { params, W } = await poScope(req);
    params.push(req.user.id);
    const me = `$${params.length}`;
    const { rows: byStatus } = await query(
      `SELECT po.status, COUNT(*) AS count, COALESCE(SUM(po.grand_total),0) AS value
         FROM purchase_orders po WHERE ${W} AND po.created_by = ${me} GROUP BY po.status`, params);
    const { rows: recent } = await query(
      `SELECT po.id, po.po_number, po.status, po.grand_total, po.updated_at, sup.company_name AS supplier_name
         FROM purchase_orders po JOIN suppliers sup ON sup.id = po.supplier_id
        WHERE ${W} AND po.created_by = ${me} ORDER BY po.updated_at DESC LIMIT 6`, params);
    const total = byStatus.reduce((a, x) => a + num(x.count), 0);
    return { total, byStatus: byStatus.map((x) => ({ status: x.status, count: num(x.count), value: num(x.value) })), recent };
  },

  async pending_approvals(req) {
    const { params, W } = await poScope(req, { dates: false });
    const { rows: [t] } = await query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN po.status <> 'cancelled' THEN po.grand_total ELSE 0 END),0) AS value
         FROM purchase_orders po WHERE ${W} AND po.status IN ('submitted','under_review')`, params);
    // "Awaiting me": the open approval level is assigned to one of my roles or to me.
    const p2 = [...params];
    let mine = 'TRUE';
    if (!req.user.isSuperAdmin) {
      p2.push(req.user.roles.length ? req.user.roles : ['__none__']);
      const rolesIdx = p2.length;
      p2.push(req.user.id);
      mine = `(ro.code IN ($${rolesIdx}) OR l.approver_user_id = $${p2.length})`;
    }
    const { rows: items } = await query(
      `SELECT DISTINCT po.id, po.po_number, po.grand_total, po.status, ai.current_level, ai.created_at AS submitted_at,
              d.name AS division_name, sup.company_name AS supplier_name, u.full_name AS requested_by
         FROM approval_instances ai
         JOIN purchase_orders po ON po.id = ai.po_id
         JOIN divisions d ON d.id = po.division_id
         JOIN suppliers sup ON sup.id = po.supplier_id
         JOIN users u ON u.id = po.created_by
         LEFT JOIN approval_levels l ON l.rule_id = ai.rule_id AND l.level_no = ai.current_level
         LEFT JOIN roles ro ON ro.id = l.approver_role_id
        WHERE ai.resolved_at IS NULL AND po.status IN ('submitted','under_review') AND ${W} AND ${mine}
        ORDER BY ai.created_at ASC LIMIT 50`, p2);
    return { total: num(t.n), value: num(t.value), awaiting_me: items.length, items: items.slice(0, 6) };
  },

  async approval_decisions(req) {
    const { rows: counts } = await query(
      `SELECT aa.action, COUNT(*) AS n FROM approval_actions aa
        WHERE aa.approver_id = $1 AND aa.action <> 'submitted' AND aa.acted_at > UTC_TIMESTAMP(6) - INTERVAL 30 DAY
        GROUP BY aa.action`, [req.user.id]);
    const { rows: recent } = await query(
      `SELECT aa.action, aa.comments, aa.acted_at, po.id AS po_id, po.po_number, po.grand_total
         FROM approval_actions aa JOIN approval_instances ai ON ai.id = aa.instance_id
         JOIN purchase_orders po ON po.id = ai.po_id
        WHERE aa.approver_id = $1 AND aa.action <> 'submitted'
        ORDER BY aa.acted_at DESC LIMIT 6`, [req.user.id]);
    const by = Object.fromEntries(counts.map((c) => [c.action, num(c.n)]));
    return { approved: by.approved || 0, rejected: by.rejected || 0, sent_back: by.send_back || 0, on_hold: by.hold || 0, recent };
  },

  async delivery_schedule(req) {
    const { params, W } = await poScope(req, { dates: false });
    const open = `${W} AND po.status IN ('approved','issued','partially_received') AND po.expected_delivery_date IS NOT NULL`;
    const { rows: [c] } = await query(
      `SELECT SUM(po.expected_delivery_date < ${SQL_BUSINESS_DATE}) AS overdue,
              SUM(po.expected_delivery_date = ${SQL_BUSINESS_DATE}) AS due_today,
              SUM(po.expected_delivery_date > ${SQL_BUSINESS_DATE} AND po.expected_delivery_date <= ${SQL_BUSINESS_DATE} + INTERVAL 7 DAY) AS due_7_days
         FROM purchase_orders po WHERE ${open}`, params);
    const { rows: items } = await query(
      `SELECT po.id, po.po_number, po.status, po.expected_delivery_date, po.lr_number, po.transporter_name,
              d.name AS division_name, sup.company_name AS supplier_name,
              DATEDIFF(po.expected_delivery_date, ${SQL_BUSINESS_DATE}) AS days_left
         FROM purchase_orders po JOIN divisions d ON d.id = po.division_id JOIN suppliers sup ON sup.id = po.supplier_id
        WHERE ${open} AND po.expected_delivery_date <= ${SQL_BUSINESS_DATE} + INTERVAL 14 DAY
        ORDER BY po.expected_delivery_date ASC LIMIT 8`, params);
    return { overdue: num(c.overdue), due_today: num(c.due_today), due_7_days: num(c.due_7_days), items };
  },

  async lr_overview(req) {
    const stores = await lrStoreCodes(await effectiveDivisionIds(req));
    const params = [];
    let where = 'TRUE';
    if (stores !== null) { params.push(stores); where = `lt.destination_store IN ($1)`; }
    const range = dateTimeRange('lt.created_at', req, params);
    const { rows: [s] } = await query(
      `SELECT COUNT(*) AS total,
              SUM(lt.current_status IN ('booked','dispatched')) AS booked,
              SUM(lt.current_status IN ('in_transit','at_hub','out_for_delivery')) AS in_transit,
              SUM(lt.current_status = 'delivered') AS delivered,
              SUM(lt.current_status = 'delayed') AS delayed_count,
              SUM(lt.current_status = 'exception') AS exceptions,
              SUM(lt.store_received_status = 'pending' AND lt.current_status <> 'cancelled') AS pending_receipt,
              SUM(lt.store_received_status = 'discrepancy') AS discrepancies
         FROM lr_tracking lt WHERE ${where} AND ${range}`, params);
    const { rows: recent } = await query(
      `SELECT lt.id, lt.lr_number, lt.transporter_name, lt.current_status, lt.store_received_status,
              lt.expected_delivery_date, lt.destination_store, lt.po_number, lt.updated_at
         FROM lr_tracking lt WHERE ${where} AND ${range} ORDER BY lt.updated_at DESC LIMIT 6`, params);
    return { ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, num(v)])), recent };
  },

  async receiving_summary(req) {
    const { params, W } = await poScope(req, { dates: false });
    const range = dateTimeRange('rc.created_at', req, params);
    const { rows: [q] } = await query(
      `SELECT COUNT(DISTINCT rc.id) AS receipts,
              COALESCE(SUM(ri.received_qty),0) AS received_qty,
              COALESCE(SUM(ri.accepted_qty),0) AS accepted_qty,
              COALESCE(SUM(ri.damaged_qty),0) AS damaged_qty,
              COALESCE(SUM(ri.rejected_qty),0) AS rejected_qty
         FROM receipts rc JOIN purchase_orders po ON po.id = rc.po_id
         LEFT JOIN receipt_items ri ON ri.receipt_id = rc.id
        WHERE rc.status = 'posted' AND ${W} AND ${range}`, params);
    const { params: p2, W: W2 } = await poScope(req, { dates: false });
    const { rows: [today] } = await query(
      `SELECT COUNT(*) AS n FROM receipts rc JOIN purchase_orders po ON po.id = rc.po_id
        WHERE rc.status = 'posted' AND rc.created_at >= ${SQL_TODAY_START_UTC} AND ${W2}`, p2);
    // Open orders still awaiting goods: ordered vs accepted so far.
    const { rows: [pend] } = await query(
      `SELECT COUNT(*) AS open_pos,
              COALESCE(SUM((SELECT COALESCE(SUM(i.total_quantity),0) FROM purchase_order_items i WHERE i.po_id = po.id)),0) AS ordered_qty,
              COALESCE(SUM((SELECT COALESCE(SUM(ri2.accepted_qty),0) FROM receipts r2 JOIN receipt_items ri2 ON ri2.receipt_id = r2.id
                              WHERE r2.po_id = po.id AND r2.status = 'posted')),0) AS accepted_so_far
         FROM purchase_orders po WHERE ${W2} AND po.status IN ('issued','partially_received')`, p2);
    const { rows: recent } = await query(
      `SELECT rc.id, rc.receipt_number, rc.created_at, rc.status, po.id AS po_id, po.po_number,
              COALESCE(SUM(ri.accepted_qty),0) AS accepted_qty, COALESCE(SUM(ri.damaged_qty),0) AS damaged_qty,
              COALESCE(SUM(ri.rejected_qty),0) AS rejected_qty
         FROM receipts rc JOIN purchase_orders po ON po.id = rc.po_id LEFT JOIN receipt_items ri ON ri.receipt_id = rc.id
        WHERE ${W2} GROUP BY rc.id, rc.receipt_number, rc.created_at, rc.status, po.id, po.po_number
        ORDER BY rc.created_at DESC LIMIT 6`, p2);
    const ordered = num(pend.ordered_qty);
    const accepted = num(pend.accepted_so_far);
    return {
      receipts: num(q.receipts), receipts_today: num(today.n),
      received_qty: num(q.received_qty), accepted_qty: num(q.accepted_qty),
      damaged_qty: num(q.damaged_qty), rejected_qty: num(q.rejected_qty),
      open_pos: num(pend.open_pos), pending_qty: Math.max(0, ordered - accepted),
      recent: recent.map((x) => ({ ...x, accepted_qty: num(x.accepted_qty), damaged_qty: num(x.damaged_qty), rejected_qty: num(x.rejected_qty) })),
    };
  },

  async monthly_trend(req) {
    const { params, W } = await poScope(req, { dates: false });
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear() - 1, 0, 1)).toISOString().slice(0, 10); // Jan 1 last year
    params.push(start);
    const { rows } = await query(
      `SELECT DATE_FORMAT(po.po_date, '%Y-%m') AS ym, COUNT(*) AS orders, COALESCE(SUM(CASE WHEN po.status <> 'cancelled' THEN po.grand_total ELSE 0 END),0) AS value
         FROM purchase_orders po WHERE ${W} AND po.status <> 'cancelled' AND po.po_date >= $${params.length}
        GROUP BY ym`, params);
    const map = new Map(rows.map((x) => [x.ym, { orders: num(x.orders), value: num(x.value) }]));
    const key = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;
    const LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const y = now.getFullYear();
    const m = now.getMonth();
    const months = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(y, m - i, 1);
      const k = key(d.getFullYear(), d.getMonth());
      months.push({ key: k, label: `${LABELS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`, ...(map.get(k) || { orders: 0, value: 0 }) });
    }
    const get = (yy, mm) => map.get(key(new Date(yy, mm, 1).getFullYear(), new Date(yy, mm, 1).getMonth())) || { orders: 0, value: 0 };
    const sumYtd = (yy) => {
      let orders = 0; let value = 0;
      for (let i = 0; i <= m; i++) { const v = get(yy, i); orders += v.orders; value += v.value; }
      return { orders, value };
    };
    return {
      months,
      this_month: get(y, m), last_month: get(y, m - 1), same_month_last_year: get(y - 1, m),
      ytd: sumYtd(y), last_ytd: sumYtd(y - 1),
    };
  },

  async brand_performance(req) {
    const { params, W } = await poScope(req);
    const { rows } = await query(
      `SELECT b.id, b.brand_name, b.logo_url, COUNT(DISTINCT po.id) AS orders,
              COALESCE(SUM(poi.total_quantity),0) AS quantity, COALESCE(SUM(poi.line_total),0) AS value
         FROM purchase_order_items poi
         JOIN purchase_orders po ON po.id = poi.po_id
         JOIN products p ON p.id = poi.product_id
         JOIN brands b ON b.id = p.brand_id
        WHERE ${W} AND po.status <> 'cancelled'
        GROUP BY b.id, b.brand_name, b.logo_url ORDER BY value DESC LIMIT 8`, params);
    return { brands: rows.map((x) => ({ ...x, orders: num(x.orders), quantity: num(x.quantity), value: num(x.value) })) };
  },

  async location_breakdown(req) {
    const { params, W } = await poScope(req);
    const { rows } = await query(
      `SELECT d.id, d.code, d.name, COUNT(*) AS orders, COALESCE(SUM(CASE WHEN po.status <> 'cancelled' THEN po.grand_total ELSE 0 END),0) AS value,
              SUM(po.status IN ('submitted','under_review')) AS pending,
              SUM(po.status IN ('received','closed')) AS completed
         FROM purchase_orders po JOIN divisions d ON d.id = po.division_id
        WHERE ${W} GROUP BY d.id, d.code, d.name ORDER BY value DESC`, params);
    return { locations: rows.map((x) => ({ ...x, orders: num(x.orders), value: num(x.value), pending: num(x.pending), completed: num(x.completed) })) };
  },

  async product_catalogue(req) {
    const mySections = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []).map(String);
    const params = [];
    let where = 'TRUE';
    if (mySections.length) { params.push(mySections); where = 'p.section_id IN ($1)'; }
    const { rows: [c] } = await query(
      `SELECT COUNT(*) AS total, SUM(p.status = 'active') AS active, SUM(p.status = 'inactive') AS inactive,
              SUM(p.created_at >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01')) AS added_this_month,
              SUM(NOT EXISTS (SELECT 1 FROM product_images pi WHERE pi.product_id = p.id)) AS without_images
         FROM products p WHERE ${where} AND p.status <> 'archived'`, params);
    const { rows: bySection } = await query(
      `SELECT s.name, COUNT(*) AS products FROM products p JOIN sections s ON s.id = p.section_id
        WHERE ${where} AND p.status = 'active' GROUP BY s.name ORDER BY products DESC LIMIT 6`, params);
    const { rows: recent } = await query(
      `SELECT p.id, p.name, p.sku, p.status, p.updated_at, b.brand_name
         FROM products p LEFT JOIN brands b ON b.id = p.brand_id
        WHERE ${where} ORDER BY COALESCE(p.updated_at, p.created_at) DESC LIMIT 6`, params);
    return {
      ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, num(v)])),
      bySection: bySection.map((x) => ({ name: x.name, products: num(x.products) })),
      recent,
    };
  },

  async pricing_overview(req) {
    const mySections = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []).map(String);
    const params = [];
    let where = "p.status = 'active'";
    if (mySections.length) { params.push(mySections); where += ' AND p.section_id IN ($1)'; }
    const { rows: [c] } = await query(
      `SELECT COUNT(*) AS active_products,
              SUM(COALESCE(p.selling_price,0) > 0) AS priced,
              SUM(COALESCE(p.selling_price,0) <= 0) AS unpriced,
              SUM(COALESCE(p.purchase_price,0) <= 0) AS missing_cost,
              AVG(CASE WHEN p.selling_price > 0 AND p.purchase_price > 0 THEN p.profit_margin END) AS avg_margin,
              SUM(p.selling_price > 0 AND p.purchase_price > 0 AND COALESCE(p.profit_margin,0) < 10) AS low_margin
         FROM products p WHERE ${where}`, params);
    return {
      active_products: num(c.active_products), priced: num(c.priced), unpriced: num(c.unpriced),
      missing_cost: num(c.missing_cost), low_margin: num(c.low_margin),
      avg_margin: c.avg_margin == null ? null : Math.round(Number(c.avg_margin) * 100) / 100,
    };
  },

  async import_history() {
    const { rows } = await query(
      `SELECT ih.id, ih.file_name, ih.status, ih.rows_found, ih.imported_count, ih.updated_count, ih.skipped_count,
              ih.failed_count, ih.started_at, ih.finished_at, u.full_name AS uploaded_by_name
         FROM import_history ih LEFT JOIN users u ON u.id = ih.uploaded_by
        ORDER BY ih.started_at DESC LIMIT 6`);
    return { imports: rows };
  },

  async team_activity(req) {
    const divIds = await effectiveDivisionIds(req);
    const all = divIds === null;
    const p = all ? [] : [divIds];
    const { rows: recent } = await query(
      `SELECT al.occurred_at, al.action_type, al.entity_type, al.entity_id, COALESCE(u.full_name,'System') AS actor
         FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
        WHERE (${all ? 'TRUE' : 'al.division_id IN ($1)'} OR al.division_id IS NULL)
        ORDER BY al.occurred_at DESC LIMIT 10`, p);
    const userScope = all ? 'TRUE' : 'EXISTS (SELECT 1 FROM user_divisions ud WHERE ud.user_id = u.id AND ud.division_id IN ($1))';
    const { rows: online } = await query(
      `SELECT u.id, u.full_name, MAX(s.last_seen_at) AS last_seen_at, MAX(s.current_route) AS current_route
         FROM user_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.logout_at IS NULL AND s.last_seen_at > UTC_TIMESTAMP(6) - INTERVAL 5 MINUTE AND ${userScope}
        GROUP BY u.id, u.full_name ORDER BY last_seen_at DESC LIMIT 12`, p);
    const { rows: [t] } = await query(
      `SELECT SUM(al.action_type = 'login') AS logins, SUM(al.action_type = 'logout') AS logouts, COUNT(*) AS actions
         FROM audit_logs al WHERE al.occurred_at >= ${SQL_TODAY_START_UTC}
          AND (${all ? 'TRUE' : 'al.division_id IN ($1)'} OR al.division_id IS NULL)`, p);
    return { online, recent, today: { logins: num(t.logins), logouts: num(t.logouts), actions: num(t.actions) } };
  },

  async team_chat(req) {
    const params = [];
    let where = 'TRUE';
    if (!req.user.isSuperAdmin) {
      params.push(req.user.divisionIds.length ? req.user.divisionIds : ['__none__']);
      where = '(cm.division_id IS NULL OR cm.division_id IN ($1))';
    }
    const { rows } = await query(
      `SELECT cm.id, cm.body, cm.created_at, u.full_name AS user_name, d.code AS division_code
         FROM chat_messages cm JOIN users u ON u.id = cm.user_id LEFT JOIN divisions d ON d.id = cm.division_id
        WHERE ${where} ORDER BY cm.created_at DESC LIMIT 6`, params);
    return { messages: rows };
  },

  async my_activity(req) {
    const { rows } = await query(
      `SELECT al.occurred_at, al.action_type, al.entity_type, al.entity_id
         FROM audit_logs al WHERE al.user_id = $1 ORDER BY al.occurred_at DESC LIMIT 8`, [req.user.id]);
    return { recent: rows };
  },

  async notifications(req) {
    const { rows: [c] } = await query(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = $1 AND is_read = 0`, [req.user.id]);
    const { rows } = await query(
      `SELECT id, title, body, event_type, entity_type, entity_id, is_read, sent_at
         FROM notifications WHERE user_id = $1 ORDER BY sent_at DESC LIMIT 6`, [req.user.id]);
    return { unread: num(c.n), items: rows };
  },
};

// ─── Routes ────────────────────────────────────────────────────────────────

r.get('/me', ah(async (req, res) => {
  const profileKey = resolveProfile(req.user, await roleOverrides());
  const profile = PROFILES[profileKey];
  const layout = buildLayout(profileKey, req.user, await savedLayout(req.user.id));
  res.json({
    profile: { key: profileKey, title: profile.title, subtitle: profile.subtitle, restricted: !!profile.restricted },
    widgets: layout.widgets,
    hidden: layout.hidden,
    customized: layout.customized,
    catalog: Object.fromEntries(availableWidgets(req.user).map((id) => [id, {
      title: WIDGETS[id].title, description: WIDGETS[id].description, size: WIDGETS[id].size,
    }])),
    canCustomize: hasPerm(req.user, 'dashboard.customize'),
  });
}));

r.get('/data', ah(async (req, res) => {
  const requested = String(req.query.widgets || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!requested.length) throw badRequest('widgets query parameter is required, e.g. ?widgets=po_summary,lr_overview');
  if (requested.length > 30) throw badRequest('Too many widgets requested');
  const data = {};
  const errors = {};
  await Promise.all([...new Set(requested)].map(async (id) => {
    if (!WIDGETS[id]) { errors[id] = 'Unknown widget'; return; }
    if (!canSeeWidget(req.user, id)) { errors[id] = 'You do not have permission to view this widget'; return; }
    try {
      data[id] = await loaders[id](req);
    } catch (e) {
      console.error(`[dashboard] widget ${id} failed:`, e.code || '', e.message);
      errors[id] = e.code === 'ER_NO_SUCH_TABLE' ? 'This module has not been set up in the database yet' : 'Could not load this widget';
    }
  }));
  res.json({ data, errors, generatedAt: new Date().toISOString() });
}));

r.put('/layout', requirePermission('dashboard.customize'), ah(async (req, res) => {
  const clean = sanitizeLayoutInput(req.body, req.user);
  if (!clean) throw badRequest('Body must be { order: [widgetId, ...], hidden: [widgetId, ...] }');
  await query(
    `INSERT INTO user_dashboard_layouts (user_id, widget_order, hidden_widgets) VALUES ($1, $2, $3)
     ON DUPLICATE KEY UPDATE widget_order = VALUES(widget_order), hidden_widgets = VALUES(hidden_widgets)`,
    [req.user.id, JSON.stringify(clean.order), JSON.stringify(clean.hidden)]);
  await logAudit({ query }, {
    userId: req.user.id, role: req.user.roles.join(','), actionType: 'update',
    entityType: 'dashboard_layout', entityId: req.user.id, afterValue: clean,
  }).catch(() => {});
  const profileKey = resolveProfile(req.user, await roleOverrides());
  res.json(buildLayout(profileKey, req.user, clean));
}));

r.delete('/layout', requirePermission('dashboard.customize'), ah(async (req, res) => {
  await query(`DELETE FROM user_dashboard_layouts WHERE user_id = $1`, [req.user.id]);
  await logAudit({ query }, {
    userId: req.user.id, role: req.user.roles.join(','), actionType: 'reset',
    entityType: 'dashboard_layout', entityId: req.user.id,
  }).catch(() => {});
  const profileKey = resolveProfile(req.user, await roleOverrides());
  res.json(buildLayout(profileKey, req.user, null));
}));

export default r;
