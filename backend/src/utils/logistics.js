// ============================================================================
// Logistics (LR Tracking) domain rules shared by the API, the sync worker and
// the webhook receiver: status workflow, location scoping, PO synchronisation,
// notifications and settings.
// ============================================================================
import { query, newId } from '../config/db.js';
import { forbidden, badRequest } from './httpError.js';
import { LOCATION_CODE_ALIASES, LR_STORE_ALIASES } from './scope.js';
import { notifyUsers } from './notify.js';
import { changeBus } from './liveChanges.js';

// ─── Status workflow ────────────────────────────────────────────────────────
export const STATUSES = [
  { code: 'lr_created', label: 'LR Created', step: 1 },
  { code: 'awaiting_dispatch', label: 'Awaiting Dispatch', step: 2 },
  { code: 'dispatched', label: 'Dispatched', step: 3 },
  { code: 'picked_up', label: 'Picked Up', step: 4 },
  { code: 'in_transit', label: 'In Transit', step: 5 },
  { code: 'at_transit_hub', label: 'Arrived at Transit Hub', step: 6 },
  { code: 'reached_destination_city', label: 'Reached Destination City', step: 7 },
  { code: 'out_for_delivery', label: 'Out for Delivery', step: 8 },
  { code: 'delivered', label: 'Delivered', step: 9 },
  { code: 'goods_received', label: 'Goods Received', step: 10 },
  { code: 'partially_received', label: 'Partially Received', step: 10 },
  { code: 'completed', label: 'Completed', step: 12 },
  // Exceptions (no step: they sit beside the main line)
  { code: 'delayed', label: 'Delayed', exception: true },
  { code: 'delivery_failed', label: 'Delivery Attempt Failed', exception: true },
  { code: 'held_at_location', label: 'Held at Location', exception: true },
  { code: 'returned_to_supplier', label: 'Returned to Supplier', exception: true, terminal: true },
  { code: 'cancelled', label: 'Cancelled', exception: true, terminal: true },
];
export const STATUS_CODES = STATUSES.map((s) => s.code);
export const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.code, s.label]));
// Legacy (008) values that may still appear in old rows.
const LEGACY = { booked: 'lr_created', at_hub: 'at_transit_hub', exception: 'held_at_location' };

export const statusLabel = (code) => STATUS_LABEL[LEGACY[code] || code] || String(code || '').replace(/_/g, ' ');

// Status groups behind the sidebar pages and dashboard cards.
export const GROUPS = {
  pending_dispatch: ['lr_created', 'awaiting_dispatch'],
  dispatched: ['dispatched', 'picked_up'],
  in_transit: ['dispatched', 'picked_up', 'in_transit', 'at_transit_hub', 'reached_destination_city'],
  moving: ['in_transit', 'at_transit_hub', 'reached_destination_city'],
  out_for_delivery: ['out_for_delivery'],
  delivered: ['delivered'],
  delivered_all: ['delivered', 'goods_received', 'partially_received', 'completed'],
  goods_received: ['goods_received', 'partially_received', 'completed'],
  fully_received: ['goods_received', 'completed'],
  partially_received: ['partially_received'],
  exceptions: ['delayed', 'delivery_failed', 'held_at_location', 'returned_to_supplier'],
  cancelled: ['cancelled'],
};
// Statuses after which a shipment is no longer "on the road".
export const CLOSED = ['delivered', 'goods_received', 'partially_received', 'completed', 'returned_to_supplier', 'cancelled'];
export const TERMINAL = ['completed', 'returned_to_supplier', 'cancelled'];
// Only the goods-receipt flow may set these.
export const RECEIPT_ONLY = ['goods_received', 'partially_received'];

/** SQL condition for a shipment that is past its expected date and still open. */
export const OVERDUE_SQL = (a = 't', graceDays = 0) =>
  `(${a}.expected_delivery_date IS NOT NULL AND ${a}.expected_delivery_date < DATE_SUB(CURRENT_DATE, INTERVAL ${Number(graceDays) | 0} DAY)
    AND ${a}.current_status NOT IN (${CLOSED.map((c) => `'${c}'`).join(',')}))`;

/** SQL for a status group (delayed = explicit 'delayed' status OR overdue). */
export function groupSql(group, a = 't', graceDays = 0) {
  if (group === 'delayed') return `(${a}.current_status = 'delayed' OR ${OVERDUE_SQL(a, graceDays)})`;
  const codes = GROUPS[group];
  if (!codes) return null;
  return `${a}.current_status IN (${codes.map((c) => `'${c}'`).join(',')})`;
}

/**
 * Normalise a free-text / transporter status to a workflow code.
 * Returns null when the text does not map to anything known (callers then keep
 * the current status rather than invent one).
 */
export function normalizeStatus(input) {
  if (!input) return null;
  const raw = String(input).trim().toLowerCase();
  const code = raw.replace(/[\s-]+/g, '_');
  if (STATUS_CODES.includes(code)) return code;
  if (LEGACY[code]) return LEGACY[code];
  const s = raw;
  if (/(attempt|undeliver|failed)/.test(s)) return 'delivery_failed';
  if (/(rto|return)/.test(s)) return 'returned_to_supplier';
  if (/cancel/.test(s)) return 'cancelled';
  if (/(hold|held)/.test(s)) return 'held_at_location';
  if (/delay/.test(s)) return 'delayed';
  if (/(out for delivery|\bofd\b)/.test(s)) return 'out_for_delivery';
  if (/(partially received|partial)/.test(s)) return 'partially_received';
  if (/(deliver|received by party|pod)/.test(s)) return 'delivered';
  if (/(destination|reached)/.test(s)) return 'reached_destination_city';
  if (/(hub|transshipment|arrived)/.test(s)) return 'at_transit_hub';
  if (/(picked|pickup)/.test(s)) return 'picked_up';
  if (/(dispatch|departed|loaded)/.test(s)) return 'dispatched';
  if (/transit/.test(s)) return 'in_transit';
  if (/(booked|accepted|created|manifest)/.test(s)) return 'lr_created';
  if (/(awaiting|pending)/.test(s)) return 'awaiting_dispatch';
  return null;
}

// PO.shipment_status mirrors the most advanced open shipment of that PO.
export function poShipmentStatus(statuses) {
  if (!statuses.length) return 'pending';
  const active = statuses.filter((s) => s !== 'cancelled');
  if (!active.length) return 'cancelled';
  const pick = (...codes) => active.some((s) => codes.includes(s));
  if (active.every((s) => GROUPS.fully_received.includes(s))) return 'received';
  if (pick('goods_received', 'partially_received', 'completed')) return 'partially_received';
  if (pick('delivered')) return 'delivered';
  if (pick('out_for_delivery')) return 'out_for_delivery';
  if (pick('delayed', 'delivery_failed', 'held_at_location')) return 'delayed';
  if (pick(...GROUPS.in_transit)) return 'in_transit';
  if (pick('returned_to_supplier')) return 'returned_to_supplier';
  return 'pending_dispatch';
}

// ─── Locations & scope ──────────────────────────────────────────────────────
export const LOCATION_CODES = ['BEL', 'DAV', 'SHI'];
export const toStoreCode = (code) => {
  const c = String(code || '').trim().toUpperCase();
  return LR_STORE_ALIASES[c] || c;
};
export const toDivisionCode = (store) => LOCATION_CODE_ALIASES[store] || store;

export function hasPerm(user, code) {
  return user.isSuperAdmin || (user.permissions || []).includes(code);
}

/** Locations the user may manage: [{code,name,city,address,divisionId}] + All flag. */
export async function userLocations(user) {
  const { rows: locs } = await query(
    `SELECT sl.code, sl.name, sl.city, sl.state, sl.address, sl.contact_person, sl.phone, d.id AS division_id
       FROM shipment_locations sl
       LEFT JOIN divisions d ON d.code = CASE sl.code WHEN 'BEL' THEN 'BLG' WHEN 'DAV' THEN 'DVG' WHEN 'SHI' THEN 'SMG' ELSE sl.code END
      ORDER BY FIELD(sl.code, 'BEL', 'DAV', 'SHI'), sl.code`);
  const mine = new Set((user.divisionIds || []).map(String));
  const allowed = user.isSuperAdmin ? locs : locs.filter((l) => l.division_id && mine.has(String(l.division_id)));
  const canAll = allowed.length > 1 && hasPerm(user, 'lr.all_locations');
  return { locations: allowed, canAll };
}

/**
 * Resolve ?location= into store codes for queries. 'ALL' needs lr.all_locations.
 * Always returns a non-empty list of codes the user may see, or throws.
 */
export async function resolveLocationScope(req, requested) {
  const { locations, canAll } = await userLocations(req.user);
  const codes = locations.map((l) => l.code);
  if (!codes.length) throw forbidden('You are not assigned to any logistics location');
  const want = String(requested ?? req.query.location ?? '').trim().toUpperCase();
  if (!want) throw badRequest('Select a location (BEL, DAV, SHI or ALL) first');
  if (want === 'ALL') {
    if (!canAll) {
      if (codes.length === 1) return { codes, label: codes[0], locations };
      throw forbidden('All Locations view is restricted to authorized users');
    }
    return { codes, label: 'ALL', locations };
  }
  const code = toStoreCode(want);
  if (!codes.includes(code)) throw forbidden(`You do not have access to location ${code}`);
  return { codes: [code], label: code, locations };
}

export async function assertTrackingAccess(req, tracking) {
  const { locations } = await userLocations(req.user);
  if (!locations.some((l) => l.code === toStoreCode(tracking.destination_store))) {
    throw forbidden('This shipment belongs to a location outside your access');
  }
}

export async function locationByCode(code) {
  const { rows: [loc] } = await query(
    `SELECT sl.*, d.id AS division_id FROM shipment_locations sl
       LEFT JOIN divisions d ON d.code = $2 WHERE sl.code = $1`, [code, toDivisionCode(code)]);
  return loc || null;
}

// ─── Settings ───────────────────────────────────────────────────────────────
export const DEFAULT_SETTINGS = {
  pollingEnabled: true,
  pollIntervalMinutes: 30,
  delayGraceDays: 0,
  outboundWebhookUrl: '',
  notifyEvents: {
    lr_created: true, dispatched: true, in_transit: true, delayed: true, expected_delivery: true,
    out_for_delivery: true, delivered: true, receipt_pending: true, goods_received: true, sync_failed: true,
  },
};

export async function getSettings() {
  try {
    const { rows: [row] } = await query(`SELECT value FROM settings WHERE \`key\` = 'logistics'`);
    const v = row?.value && typeof row.value === 'object' ? row.value : {};
    return { ...DEFAULT_SETTINGS, ...v, notifyEvents: { ...DEFAULT_SETTINGS.notifyEvents, ...(v.notifyEvents || {}) } };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// ─── Notifications ──────────────────────────────────────────────────────────
// Which notification an event code triggers.
const STATUS_EVENT = {
  dispatched: 'dispatched', picked_up: 'dispatched',
  in_transit: 'in_transit', at_transit_hub: 'in_transit', reached_destination_city: 'in_transit',
  delayed: 'delayed', delivery_failed: 'delayed', held_at_location: 'delayed',
  out_for_delivery: 'out_for_delivery', delivered: 'delivered',
  goods_received: 'goods_received', partially_received: 'goods_received', completed: 'goods_received',
};
export const notifyKeyForStatus = (code) => STATUS_EVENT[code] || null;

/** Active users who can view logistics for the shipment's location. */
export async function logisticsRecipients(executor, storeCode, excludeUserId = null) {
  const divCode = toDivisionCode(storeCode);
  const { rows } = await executor.query(
    `SELECT DISTINCT u.id FROM users u
       JOIN user_divisions ud ON ud.user_id = u.id
       JOIN divisions d ON d.id = ud.division_id AND d.code = $1
      WHERE u.status = 'active'
        AND (
          EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                   WHERE ur.user_id = u.id AND r.code = 'super_admin')
          OR (
            (EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
                       JOIN permissions p ON p.id = rp.permission_id
                      WHERE ur.user_id = u.id AND p.code = 'lr.view')
             OR EXISTS (SELECT 1 FROM user_permissions up JOIN permissions p ON p.id = up.permission_id
                         WHERE up.user_id = u.id AND p.code = 'lr.view' AND up.effect = 'allow'))
            AND NOT EXISTS (SELECT 1 FROM user_permissions up JOIN permissions p ON p.id = up.permission_id
                             WHERE up.user_id = u.id AND p.code = 'lr.view' AND up.effect = 'deny')
          )
        )`, [divCode]);
  return rows.map((r) => r.id).filter((id) => id !== excludeUserId);
}

/**
 * In-app notification (+ optional outbound webhook for WhatsApp / e-mail
 * gateways). Never throws: a notification problem must not undo a save.
 */
export async function notifyLogistics(executor, tracking, key, { title, body, excludeUserId = null } = {}) {
  try {
    const settings = await getSettings();
    if (settings.notifyEvents?.[key] === false) return;
    const ids = await logisticsRecipients(executor, tracking.destination_store, excludeUserId);
    if (ids.length) {
      await notifyUsers(executor, ids, {
        eventType: `logistics_${key}`, entityType: 'lr_tracking', entityId: tracking.id, title, body,
      });
    }
    if (settings.outboundWebhookUrl && /^https:\/\//i.test(settings.outboundWebhookUrl)) {
      const payload = {
        event: key, title, body,
        trackingId: tracking.id, trackingCode: tracking.tracking_code, lrNumber: tracking.lr_number,
        location: tracking.destination_store, status: tracking.current_status, at: new Date().toISOString(),
      };
      // Fire-and-forget; failures are logged only.
      fetch(settings.outboundWebhookUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      }).catch((e) => console.warn('[logistics] outbound notification failed:', e.message));
    }
  } catch (e) {
    console.warn('[logistics] notification skipped:', e.message);
  }
}

// ─── PO synchronisation ─────────────────────────────────────────────────────
/** Recompute purchase_orders logistics fields from all its active shipments. */
export async function syncPurchaseOrder(executor, poId) {
  if (!poId) return;
  const { rows } = await executor.query(
    `SELECT lr_number, transporter_name, transporter_code, dispatch_date, current_status
       FROM lr_tracking WHERE po_id = $1 AND record_state = 'active'
      ORDER BY created_at DESC`, [poId]);
  const latest = rows.find((r) => r.lr_number) || null;
  await executor.query(
    `UPDATE purchase_orders
        SET shipment_status = $2, lr_number = $3, transporter_name = $4, transporter_code = $5,
            dispatch_date = COALESCE($6, dispatch_date)
      WHERE id = $1`,
    [poId, poShipmentStatus(rows.map((r) => r.current_status)),
     latest?.lr_number || null, latest?.transporter_name || null, latest?.transporter_code || null,
     latest?.dispatch_date || null]);
}

/** Broadcast that logistics (and optionally PO / receipt) data changed. */
export function broadcast(...entities) {
  const at = new Date().toISOString();
  for (const entity of new Set(['lr_tracking', ...entities])) {
    changeBus.emit('change', { entity, action: 'update', at });
  }
}

// ─── Audit (logistics-specific, append-only) ────────────────────────────────
export async function lrAudit(executor, { trackingId = null, action, userId, details = {}, ip = null }) {
  await executor.query(
    `INSERT INTO lr_audit_logs (id, lr_tracking_id, action_type, performed_by, details, ip_address)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [newId(), trackingId, action, userId, JSON.stringify(details), ip]);
}

/**
 * Apply a status change: event row + tracking update + PO sync + notification.
 * Must run inside a transaction (executor = tx).
 */
export async function applyStatusChange(tx, tracking, {
  status, location = null, remarks = null, eventTime = null, source = 'manual_update',
  userId = null, externalEventId = null, documentId = null,
}) {
  const prevStatus = tracking.current_status;
  const prevLocation = tracking.current_location;
  const id = newId();
  const ins = await tx.query(
    `INSERT IGNORE INTO lr_tracking_events
       (id, lr_tracking_id, event_time, status, status_code, previous_status, location, previous_location,
        remarks, source, created_by, external_event_id, document_id)
     VALUES ($1,$2,COALESCE($3, UTC_TIMESTAMP(6)),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [id, tracking.id, eventTime ? new Date(eventTime) : null, statusLabel(status), status, prevStatus,
     location || null, prevLocation || null, remarks || null, source, userId, externalEventId, documentId]);
  if (externalEventId && ins.rowCount === 0) return { changed: false, duplicate: true };

  const changed = status !== prevStatus;
  await tx.query(
    `UPDATE lr_tracking
        SET current_status = $2,
            current_location = COALESCE($3, current_location),
            status_changed_at = CASE WHEN $4 THEN UTC_TIMESTAMP(6) ELSE status_changed_at END,
            transporter_delivered_at = CASE WHEN $2 = 'delivered' AND transporter_delivered_at IS NULL THEN UTC_TIMESTAMP(6) ELSE transporter_delivered_at END,
            delivery_confirmed_by = CASE WHEN $2 = 'delivered' AND $5 IS NOT NULL THEN $5 ELSE delivery_confirmed_by END,
            dispatch_date = CASE WHEN $2 IN ('dispatched','picked_up','in_transit') AND dispatch_date IS NULL THEN CURRENT_DATE ELSE dispatch_date END,
            updated_by = COALESCE($6, updated_by),
            row_version = row_version + 1
      WHERE id = $1`,
    [tracking.id, status, location || null, changed, source === 'manual_update' ? userId : null, userId]);
  await syncPurchaseOrder(tx, tracking.po_id);

  if (changed) {
    const key = notifyKeyForStatus(status);
    if (key) {
      const ref = tracking.lr_number ? `LR ${tracking.lr_number}` : tracking.tracking_code;
      await notifyLogistics(tx, { ...tracking, current_status: status }, key, {
        title: `${ref} — ${statusLabel(status)}`,
        body: [tracking.po_number && `PO ${tracking.po_number}`, tracking.transporter_name, location && `at ${location}`, remarks]
          .filter(Boolean).join(' · '),
        excludeUserId: userId,
      });
    }
  }
  return { changed, eventId: id, previousStatus: prevStatus };
}
