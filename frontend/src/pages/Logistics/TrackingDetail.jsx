import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import api, { assetUrl } from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import {
  useLogistics, STATUS, TIMELINE_STEPS, TERMINAL, MANUAL_STATUSES, ACCEPT_DOCS, DOC_TYPES,
  statusLabel, docTypeLabel, fmtDate, fmtDateTime, fmtMoney, fmtNum, errMsg,
} from './logistics.js';
import { StatusBadge, LocationPill } from './LogisticsUI.jsx';
import { LiquidBar } from '../../components/Fluid.jsx';

const SOURCE_LABEL = {
  manual_update: 'Manual update', transporter_api: 'Transporter API', webhook: 'Transporter webhook',
  store_receiving: 'Store receiving', ocr_booking: 'LR scan',
};

function Timeline({ status, events }) {
  const stepOf = (s) => STATUS[s]?.step || 0;
  const exception = STATUS[status]?.exception ? status : null;
  // Where the shipment is on the main line: its own step, or — while in an
  // exception (delayed, held…) — the furthest step the history really reached.
  const reached = Math.max(1, ...events.map((e) => stepOf(e.status_code)));
  const cur = exception ? reached : Math.max(stepOf(status), 1);
  let idx = 0;
  TIMELINE_STEPS.forEach((code, i) => { if (stepOf(code) <= cur) idx = i; });
  const finished = ['goods_received', 'completed'].includes(status);
  const when = (code) => {
    const alias = { in_transit: ['in_transit', 'at_transit_hub'], goods_received: ['goods_received', 'partially_received', 'completed'] }[code] || [code];
    const hits = events.filter((e) => alias.includes(e.status_code));
    return hits.length ? hits[hits.length - 1].event_time : null;
  };
  // Stage progress = position on the main line, derived only from the recorded status.
  const stagePct = finished ? 100 : (idx / (TIMELINE_STEPS.length - 1)) * 100;
  return (
    <>
    <div className="lg-stage-meter">
      <span className="lg-stage-text">
        {finished ? 'All stages complete' : `Stage ${idx + 1} of ${TIMELINE_STEPS.length}`}
        {exception ? ` · ${statusLabel(exception)}` : ''}
      </span>
      <LiquidBar value={stagePct} tone={exception ? 'danger' : finished ? 'ok' : 'accent'} label="Shipment stage progress" />
    </div>
    <div className="lg-steps" aria-label="Shipment progress">
      {TIMELINE_STEPS.map((code, i) => {
        const state = i < idx || (i === idx && finished) ? 'done' : i === idx ? 'current' : 'pending';
        const label = code === 'goods_received' && status === 'partially_received' ? 'Partially Received' : statusLabel(code);
        const at = when(code);
        return (
          <div key={code} className={`lg-step ${state}`}>
            <span className="lg-step-dot">{state === 'done' ? '✓' : i + 1}</span>
            <span className="lg-step-label">{label}</span>
            <span className="lg-step-time">{at ? fmtDateTime(at) : state === 'current' ? 'Current' : state === 'pending' ? 'Pending' : ''}</span>
          </div>
        );
      })}
      {exception && <div className="lg-step-exception">⚠ {statusLabel(exception)}</div>}
    </div>
    </>
  );
}

export default function TrackingDetail() {
  const { id } = useParams();
  const { can } = useLogistics();
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ status: '', location: '', remarks: '', eventTime: '', confirmDelivery: false });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const [docType, setDocType] = useState('other');

  const load = useCallback(() => {
    api.get(`/logistics/tracking/${id}`).then((r) => { setD(r.data); setError(''); }).catch((e) => setError(errMsg(e)));
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['lr_tracking', 'receipts'], load);

  if (error) return <div className="lg-error">{error}</div>;
  if (!d) return <div className="lg-skeleton" style={{ height: 420 }} />;
  const t = d.data;
  const terminal = TERMINAL.includes(t.current_status);
  const active = t.record_state === 'active';
  const canReceive = can.receive && active && !terminal;

  const submitStatus = async (e) => {
    e.preventDefault();
    if (!form.status) return;
    setBusy('status'); setMsg(null);
    try {
      await api.post(`/logistics/tracking/${id}/status`, {
        status: form.status, location: form.location || null, remarks: form.remarks || null,
        eventTime: form.eventTime ? new Date(form.eventTime).toISOString() : null, confirmDelivery: form.confirmDelivery,
      });
      setForm({ status: '', location: '', remarks: '', eventTime: '', confirmDelivery: false });
      setMsg({ ok: true, text: 'Status updated.' });
      load();
    } catch (err) { setMsg({ ok: false, text: errMsg(err) }); } finally { setBusy(''); }
  };
  const sync = async () => {
    setBusy('sync'); setMsg(null);
    try {
      const r = await api.post(`/logistics/tracking/${id}/sync`);
      setMsg({ ok: r.data.ok, text: r.data.message, portal: r.data.portalUrl });
      load();
    } catch (err) { setMsg({ ok: false, text: errMsg(err) }); } finally { setBusy(''); }
  };
  const upload = async (files) => {
    if (!files.length) return;
    setBusy('upload');
    try {
      const fd = new FormData();
      fd.append('docType', docType);
      for (const f of files) fd.append('files', f);
      await api.post(`/logistics/tracking/${id}/documents`, fd);
      load();
    } catch (err) { setMsg({ ok: false, text: errMsg(err, 'Upload failed') }); } finally { setBusy(''); }
  };

  const events = [...d.events].reverse();
  const docById = Object.fromEntries(d.documents.map((x) => [x.id, x]));
  const apiMode = t.integration_type === 'rest_api' || t.integration_type === 'webhook';

  return (
    <div className="lg-detail">
      <div className="lg-form-head">
        <div>
          <h2>{t.lr_number ? `LR ${t.lr_number}` : 'LR number pending'} <StatusBadge status={t.current_status} overdue={t.is_overdue} /></h2>
          <div className="lg-form-meta">
            <span className="mono lg-code">{t.tracking_code}</span>
            <LocationPill code={t.destination_store} />
            {!active && <span className="lg-badge tone-amber">Draft</span>}
            {t.current_location && <span className="muted">📍 {t.current_location}</span>}
            <span className="muted">Updated {fmtDateTime(t.updated_at)}{t.updated_by_name ? ` by ${t.updated_by_name}` : ''}</span>
          </div>
        </div>
        <div className="lg-form-head-right">
          {can.manage && !terminal && <Link className="btn sm" to={`/lr-tracking/t/${t.id}/edit`}>Edit details</Link>}
          {canReceive && <Link className="btn sm primary" to={`/lr-tracking/t/${t.id}/receive`}>Record Goods Received</Link>}
        </div>
      </div>

      <div className="card"><Timeline status={t.current_status} events={d.events} /></div>

      <div className="lg-two-col">
        <div className="card">
          <h3 className="card-title">Shipment</h3>
          <dl className="lg-dl">
            <dt>Purchase order</dt><dd>{t.po_id ? <Link to={`/purchase-orders/${t.po_id}`} className="mono">{t.po_number}</Link> : '—'}{t.po_date ? ` · ${fmtDate(t.po_date)}` : ''}</dd>
            <dt>Supplier</dt><dd>{t.supplier_company || t.supplier_name || '—'}{t.supplier_code ? ` (${t.supplier_code})` : ''}{t.supplier_mobile ? ` · ${t.supplier_mobile}` : ''}</dd>
            <dt>Department / Section</dt><dd>{[t.department_name, t.section_name].filter(Boolean).join(' / ') || '—'}</dd>
            <dt>Transporter</dt><dd>{t.transporter_name || '—'}{t.transport_company ? ` · ${t.transport_company}` : ''}{t.transporter_contact ? ` · ${t.transporter_contact}` : ''}</dd>
            <dt>Driver / Vehicle</dt><dd>{[t.driver_name, t.vehicle_number].filter(Boolean).join(' · ') || '—'}{t.transport_mode ? ` · ${t.transport_mode.replace('_', ' ')}` : ''}</dd>
            <dt>LR / Tracking no.</dt><dd>{t.lr_number || '—'}{t.lr_date ? ` (${fmtDate(t.lr_date)})` : ''}{t.tracking_number ? ` · ${t.tracking_number}` : ''}</dd>
            <dt>Invoice / E-way bill</dt><dd>{[t.invoice_number, t.eway_bill_number].filter(Boolean).join(' · ') || '—'}</dd>
            <dt>Route</dt><dd>{t.dispatch_location || t.origin || '—'} → {t.destination_location || t.destination_store}</dd>
            <dt>Dispatched / Expected</dt><dd>{fmtDate(t.dispatch_date)} → <span className={t.is_overdue ? 'lg-overdue' : ''}>{fmtDate(t.expected_delivery_date)}</span></dd>
            <dt>Packages / Qty / Weight</dt><dd>{t.package_count ?? '—'} pkgs · {t.total_quantity != null ? `${fmtNum(t.total_quantity)} pcs` : '—'} · {t.total_weight_kg != null ? `${t.total_weight_kg} kg` : '—'}</dd>
            <dt>Shipping charges / PO value</dt><dd>{fmtMoney(t.shipping_charges)} · {fmtMoney(t.po_value)}</dd>
            <dt>Delivery</dt><dd>{t.transporter_delivered_at ? fmtDateTime(t.transporter_delivered_at) : '—'}{t.delivery_confirmed_by_name ? ` · confirmed by ${t.delivery_confirmed_by_name}` : ''}</dd>
            <dt>Store receipt</dt><dd>{t.store_received_status?.replace(/_/g, ' ')}{t.store_received_at ? ` · ${fmtDateTime(t.store_received_at)}` : ''}</dd>
            <dt>Created</dt><dd>{fmtDateTime(t.created_at)}{t.created_by_name ? ` by ${t.created_by_name}` : ''}</dd>
            {t.notes && <><dt>Remarks</dt><dd>{t.notes}</dd></>}
          </dl>
        </div>

        <div className="card">
          <h3 className="card-title">Live tracking</h3>
          {apiMode ? (
            <p className="lg-small">Automatic tracking via <strong>{t.transporter_display_name || t.transporter_name}</strong> API{t.integration_type === 'webhook' ? ' (webhook)' : ''}.
              Last sync: {t.last_sync_at ? fmtDateTime(t.last_sync_at) : 'not yet'}{t.sync_status === 'failed' ? <span className="lg-overdue"> — failed: {t.sync_error}</span> : ''}</p>
          ) : (
            <p className="lg-small lg-manual">Manual-update mode: {t.transporter_name || 'this transporter'} has no tracking integration configured. Authorized users update the status below{t.portal_url ? '; use the transporter portal to check the latest position' : ''}.</p>
          )}
          <div className="lg-actions-row">
            {can.manage && active && <button className="btn sm" onClick={sync} disabled={busy === 'sync'}>{busy === 'sync' ? 'Checking…' : '↻ Check transporter now'}</button>}
            {t.portal_url && <a className="btn sm ghost" href={t.portal_url} target="_blank" rel="noreferrer">Open transporter portal ↗</a>}
          </div>
          {msg && <div className={msg.ok ? 'lg-note' : 'lg-error'}>{msg.text}</div>}

          {can.manage && active && !terminal && (
            <form className="lg-status-form" onSubmit={submitStatus}>
              <h4>Update status</h4>
              <select required value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value, confirmDelivery: false })}>
                <option value="">Choose new status…</option>
                {MANUAL_STATUSES.filter((s) => s !== t.current_status)
                  .filter((s) => s !== 'completed' || ['goods_received', 'partially_received'].includes(t.current_status))
                  .filter((s) => s !== 'delivered' || can.confirmDelivery)
                  .map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
              </select>
              <input placeholder="Current location (e.g. Hubballi hub)" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
              <input type="datetime-local" value={form.eventTime} max={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)}
                onChange={(e) => setForm({ ...form, eventTime: e.target.value })} title="When it happened (leave empty for now)" />
              <textarea rows={2} placeholder="Remarks" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} />
              {form.status === 'delivered' && (
                <label className="lg-check">
                  <input type="checkbox" checked={form.confirmDelivery} onChange={(e) => setForm({ ...form, confirmDelivery: e.target.checked })} />
                  I confirm the delivery is verified (delivery receipt / POD seen). Upload the delivery receipt under Documents.
                </label>
              )}
              <button className="btn primary sm" disabled={busy === 'status' || (form.status === 'delivered' && !form.confirmDelivery)}>{busy === 'status' ? 'Saving…' : 'Save status'}</button>
              <span className="muted lg-small">Saved immediately with date, time and your name.</span>
            </form>
          )}
        </div>
      </div>

      <div className="card">
        <h3 className="card-title">Tracking history</h3>
        <div className="lg-table-wrap">
          <table className="grid lg-table">
            <thead><tr><th>Date</th><th>Time</th><th>Status</th><th>Location</th><th>Previous</th><th>Remarks</th><th>Updated by</th><th>Document</th></tr></thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td>{fmtDate(e.event_time)}</td>
                  <td>{new Date(e.event_time).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</td>
                  <td>{e.status_code ? <StatusBadge status={e.status_code} /> : e.status}</td>
                  <td>{e.location || '—'}</td>
                  <td className="muted lg-small">{[e.previous_status && statusLabel(e.previous_status), e.previous_location].filter(Boolean).join(' · ') || '—'}</td>
                  <td>{e.remarks || '—'}</td>
                  <td>{e.updated_by || SOURCE_LABEL[e.source] || e.source}<div className="muted lg-small">{SOURCE_LABEL[e.source] || e.source}{e.source !== 'manual_update' && t.transporter_name ? ` · ${t.transporter_name}` : ''}</div></td>
                  <td>{e.document_id && docById[e.document_id] ? <a href={assetUrl(docById[e.document_id].file_url)} target="_blank" rel="noreferrer">View</a> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="lg-two-col">
        <div className="card">
          <h3 className="card-title">Documents ({d.documents.length})</h3>
          {d.documents.length === 0 ? <p className="muted">No documents yet.</p> : (
            <ul className="lg-doc-list">
              {d.documents.map((x) => (
                <li key={x.id}>
                  <span className="lg-badge tone-slate">{docTypeLabel(x.doc_type)}</span>
                  <a href={assetUrl(x.file_url)} target="_blank" rel="noreferrer">{x.original_filename}</a>
                  <span className="muted lg-small">{fmtDateTime(x.created_at)}{x.uploaded_by ? ` · ${x.uploaded_by}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
          {can.manage && !terminal && (
            <div className="lg-actions-row">
              <select value={docType} onChange={(e) => setDocType(e.target.value)} aria-label="Document type">
                {DOC_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
              <label className="btn sm">{busy === 'upload' ? 'Uploading…' : '+ Upload'}
                <input type="file" multiple hidden accept={ACCEPT_DOCS} onChange={(e) => { upload([...e.target.files]); e.target.value = ''; }} />
              </label>
            </div>
          )}
        </div>
        <div className="card">
          <h3 className="card-title">Goods received</h3>
          {d.receipts.length === 0 && d.shipmentReceipts.length === 0 ? <p className="muted">Not received yet.</p> : (
            <ul className="lg-feed">
              {d.receipts.map((r) => (
                <li key={r.id}><strong>{r.receipt_number}</strong> — received {r.received_qty}, accepted {r.accepted_qty}{r.damaged_qty ? `, damaged ${r.damaged_qty}` : ''}{r.rejected_qty ? `, rejected ${r.rejected_qty}` : ''}
                  <span className="muted">{fmtDateTime(r.created_at)} · {r.received_by_name}</span></li>
              ))}
              {d.shipmentReceipts.map((r) => (
                <li key={r.id}>Packages {r.packages_received}/{r.packages_expected}{r.packages_damaged ? `, damaged ${r.packages_damaged}` : ''}{r.packages_missing ? `, missing ${r.packages_missing}` : ''} · {r.condition_status}{r.pod_number ? ` · POD ${r.pod_number}` : ''}
                  <span className="muted">{fmtDateTime(r.received_at)} · {r.receiving_employee_name}{r.remarks ? ` · ${r.remarks}` : ''}</span></li>
              ))}
            </ul>
          )}
          {d.items.length > 0 && (
            <table className="grid lg-items" style={{ marginTop: 10 }}>
              <thead><tr><th>Product</th><th className="num">Ordered</th><th className="num">Accepted</th><th className="num">Pending</th></tr></thead>
              <tbody>{d.items.map((i) => <tr key={i.po_item_id}><td>{i.product_name} <span className="mono muted lg-small">{i.sku}</span></td><td className="num">{i.ordered_qty}</td><td className="num">{i.accepted_qty}</td><td className="num">{i.pending_qty}</td></tr>)}</tbody>
            </table>
          )}
          {canReceive && <Link className="btn sm primary" style={{ marginTop: 10 }} to={`/lr-tracking/t/${t.id}/receive`}>Record Goods Received</Link>}
        </div>
      </div>

      {d.syncLogs.length > 0 && (
        <div className="card">
          <h3 className="card-title">Transporter sync log</h3>
          <ul className="lg-feed">
            {d.syncLogs.map((l) => (
              <li key={l.id}><strong>{l.status.replace(/_/g, ' ')}</strong> · {l.sync_type.replace(/_/g, ' ')}{l.error_message ? ` — ${l.error_message}` : ''}<span className="muted">{fmtDateTime(l.created_at)} · {l.duration_ms} ms</span></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
