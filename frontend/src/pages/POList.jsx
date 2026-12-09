import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api, { API_BASE, errMessage } from '../api.js';
import StatusChip from '../components/StatusChip.jsx';
import { Money } from '../components/DataTable.jsx';
import Icon from '../components/Icon.jsx';
import CSVImportModal from '../components/CSVImportModal.jsx';
import { useAuth } from '../auth.jsx';
import { useDebounce } from '../hooks/useDebounce.js';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { PO_SUMMARY_CARDS, inr } from '../components/POStatusSummary.jsx';
import { TableSkeleton, CardSkeleton } from '../components/Skeletons.jsx';

const PO_STATUSES = ['draft', 'submitted', 'under_review', 'approved', 'issued', 'partially_received', 'received', 'closed', 'cancelled'];

const FILTER_KEYS = ['status', 'search', 'from', 'to', 'departmentId', 'sectionId', 'supplierId', 'overdue', 'rejected'];
const EMPTY_FILTERS = Object.fromEntries(FILTER_KEYS.map((k) => [k, '']));

function filtersFromParams(params) {
  return Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) || '']));
}

function sameFilter(filters, cardFilter) {
  const quick = ['status', 'overdue', 'rejected'];
  return quick.every((k) => (filters[k] || '') === (cardFilter[k] || ''));
}

// dd-mm-yyyy display text for the From/To date hints.
function dmy(value) {
  if (!value) return 'dd-mm-yyyy';
  const [y, m, d] = value.split('-');
  return `${d}-${m}-${y}`;
}


export default function POList() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { selectedSectionId, hasPermission } = useAuth();
  const [rows, setRows] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [sections, setSections] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState(() => filtersFromParams(searchParams));
  const [suppliers, setSuppliers] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showCsvModal, setShowCsvModal] = useState(false);
  const [kpis, setKpis] = useState(null);
  const [loading, setLoading] = useState(true);
  const pageSize = 20;

  // Links from the dashboard, global search and sidebar change the query string
  // while this page stays mounted: apply them as the active filters.
  const paramsKey = searchParams.toString();
  const lastWritten = useRef(paramsKey);
  useEffect(() => {
    if (paramsKey === lastWritten.current) return;
    lastWritten.current = paramsKey;
    setPage(1);
    setFilters(filtersFromParams(new URLSearchParams(paramsKey)));
  }, [paramsKey]);

  // Debounce search input to avoid excessive API calls
  const debouncedSearch = useDebounce(filters.search, 300);

  // Apply section filter from auth context if a section is selected
  useEffect(() => {
    if (selectedSectionId) {
      setFilters((f) => ({ ...f, sectionId: selectedSectionId }));
    }
  }, [selectedSectionId]);

  useEffect(() => {
    api.get('/departments').then((r) => setDepartments(r.data.data || [])).catch(() => {});
    api.get('/sections').then((r) => setSections(r.data.data || [])).catch(() => {});
    api.get('/suppliers').then((r) => setSuppliers(r.data.data || [])).catch(() => {});
  }, []);

  const requestId = useRef(0);
  const apiFilters = useMemo(() => ({ ...filters, search: debouncedSearch }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [debouncedSearch, filters.status, filters.departmentId, filters.sectionId, filters.from, filters.to, filters.supplierId, filters.overdue, filters.rejected]);

  // Keep the URL in step with the filters so the view can be bookmarked/shared
  // and the browser Back button returns to the same filtered register.
  useEffect(() => {
    const next = new URLSearchParams();
    Object.entries(apiFilters).forEach(([k, v]) => { if (v) next.set(k, v); });
    const str = next.toString();
    if (str !== paramsKey) { lastWritten.current = str; setSearchParams(next, { replace: true }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiFilters]);
  const loadData = useCallback(() => {
    const request = ++requestId.current;
    setLoading(true);
    const params = { page, pageSize };
    // Use debounced search for API calls, but keep immediate filters for other fields
    Object.entries(apiFilters).forEach(([k, v]) => { if (v) params[k] = v; });
    api.get('/purchase-orders', { params })
      .then((r) => { if (request !== requestId.current) return; setRows(r.data.data || []); setTotal(r.data.total || 0); setError(''); })
      .catch((e) => { if (request === requestId.current) setError(errMessage(e)); })
      .finally(() => { if (request === requestId.current) setLoading(false); });
  }, [page, apiFilters]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Status summary for the cards: one request, computed by the database over
  // the whole authorized scope (honours department/section/supplier/date filters).
  const summaryParams = useMemo(() => {
    const p = {};
    ['departmentId', 'sectionId', 'supplierId', 'from', 'to'].forEach((k) => { if (filters[k]) p[k] = filters[k]; });
    return p;
  }, [filters.departmentId, filters.sectionId, filters.supplierId, filters.from, filters.to]);
  const loadScopeKpis = useCallback(() => {
    api.get('/purchase-orders/summary', { params: summaryParams })
      .then((r) => setKpis(r.data.data || null))
      .catch(() => setKpis((k) => k || {}));
  }, [summaryParams]);

  useEffect(() => {
    loadScopeKpis();
  }, [loadScopeKpis]);

  // Live refresh: another user creating/approving/receiving a PO updates this view.
  useLiveRefresh(['purchase_orders', 'approvals', 'receipts', 'lr', 'attachments'], () => { loadData(); loadScopeKpis(); });

  const canExport = hasPermission('reports.export');
  async function exportFile(format) {
    try {
      const params = {};
      Object.entries(apiFilters).forEach(([k, v]) => { if (v) params[k] = v; });
      const res = await api.get(`/purchase-orders/export/${format}`, { params, responseType: 'blob' });
      const url = window.URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `purchase_orders_${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      setError(errMessage(e));
    }
  }

  function setFilter(patch) {
    setPage(1);
    setFilters((f) => ({ ...f, ...patch }));
  }

  function applyCard(card) {
    setPage(1);
    setFilters((f) => ({ ...f, status: '', overdue: '', rejected: '', ...(sameFilter(f, card.filter) && card.key !== 'total' ? {} : card.filter) }));
  }

  function resetFilters() {
    setPage(1);
    setFilters({ ...EMPTY_FILTERS });
  }

  const pages = Math.max(1, Math.ceil(total / pageSize));
  const deptName = (id) => departments.find((d) => d.id === id)?.name;
  const secName = (id) => sections.find((s) => s.id === id)?.name;

  const activeChips = [];
  if (filters.search) activeChips.push({ key: 'search', label: `Search: “${filters.search}”`, clear: () => setFilter({ search: '' }) });
  if (filters.departmentId) activeChips.push({ key: 'dept', label: deptName(filters.departmentId) || 'Department', clear: () => setFilter({ departmentId: '', sectionId: '' }) });
  if (filters.sectionId) activeChips.push({ key: 'sec', label: secName(filters.sectionId) || 'Section', clear: () => setFilter({ sectionId: '' }) });
  if (filters.status) activeChips.push({ key: 'status', label: `Status: ${filters.status.split(',').map((x) => x.replace(/_/g, ' ')).join(' / ')}`, clear: () => setFilter({ status: '' }) });
  if (filters.overdue) activeChips.push({ key: 'overdue', label: 'Overdue deliveries', clear: () => setFilter({ overdue: '' }) });
  if (filters.rejected) activeChips.push({ key: 'rejected', label: 'Rejected drafts', clear: () => setFilter({ rejected: '' }) });
  if (filters.supplierId) activeChips.push({ key: 'supplier', label: `Supplier: ${suppliers.find((x) => x.id === filters.supplierId)?.company_name || '…'}`, clear: () => setFilter({ supplierId: '' }) });
  if (filters.from) activeChips.push({ key: 'from', label: `From ${dmy(filters.from)}`, clear: () => setFilter({ from: '' }) });
  if (filters.to) activeChips.push({ key: 'to', label: `To ${dmy(filters.to)}`, clear: () => setFilter({ to: '' }) });
  const hasActiveFilters = activeChips.length > 0;

  return (
    <div className="page">
      {/* ---------- Header — Donezo reference ---------- */}
      <div className="polist-head">
        <div>
          <h1 className="page-title">Purchase Orders</h1>
          <p className="page-sub">
            Plan, track and manage purchase orders with ease.
            <span className="polist-scope-pill"><Icon name="check" size={11} /> {total} orders in your authorized scope</span>
            {selectedSectionId && <span className="polist-scope-pill">Filtered by section</span>}
          </p>
        </div>
        <div className="polist-head-actions">
          {selectedSectionId && (
            <button className="btn ghost sm" onClick={() => { setFilter({ sectionId: '' }); localStorage.removeItem('poms_selected_section'); }} title="Clear section filter">
              <Icon name="x" size={14} /> Clear Section Filter
            </button>
          )}
          {canExport && (
            <button className="btn sm" onClick={() => exportFile('xlsx')} title="Export all matching POs to Excel">
              <Icon name="download" size={14} /> Excel
            </button>
          )}
          {canExport && (
            <button className="btn sm" onClick={() => exportFile('csv')} title="Export all matching POs to CSV">
              <Icon name="download" size={14} /> CSV
            </button>
          )}
          {(hasPermission('po.create') || hasPermission('masters.manage')) && (
            <button className="btn sm" onClick={() => setShowCsvModal(true)} title="Upload product catalogs and inventory from CSV">
              <Icon name="upload" size={14} /> Upload CSV
            </button>
          )}
          {hasPermission('po.create') && (
            <button className="btn accent sm" onClick={() => navigate('/purchase-orders/new')} title="Create new Purchase Order with guided wizard">
              <Icon name="plus" size={14} /> Create Purchase Order
            </button>
          )}
        </div>
      </div>

      {/* ---------- PO dashboard: one click per status → filtered register ---------- */}
      {!kpis ? (
        <CardSkeleton count={6} height={85} />
      ) : (
        <>
          <div className="po-summary-grid">
            {PO_SUMMARY_CARDS.map((card) => {
              const active = card.key === 'total'
                ? !filters.status && !filters.overdue && !filters.rejected
                : sameFilter(filters, card.filter);
              return (
                <button type="button" key={card.key}
                  className={`donezo-stat-card polist-card po-sum-card ${card.tone || ''}${active ? ' active' : ''}`}
                  onClick={() => applyCard(card)}
                  title={`Show ${card.title.toLowerCase()}`}>
                  <div className="st-head"><span>{card.title}</span></div>
                  <div className="st-val">{kpis[card.key] ?? 0}</div>
                  <div className="st-note">{card.note}</div>
                </button>
              );
            })}
            <div className="donezo-stat-card polist-card po-sum-card value" title="Total value of all non-cancelled orders in scope">
              <div className="st-head"><span>Total PO Value</span></div>
              <div className="st-val">{inr(kpis.total_value)}</div>
              <div className="st-note">Open: {inr(kpis.open_value)}</div>
            </div>
          </div>
        </>
      )}

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error">{error}</div>}

      <CSVImportModal
        isOpen={showCsvModal}
        onClose={() => setShowCsvModal(false)}
        onSuccess={(summary) => {
          setNotice(`CSV Import Completed: ${summary.productsInserted} products added, ${summary.productsUpdated} updated, ${summary.newBrandsCreated} brands created.`);
          loadData();
          loadScopeKpis();
        }}
      />

      {/* ---------- Filters — proper labels & inputs ---------- */}
      <div className="panel polist-filter-card">
        <div className="polist-filter-grid">
          <label className="field">
            <span className="field-label">Search (PO no / supplier / product / LR)</span>
            <div className="polist-search">
              <Icon name="search" size={15} />
              <input value={filters.search} onChange={(e) => setFilter({ search: e.target.value })} placeholder="PO-DVG-2026-…" />
            </div>
          </label>
          <label className="field">
            <span className="field-label">Department (segregation)</span>
            <select value={filters.departmentId} onChange={(e) => setFilter({ departmentId: e.target.value, sectionId: '' })}>
              <option value="">All departments</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Section</span>
            <select value={filters.sectionId} onChange={(e) => setFilter({ sectionId: e.target.value })}>
              <option value="">All sections</option>
              {(filters.departmentId ? sections.filter((x) => x.department_id === filters.departmentId) : sections).map((sec) => <option key={sec.id} value={sec.id}>{sec.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Supplier</span>
            <select value={filters.supplierId} onChange={(e) => setFilter({ supplierId: e.target.value })}>
              <option value="">All suppliers</option>
              {suppliers.map((x) => <option key={x.id} value={x.id}>{x.company_name}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Status</span>
            <select value={PO_STATUSES.includes(filters.status) || !filters.status ? filters.status : '__multi'} onChange={(e) => setFilter({ status: e.target.value, overdue: '', rejected: '' })}>
              <option value="">All statuses</option>
              {!PO_STATUSES.includes(filters.status) && filters.status && <option value="__multi" disabled>{filters.status.split(',').map((x) => x.replace(/_/g, ' ')).join(' / ')}</option>}
              {PO_STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">From</span>
            <input type="date" value={filters.from} onChange={(e) => setFilter({ from: e.target.value })} />
            <span className="field-hint">{dmy(filters.from)}</span>
          </label>
          <label className="field">
            <span className="field-label">To</span>
            <input type="date" value={filters.to} onChange={(e) => setFilter({ to: e.target.value })} />
            <span className="field-hint">{dmy(filters.to)}</span>
          </label>
          <div className="polist-filter-actions">
            <button className="btn ghost sm" onClick={resetFilters} title="Clear all filters"><Icon name="rotateCw" size={13} /> Reset</button>
          </div>
        </div>
      </div>

      {/* ---------- Register table ---------- */}
      {loading && !rows.length ? (
        <TableSkeleton rows={8} columns={10} />
      ) : (
        <div className="panel polist-table-card">
          <div className="polist-table-head">
            <div>
              <div className="polist-table-title">Purchase Order Register</div>
              <div className="polist-table-sub">
                {total} {total === 1 ? 'order' : 'orders'} {hasActiveFilters ? 'match the active filters' : 'in your authorized scope'}
              </div>
            </div>
            {hasActiveFilters && (
              <div className="polist-chips">
                {activeChips.map((chip) => (
                  <span className="polist-chip" key={chip.key}>
                    {chip.label}
                    <button onClick={chip.clear} title="Remove this filter"><Icon name="x" size={11} /></button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="table-responsive">
            <table className="grid polist-table">
              <thead>
                <tr>
                  <th>PO Number</th><th>Date</th><th>Version</th><th>Status</th>
                  <th>Supplier</th><th>Department</th><th>Section</th><th>Expected</th><th className="num">Qty</th><th className="num">Grand Total</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id} className="clickable" onClick={() => navigate(`/purchase-orders/${p.id}`)}>
                    <td className="mono"><span className="po-no">{p.po_number}</span></td>
                    <td>{new Date(p.po_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                    <td><span className="chip">v{p.version}</span></td>
                    <td>
                      <StatusChip status={p.status} />
                      {p.is_overdue && <span className="chip st-overdue" title="Past expected delivery date">Overdue</span>}
                      {p.status === 'draft' && p.rejected_at && <span className="chip st-rejected" title="Rejected by approver — correct and resubmit">Rejected</span>}
                    </td>
                    <td><span className="cell-strong" title={p.supplier_name}>{p.supplier_name}</span></td>
                    <td title={p.department_name}>{p.department_name}</td>
                    <td title={p.section_name}>{p.section_name}</td>
                    <td>{p.expected_delivery_date ? new Date(p.expected_delivery_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—'}</td>
                    <td className="num">{p.total_quantity}</td>
                    <td className="num"><Money value={p.grand_total} /></td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <td colSpan={10}>
                      <div className="polist-empty">
                        <Icon name="search" size={30} />
                        <span>{hasActiveFilters ? 'No purchase orders match the active filters.' : 'No purchase orders in your authorized scope yet.'}</span>
                        {hasActiveFilters && (
                          <button className="btn ghost sm" onClick={resetFilters}><Icon name="rotateCw" size={13} /> Reset filters</button>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="polist-pager">
            <span className="polist-pager-info">Page {page} of {pages} · showing {rows.length} of {total}</span>
            <div className="polist-pager-btns">
              <button className="btn sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>← Prev</button>
              <button className="btn sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next →</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
