// ============================================================================
// LR Tracking background worker
//  1. Polls transporter APIs for open shipments whose transporter has a REST
//     integration configured (per-transporter interval, global on/off switch).
//     Transporters without an API are never polled — they stay manual.
//  2. Raises one-time alerts: overdue (expected date passed), expected today,
//     and delivered-but-goods-receipt-pending. Alerts never change a status.
// ============================================================================
import { query } from '../config/db.js';
import { syncShipment } from '../utils/logisticsSync.js';
import { getSettings, notifyLogistics, OVERDUE_SQL, CLOSED, broadcast } from '../utils/logistics.js';

let syncTimer = null;
let isSyncing = false;
const OPEN = CLOSED.map((c) => `'${c}'`).join(',');

async function pollTransporters(settings) {
  if (!settings.pollingEnabled) return 0;
  const { rows } = await query(`
    SELECT t.id
      FROM lr_tracking t
      JOIN transporter_integrations ti ON ti.code = t.transporter_code
     WHERE t.record_state = 'active'
       AND t.current_status NOT IN (${OPEN})
       AND ti.is_active = TRUE AND ti.integration_type = 'rest_api'
       AND ti.api_endpoint IS NOT NULL AND ti.api_endpoint <> ''
       AND (t.lr_number IS NOT NULL OR t.tracking_number IS NOT NULL)
       AND (t.last_sync_at IS NULL OR t.last_sync_at < UTC_TIMESTAMP(6) - INTERVAL GREATEST(ti.poll_interval_minutes, $1) MINUTE)
     ORDER BY t.last_sync_at IS NOT NULL, t.last_sync_at ASC
     LIMIT 25`, [Math.max(5, Number(settings.pollIntervalMinutes) || 30)]);
  for (const { id } of rows) {
    await syncShipment(id, { syncType: 'scheduled' });
  }
  return rows.length;
}

async function alreadyNotified(eventType, trackingId) {
  const { rows } = await query(
    `SELECT 1 FROM notifications WHERE event_type = $1 AND entity_id = $2 LIMIT 1`, [eventType, trackingId]);
  return rows.length > 0;
}

async function raiseAlerts(settings) {
  let raised = 0;
  // Overdue → "Delayed" alert once per shipment.
  const { rows: overdue } = await query(
    `SELECT * FROM lr_tracking t WHERE t.record_state = 'active' AND t.delay_notified_at IS NULL
        AND ${OVERDUE_SQL('t', settings.delayGraceDays)} LIMIT 50`);
  for (const t of overdue) {
    await notifyLogistics({ query }, t, 'delayed', {
      title: `Delayed — ${t.lr_number || t.tracking_code}`,
      body: `Expected on ${t.expected_delivery_date}; still ${String(t.current_status).replace(/_/g, ' ')}${t.po_number ? ` · PO ${t.po_number}` : ''}`,
    });
    await query('UPDATE lr_tracking SET delay_notified_at = UTC_TIMESTAMP(6) WHERE id = $1', [t.id]);
    raised++;
  }
  // Expected delivery today.
  const { rows: today } = await query(
    `SELECT * FROM lr_tracking t WHERE t.record_state = 'active' AND t.expected_delivery_date = CURRENT_DATE
        AND t.current_status NOT IN (${OPEN}) LIMIT 50`);
  for (const t of today) {
    if (await alreadyNotified('logistics_expected_delivery', t.id)) continue;
    await notifyLogistics({ query }, t, 'expected_delivery', {
      title: `Expected today — ${t.lr_number || t.tracking_code}`,
      body: `${t.transporter_name || 'Shipment'} to ${t.destination_store}${t.po_number ? ` · PO ${t.po_number}` : ''}`,
    });
    raised++;
  }
  // Delivered for more than 24 h without a goods receipt.
  const { rows: pending } = await query(
    `SELECT * FROM lr_tracking t WHERE t.record_state = 'active' AND t.current_status = 'delivered'
        AND t.status_changed_at < UTC_TIMESTAMP(6) - INTERVAL 24 HOUR LIMIT 50`);
  for (const t of pending) {
    if (await alreadyNotified('logistics_receipt_pending', t.id)) continue;
    await notifyLogistics({ query }, t, 'receipt_pending', {
      title: `Goods receipt pending — ${t.lr_number || t.tracking_code}`,
      body: `Delivered but not yet received at ${t.destination_store}${t.po_number ? ` · PO ${t.po_number}` : ''}`,
    });
    raised++;
  }
  return raised;
}

export async function syncActiveShipments() {
  if (isSyncing) return;
  isSyncing = true;
  try {
    const settings = await getSettings();
    const polled = await pollTransporters(settings);
    const alerts = await raiseAlerts(settings);
    if (polled) console.log(`[LRSyncWorker] polled ${polled} shipment(s) via transporter APIs`);
    if (alerts) broadcast();
  } catch (err) {
    console.error('[LRSyncWorker] error:', err.message);
  } finally {
    isSyncing = false;
  }
}

export function startLrSyncWorker(intervalMinutes = 5) {
  if (syncTimer) return;
  const intervalMs = Math.max(1, intervalMinutes) * 60 * 1000;
  setTimeout(() => {
    syncActiveShipments();
    syncTimer = setInterval(syncActiveShipments, intervalMs);
    syncTimer.unref?.();
  }, 60 * 1000).unref?.();
  console.log(`✓ LR Tracking worker scheduled (checks every ${intervalMinutes}m; per-transporter polling intervals apply)`);
}

export function stopLrSyncWorker() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
