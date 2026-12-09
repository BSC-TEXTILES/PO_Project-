import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import { useDebounce } from '../../hooks/useDebounce.js';
import { useLogistics, LIST_PAGES, STATUS, fmtDate, fmtNum, fmtMoney, fmtDateTime, errMsg } from './logistics.js';
import { StatusBadge, Pager, EmptyState } from './LogisticsUI.jsx';

const TEXT_FILTERS = ['q', 'supplier', 'po', 'lr', 'tracking'];
const SELECT_FILTERS = ['status', 'transporter', 'departmentId', 'sectionId', 'dateField', 'from', 'to', 'deliveryFrom', 'deliveryTo', 'sort', 'group'];

export default function TrackingList({ pageKey = 'all' }) {
  const { location } = useLogistics();
  const page = LIST_PAGES[pageKey] || LIST_PAGES.all;
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState(null);
  const [meta, setMeta] = useState({ total: 0, page: 1, totalPages: 1 });
  const [error, setError] = useState('');
  const [options, setOptions] = useState({ suppliers: [], transporters: [], departments: [], sections: [] });
  const [showFilters, setShowFilters] = useState(false);
  const [text, setText] = useState(() => Object.fromEntries(TEXT_FILTERS.map((k) => [k, params.get(k) || ''])));
  const debounced = useDebounce(text, 400);

  const group = params.get('group') || page.group;
  const title = params.get('title') || page.title;
  const current = Number(params.get('page')) || 1;

  // Push debounced text filters into the URL (shareable, survives refresh).
  useEffect(() => {
    const next = new URLSearchParams(params);
    let changed = false;
    for (const k of TEXT_FILTERS) {
      const v = (debounced[k] || '').trim();
      if ((next.get(k) || '') !== v) { changed = true; if (v) next.set(k, v); else next.delete(k); }
    }
    if (changed) { next.delete('page'); setParams(next, { replace: true }); }
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps

  const query = useMemo(() => {
    const q = { location, page: current, pageSize: 25 };
    for (const k of [...TEXT_FILTERS, ...SELECT_FILTERS]) if (params.get(k)) q[k] = params.get(k);
    if (group) q.group = group;
    return q;
  }, [params, location, current, group]);

  const load = useCallback(() => {
    if (!location) return;
    api.get('/logistics/tracking', { params: query })
      .then((r) => { setRows(r.data.data); setMeta(r.data); setError(''); })
      .catch((e) => { setError(errMsg(e)); setRows([]); });
  }, [query, location]);
  useEffect(() => { setRows(null); load(); }, [load]);
  useLiveRefresh(['lr_tracking', 'receipts'], load);

  useEffect(() => {
    if (!location) return;
    api.get('/logistics/filters', { params: { location } }).then((r) => setOptions(r.data)).catch(() => {});
  }, [location]);

  const setFilter = (k, v) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v); else next.delete(k);
    next.delete('page');
    setParams(next, { replace: true });
  };
  const clearAll = () => {
    setText(Object.fromEntries(TEXT_FILTERS.map((k) => [k, ''])));
    const next = new URLSearchParams();
    if (params.get('title') && params.get('group')) { next.set('group', params.get('group')); next.set('title', params.get('title')); }
    setParams(next, { replace: true });
  };
  const activeCount = [...TEXT_FILTERS, ...SELECT_FILTERS].filter((k) => k !== 'group' && k !== 'sort' && params.get(k)).length;

  return (
    <div>
      <div className="lg-section-head">
        <div>
          <h2>{title}</h2>
          <span className="muted">{page.hint}</span>
        </div>
        <div className="lg-head-actions">
          <select aria-label="Sort" value={params.get('sort') || 'updated'} onChange={(e) => setFilter('sort', e.target.value === 'updated' ? '' : e.target.value)}>
            <option value="updated">Recently updated</option>
            <option value="created">Recently created</option>
            <option value="dispatch">Dispatch date</option>
            <option value="expected">Expected delivery</option>
            <option value="lr">LR number</option>
          </select>
        </div>
      </div>

      <div className="lg-filters">
        <input className="lg-search" placeholder="Search LR, tracking ID, PO, invoice, supplier, transporter, vehicle…" value={text.q}
          onChange={(e) => setText({ ...text, q: e.target.value })} aria-label="Search" />
        <button type="button" className="btn sm" onClick={() => setShowFilters((s) => !s)} aria-expanded={showFilters}>
          Filters{activeCount ? ` (${activeCount})` : ''}
        </button>
        {activeCount > 0 && <button type="button" className="btn sm ghost" onClick={clearAll}>Clear</button>}
      </div>
      {showFilters && (
        <div className="lg-filter-panel">
          <label>Status
            <select value={params.get('status') || ''} onChange={(e) => setFilter('status', e.target.value)}>
              <option value="">Any</option>
              {Object.entries(STATUS).filter(([k]) => !['booked', 'at_hub', 'exception'].includes(k)).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
            </select>
          </label>
          <label>Transporter
            <select value={params.get('transporter') || ''} onChange={(e) => setFilter('transporter', e.target.value)}>
              <option value="">Any</option>
              {options.transporters.map((t) => <option key={t.code + t.name} value={t.code}>{t.name}</option>)}
            </select>
          </label>
          <label>Supplier
            <input list="lg-suppliers" value={text.supplier} onChange={(e) => setText({ ...text, supplier: e.target.value })} placeholder="Name" />
            <datalist id="lg-suppliers">{options.suppliers.map((s) => <option key={s} value={s} />)}</datalist>
          </label>
          <label>PO number<input value={text.po} onChange={(e) => setText({ ...text, po: e.target.value })} placeholder="PO-…" /></label>
          <label>LR number<input value={text.lr} onChange={(e) => setText({ ...text, lr: e.target.value })} /></label>
          <label>Tracking no. / ID<input value={text.tracking} onChange={(e) => setText({ ...text, tracking: e.target.value })} /></label>
          <label>Department
            <select value={params.get('departmentId') || ''} onChange={(e) => setFilter('departmentId', e.target.value)}>
              <option value="">Any</option>
              {options.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label>Section
            <select value={params.get('sectionId') || ''} onChange={(e) => setFilter('sectionId', e.target.value)}>
              <option value="">Any</option>
              {options.sections.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label>Date by
            <select value={params.get('dateField') || ''} onChange={(e) => setFilter('dateField', e.target.value)}>
              <option value="">Created</option><option value="dispatch">Dispatch date</option><option value="lr">LR date</option><option value="delivered">Delivered date</option>
            </select>
          </label>
          <label>From<input type="date" value={params.get('from') || ''} onChange={(e) => setFilter('from', e.target.value)} /></label>
          <label>To<input type="date" value={params.get('to') || ''} onChange={(e) => setFilter('to', e.target.value)} /></label>
          <label>Expected delivery from<input type="date" value={params.get('deliveryFrom') || ''} onChange={(e) => setFilter('deliveryFrom', e.target.value)} /></label>
          <label>Expected delivery to<input type="date" value={params.get('deliveryTo') || ''} onChange={(e) => setFilter('deliveryTo', e.target.value)} /></label>
        </div>
      )}

      {error && <div className="lg-error">{error}</div>}
      {rows === null ? (
        <div className="lg-skeleton" style={{ height: 260 }} />
      ) : rows.length === 0 ? (
        <div className="card"><EmptyState title="No shipments found">{activeCount ? 'Try clearing some filters.' : 'Nothing in this list for the selected location yet.'}</EmptyState></div>
      ) : (
        <>
          <div className="lg-table-wrap card" style={{ padding: 0 }}>
            <table className="grid lg-table">
              <thead>
                <tr>
                  <th>Tracking ID / LR</th>{location === 'ALL' && <th>Loc</th>}<th>PO / Supplier</th><th>Transporter</th>
                  <th>Status</th><th>Dispatched</th><th>Expected</th><th className="num">Qty</th><th className="num">PO value</th><th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Link to={`/lr-tracking/t/${t.id}`} className="lg-strong">{t.lr_number || 'LR pending'}</Link>
                      <div className="mono muted lg-small">{t.tracking_code}{t.tracking_number ? ` · ${t.tracking_number}` : ''}</div>
                    </td>
                    {location === 'ALL' && <td><strong>{t.destination_store}</strong></td>}
                    <td>
                      {t.po_number ? <Link to={`/purchase-orders/${t.po_id}`} className="mono">{t.po_number}</Link> : <span className="muted">No PO</span>}
                      <div className="muted lg-small">{t.supplier_name || '—'}{t.section_name ? ` · ${t.section_name}` : ''}</div>
                    </td>
                    <td>{t.transporter_name || '—'}<div className="muted lg-small">{t.vehicle_number || ''}{t.integration_mode === 'api' ? ' · API' : ''}</div></td>
                    <td>
                      <StatusBadge status={t.current_status} overdue={t.is_overdue} />
                      {t.current_location && <div className="muted lg-small">{t.current_location}</div>}
                      {t.store_received_status && t.store_received_status !== 'pending' && <div className="muted lg-small">Store: {t.store_received_status.replace(/_/g, ' ')}</div>}
                    </td>
                    <td>{fmtDate(t.dispatch_date)}</td>
                    <td className={t.is_overdue ? 'lg-overdue' : ''}>{fmtDate(t.expected_delivery_date)}</td>
                    <td className="num">{t.total_quantity != null ? fmtNum(t.total_quantity) : '—'}</td>
                    <td className="num">{fmtMoney(t.po_value)}</td>
                    <td className="muted lg-small">{fmtDateTime(t.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={meta.page} totalPages={meta.totalPages} total={meta.total}
            onPage={(p) => { const n = new URLSearchParams(params); n.set('page', String(p)); setParams(n); }} />
        </>
      )}
    </div>
  );
}
