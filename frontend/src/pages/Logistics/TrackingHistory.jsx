import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import { useDebounce } from '../../hooks/useDebounce.js';
import { useLogistics, fmtDateTime, errMsg } from './logistics.js';
import { StatusBadge, Pager, EmptyState } from './LogisticsUI.jsx';

const SOURCE = { manual_update: 'Manual', transporter_api: 'Transporter API', webhook: 'Webhook', store_receiving: 'Store receiving', ocr_booking: 'LR scan', audit: 'Audit' };
const ACTION = {
  create_draft: 'Draft created', create_lr: 'LR created', update_fields: 'Details changed', status_change: 'Status changed',
  confirm_delivery: 'Delivery confirmed', upload_document: 'Document uploaded', remove_document: 'Document removed', goods_received: 'Goods received',
};

function auditDetail(raw) {
  let d; try { d = JSON.parse(raw); } catch { return raw; }
  if (!d || typeof d !== 'object') return raw;
  if (d.from && d.to && !d.from.from) return `${d.from} → ${d.to}${d.location ? ` @ ${d.location}` : ''}`;
  return Object.entries(d).slice(0, 6).map(([k, v]) => (v && typeof v === 'object' && 'to' in v ? `${k}: ${v.from ?? '—'} → ${v.to ?? '—'}` : `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)).join(' · ');
}

export default function TrackingHistory() {
  const { location } = useLogistics();
  const [kind, setKind] = useState('events');
  const [q, setQ] = useState('');
  const dq = useDebounce(q, 400);
  const [range, setRange] = useState({ from: '', to: '' });
  const [page, setPage] = useState(1);
  const [res, setRes] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.get('/logistics/history', { params: { location, kind, q: dq || undefined, from: range.from || undefined, to: range.to || undefined, page } })
      .then((r) => { setRes(r.data); setError(''); }).catch((e) => setError(errMsg(e)));
  }, [location, kind, dq, range, page]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [kind, dq, range, location]);
  useLiveRefresh(['lr_tracking'], load);

  return (
    <div>
      <div className="lg-section-head">
        <div><h2>Tracking History</h2><span className="muted">Every status change and every change made to a shipment — permanent record</span></div>
      </div>
      <div className="lg-filters">
        <div className="lg-tabs">
          <button type="button" className={kind === 'events' ? 'active' : ''} onClick={() => setKind('events')}>Status timeline</button>
          <button type="button" className={kind === 'audit' ? 'active' : ''} onClick={() => setKind('audit')}>Audit trail</button>
        </div>
        <input className="lg-search" placeholder="LR, tracking ID or PO…" value={q} onChange={(e) => setQ(e.target.value)} />
        <input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
        <input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
      </div>
      {error && <div className="lg-error">{error}</div>}
      {!res ? <div className="lg-skeleton" style={{ height: 300 }} /> : res.data.length === 0 ? <div className="card"><EmptyState title="No history found" /></div> : (
        <>
          <div className="lg-table-wrap card" style={{ padding: 0 }}>
            <table className="grid lg-table">
              <thead><tr><th>When</th><th>Shipment</th><th>{kind === 'audit' ? 'Action' : 'Status'}</th>{kind === 'events' && <th>Previous → Location</th>}<th>Details</th><th>By</th></tr></thead>
              <tbody>
                {res.data.map((x) => (
                  <tr key={x.id}>
                    <td className="lg-small">{fmtDateTime(x.at)}</td>
                    <td><Link to={`/lr-tracking/t/${x.lr_tracking_id}`}>{x.lr_number || x.tracking_code}</Link><div className="muted lg-small">{x.destination_store}{x.po_number ? ` · ${x.po_number}` : ''}</div></td>
                    <td>{kind === 'audit' ? (ACTION[x.title] || x.title.replace(/_/g, ' ')) : (x.status_code ? <StatusBadge status={x.status_code} /> : x.title)}</td>
                    {kind === 'events' && <td className="lg-small">{x.previous_label || '—'}{x.location ? ` → ${x.location}` : ''}</td>}
                    <td className="lg-small">{kind === 'audit' ? auditDetail(x.detail) : (x.detail || '—')}</td>
                    <td className="lg-small">{x.user_name || SOURCE[x.source] || x.source}{x.user_name && kind === 'events' ? <div className="muted">{SOURCE[x.source]}</div> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={res.page} totalPages={res.totalPages} total={res.total} onPage={setPage} />
        </>
      )}
    </div>
  );
}
