import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api.js';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { CardSkeleton } from './Skeletons.jsx';

// Purchase-order status cards. Every card is one click to the matching filtered
// register; `filter` becomes the register's query string (status may be a
// comma-separated list).
export const PO_SUMMARY_CARDS = [
  { key: 'total', title: 'Total Orders', note: 'All statuses', filter: {}, tone: 'info' },
  { key: 'draft', title: 'Draft', note: 'Saved, not yet submitted', filter: { status: 'draft' } },
  { key: 'submitted', title: 'Submitted', note: 'Awaiting review', filter: { status: 'submitted' }, tone: 'info' },
  { key: 'pending_approval', title: 'Pending Approval', note: 'Submitted / under review', filter: { status: 'submitted,under_review' }, tone: 'warn' },
  { key: 'approved', title: 'Approved', note: 'Ready to send', filter: { status: 'approved' }, tone: 'ok' },
  { key: 'rejected', title: 'Rejected', note: 'Returned to correct', filter: { rejected: '1' }, tone: 'bad' },
  { key: 'issued', title: 'Sent to Supplier', note: 'Issued, awaiting goods', filter: { status: 'issued' }, tone: 'info' },
  { key: 'partially_received', title: 'Partially Received', note: 'Some goods received', filter: { status: 'partially_received' }, tone: 'warn' },
  { key: 'received', title: 'Fully Received', note: 'All goods received', filter: { status: 'received' }, tone: 'ok' },
  { key: 'closed', title: 'Closed', note: 'Completed orders', filter: { status: 'closed' } },
  { key: 'cancelled', title: 'Cancelled', note: 'Cancelled orders', filter: { status: 'cancelled' }, tone: 'bad' },
  { key: 'overdue', title: 'Overdue', note: 'Past expected delivery', filter: { overdue: '1' }, tone: 'bad' },
];

export const inr = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

export function cardHref(card, extra = {}) {
  const q = new URLSearchParams();
  Object.entries({ ...extra, ...card.filter }).forEach(([k, v]) => { if (v) q.set(k, v); });
  const s = q.toString();
  return `/purchase-orders${s ? `?${s}` : ''}`;
}

/**
 * Self-loading status summary for the dashboard. `params` narrows the scope
 * (from / to / sectionId …) and is carried into each card's link.
 */
export default function POStatusSummary({ params = {}, title = 'Purchase Order Status' }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const key = JSON.stringify(params);

  const load = useCallback(() => {
    api.get('/purchase-orders/summary', { params: JSON.parse(key) })
      .then((r) => { setData(r.data.data || {}); setFailed(false); })
      .catch(() => setFailed(true));
  }, [key]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['purchase_orders', 'approvals', 'receipts'], load);

  return (
    <section className="card po-status-panel" aria-label={title}>
      <div className="po-status-head">
        <h3>{title}</h3>
        <Link to="/purchase-orders" className="btn sm">Open Purchase Orders →</Link>
      </div>
      {failed && !data && <div className="muted">Purchase-order summary is unavailable right now.</div>}
      {!data && !failed && <CardSkeleton count={6} height={70} />}
      {data && (
        <div className="po-status-strip">
          {PO_SUMMARY_CARDS.map((card) => (
            <Link key={card.key} to={cardHref(card, JSON.parse(key))} className={`po-status-pill ${card.tone || ''}`} title={card.note}>
              <div className="po-status-pill-top">
                <span>{card.title}</span>
                <span className="po-status-dot" />
              </div>
              <div className="po-status-pill-val">{data[card.key] ?? 0}</div>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
