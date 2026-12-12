import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api, { errMessage } from '../api.js';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { useDebounce } from '../hooks/useDebounce.js';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { fmtDateTime, label, qty } from '../utils/format.jsx';
import '../sourcing.css';

// Stock is the sum of inventory movements; accepted GRN quantities add stock.
export default function Inventory() {
  const [tab, setTab] = useState('balances');
  const [divisions, setDivisions] = useState([]);
  const [divisionId, setDivisionId] = useState('');
  const [search, setSearch] = useState('');
  const q = useDebounce(search, 350);
  const [balances, setBalances] = useState(null);
  const [moves, setMoves] = useState(null);
  const [error, setError] = useState('');
  const seq = useRef(0);

  useEffect(() => { api.get('/divisions').then((r) => setDivisions(r.data.data || [])).catch(() => {}); }, []);
  const load = useCallback(() => {
    const n = ++seq.current;
    const req = tab === 'balances'
      ? api.get('/inventory/balances', { params: { divisionId: divisionId || undefined, search: q || undefined } }).then((r) => { if (n === seq.current) setBalances(r.data.data || []); })
      : api.get('/inventory/transactions').then((r) => { if (n === seq.current) setMoves(r.data.data || []); });
    req.then(() => setError('')).catch((e) => { if (n === seq.current) setError(errMessage(e)); });
  }, [tab, divisionId, q]);
  useEffect(load, [load]);
  useLiveRefresh(['receipts', 'inventory'], load);

  const movesShown = useMemo(() => {
    const f = q.trim().toLowerCase();
    const code = divisions.find((d) => d.id === divisionId)?.code;
    return (moves || []).filter((m) => (!code || m.division_code === code) && (!f || `${m.sku} ${m.product_name} ${m.receipt_number || ''}`.toLowerCase().includes(f)));
  }, [moves, q, divisionId, divisions]);
  const totalUnits = useMemo(() => (balances || []).reduce((s, b) => s + Number(b.balance || 0), 0), [balances]);

  return (
    <div className="page">
      <h1 className="page-title">Inventory</h1>
      <p className="page-sub">Stock by location, product and size, built from posted goods receipts (accepted quantity only).</p>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'balances'} className={`tab${tab === 'balances' ? ' active' : ''}`} onClick={() => setTab('balances')}>Stock balances</button>
        <button role="tab" aria-selected={tab === 'moves'} className={`tab${tab === 'moves' ? ' active' : ''}`} onClick={() => setTab('moves')}>Movements</button>
      </div>
      <div className="filters">
        <select aria-label="Location" value={divisionId} onChange={(e) => setDivisionId(e.target.value)}>
          <option value="">All my locations</option>
          {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
        </select>
        <input type="search" aria-label="Search product or SKU" placeholder="Product or SKU…" value={search} onChange={(e) => setSearch(e.target.value)} />
        {tab === 'balances' && balances && <span className="muted">{balances.length} lines · {qty(totalUnits)} units</span>}
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {tab === 'balances' && (!balances ? <TableSkeleton rows={6} columns={5} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>Location</th><th>SKU</th><th>Product</th><th>Size</th><th className="num">Balance</th></tr></thead>
              <tbody>
                {balances.map((b, i) => <tr key={`${b.sku}-${b.size_label}-${b.division_name}-${i}`}><td>{b.division_name}</td><td className="mono">{b.sku}</td><td>{b.product_name}</td><td>{b.size_label}</td><td className="num"><b>{qty(b.balance)}</b></td></tr>)}
                {!balances.length && <tr><td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 24 }}>No stock yet. Stock is added when a GRN is posted.</td></tr>}
              </tbody>
            </table>
          </div>
        ))}
        {tab === 'moves' && (!moves ? <TableSkeleton rows={6} columns={6} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>When</th><th>Location</th><th>SKU</th><th>Product</th><th>Type</th><th>GRN</th><th className="num">Quantity</th></tr></thead>
              <tbody>
                {movesShown.map((m) => <tr key={m.id}><td>{fmtDateTime(m.created_at)}</td><td>{m.division_code}</td><td className="mono">{m.sku}</td><td>{m.product_name}</td><td>{label(m.txn_type)}</td><td className="mono">{m.receipt_number || '—'}</td><td className="num">{qty(m.quantity)}</td></tr>)}
                {!movesShown.length && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 24 }}>No movements.</td></tr>}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </div>
  );
}
