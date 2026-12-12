import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import api, { errMessage } from '../api.js';
import { useAuth } from '../auth.jsx';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { useDebounce } from '../hooks/useDebounce.js';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { Chip, fmtDate, qty } from '../utils/format.jsx';
import '../sourcing.css';

const STATUS_FILTERS = [
  ['', 'All'], ['draft,submitted', 'Requests'], ['enquiry_open', 'Enquiry open'], ['evaluation', 'Evaluation'],
  ['recommended', 'Awaiting approval'], ['approved', 'Approved'], ['po_created', 'PO created'], ['rejected,cancelled', 'Rejected / cancelled'],
];

export default function Requisitions() {
  const { hasPermission } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') || '';
  const [search, setSearch] = useState(params.get('search') || '');
  const debounced = useDebounce(search, 350);
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const pageSize = 20;

  const load = useCallback(() => {
    const n = ++seq.current;
    setLoading(true);
    api.get('/requisitions', { params: { status: status || undefined, search: debounced || undefined, page, pageSize } })
      .then((r) => { if (n === seq.current) { setRows(r.data.data || []); setTotal(r.data.total || 0); setError(''); } })
      .catch((e) => { if (n === seq.current) setError(errMessage(e)); })
      .finally(() => { if (n === seq.current) setLoading(false); });
  }, [status, debounced, page]);
  useEffect(load, [load]);
  useEffect(() => { setPage(1); }, [status, debounced]);
  useLiveRefresh(['requisitions'], load);

  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Purchase Requests</h1>
          <p className="page-sub">Requirement → vendor enquiry → quotations → recommendation → approval → purchase order</p>
        </div>
        <div className="actions">
          {hasPermission('requisitions.create') && <Link className="btn primary" to="/requisitions/new">New purchase request</Link>}
        </div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="filters">
        {STATUS_FILTERS.map(([v, l]) => (
          <button key={v || 'all'} type="button" className={`btn sm${status === v ? ' primary' : ''}`} aria-pressed={status === v}
            onClick={() => { const p = new URLSearchParams(params); if (v) p.set('status', v); else p.delete('status'); setParams(p, { replace: true }); }}>
            {l}
          </button>
        ))}
        <input type="search" aria-label="Search purchase requests" placeholder="Search number, title, product, brand…" value={search}
          onChange={(e) => setSearch(e.target.value)} style={{ minWidth: 260, marginLeft: 'auto' }} />
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {loading && !rows.length ? <TableSkeleton rows={6} columns={9} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead>
                <tr>
                  <th>Number</th><th>Title</th><th>Deliver to</th><th>Collection</th><th className="num">Lines</th>
                  <th className="num">Quantity</th><th>Required by</th><th className="num">Vendors / quotes</th><th>Status</th><th>Raised by</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => navigate(`/requisitions/${r.id}`)}>
                    <td><Link className="mono" to={`/requisitions/${r.id}`} onClick={(e) => e.stopPropagation()}>{r.pr_number}</Link></td>
                    <td>{r.title}</td>
                    <td>{r.division_code}</td>
                    <td>{r.section_name || '—'}</td>
                    <td className="num">{r.line_count}</td>
                    <td className="num">{qty(r.total_quantity)}</td>
                    <td>{fmtDate(r.required_by)}</td>
                    <td className="num">{r.invited_count} / {r.quote_count}</td>
                    <td><Chip status={r.status} /></td>
                    <td>{r.created_by_name || '—'}</td>
                  </tr>
                ))}
                {!rows.length && !loading && (
                  <tr><td colSpan={10} className="muted" style={{ textAlign: 'center', padding: '28px 0' }}>
                    No purchase requests{status || debounced ? ' match these filters' : ' yet'}.
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {pages > 1 && (
        <div className="row" style={{ alignItems: 'center' }}>
          <button className="btn sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
          <span className="muted">Page {page} of {pages} · {total} requests</span>
          <button className="btn sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}
