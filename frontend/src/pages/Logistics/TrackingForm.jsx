import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api, { assetUrl } from '../../api.js';
import { useDebounce } from '../../hooks/useDebounce.js';
import {
  useLogistics, LOCATION_META, TRANSPORT_MODES, DOC_TYPES, ACCEPT_DOCS, docTypeLabel,
  fmtDate, fmtMoney, fmtNum, fmtDateTime, errMsg,
} from './logistics.js';
import { SaveIndicator, StatusBadge, LocationPill } from './LogisticsUI.jsx';
import { useAutoSave } from './useAutoSave.js';

// key (API field) → [column in the record, label, input type, immediate save?]
const FIELDS = {
  transporterName: ['transporter_name', 'Transporter name', 'text'],
  transportCompany: ['transport_company', 'Transport company', 'text'],
  transporterContact: ['transporter_contact', 'Transporter contact number', 'tel'],
  driverName: ['driver_name', 'Driver name', 'text'],
  vehicleNumber: ['vehicle_number', 'Vehicle number', 'text'],
  transportMode: ['transport_mode', 'Transport mode', 'select', true],
  trackingNumber: ['tracking_number', 'Tracking number', 'text'],
  lrNumber: ['lr_number', 'LR number', 'text'],
  lrDate: ['lr_date', 'LR date', 'date', true],
  invoiceNumber: ['invoice_number', 'Invoice number', 'text'],
  ewayBillNumber: ['eway_bill_number', 'E-way bill number', 'text'],
  dispatchDate: ['dispatch_date', 'Dispatch date', 'date', true],
  dispatchLocation: ['dispatch_location', 'Dispatch location', 'text'],
  destinationLocation: ['destination_location', 'Destination location', 'text'],
  expectedDeliveryDate: ['expected_delivery_date', 'Expected delivery date', 'date', true],
  packageCount: ['package_count', 'Number of packages', 'number'],
  totalQuantity: ['total_quantity', 'Total quantity (pcs)', 'number'],
  totalWeightKg: ['total_weight_kg', 'Weight (kg)', 'number'],
  shippingCharges: ['shipping_charges', 'Shipping charges (₹)', 'number'],
  supplierName: ['supplier_name', 'Supplier name (when no PO)', 'text'],
  notes: ['notes', 'Remarks', 'textarea'],
};
const toForm = (rec) => Object.fromEntries(Object.entries(FIELDS).map(([k, [col]]) => [k, rec?.[col] ?? '']));
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
  const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
}));

function PoPicker({ location, value, onPick, disabled, error }) {
  const [q, setQ] = useState('');
  const dq = useDebounce(q, 300);
  const [results, setResults] = useState([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    api.get('/logistics/po-search', { params: { location, q: dq } })
      .then((r) => setResults(r.data.data)).catch(() => setResults([])).finally(() => setLoading(false));
  }, [dq, open, location]);
  return (
    <div className="lg-po-picker">
      <input placeholder={value ? `Change PO (current ${value})…` : 'Search PO number or supplier…'} value={q} disabled={disabled}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 200)} onChange={(e) => setQ(e.target.value)}
        aria-label="Search purchase order" className={error ? 'lg-invalid' : ''} />
      {open && (
        <div className="lg-po-results" role="listbox">
          {loading && <div className="muted lg-pad">Searching…</div>}
          {!loading && results.length === 0 && <div className="muted lg-pad">No approved / issued POs found for {location}.</div>}
          {results.map((p) => (
            <button type="button" role="option" key={p.id} className="lg-po-option" onMouseDown={(e) => e.preventDefault()}
              onClick={() => { onPick(p); setQ(''); setOpen(false); }}>
              <span className="mono lg-strong">{p.po_number}</span>
              <span>{p.supplier_name} · {p.section_name}</span>
              <span className="muted">{fmtDate(p.po_date)} · {p.status.replace(/_/g, ' ')} · {fmtMoney(p.grand_total)}{p.lr_count ? ` · ${p.lr_count} LR(s)` : ''}</span>
            </button>
          ))}
        </div>
      )}
      {error && <span className="lg-field-error">{error}</span>}
    </div>
  );
}

export default function TrackingForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { location, locations, can } = useLogistics();
  const [record, setRecord] = useState(null);
  const [form, setForm] = useState(toForm(null));
  const [loading, setLoading] = useState(Boolean(id));
  const [loadError, setLoadError] = useState('');
  const [po, setPo] = useState(null);
  const [transporters, setTransporters] = useState([]);
  const [docs, setDocs] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [uploading, setUploading] = useState('');
  const [scanState, setScanState] = useState('');
  const clientKey = useMemo(() => newKey(), []);
  const restored = useRef(false);

  const storeCode = record?.destination_store || location;
  const loc = locations.find((l) => l.code === storeCode);

  const onCreated = useCallback((rec) => {
    navigate(`/lr-tracking/t/${rec.id}/edit`, { replace: true });
  }, [navigate]);
  const save = useAutoSave({ record, setRecord, location: storeCode, clientKey, onCreated });

  const loadPo = useCallback((poId, store) => {
    if (!poId) { setPo(null); return; }
    api.get(`/logistics/po/${poId}`, { params: { location: store } }).then((r) => setPo(r.data)).catch(() => setPo(null));
  }, []);
  const loadDocs = useCallback((rid) => {
    if (!rid) return;
    api.get(`/logistics/tracking/${rid}`).then((r) => setDocs(r.data.documents)).catch(() => {});
  }, []);

  // Load existing record (also the path taken after a browser refresh).
  useEffect(() => {
    if (!id) return;
    setLoading(true);
    api.get(`/logistics/tracking/${id}`).then((r) => {
      const rec = r.data.data;
      setRecord(rec);
      const base = toForm(rec);
      if (!restored.current) {
        restored.current = true;
        const buf = save.restoreBuffer(rec.id);
        if (buf?.fields) Object.assign(base, buf.fields);
      }
      setForm(base);
      setDocs(r.data.documents);
      loadPo(rec.po_id, rec.destination_store);
    }).catch((e) => setLoadError(errMsg(e))).finally(() => setLoading(false));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.get('/logistics/transporters').then((r) => setTransporters(r.data.data.filter((t) => t.is_active))).catch(() => {});
  }, []);
  useEffect(() => {
    if (id || !location || location === 'ALL') return;
    api.get('/logistics/tracking/drafts', { params: { location } }).then((r) => setDrafts(r.data.data)).catch(() => {});
  }, [id, location]);

  // Keep server-normalised values (e.g. upper-cased LR) once they are saved and not being edited.
  useEffect(() => {
    if (!record) return;
    setForm((f) => {
      const next = { ...f };
      for (const [k, [col]] of Object.entries(FIELDS)) {
        if (document.activeElement?.name !== k && save.state !== 'saving') next[k] = record[col] ?? '';
      }
      return next;
    });
  }, [record?.row_version]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!can.manage) return <div className="lg-error">You do not have permission to create or edit LR tracking records.</div>;
  if (!id && location === 'ALL') return <div className="card"><p>Choose a single location (BEL, DAV or SHI) in the location selector to create a tracking entry.</p></div>;
  if (loading) return <div className="lg-skeleton" style={{ height: 400 }} />;
  if (loadError) return <div className="lg-error">{loadError}</div>;

  const locked = record && ['completed', 'cancelled', 'returned_to_supplier'].includes(record.current_status);
  const change = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    save.queue(k, v, { immediate: Boolean(FIELDS[k][3]) });
  };
  const fieldProps = (k) => ({
    name: k, id: `f-${k}`, value: form[k] ?? '', disabled: locked,
    className: save.fieldErrors[k] ? 'lg-invalid' : '',
    onChange: (e) => change(k, e.target.value),
    onBlur: () => save.flush(),
  });
  const input = (k, extra = {}) => {
    const [, label, type] = FIELDS[k];
    return (
      <label className="lg-field" htmlFor={`f-${k}`}>
        <span>{label}{extra.required && <em className="lg-req"> *</em>}</span>
        {type === 'textarea' ? <textarea rows={3} {...fieldProps(k)} />
          : type === 'select' ? (
            <select {...fieldProps(k)}>
              <option value="">Select…</option>
              {TRANSPORT_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          ) : <input type={type === 'number' ? 'number' : type} min={type === 'number' ? 0 : undefined} step={k === 'totalWeightKg' || k === 'shippingCharges' ? '0.01' : undefined} {...fieldProps(k)} {...(extra.inputProps || {})} />}
        {save.fieldErrors[k] && <span className="lg-field-error">{save.fieldErrors[k]}</span>}
        {extra.hint && <span className="lg-hint">{extra.hint}</span>}
      </label>
    );
  };

  const pickPo = (p) => {
    save.queue('poId', p.id, { immediate: true });
    loadPo(p.id, storeCode);
  };
  const pickTransporter = (code) => save.queue('transporterCode', code, { immediate: true });

  // Ensure the record exists before attaching files.
  const ensureRecord = async () => {
    if (record?.id) return record;
    const r = await api.post('/logistics/tracking', { clientKey, location: storeCode, fields: {} });
    setRecord(r.data.data);
    return r.data.data;
  };
  const uploadDocs = async (docType, files) => {
    if (!files?.length) return;
    setUploading(docType);
    try {
      const rec = await ensureRecord();
      const fd = new FormData();
      fd.append('docType', docType);
      for (const f of files) fd.append('files', f);
      await api.post(`/logistics/tracking/${rec.id}/documents`, fd);
      loadDocs(rec.id);
      if (!id) navigate(`/lr-tracking/t/${rec.id}/edit`, { replace: true });
    } catch (e) {
      alert(errMsg(e, 'Upload failed'));
    } finally {
      setUploading('');
    }
  };
  const removeDoc = async (doc) => {
    if (!window.confirm(`Remove ${doc.original_filename}? It stays in the audit trail.`)) return;
    try { await api.delete(`/logistics/tracking/${record.id}/documents/${doc.id}`); loadDocs(record.id); } catch (e) { alert(errMsg(e)); }
  };

  // OCR: read an LR photo/PDF and fill empty fields (user verifies; auto-saved).
  const scanLr = async (file) => {
    if (!file) return;
    setScanState('Reading document…');
    try {
      const fd = new FormData();
      fd.append('document', file);
      const r = await api.post('/lr/upload', fd);
      const x = r.data.extracted || {};
      const fill = {
        lrNumber: x.lrNumber, invoiceNumber: x.invoiceNumber, ewayBillNumber: x.ewayBillNumber, vehicleNumber: x.vehicleNumber,
        packageCount: x.packageCount, totalWeightKg: x.totalWeightKg, dispatchDate: x.dispatchDate || x.bookingDate,
        lrDate: x.bookingDate, dispatchLocation: x.originLocation,
      };
      let n = 0;
      for (const [k, v] of Object.entries(fill)) {
        if (v !== undefined && v !== null && v !== '' && !form[k]) { change(k, String(v)); n++; }
      }
      if (x.transporterCode && x.transporterCode !== 'other' && !record?.transporter_name && transporters.some((t) => t.code === x.transporterCode)) {
        pickTransporter(x.transporterCode); n++;
      }
      await uploadDocs('lr', [file]);
      setScanState(n ? `Filled ${n} field(s) from the document — please verify.` : 'No new details found; the document was attached.');
    } catch (e) {
      setScanState(`Could not read the document: ${errMsg(e)}`);
    }
  };

  const active = record?.record_state === 'active';
  const missing = [!form.lrNumber && 'LR number', !(record?.transporter_name || form.transporterName) && 'transporter'].filter(Boolean);

  return (
    <div className="lg-form">
      <div className="lg-form-head">
        <div>
          <h2>{record ? (record.lr_number ? `LR ${record.lr_number}` : 'New LR Tracking') : 'Create New Tracking'}</h2>
          <div className="lg-form-meta">
            {record?.tracking_code ? <span className="mono lg-code">Tracking ID: {record.tracking_code}</span> : <span className="muted">The tracking ID is generated when you start typing.</span>}
            {record && <span className={`lg-badge ${active ? 'tone-green' : 'tone-amber'}`}>{active ? 'Active' : 'Draft'}</span>}
            {record && active && <StatusBadge status={record.current_status} />}
            <LocationPill code={storeCode} />
          </div>
        </div>
        <div className="lg-form-head-right">
          <SaveIndicator state={save.state} error={save.error} savedAt={save.savedAt} onRetry={save.retry} />
          {record?.id && active && <Link className="btn sm" to={`/lr-tracking/t/${record.id}`}>Open tracking & timeline →</Link>}
        </div>
      </div>
      {record && !active && (
        <div className="lg-note">Draft saved. Enter the <strong>{missing.join(' and ') || 'remaining details'}</strong> to activate live tracking.</div>
      )}
      {locked && <div className="lg-note">This shipment is {record.current_status.replace(/_/g, ' ')} and can no longer be edited.</div>}

      {!id && drafts.length > 0 && (
        <div className="card lg-drafts">
          <strong>Resume an unfinished entry</strong>
          <ul>
            {drafts.map((d) => (
              <li key={d.id}><Link to={`/lr-tracking/t/${d.id}/edit`}>{d.tracking_code}</Link> — {[d.po_number, d.supplier_name, d.transporter_name, d.lr_number].filter(Boolean).join(' · ') || 'empty draft'} <span className="muted">· saved {fmtDateTime(d.updated_at)}</span></li>
            ))}
          </ul>
        </div>
      )}

      <section className="card lg-sec">
        <h3>1. Location</h3>
        <div className="lg-grid3">
          <div className="lg-ro"><span>Location code</span><strong>{storeCode}</strong></div>
          <div className="lg-ro"><span>Location name</span><strong>{loc?.name || LOCATION_META[storeCode]?.name}</strong></div>
          <div className="lg-ro"><span>Branch address</span><strong>{loc?.address || '—'}</strong></div>
        </div>
      </section>

      <section className="card lg-sec">
        <h3>2. Purchase Order</h3>
        <PoPicker location={storeCode} value={record?.po_number} disabled={locked} onPick={pickPo} error={save.fieldErrors.poId} />
        {po ? (
          <div className="lg-po-card">
            <div className="lg-grid4">
              <div className="lg-ro"><span>PO number</span><Link to={`/purchase-orders/${po.data.id}`} className="mono lg-strong">{po.data.po_number}</Link></div>
              <div className="lg-ro"><span>PO date</span><strong>{fmtDate(po.data.po_date)}</strong></div>
              <div className="lg-ro"><span>Supplier</span><strong>{po.data.supplier_name}</strong></div>
              <div className="lg-ro"><span>Supplier ID</span><strong className="mono">{po.data.supplier_code}</strong></div>
              <div className="lg-ro"><span>Supplier contact</span><strong>{[po.data.supplier_contact_person, po.data.supplier_mobile].filter(Boolean).join(' · ') || '—'}</strong></div>
              <div className="lg-ro"><span>Supplier location</span><strong>{po.data.supplier_address || '—'}</strong></div>
              <div className="lg-ro"><span>Department</span><strong>{po.data.department_name}</strong></div>
              <div className="lg-ro"><span>Section</span><strong>{po.data.section_name}</strong></div>
              <div className="lg-ro"><span>Total quantity</span><strong>{fmtNum(po.data.total_quantity)} pcs</strong></div>
              <div className="lg-ro"><span>Total PO value</span><strong>{fmtMoney(po.data.grand_total)}</strong></div>
              <div className="lg-ro"><span>Delivery location</span><strong>{po.data.delivery_location_name || po.data.division_name}</strong></div>
              <div className="lg-ro"><span>PO status</span><strong>{po.data.status.replace(/_/g, ' ')}</strong></div>
            </div>
            <div className="lg-table-wrap">
              <table className="grid lg-items">
                <thead><tr><th></th><th>Product</th><th>Code</th><th className="num">Ordered</th><th className="num">Received</th><th className="num">Pending</th></tr></thead>
                <tbody>
                  {po.items.map((i) => (
                    <tr key={i.po_item_id}>
                      <td>{i.image_url ? <img src={assetUrl(i.image_url)} alt="" className="lg-thumb" loading="lazy" /> : <span className="lg-thumb empty" />}</td>
                      <td>{i.product_name}<div className="muted lg-small">{[i.brand_name, i.colour_name].filter(Boolean).join(' · ')}</div></td>
                      <td className="mono">{i.sku}</td>
                      <td className="num">{i.ordered_qty}</td><td className="num">{i.accepted_qty}</td><td className="num">{i.pending_qty}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {po.shipments.filter((s) => s.id !== record?.id).length > 0 && (
              <p className="muted lg-small">Other LRs on this PO: {po.shipments.filter((s) => s.id !== record?.id).map((s) => `${s.lr_number || s.tracking_code} (${s.status_label})`).join(', ')}</p>
            )}
            {!locked && record?.store_received_status === 'pending' && (
              <button type="button" className="btn sm ghost" onClick={() => { save.queue('poId', null, { immediate: true }); setPo(null); }}>Remove PO link</button>
            )}
          </div>
        ) : (
          <div className="lg-grid3" style={{ marginTop: 10 }}>{input('supplierName', { hint: 'Only needed for shipments without a purchase order' })}</div>
        )}
      </section>

      <section className="card lg-sec">
        <div className="lg-sec-head">
          <h3>3. Transport</h3>
          <label className="btn sm lg-scan">
            📷 Scan LR document to auto-fill
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" capture="environment" hidden disabled={locked} onChange={(e) => { scanLr(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
        </div>
        {scanState && <div className="lg-note">{scanState}</div>}
        <div className="lg-grid3">
          <label className="lg-field">
            <span>Transporter<em className="lg-req"> *</em></span>
            <select value={record?.transporter_code && record.transporter_code !== 'other' ? record.transporter_code : (record?.transporter_name ? 'other' : '')}
              disabled={locked} className={save.fieldErrors.transporterCode ? 'lg-invalid' : ''} onChange={(e) => pickTransporter(e.target.value)}>
              <option value="">Select transporter…</option>
              {transporters.map((t) => <option key={t.code} value={t.code}>{t.name}{t.integration_type !== 'manual' ? ' (live tracking)' : ''}</option>)}
            </select>
            {save.fieldErrors.transporterCode && <span className="lg-field-error">{save.fieldErrors.transporterCode}</span>}
            <span className="lg-hint">Not listed? Choose “Other Transporter” and type the name, or add it under Transporters.</span>
          </label>
          {input('transporterName', { required: true })}
          {input('transportCompany')}
          {input('transporterContact')}
          {input('driverName')}
          {input('vehicleNumber', { inputProps: { placeholder: 'KA-17 A 1234' } })}
          {input('transportMode')}
          {input('lrNumber', { required: true })}
          {input('lrDate')}
          {input('trackingNumber', { hint: 'Docket / AWB number used by the transporter, if different from LR' })}
          {input('invoiceNumber')}
          {input('ewayBillNumber', { hint: 'Where applicable' })}
        </div>
      </section>

      <section className="card lg-sec">
        <h3>4. Dispatch</h3>
        <div className="lg-grid3">
          {input('dispatchDate')}
          {input('dispatchLocation', { inputProps: { placeholder: 'e.g. Surat' } })}
          {input('destinationLocation')}
          {input('expectedDeliveryDate')}
          {input('packageCount')}
          {input('totalQuantity')}
          {input('totalWeightKg')}
          {input('shippingCharges')}
        </div>
        <div style={{ marginTop: 12 }}>{input('notes')}</div>
      </section>

      <section className="card lg-sec">
        <h3>5. Documents</h3>
        <p className="muted lg-small">PDF, JPG, JPEG, PNG, WEBP, HEIC, Word, Excel, CSV or TXT · up to 25 MB each. Files are saved immediately.</p>
        <div className="lg-doc-grid">
          {DOC_TYPES.filter(([t]) => t !== 'receiving_photo').map(([type, label]) => {
            const list = docs.filter((d) => d.doc_type === type);
            return (
              <div key={type} className="lg-doc-slot">
                <div className="lg-doc-slot-head">
                  <strong>{label}</strong>
                  <label className={`btn sm ${uploading === type ? 'disabled' : ''}`}>
                    {uploading === type ? 'Uploading…' : '+ Upload'}
                    <input type="file" multiple accept={ACCEPT_DOCS} hidden disabled={locked || Boolean(uploading)}
                      onChange={(e) => { uploadDocs(type, [...e.target.files]); e.target.value = ''; }} />
                  </label>
                </div>
                {list.length === 0 ? <span className="muted lg-small">Not uploaded</span> : (
                  <ul className="lg-doc-list">
                    {list.map((d) => (
                      <li key={d.id}>
                        <a href={assetUrl(d.file_url)} target="_blank" rel="noreferrer">{d.original_filename}</a>
                        {!d.legacy && !locked && <button type="button" className="btn sm ghost" title="Remove" onClick={() => removeDoc(d)}>✕</button>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        {docs.filter((d) => d.doc_type === 'receiving_photo').length > 0 && (
          <p className="muted lg-small">{docs.filter((d) => d.doc_type === 'receiving_photo').length} {docTypeLabel('receiving_photo').toLowerCase()}(s) on the tracking page.</p>
        )}
      </section>

      <div className="lg-form-foot">
        <SaveIndicator state={save.state} error={save.error} savedAt={save.savedAt} onRetry={save.retry} />
        {record?.id && active
          ? <Link className="btn primary" to={`/lr-tracking/t/${record.id}`} onClick={() => save.flush()}>Done — view tracking</Link>
          : <span className="muted">Everything you enter is saved to the server automatically.</span>}
      </div>
    </div>
  );
}
