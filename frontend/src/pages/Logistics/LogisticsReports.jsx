import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../api.js';
import { useLogistics, fmtMoney, errMsg, LOCATION_META } from './logistics.js';
import { EmptyState } from './LogisticsUI.jsx';

const TYPES = [
  ['daily', 'Daily logistics'], ['weekly', 'Weekly logistics'], ['monthly', 'Monthly logistics'], ['location', 'Location-wise'],
  ['supplier', 'Supplier-wise'], ['transporter', 'Transporter-wise'], ['delayed', 'Delayed shipments'], ['delivered', 'Delivered shipments'],
  ['pending_receipt', 'Pending goods receipt'], ['po_wise', 'PO-wise delivery'],
];

export default function LogisticsReports() {
  const { location, can } = useLogistics();
  const [params, setParams] = useSearchParams();
  const type = params.get('type') || 'daily';
  const [range, setRange] = useState({ from: '', to: '' });
  const [rep, setRep] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(() => {
    setRep(null);
    api.get(`/logistics/reports/${type}`, { params: { location, from: range.from || undefined, to: range.to || undefined } })
      .then((r) => { setRep(r.data); setError(''); if (!range.from) setRange({ from: r.data.from, to: r.data.to }); })
      .catch((e) => setError(errMsg(e)));
  }, [type, location, range.from, range.to]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const download = async (format) => {
    setBusy(format);
    try {
      const r = await api.get(`/logistics/reports/${type}`, { params: { location, from: range.from, to: range.to, format }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url; a.download = `bsc-logistics-${type}-${location}-${range.from}_${range.to}.${format}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      let m = errMsg(e, 'Export failed');
      if (e?.response?.data instanceof Blob) { try { m = JSON.parse(await e.response.data.text()).error?.message || m; } catch { /* ignore */ } }
      setError(m);
    } finally { setBusy(''); }
  };

  const cell = (c, v) => {
    if (v === null || v === undefined || v === '') return '—';
    if (c.money) return fmtMoney(v);
    if (c.num) return Number(v).toLocaleString('en-IN');
    return String(v);
  };

  return (
    <div>
      <div className="lg-section-head">
        <div><h2>Logistics Reports</h2><span className="muted">{LOCATION_META[location]?.name || location} · BSC Textiles</span></div>
        {can.export && (
          <div className="lg-head-actions">
            {['pdf', 'xlsx', 'csv'].map((f) => <button key={f} className="btn sm" disabled={Boolean(busy) || !rep} onClick={() => download(f)}>{busy === f ? 'Preparing…' : `Export ${f === 'xlsx' ? 'Excel' : f.toUpperCase()}`}</button>)}
          </div>
        )}
      </div>
      <div className="lg-report-types">
        {TYPES.map(([k, l]) => (
          <button key={k} type="button" className={k === type ? 'active' : ''} onClick={() => { setParams({ type: k }); setRange({ from: '', to: '' }); }}>{l}</button>
        ))}
      </div>
      <div className="lg-filters">
        <label>From <input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></label>
        <label>To <input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></label>
        <span className="muted lg-small">Based on the date each tracking record was created.</span>
      </div>
      {error && <div className="lg-error">{error}</div>}
      {!rep ? <div className="lg-skeleton" style={{ height: 280 }} /> : (
        <div className="card">
          <h3 className="card-title">{rep.title}</h3>
          <p className="muted lg-small">{rep.from} to {rep.to} · {rep.summary.join(' · ')}</p>
          {rep.rows.length === 0 ? <EmptyState title="No data for this period" /> : (
            <div className="lg-table-wrap">
              <table className="grid lg-table">
                <thead><tr>{rep.columns.map((c) => <th key={c.key} className={c.num || c.money ? 'num' : ''}>{c.label}</th>)}</tr></thead>
                <tbody>
                  {rep.rows.map((r, i) => (
                    <tr key={i}>{rep.columns.map((c) => <td key={c.key} className={c.num || c.money ? 'num' : ''}>{cell(c, r[c.key])}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
