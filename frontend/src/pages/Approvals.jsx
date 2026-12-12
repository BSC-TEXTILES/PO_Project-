import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import api, { errMessage } from '../api.js';
import Modal from '../components/Modal.jsx';
import { Money } from '../components/DataTable.jsx';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';

export default function Approvals() {
  const [queue, setQueue] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [acting, setActing] = useState(null); // {poId, poNumber, action}
  const [comments, setComments] = useState('');
  const [busy, setBusy] = useState(false);
  // Vendor recommendations (sourcing) waiting at my approval level.
  const [recs, setRecs] = useState(null);

  const load = useCallback(() => {
    setLoading(true);
    api.get('/approvals/queue')
      .then((r) => setQueue(r.data.data || []))
      .catch((e) => setError(errMessage(e)))
      .finally(() => setLoading(false));
    api.get('/requisitions/approvals/queue')
      .then((r) => setRecs(r.data.data || []))
      .catch(() => setRecs([]));
  }, []);
  useEffect(load, [load]);
  useLiveRefresh(['purchase_orders', 'requisitions', 'approvals'], load);

  async function act() {
    setBusy(true);
    try {
      await api.post(`/purchase-orders/${acting.poId}/approval-action`, { action: acting.action, comments });
      setActing(null); setComments('');
      load();
    } catch (e) {
      setError(errMessage(e));
    } finally { setBusy(false); }
  }

  function openAction(poId, poNumber, action) { setActing({ poId, poNumber, action }); setComments(''); setError(''); }

  return (
    <div className="page">
      <h1 className="page-title">Approval Queue</h1>
      <p className="page-sub">Open approval instances at your authorized level, oldest first (AP-01)</p>
      {error && <div className="alert error">{error}</div>}

      <div className="panel">
        {loading && !queue.length ? (
          <TableSkeleton rows={5} columns={8} />
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>PO</th><th>Division</th><th>Section</th><th>Supplier</th><th>By</th>
                <th className="num">Value</th><th>Level</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {queue.map((q) => (
                <tr key={q.instance_id}>
                  <td><Link className="mono" to={`/purchase-orders/${q.po_id}`}>{q.po_number}</Link></td>
                  <td>{q.division_name}</td>
                  <td>{q.section_name}</td>
                  <td>{q.supplier_name}</td>
                  <td>{q.created_by_name}</td>
                  <td className="num"><Money value={q.grand_total} /></td>
                  <td>L{q.current_level}{q.approver_role_code ? ` · ${q.approver_role_code}` : ' · exception'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn sm ok" onClick={() => openAction(q.po_id, q.po_number, 'approved')}>Approve</button>{' '}
                    <button className="btn sm danger" onClick={() => openAction(q.po_id, q.po_number, 'rejected')}>Reject</button>{' '}
                    <button className="btn sm" onClick={() => openAction(q.po_id, q.po_number, 'send_back')}>Send Back</button>{' '}
                    <button className="btn sm" onClick={() => openAction(q.po_id, q.po_number, 'hold')}>Hold</button>
                  </td>
                </tr>
              ))}
              {!queue.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: '24px 0' }}>Queue is clear — nothing awaiting your decision.</td></tr>}
            </tbody>
          </table>
        )}
      </div>

      <h2 className="page-title" style={{ fontSize: 18, marginTop: 8 }}>Vendor recommendations</h2>
      <p className="page-sub">Quotation awards waiting for your level. Open one to see the full price comparison before deciding.</p>
      <div className="panel">
        {recs === null ? <TableSkeleton rows={3} columns={7} /> : (
          <table className="grid">
            <thead>
              <tr><th>Request</th><th>Title</th><th>Location</th><th>Recommended by</th><th className="num">Value</th><th>Level</th><th>Waiting since</th><th /></tr>
            </thead>
            <tbody>
              {recs.map((r) => (
                <tr key={r.approval_id}>
                  <td><Link className="mono" to={`/requisitions/${r.requisition_id}?tab=approval`}>{r.pr_number}</Link></td>
                  <td>{r.title}</td>
                  <td>{r.division_code}</td>
                  <td>{r.recommended_by_name || '—'}</td>
                  <td className="num"><Money value={r.total_value} /></td>
                  <td>L{r.current_level}{r.approver_role_code ? ` · ${r.approver_role_code}` : r.delegated_to ? ' · delegated' : ' · exception'}</td>
                  <td>{r.submitted_at ? new Date(r.submitted_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                  <td><Link className="btn sm primary" to={`/requisitions/${r.requisition_id}?tab=approval`}>Review &amp; decide</Link></td>
                </tr>
              ))}
              {!recs.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: '24px 0' }}>No vendor recommendations awaiting your decision.</td></tr>}
            </tbody>
          </table>
        )}
      </div>

      {acting && (
        <Modal title={`${acting.action.replace('_', ' ')} — PO ${acting.poNumber}`} onClose={() => setActing(null)}>
          {['rejected', 'send_back'].includes(acting.action) && (
            <p className="muted" style={{ marginTop: 0 }}>You must give a reason for this action.</p>
          )}
          <label className="field">
            <span className="field-label">Comments {['rejected', 'send_back'].includes(acting.action) ? '(required)' : '(optional)'}</span>
            <textarea rows={4} value={comments} onChange={(e) => setComments(e.target.value)} />
          </label>
          <div className="row">
            <button className="btn primary" disabled={busy || (['rejected', 'send_back'].includes(acting.action) && !comments.trim())} onClick={act}>
              Confirm {acting.action.replace('_', ' ')}
            </button>
            <button className="btn" onClick={() => setActing(null)}>Cancel</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
