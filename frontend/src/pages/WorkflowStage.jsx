import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api, { errMessage } from '../api.js';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { Chip, fmtDate, inr } from '../utils/format.jsx';
import '../sourcing.css';

const ENTITIES = ['purchase_orders', 'requisitions', 'invoices', 'receipts', 'approvals', 'lr_tracking'];

// The records waiting at one step of the procurement workflow.
export default function WorkflowStage() {
  const { stage } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [summary, setSummary] = useState([]);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const seq = useRef(0);

  const load = useCallback(() => {
    const n = ++seq.current;
    Promise.all([api.get(`/workflow/stage/${stage}`), api.get('/workflow/summary')])
      .then(([a, b]) => { if (n === seq.current) { setData(a.data.data); setSummary(b.data.data || []); setError(''); } })
      .catch((e) => { if (n === seq.current) { setError(errMessage(e)); setData(null); } });
  }, [stage]);
  useEffect(() => { setData(null); load(); }, [load]);
  useLiveRefresh(ENTITIES, load);

  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (data?.rows || []).filter((r) => !f || [r.number, r.title, r.party, r.location, r.status].some((v) => String(v || '').toLowerCase().includes(f)));
  }, [data, filter]);
  const hasValue = rows.some((r) => r.value !== null && r.value !== undefined);

  return (
    <div className="page">
      <h1 className="page-title">{data ? `Step ${data.stage.step}: ${data.stage.label}` : 'Procurement workflow'}</h1>
      <p className="page-sub">Live records at this step, within your locations and permissions. Click a row to act on it.</p>
      <nav className="stepper" aria-label="Workflow steps">
        {summary.map((s) => (
          <Link key={s.key} to={`/workflow/${s.key}`} className={`step${s.key === stage ? ' active' : s.count ? ' done' : ''}`} aria-current={s.key === stage ? 'step' : undefined}>
            {s.step}. {s.label} ({s.count})
          </Link>
        ))}
      </nav>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="filters">
        <input type="search" aria-label="Filter records" placeholder="Filter by number, vendor, location…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ minWidth: 260 }} />
        {data && <span className="muted">{rows.length} of {data.rows.length}</span>}
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {!data && !error ? <TableSkeleton rows={6} columns={7} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>Number</th><th>Title / vendor</th><th>Location</th><th>Party</th><th>Status</th><th>Date</th><th>Due</th>{hasValue && <th className="num">Value</th>}</tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.id}-${r.number}`} className="clickable" onClick={() => navigate(r.link)}>
                    <td><Link className="mono" to={r.link} onClick={(e) => e.stopPropagation()}>{r.number}</Link></td>
                    <td>{r.title}{r.level ? <span className="muted"> · level {r.level}</span> : null}{r.quotes !== undefined ? <span className="muted"> · {r.quotes} quotes</span> : null}</td>
                    <td>{r.location}</td><td>{r.party || '—'}</td><td><Chip status={String(r.status).replace(/ /g, '_')} /></td>
                    <td>{fmtDate(r.date)}</td><td>{fmtDate(r.due)}</td>
                    {hasValue && <td className="num">{r.value === null || r.value === undefined ? '—' : inr(r.value)}</td>}
                  </tr>
                ))}
                {data && !rows.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 24 }}>Nothing is waiting at this step.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
