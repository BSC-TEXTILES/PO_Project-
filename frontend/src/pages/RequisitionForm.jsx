import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api, { errMessage } from '../api.js';
import { useAuth } from '../auth.jsx';
import { FormSkeleton } from '../components/Skeletons.jsx';
import { useDebounce } from '../hooks/useDebounce.js';
import { isoDay, newKey } from '../utils/format.jsx';
import '../sourcing.css';

const blankLine = () => ({
  key: newKey(), productId: '', productLabel: '', productName: '', productType: '', brandName: '', specifications: '',
  qualitySpecs: '', colour: '', sizeLabel: '', quantity: '', unit: 'pcs', targetPrice: '',
});

/** Search the product master and link a requisition line to a catalogue product. */
export function ProductPicker({ line, onPick, disabled }) {
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  const q = useDebounce(term, 300);
  const seq = useRef(0);
  useEffect(() => {
    if (!open || q.trim().length < 2) { setResults([]); return; }
    const n = ++seq.current;
    api.get('/products', { params: { search: q.trim(), status: 'active', pageSize: 15 } })
      .then((r) => { if (n === seq.current) setResults(r.data.data || []); })
      .catch(() => { if (n === seq.current) setResults([]); });
  }, [q, open]);
  if (line.productId) {
    return (
      <div className="note">
        Linked: <b>{line.productLabel || 'catalogue product'}</b>{' '}
        {!disabled && <button type="button" className="btn ghost sm" onClick={() => onPick(null)}>Unlink</button>}
      </div>
    );
  }
  return (
    <div style={{ position: 'relative' }}>
      <input className="cell" aria-label="Find catalogue product" placeholder="Link catalogue product (optional)…" value={term} disabled={disabled}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} onChange={(e) => setTerm(e.target.value)} />
      {open && results.length > 0 && (
        <ul role="listbox" className="panel" style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, top: '100%', margin: 0, padding: 4, listStyle: 'none', maxHeight: 240, overflowY: 'auto' }}>
          {results.map((p) => (
            <li key={p.id}>
              <button type="button" className="btn ghost sm" style={{ width: '100%', textAlign: 'left' }}
                onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick(p); setTerm(''); setOpen(false); }}>
                {p.name} <span className="muted mono">{p.sku}</span>{p.brand_name ? <span className="muted"> · {p.brand_name}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function RequisitionForm() {
  const { id } = useParams();
  const editing = Boolean(id);
  const navigate = useNavigate();
  const { user } = useAuth();
  const [loading, setLoading] = useState(editing);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [divisions, setDivisions] = useState([]);
  const [sections, setSections] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [supplierFilter, setSupplierFilter] = useState('');
  const [rowVersion, setRowVersion] = useState(null);
  const idem = useRef(newKey());
  const [h, setH] = useState({
    title: '', divisionId: '', sectionId: '', requiredBy: isoDay(30), quoteDeadline: '', enquiryType: 'broadcast',
    preferredSupplierIds: [], budgetAmount: '', remarks: '', categoryLabel: '',
  });
  const [lines, setLines] = useState([blankLine()]);
  const set = (k) => (e) => setH((x) => ({ ...x, [k]: e.target.value }));

  useEffect(() => {
    api.get('/divisions').then((r) => {
      const list = (r.data.data || []).filter((d) => d.status === 'active');
      setDivisions(list);
      if (!editing && list.length === 1) setH((x) => ({ ...x, divisionId: list[0].id }));
    }).catch((e) => setError(errMessage(e)));
    api.get('/sections', { params: { status: 'active' } }).then((r) => setSections(r.data.data || [])).catch(() => {});
    api.get('/suppliers', { params: { status: 'active' } }).then((r) => setSuppliers((r.data.data || []).map((x) => ({ ...x, division_ids: asArray(x.division_ids) })))).catch(() => {});
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    api.get(`/requisitions/${id}`).then((r) => {
      const d = r.data.data;
      if (!d.can?.edit) { setError('This purchase request can no longer be edited.'); }
      setRowVersion(d.row_version);
      let pref = d.preferred_supplier_ids;
      if (typeof pref === 'string') { try { pref = JSON.parse(pref); } catch { pref = []; } }
      setH({
        title: d.title || '', divisionId: d.division_id || '', sectionId: d.section_id || '',
        requiredBy: d.required_by ? String(d.required_by).slice(0, 10) : '',
        quoteDeadline: d.quote_deadline ? toLocalInput(d.quote_deadline) : '',
        enquiryType: d.enquiry_type || 'broadcast', preferredSupplierIds: Array.isArray(pref) ? pref : [],
        budgetAmount: d.budget_amount ?? '', remarks: d.remarks || '', categoryLabel: d.category_label || '',
      });
      setLines((d.items || []).map((i) => ({
        key: i.id, productId: i.product_id || '', productLabel: i.product_id ? i.product_name : '', productName: i.product_name || '',
        productType: i.product_type || '', brandName: i.brand_name || '', specifications: i.specifications || '',
        qualitySpecs: i.quality_specs || '', colour: i.colour || '', sizeLabel: i.size_label || '',
        quantity: Number(i.quantity), unit: i.unit || 'pcs', targetPrice: i.target_price ?? '',
      })));
    }).catch((e) => setError(errMessage(e))).finally(() => setLoading(false));
  }, [editing, id]);

  const visibleSuppliers = useMemo(() => {
    const f = supplierFilter.trim().toLowerCase();
    return suppliers.filter((s) => (!h.divisionId || !Array.isArray(s.division_ids) || !s.division_ids.length || s.division_ids.includes(h.divisionId))
      && (!f || `${s.company_name} ${s.code}`.toLowerCase().includes(f)));
  }, [suppliers, supplierFilter, h.divisionId]);

  const updateLine = (key, patch) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const toggleSupplier = (sid) => setH((x) => ({
    ...x, preferredSupplierIds: x.preferredSupplierIds.includes(sid) ? x.preferredSupplierIds.filter((v) => v !== sid) : [...x.preferredSupplierIds, sid],
  }));

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    setError('');
    const body = {
      ...h,
      sectionId: h.sectionId || null,
      quoteDeadline: h.quoteDeadline ? new Date(h.quoteDeadline).toISOString() : null,
      budgetAmount: h.budgetAmount === '' ? null : Number(h.budgetAmount),
      items: lines.map((l) => ({
        productId: l.productId || null, productName: l.productName, productType: l.productType, brandName: l.brandName,
        specifications: l.specifications, qualitySpecs: l.qualitySpecs, colour: l.colour, sizeLabel: l.sizeLabel,
        quantity: Number(l.quantity), unit: l.unit, targetPrice: l.targetPrice === '' ? null : Number(l.targetPrice),
      })),
    };
    setBusy(true);
    try {
      const r = editing
        ? await api.put(`/requisitions/${id}`, { ...body, rowVersion })
        : await api.post('/requisitions', { ...body, idempotencyKey: idem.current });
      navigate(`/requisitions/${r.data.data?.id || id}`);
    } catch (err) {
      setError(errMessage(err));
    } finally { setBusy(false); }
  }

  if (loading) return <div className="page"><FormSkeleton fields={8} /></div>;
  return (
    <form className="page" onSubmit={save} noValidate>
      <div className="page-head">
        <div>
          <h1 className="page-title">{editing ? 'Edit purchase request' : 'New purchase request'}</h1>
          <p className="page-sub">Describe what is needed. Vendors see the product details and quantities, never the budget or target price.</p>
        </div>
        <div className="actions">
          <Link className="btn" to={editing ? `/requisitions/${id}` : '/requisitions'}>Cancel</Link>
          <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save as draft'}</button>
        </div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}

      <div className="panel">
        <h3>Requirement</h3>
        <div className="form-cols">
          <label className="field wide"><span className="field-label">Title *</span>
            <input required maxLength={255} value={h.title} onChange={set('title')} placeholder="Men's white formal shirts" /></label>
          <label className="field"><span className="field-label">Delivery location *</span>
            <select required value={h.divisionId} onChange={set('divisionId')}>
              <option value="">Choose…</option>
              {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
            </select></label>
          <label className="field"><span className="field-label">Collection</span>
            <select value={h.sectionId} onChange={set('sectionId')}>
              <option value="">Not specific</option>
              {sections.map((s) => <option key={s.id} value={s.id}>{s.department_name ? `${s.department_name} · ` : ''}{s.name}</option>)}
            </select></label>
          <label className="field"><span className="field-label">Category label</span>
            <input maxLength={120} value={h.categoryLabel} onChange={set('categoryLabel')} placeholder="Formal shirts" /></label>
          <label className="field"><span className="field-label">Required by</span>
            <input type="date" min={isoDay(0)} value={h.requiredBy} onChange={set('requiredBy')} /></label>
          <label className="field"><span className="field-label">Quotation deadline</span>
            <input type="datetime-local" value={h.quoteDeadline} onChange={set('quoteDeadline')} /></label>
          <label className="field"><span className="field-label">Budget (internal, ₹)</span>
            <input type="number" min="0" step="0.01" inputMode="decimal" value={h.budgetAmount} onChange={set('budgetAmount')} /></label>
          <label className="field wide"><span className="field-label">Remarks</span>
            <textarea rows={2} maxLength={4000} value={h.remarks} onChange={set('remarks')} /></label>
        </div>
      </div>

      <div className="panel">
        <h3>Products</h3>
        <div className="table-responsive">
          <table className="grid lines-table">
            <thead>
              <tr>
                <th>#</th><th style={{ minWidth: 220 }}>Product *</th><th>Brand / type</th><th style={{ minWidth: 200 }}>Specifications</th>
                <th>Colour / size</th><th className="num">Quantity *</th><th>Unit</th><th className="num">Target price ₹</th><th />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.key}>
                  <td>{i + 1}</td>
                  <td>
                    <input className="cell" aria-label={`Line ${i + 1} product name`} required value={l.productName}
                      onChange={(e) => updateLine(l.key, { productName: e.target.value })} placeholder="Product name" />
                    <div style={{ marginTop: 6 }}>
                      <ProductPicker line={l} onPick={(p) => updateLine(l.key, p
                        ? { productId: p.id, productLabel: `${p.name} (${p.sku})`, productName: l.productName || p.name, brandName: l.brandName || p.brand_name || '' }
                        : { productId: '', productLabel: '' })} />
                    </div>
                  </td>
                  <td>
                    <input className="cell" aria-label={`Line ${i + 1} brand`} value={l.brandName} placeholder="Brand" onChange={(e) => updateLine(l.key, { brandName: e.target.value })} />
                    <input className="cell" style={{ marginTop: 6 }} aria-label={`Line ${i + 1} product type`} value={l.productType} placeholder="Type" onChange={(e) => updateLine(l.key, { productType: e.target.value })} />
                  </td>
                  <td>
                    <textarea className="cell" rows={2} aria-label={`Line ${i + 1} specifications`} value={l.specifications} placeholder="Fabric, fit, sleeve…" onChange={(e) => updateLine(l.key, { specifications: e.target.value })} style={{ width: '100%' }} />
                    <input className="cell" style={{ marginTop: 6 }} aria-label={`Line ${i + 1} quality`} value={l.qualitySpecs} placeholder="Quality (GSM, fastness…)" onChange={(e) => updateLine(l.key, { qualitySpecs: e.target.value })} />
                  </td>
                  <td>
                    <input className="cell" aria-label={`Line ${i + 1} colour`} value={l.colour} placeholder="Colour" onChange={(e) => updateLine(l.key, { colour: e.target.value })} />
                    <input className="cell" style={{ marginTop: 6 }} aria-label={`Line ${i + 1} size`} value={l.sizeLabel} placeholder="Size / ratio" onChange={(e) => updateLine(l.key, { sizeLabel: e.target.value })} />
                  </td>
                  <td><input className="cell num" type="number" min="0" step="1" inputMode="numeric" aria-label={`Line ${i + 1} quantity`} required value={l.quantity} onChange={(e) => updateLine(l.key, { quantity: e.target.value })} /></td>
                  <td><input className="cell" style={{ width: 70 }} aria-label={`Line ${i + 1} unit`} value={l.unit} onChange={(e) => updateLine(l.key, { unit: e.target.value })} /></td>
                  <td><input className="cell num" type="number" min="0" step="0.01" inputMode="decimal" aria-label={`Line ${i + 1} target price`} value={l.targetPrice} onChange={(e) => updateLine(l.key, { targetPrice: e.target.value })} /></td>
                  <td><button type="button" className="btn ghost sm" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button type="button" className="btn sm mt" onClick={() => setLines((ls) => [...ls, blankLine()])}>Add product line</button>
        <p className="note">Lines linked to a catalogue product can be turned into a purchase order directly; unlinked lines must be linked before PO generation.</p>
      </div>

      <div className="panel">
        <h3>Vendor enquiry</h3>
        <div className="row" role="radiogroup" aria-label="Enquiry type">
          <label><input type="radio" name="etype" checked={h.enquiryType === 'broadcast'} onChange={() => setH((x) => ({ ...x, enquiryType: 'broadcast' }))} /> Broadcast to all eligible vendors (plus the vendors selected below)</label>
          <label><input type="radio" name="etype" checked={h.enquiryType === 'private'} onChange={() => setH((x) => ({ ...x, enquiryType: 'private' }))} /> Private — only the vendors selected below</label>
        </div>
        {suppliers.length ? (
          <>
            <div className="filters mt">
              <input type="search" aria-label="Filter vendors" placeholder="Filter vendors…" value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)} />
              <span className="muted">{h.preferredSupplierIds.length} selected</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
              {visibleSuppliers.map((s) => (
                <label key={s.id} className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={h.preferredSupplierIds.includes(s.id)} onChange={() => toggleSupplier(s.id)} />
                  <span>{s.company_name} <span className="muted mono">{s.code}</span>{Number(s.is_approved) === 0 ? <span className="tag-exp"> not approved</span> : null}</span>
                </label>
              ))}
            </div>
          </>
        ) : (
          <p className="note">{user?.isSuperAdmin || user?.permissions?.includes('masters.view') ? 'No active vendors found.' : 'Vendor list requires master-data access; the purchase manager selects vendors when publishing.'}</p>
        )}
      </div>
    </form>
  );
}

function asArray(v) {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : []; } catch { return []; }
}

function toLocalInput(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
