// ============================================================================
// External transporter tracking: one code path for manual "Sync now", the
// scheduled poller and incoming webhooks. Results are written to MySQL
// (lr_tracking, lr_tracking_events, shipment_sync_logs) and broadcast live.
// ============================================================================
import { query, withTransaction, newId } from '../config/db.js';
import { getTransporterAdapter } from './transporters/index.js';
import {
  applyStatusChange, notifyLogistics, broadcast, TERMINAL, RECEIPT_ONLY, statusLabel,
} from './logistics.js';

export async function transporterConfig(code) {
  const { rows: [cfg] } = await query('SELECT * FROM transporter_integrations WHERE code = $1 LIMIT 1', [code]);
  return cfg || null;
}

export function adapterFor(code, cfg) {
  return getTransporterAdapter(code, cfg ? { ...cfg, code: cfg.code } : {});
}

async function logSync(executor, { trackingId, code, syncType, status, request = null, response = null, error = null, durationMs = 0 }) {
  await executor.query(
    `INSERT INTO shipment_sync_logs (id, lr_tracking_id, transporter_code, sync_type, status, request_payload, response_payload, error_message, duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [newId(), trackingId, code || 'other', syncType, status,
     request ? JSON.stringify(request) : null, response ? JSON.stringify(response).slice(0, 60000) : null,
     error, durationMs]);
}

/**
 * Write normalized transporter data onto a shipment. Statuses that only the
 * goods-receipt flow may set are never taken from an external source, and a
 * terminal shipment is never moved.
 */
export async function applyExternalResult(tracking, result, { source = 'transporter_api' } = {}) {
  return withTransaction(async (tx) => {
    const { rows: [fresh] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1 FOR UPDATE', [tracking.id]);
    if (!fresh) return { applied: 0 };
    let current = fresh;
    let applied = 0;
    const locked = TERMINAL.includes(fresh.current_status) || RECEIPT_ONLY.includes(fresh.current_status);

    for (const ev of result.events || []) {
      if (!ev.status) continue;
      const status = RECEIPT_ONLY.includes(ev.status) ? 'delivered' : ev.status;
      // Events are history: record them all; only the newest may move the status.
      const r = await applyStatusChange(tx, current, {
        status: locked ? current.current_status : status,
        location: ev.location || null,
        remarks: [ev.statusLabel && ev.statusLabel !== statusLabel(status) ? ev.statusLabel : null, ev.remarks].filter(Boolean).join(' — ') || null,
        eventTime: ev.eventTime, source, externalEventId: ev.externalId || null,
      });
      if (!r.duplicate) {
        applied++;
        const { rows: [next] } = await tx.query('SELECT * FROM lr_tracking WHERE id = $1', [tracking.id]);
        current = next;
      }
    }

    // A status without event history (some APIs only return the latest state).
    const latest = result.currentStatus && !RECEIPT_ONLY.includes(result.currentStatus) ? result.currentStatus : null;
    if (latest && !locked && latest !== current.current_status && !(result.events || []).length) {
      await applyStatusChange(tx, current, {
        status: latest, location: result.currentLocation || null,
        remarks: result.rawStatus ? `Transporter status: ${result.rawStatus}` : null,
        source, externalEventId: `latest|${latest}|${result.currentLocation || ''}`,
      });
      applied++;
    }

    await tx.query(
      `UPDATE lr_tracking
          SET current_location = COALESCE($2, current_location),
              expected_delivery_date = COALESCE($3, expected_delivery_date),
              integration_mode = 'api', last_sync_at = UTC_TIMESTAMP(6), sync_status = 'success', sync_error = NULL
        WHERE id = $1`,
      [tracking.id, result.currentLocation || null, result.expectedDeliveryDate || null]);
    return { applied };
  });
}

/** Poll the transporter API for one shipment. Never throws for API errors. */
export async function syncShipment(trackingId, { syncType = 'manual_refresh', userId = null } = {}) {
  const { rows: [tracking] } = await query('SELECT * FROM lr_tracking WHERE id = $1', [trackingId]);
  if (!tracking) return { ok: false, mode: 'missing', message: 'Shipment not found' };
  const cfg = await transporterConfig(tracking.transporter_code);
  const adapter = adapterFor(tracking.transporter_code, cfg);
  const portalUrl = adapter.getTrackingUrl(tracking.lr_number);

  if (!tracking.lr_number && !tracking.tracking_number) {
    return { ok: false, mode: 'manual', message: 'Enter the LR or tracking number first', portalUrl };
  }
  if (!adapter.isApiConfigured()) {
    await query(
      `UPDATE lr_tracking SET integration_mode = 'manual', sync_status = 'not_supported',
              sync_error = NULL, last_sync_at = UTC_TIMESTAMP(6) WHERE id = $1`, [trackingId]);
    await logSync({ query }, { trackingId, code: tracking.transporter_code, syncType, status: 'not_supported' });
    return {
      ok: true, mode: 'manual', portalUrl,
      message: `${tracking.transporter_name || 'This transporter'} has no tracking API configured. Update the status manually${portalUrl ? ' (use the transporter portal link to check)' : ''}.`,
    };
  }

  const started = Date.now();
  try {
    const result = await adapter.trackShipment(tracking.lr_number || tracking.tracking_number, tracking);
    const { applied } = await applyExternalResult(tracking, result);
    await logSync({ query }, {
      trackingId, code: tracking.transporter_code, syncType, status: applied ? 'success' : 'no_change',
      request: { lr: tracking.lr_number, tracking: tracking.tracking_number }, response: result, durationMs: Date.now() - started,
    });
    await query('UPDATE transporter_integrations SET last_sync_at = UTC_TIMESTAMP(6), last_error = NULL WHERE code = $1', [tracking.transporter_code]);
    broadcast('purchase_orders');
    return { ok: true, mode: 'api', applied, portalUrl, message: applied ? `${applied} tracking update(s) received` : 'No new updates from the transporter' };
  } catch (err) {
    const message = String(err.message || err).slice(0, 500);
    const wasFailing = tracking.sync_status === 'failed';
    await query(
      `UPDATE lr_tracking SET integration_mode = 'api', sync_status = 'failed', sync_error = $2, last_sync_at = UTC_TIMESTAMP(6) WHERE id = $1`,
      [trackingId, message]);
    await query('UPDATE transporter_integrations SET last_error = $2 WHERE code = $1', [tracking.transporter_code, message]);
    await logSync({ query }, { trackingId, code: tracking.transporter_code, syncType, status: 'failed', error: message, durationMs: Date.now() - started });
    if (!wasFailing) {
      await notifyLogistics({ query }, tracking, 'sync_failed', {
        title: `Tracking update failed — ${tracking.lr_number || tracking.tracking_code}`,
        body: `${tracking.transporter_name || 'Transporter'}: ${message}. Status can still be updated manually.`,
        excludeUserId: userId,
      });
    }
    broadcast();
    return { ok: false, mode: 'api', portalUrl, message: `Transporter API failed: ${message}` };
  }
}

/** Webhook payload → shipment update. Returns { matched, applied }. */
export async function applyWebhook(cfg, body) {
  const adapter = adapterFor(cfg.code, cfg);
  const items = Array.isArray(body?.shipments) ? body.shipments : [body];
  let matched = 0;
  let applied = 0;
  for (const item of items) {
    const lr = String(item?.lr_number ?? item?.lrNumber ?? item?.lr ?? '').trim().toUpperCase();
    const tn = String(item?.tracking_number ?? item?.trackingNumber ?? item?.awb ?? '').trim();
    if (!lr && !tn) continue;
    const { rows: [tracking] } = await query(
      `SELECT * FROM lr_tracking WHERE transporter_code = $1 AND record_state = 'active'
         AND (($2 <> '' AND lr_number = $2) OR ($3 <> '' AND tracking_number = $3)) LIMIT 1`,
      [cfg.code, lr, tn]);
    if (!tracking) continue;
    matched++;
    const parsed = adapter.parseResponse(item);
    // A single-event webhook ("status" + "location" + "time") becomes one event.
    if (!parsed.events.length && parsed.currentStatus) {
      parsed.events = [{
        externalId: String(item.event_id ?? item.id ?? `${item.time || item.event_time || ''}|${parsed.rawStatus}|${parsed.currentLocation || ''}`).slice(0, 190),
        eventTime: item.time || item.event_time || null,
        status: parsed.currentStatus, statusLabel: parsed.rawStatus ? String(parsed.rawStatus) : null,
        location: parsed.currentLocation || '', remarks: item.remarks || '',
      }];
    }
    const r = await applyExternalResult(tracking, parsed, { source: 'webhook' });
    applied += r.applied;
    await logSync({ query }, { trackingId: tracking.id, code: cfg.code, syncType: 'webhook', status: r.applied ? 'success' : 'no_change', response: item });
  }
  if (matched) broadcast('purchase_orders');
  return { matched, applied };
}
