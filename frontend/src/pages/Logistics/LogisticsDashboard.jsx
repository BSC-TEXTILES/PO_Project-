import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import { useLogistics, fmtMoney, fmtNum, fmtDateTime, errMsg, LOCATION_META } from './logistics.js';
import { StatusBadge, EmptyState } from './LogisticsUI.jsx';

// Every card opens the matching, pre-filtered list.
const CARDS = [
  { key: 'totalShipments', label: 'Total Shipments', to: 'all' },
  { key: 'totalLr', label: 'Total LR Entries', to: 'all' },
  { key: 'pendingDispatch', label: 'Pending Dispatch', to: 'pending-dispatch', tone: 'slate' },
  { key: 'dispatched', label: 'Dispatched', to: 'all?group=dispatched&title=Dispatched', tone: 'blue' },
  { key: 'inTransit', label: 'In Transit', to: 'in-transit', tone: 'blue' },
  { key: 'outForDelivery', label: 'Out for Delivery', to: 'out-for-delivery', tone: 'indigo' },
  { key: 'delivered', label: 'Delivered', to: 'delivered', tone: 'teal' },
  { key: 'delayed', label: 'Delayed', to: 'delayed', tone: 'red' },
  { key: 'partiallyReceived', label: 'Partially Received', to: 'all?group=partially_received&title=Partially Received', tone: 'amber' },
  { key: 'fullyReceived', label: 'Fully Received', to: 'all?group=fully_received&title=Fully Received', tone: 'green' },
  { key: 'pendingReceipt', label: 'Pending Goods Receipt', to: 'all?group=delivered&title=Pending Goods Receipt', tone: 'amber' },
  { key: 'totalPoValue', label: 'Total PO Value', to: 'reports?type=po_wise', money: true },
  { key: 'goodsInTransitQty', label: 'Goods in Transit (pcs)', to: 'in-transit', sub: (c) => `${fmtNum(c.goodsInTransitShipments)} shipment(s)`, tone: 'blue' },
  { key: 'drafts', label: 'Unfinished Drafts', to: 'new', sub: () => 'auto-saved, not yet active' },
];

export default function LogisticsDashboard() {
  const { location } = useLogistics();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    if (!location) return;
    api.get('/logistics/dashboard', { params: { location } })
      .then((r) => { setData(r.data); setError(''); })
      .catch((e) => setError(errMsg(e)));
  }, [location]);
  useEffect(() => { setData(null); load(); }, [load]);
  useLiveRefresh(['lr_tracking', 'purchase_orders', 'receipts'], load);

  if (error) return <div className="lg-error">{error}</div>;
  if (!data) return <div className="lg-cards">{CARDS.map((c) => <div key={c.key} className="lg-card lg-skeleton" style={{ height: 92 }} />)}</div>;
  const c = data.cards;

  return (
    <div>
      <div className="lg-section-head">
        <h2>Logistics Dashboard — {LOCATION_META[location]?.name || location}</h2>
        <span className="muted">Updated {fmtDateTime(data.generatedAt)} · refreshes live</span>
      </div>
      <div className="lg-cards">
        {CARDS.map((card) => (
          <button key={card.key} type="button" className={`lg-card tone-${card.tone || 'none'}`} onClick={() => navigate(`/lr-tracking/${card.to}`)}>
            <span className="lg-card-label">{card.label}</span>
            <span className="lg-card-value">{card.money ? fmtMoney(c[card.key]) : fmtNum(c[card.key])}</span>
            {card.sub && <span className="lg-card-sub">{card.sub(c)}</span>}
          </button>
        ))}
      </div>
      {c.expectedToday > 0 && (
        <div className="lg-note">📦 {c.expectedToday} shipment(s) expected today. <Link to="/lr-tracking/all?sort=expected&title=Expected deliveries">View by expected date →</Link></div>
      )}

      <div className="lg-two-col">
        <div className="card">
          <h3 className="card-title">Status breakdown</h3>
          {data.byStatus.length === 0 ? <EmptyState title="No shipments yet">Create the first tracking entry for this location.</EmptyState> : (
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

      {location === 'ALL' && data.byLocation.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3 className="card-title">By location</h3>
          <div className="lg-table-wrap">
            <table className="grid">
              <thead><tr><th>Location</th><th className="num">Shipments</th><th className="num">In transit</th><th className="num">Delivered</th><th className="num">Delayed</th><th className="num">Pending receipt</th></tr></thead>
              <tbody>
                {data.byLocation.map((l) => (
                  <tr key={l.code}>
                    <td><strong>{l.code}</strong> · {LOCATION_META[l.code]?.name}</td>
                    <td className="num">{l.total}</td><td className="num">{l.inTransit}</td><td className="num">{l.delivered}</td>
                    <td className="num">{l.delayed}</td><td className="num">{l.pendingReceipt}</td>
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
