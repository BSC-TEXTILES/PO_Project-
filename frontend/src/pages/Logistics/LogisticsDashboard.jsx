import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import { useLogistics, fmtMoney, fmtNum, fmtDate, fmtDateTime, errMsg, LOCATION_META } from './logistics.js';
import { StatusBadge, EmptyState } from './LogisticsUI.jsx';

// Primary 6 KPI cards (compact 6-column row)
const PRIMARY_CARDS = [
  { key: 'totalShipments', label: 'Total Shipments', to: 'all', sub: (c) => `${fmtNum(c.totalLr)} LR entries` },
  { key: 'pendingDispatch', label: 'Pending Dispatch', to: 'pending-dispatch', tone: 'slate', sub: () => 'Awaiting carrier pickup' },
  { key: 'dispatched', label: 'Dispatched', to: 'all?group=dispatched&title=Dispatched', tone: 'info', sub: () => 'Left consignor origin' },
  { key: 'inTransit', label: 'In Transit', to: 'in-transit', tone: 'info', sub: (c) => `${fmtNum(c.goodsInTransitQty)} pcs in transit` },
  { key: 'delivered', label: 'Delivered', to: 'delivered', tone: 'ok', sub: (c) => `${fmtNum(c.fullyReceived)} fully received` },
  { key: 'delayed', label: 'Delayed', to: 'delayed', tone: 'danger', sub: () => 'Past expected delivery' },
];

const SECONDARY_METRICS = [
  { key: 'pendingReceipt', label: 'Pending Store Receipt', to: 'all?group=delivered&title=Pending Goods Receipt', tone: 'warn' },
  { key: 'outForDelivery', label: 'Out for Delivery', to: 'out-for-delivery', tone: 'info' },
  { key: 'partiallyReceived', label: 'Partially Received', to: 'all?group=partially_received&title=Partially Received', tone: 'warn' },
  { key: 'fullyReceived', label: 'Fully Received', to: 'all?group=fully_received&title=Fully Received', tone: 'ok' },
  { key: 'totalPoValue', label: 'Total PO Value', to: 'reports?type=po_wise', money: true },
  { key: 'drafts', label: 'Auto-saved Drafts', to: 'new' },
];

export default function LogisticsDashboard() {
  const { location, setLocation, canAll } = useLogistics();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [shipments, setShipments] = useState([]);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    if (!location) return;
    Promise.all([
      api.get('/logistics/dashboard', { params: { location } }),
      api.get('/logistics/tracking', { params: { location, page: 1, pageSize: 10 } }),
    ])
      .then(([dashRes, listRes]) => {
        setData(dashRes.data);
        setShipments(listRes.data?.data || []);
        setError('');
      })
      .catch((e) => setError(errMsg(e)));
  }, [location]);
  useEffect(() => { setData(null); load(); }, [load]);
  useLiveRefresh(['lr_tracking', 'purchase_orders', 'receipts'], load);

  if (error) return <div className="lg-error">{error}</div>;
  if (!data) return <div className="ent-kpi-grid">{PRIMARY_CARDS.map((c) => <div key={c.key} className="ent-kpi-card lg-skeleton" style={{ height: 88 }} />)}</div>;
  const c = data.cards;

  return (
    <div>
      <div className="lg-section-head">
        <h2>Logistics Overview — {LOCATION_META[location]?.name || location}</h2>
        <span className="muted">Updated {fmtDateTime(data.generatedAt)} · refreshes live</span>
      </div>

      {/* Primary 6-Card Shipment Summary */}
      <div className="ent-kpi-grid">
        {PRIMARY_CARDS.map((card) => (
          <button key={card.key} type="button" className={`ent-kpi-card ${card.tone || ''}`} style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => navigate(`/lr-tracking/${card.to}`)}>
            <span className="ent-kpi-label">{card.label}</span>
            <span className="ent-kpi-val">{fmtNum(c[card.key])}</span>
            {card.sub && <span className="ent-kpi-sub">{card.sub(c)}</span>}
          </button>
        ))}
      </div>

      {/* Secondary Summary Strip */}
      <div className="card" style={{ marginBottom: 16, padding: '12px 16px' }}>
        <div className="po-status-strip">
          {SECONDARY_METRICS.map((m) => (
            <Link key={m.key} to={`/lr-tracking/${m.to}`} className={`po-status-pill ${m.tone || ''}`}>
              <div className="po-status-pill-top">
                <span>{m.label}</span>
                <span className="po-status-dot" />
              </div>
              <div className="po-status-pill-val">{m.money ? fmtMoney(c[m.key]) : fmtNum(c[m.key])}</div>
            </Link>
          ))}
        </div>
      </div>

      {c.expectedToday > 0 && (
        <div className="lg-note">📦 {c.expectedToday} shipment(s) expected today. <Link to="/lr-tracking/all?sort=expected&title=Expected deliveries">View by expected date →</Link></div>
      )}

      {/* Primary Working Table: Recent & Active Shipments */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span>Active &amp; Recent Shipments</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <Link to="/lr-tracking/scan" className="btn sm">Upload LR</Link>
            <Link to="/lr-tracking/all" className="btn sm primary">View All Shipments →</Link>
          </div>
        </div>
        <div className="lg-table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>LR Number</th>
                <th>Tracking #</th>
                <th>PO Number</th>
                <th>Supplier</th>
                <th>Transporter</th>
                <th>Destination</th>
                <th>Dispatch Date</th>
                <th>Expected Delivery</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {shipments.map((s) => (
                <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => navigate(`/lr-tracking/t/${s.id}`)}>
                  <td className="mono"><strong>{s.lr_number || '—'}</strong></td>
                  <td className="mono muted">{s.tracking_code || '—'}</td>
                  <td className="mono">{s.po_number || '—'}</td>
                  <td>{s.supplier_name || '—'}</td>
                  <td>{s.transporter_name || s.transporter_code || '—'}</td>
                  <td><span className="chip">{s.destination_store || '—'}</span></td>
                  <td>{s.dispatch_date ? fmtDate(s.dispatch_date) : '—'}</td>
                  <td>{s.expected_delivery_date ? fmtDate(s.expected_delivery_date) : '—'}</td>
                  <td><StatusBadge status={s.current_status} /></td>
                  <td><Link to={`/lr-tracking/t/${s.id}`} className="btn sm ghost" onClick={(e) => e.stopPropagation()}>Details →</Link></td>
                </tr>
              ))}
              {!shipments.length && (
                <tr>
                  <td colSpan={10} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                    No LR shipments recorded for this location yet. Upload an LR document or create a tracking entry when a PO is dispatched.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="lg-two-col">
        <div className="card">
          <h3 className="card-title">Status breakdown</h3>
          {data.byStatus.length === 0 ? <EmptyState title="No shipments yet">Create the first tracking entry or upload an LR document.</EmptyState> : (
            <div className="lg-bars">
              {[...data.byStatus].sort((a, b) => b.count - a.count).map((s) => {
                const pct = Math.round((s.count / Math.max(1, c.totalShipments)) * 100);
                return (
                  <Link key={s.status} to={`/lr-tracking/all?status=${s.status}&title=${encodeURIComponent(s.label)}`} className="lg-bar-row">
                    <span className="lg-bar-label"><StatusBadge status={s.status} /></span>
                    <span className="lg-bar"><span style={{ width: `${Math.max(pct, 2)}%` }} /></span>
                    <span className="lg-bar-num">{s.count}</span>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
        <div className="card">
          <h3 className="card-title">Latest tracking updates</h3>
          {data.recentEvents.length === 0 ? <p className="muted">No updates yet.</p> : (
            <ul className="lg-feed">
              {data.recentEvents.map((e) => (
                <li key={e.id}>
                  <Link to={`/lr-tracking/t/${e.tracking_id}`}>
                    <strong>{e.lr_number || e.tracking_code}</strong> — {e.status}
                    {e.location ? ` · ${e.location}` : ''}
                  </Link>
                  <span className="muted">{fmtDateTime(e.event_time)}{e.updated_by ? ` · ${e.updated_by}` : e.source === 'transporter_api' ? ' · transporter API' : e.source === 'webhook' ? ' · transporter webhook' : ''}{location === 'ALL' ? ` · ${e.destination_store}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {data.byLocation?.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3 className="card-title">Location-wise Logistics</h3>
          <div className="lg-table-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th>Location</th>
                  <th className="num">Total Shipments</th>
                  <th className="num">In Transit</th>
                  <th className="num">Delivered</th>
                  <th className="num">Delayed</th>
                  <th className="num">Pending Receipt</th>
                  <th>Filter</th>
                </tr>
              </thead>
              <tbody>
                {data.byLocation.map((l) => (
                  <tr key={l.code}>
                    <td><strong>{l.code}</strong> · {LOCATION_META[l.code]?.name || l.code}</td>
                    <td className="num">{l.total}</td>
                    <td className="num">{l.inTransit}</td>
                    <td className="num">{l.delivered}</td>
                    <td className="num">{l.delayed}</td>
                    <td className="num">{l.pendingReceipt}</td>
                    <td>
                      {(canAll || location === l.code) && (
                        <button type="button" className="btn sm ghost" onClick={() => setLocation(l.code)}>
                          {location === l.code ? 'Selected' : 'Select →'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
