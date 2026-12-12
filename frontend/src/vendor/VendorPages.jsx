import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { assetUrl, errMessage, formatBytes } from '../api.js';
import Modal from '../components/Modal.jsx';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { Chip, PAYMENT_TERMS, fmtDate, fmtDateTime, inr, isoDay, label, qty } from '../utils/format.jsx';
import vapi from './vendorApi.js';

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const day = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');

function useLoad(path, params) {
  const key = JSON.stringify(params || {});
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => vapi.get(path, { params: JSON.parse(key) })
    .then((r) => { setData(r.data.data); setError(''); })
    .catch((e) => setError(errMessage(e))), [path, key]);
  useEffect(() => { setData(null); load(); }, [load]);
  return { data, error, reload: load, setError };
}

// ─── Dashboard ──────────────────────────────────────────────────────────────
export function VendorDashboard({ counts }) {
  const { data, reload } = useLoad('/dashboard');
  const c = data?.counts || counts || {};
  const cards = [
    ['new_enquiries', 'New enquiries', '/vendor/enquiries'], ['drafts', 'Draft quotations', '/vendor/quotations/drafts'],
    ['submitted', 'Submitted', '/vendor/quotations/submitted'], ['revision_requests', 'Revision requests', '/vendor/quotations/revisions'],
    ['won', 'Won', '/vendor/quotations/won'], ['lost', 'Lost', '/vendor/quotations/lost'],
    ['awaiting_ack', 'POs to acknowledge', '/vendor/orders'], ['open_orders', 'Open purchase orders', '/vendor/dispatch'],
  ];
  async function markRead() { await vapi.post('/notifications/read').catch(() => {}); reload(); }
  return (
    <>
      <h1 className="page-title">Dashboard</h1>
      <div className="stat-row">
        {cards.map(([k, l, to]) => <Link key={k} className="stat" to={to}><div className="stat-v">{c[k] ?? '—'}</div><div className="stat-l">{l}</div></Link>)}
      </div>
      <div className="panel">
        <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>Notifications {c.unread ? <span className="wf-count">{c.unread}</span> : null}</h3>
          {c.unread ? <button className="btn sm right" onClick={markRead}>Mark all read</button> : null}
        </div>
        {!data ? <TableSkeleton rows={3} columns={2} /> : (
          <ul className="timeline">
            {data.notifications.map((n) => (
              <li key={n.id} style={{ opacity: Number(n.is_read) ? 0.7 : 1 }}>
                <div><b>{n.title}</b></div>{n.body && <div>{n.body}</div>}<div className="t-time">{fmtDateTime(n.created_at)}</div>
              </li>
            ))}
            {!data.notifications.length && <li className="muted">No notifications yet.</li>}
          </ul>
        )}
      </div>
    </>
  );
}

// ─── Enquiries ──────────────────────────────────────────────────────────────
export function Enquiries() {
  const [status, setStatus] = useState('open');
  const { data, error } = useLoad('/enquiries', { status });
  const navigate = useNavigate();
  return (
    <>
      <h1 className="page-title">Purchase Enquiries</h1>
      <p className="page-sub">Enquiries BSC has invited you to quote for. Each vendor's quotation is private.</p>
      <div className="filters">
        {[['open', 'Open'], ['closed', 'Closed'], ['declined', 'Declined'], ['all', 'All']].map(([v, l]) => (
          <button key={v} className={`btn sm${status === v ? ' primary' : ''}`} aria-pressed={status === v} onClick={() => setStatus(v)}>{l}</button>
        ))}
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="panel" style={{ padding: 0 }}>
        {!data ? <TableSkeleton rows={5} columns={8} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>Enquiry</th><th>Title</th><th>Deliver to</th><th className="num">Lines / qty</th><th>Required by</th><th>Quote by</th><th>Invitation</th><th>Your quotation</th></tr></thead>
              <tbody>
                {data.map((e) => (
                  <tr key={e.invitation_id} className="clickable" onClick={() => navigate(`/vendor/enquiries/${e.invitation_id}`)}>
                    <td><Link className="mono" to={`/vendor/enquiries/${e.invitation_id}`} onClick={(x) => x.stopPropagation()}>{e.pr_number}</Link></td>
                    <td>{e.title}</td><td>{e.delivery_code}{e.delivery_city ? ` · ${e.delivery_city}` : ''}</td>
                    <td className="num">{e.line_count} / {qty(e.total_quantity)}</td><td>{fmtDate(e.required_by)}</td><td>{fmtDateTime(e.quote_deadline)}</td>
                    <td><Chip status={e.invitation_status} /></td><td>{e.quotation_status ? <Chip status={e.quotation_status} /> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
                {!data.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 24 }}>No enquiries here.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

const emptyHeader = { vendorReference: '', paymentTerms: 'net_30', creditDays: '30', leadTimeDays: '', expectedDispatchDate: '', validUntil: isoDay(15), warranty: '', remarks: '', freight: '0', otherCharges: '0' };

export function EnquiryDetail() {
  const { id } = useParams();
  const { data: enq, error, reload, setError } = useLoad(`/enquiries/${id}`);
  const [h, setH] = useState(emptyHeader);
  const [lines, setLines] = useState({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');

  // Load the saved quotation (or defaults) into the form whenever the enquiry is (re)loaded.
  useEffect(() => {
    if (!enq) return;
    const q = enq.quotation;
    setH(q ? {
      vendorReference: q.vendor_reference || '', paymentTerms: q.payment_terms || 'net_30', creditDays: q.credit_days ?? '',
      leadTimeDays: q.lead_time_days ?? '', expectedDispatchDate: day(q.expected_dispatch_date), validUntil: day(q.valid_until),
      warranty: q.warranty || '', remarks: q.remarks || '', freight: String(q.freight_amount ?? 0), otherCharges: String(q.other_charges ?? 0),
    } : emptyHeader);
    setLines(Object.fromEntries(enq.items.map((i) => {
      const ql = q?.items?.find((x) => x.requisition_item_id === i.id);
      return [i.id, ql ? {
        quote: true, offeredProductName: ql.offered_product_name || '', brand: ql.brand || '', specifications: ql.specifications || '',
        offeredQuantity: String(Number(ql.offered_quantity)), unitPrice: String(Number(ql.unit_price)), discountPercent: String(Number(ql.discount_percent)),
        taxPercent: String(Number(ql.tax_percent)), availableStock: ql.available_stock ?? '', moq: ql.moq ?? '', leadTimeDays: ql.lead_time_days ?? '',
      } : {
        quote: !q, offeredProductName: i.product_name, brand: i.brand_name || '', specifications: '', offeredQuantity: String(Number(i.quantity)),
        unitPrice: '', discountPercent: '0', taxPercent: '5', availableStock: '', moq: '', leadTimeDays: '',
      }];
    })));
  }, [enq]);

  const q = enq?.quotation;
  const deadlinePassed = enq?.quote_deadline && new Date(enq.quote_deadline) <= new Date();
  const editable = enq && enq.invitation_status !== 'declined' && (
    q?.status === 'revision_requested'
      ? ['enquiry_open', 'evaluation'].includes(enq.requisition_status)
      : enq.requisition_status === 'enquiry_open' && !deadlinePassed && (!q || ['draft', 'submitted'].includes(q.status)));

  const totals = useMemo(() => {
    let sub = 0; let disc = 0; let tax = 0;
    for (const l of Object.values(lines)) {
      if (!l.quote || l.unitPrice === '') continue;
      const s = round2(Number(l.unitPrice) * Number(l.offeredQuantity || 0));
      const d = round2(s * Number(l.discountPercent || 0) / 100);
      sub += s; disc += d; tax += round2((s - d) * Number(l.taxPercent || 0) / 100);
    }
    const grand = round2(sub - disc + tax + Number(h.freight || 0) + Number(h.otherCharges || 0));
    return { sub: round2(sub), disc: round2(disc), tax: round2(tax), grand };
  }, [lines, h]);

  const body = () => ({
    ...h, rowVersion: q?.row_version,
    creditDays: h.creditDays === '' ? null : Number(h.creditDays), leadTimeDays: h.leadTimeDays === '' ? null : Number(h.leadTimeDays),
    expectedDispatchDate: h.expectedDispatchDate || null, validUntil: h.validUntil || null,
    freight: Number(h.freight || 0), otherCharges: Number(h.otherCharges || 0),
    items: Object.entries(lines).filter(([, l]) => l.quote && l.unitPrice !== '').map(([itemId, l]) => ({
      requisitionItemId: itemId, offeredProductName: l.offeredProductName, brand: l.brand, specifications: l.specifications,
      offeredQuantity: Number(l.offeredQuantity), unitPrice: Number(l.unitPrice), discountPercent: Number(l.discountPercent || 0),
      taxPercent: Number(l.taxPercent || 0), availableStock: l.availableStock === '' ? null : Number(l.availableStock),
      moq: l.moq === '' ? null : Number(l.moq), leadTimeDays: l.leadTimeDays === '' ? null : Number(l.leadTimeDays),
    })),
  });
  async function run(fn, msg) {
    if (busy) return;
    setBusy(true); setNotice(''); setError('');
    try { await fn(); setNotice(msg); await reload(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  const setL = (itemId, patch) => setLines((m) => ({ ...m, [itemId]: { ...m[itemId], ...patch } }));

  if (!enq && !error) return <TableSkeleton rows={6} columns={6} />;
  if (!enq) return <div className="alert error" role="alert">{error}</div>;
  return (
    <>
      <div className="page-head">
        <div>
          <div className="muted"><Link to="/vendor/enquiries">Enquiries</Link> / <span className="mono">{enq.pr_number}</span></div>
          <h1 className="page-title">{enq.title} <Chip status={enq.invitation_status} /></h1>
          <p className="page-sub">Deliver to {enq.delivery_location}{enq.delivery_address ? ` — ${enq.delivery_address}` : ''}{enq.delivery_city ? `, ${enq.delivery_city}` : ''} · required by {fmtDate(enq.required_by)} · quote by {fmtDateTime(enq.quote_deadline)}</p>
        </div>
        <div className="actions">
          {['invited', 'viewed'].includes(enq.invitation_status) && <button className="btn" disabled={busy} onClick={() => run(() => vapi.post(`/enquiries/${id}/acknowledge`), 'Enquiry acknowledged.')}>Acknowledge</button>}
          {enq.requisition_status === 'enquiry_open' && enq.invitation_status !== 'declined' && (!q || q.status === 'draft') && <button className="btn danger" onClick={() => setDeclining(true)}>Decline</button>}
        </div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok" role="status">{notice}</div>}
      {q?.status === 'revision_requested' && <div className="warn-box"><b>BSC asked you to revise this quotation:</b> {q.revision_note || '—'}</div>}
      {q && <p className="note">Quotation <span className="mono">{q.quotation_number}</span> · <Chip status={q.status} /> · version {q.version}{q.submitted_at ? ` · last submitted ${fmtDateTime(q.submitted_at)}` : ''}</p>}
      {!editable && enq.invitation_status !== 'declined' && <div className="warn-box">This enquiry is closed for changes{deadlinePassed ? ' (the deadline has passed)' : ''}.</div>}

      <div className="panel" style={{ padding: 0 }}>
        <div className="table-responsive">
          <table className="grid lines-table">
            <thead><tr><th>Requested item</th><th style={{ minWidth: 200 }}>Your offer</th><th className="num">Qty offered</th><th className="num">Unit price ₹ *</th><th className="num">Disc %</th><th className="num">GST %</th><th className="num">Stock / MOQ</th><th className="num">Lead days</th><th className="num">Line total</th></tr></thead>
            <tbody>
              {enq.items.map((i) => {
                const l = lines[i.id] || {};
                const s = round2(Number(l.unitPrice || 0) * Number(l.offeredQuantity || 0));
                const after = s - round2(s * Number(l.discountPercent || 0) / 100);
                const total = round2(after + round2(after * Number(l.taxPercent || 0) / 100));
                const dis = !editable || !l.quote;
                return (
                  <tr key={i.id}>
                    <td style={{ minWidth: 220 }}>
                      {i.image_url && <img className="thumb" src={assetUrl(i.image_url)} alt={i.product_name} loading="lazy" style={{ float: 'left', marginRight: 8 }} />}
                      <b>{i.line_no}. {i.product_name}</b><div className="muted">{[i.brand_name, i.product_type, i.colour, i.size_label].filter(Boolean).join(' · ')}</div>
                      <div>{qty(i.quantity)} {i.unit}</div>
                      {i.specifications && <div className="muted">{i.specifications}</div>}{i.quality_specs && <div className="muted">Quality: {i.quality_specs}</div>}
                      {editable && <label className="note"><input type="checkbox" checked={!!l.quote} onChange={(e) => setL(i.id, { quote: e.target.checked })} /> Quote this item</label>}
                    </td>
                    <td>
                      <input className="cell" aria-label={`Offered product line ${i.line_no}`} disabled={dis} value={l.offeredProductName || ''} onChange={(e) => setL(i.id, { offeredProductName: e.target.value })} />
                      <input className="cell" style={{ marginTop: 6 }} placeholder="Brand" aria-label={`Brand line ${i.line_no}`} disabled={dis} value={l.brand || ''} onChange={(e) => setL(i.id, { brand: e.target.value })} />
                      <input className="cell" style={{ marginTop: 6 }} placeholder="Specifications / remarks" aria-label={`Specifications line ${i.line_no}`} disabled={dis} value={l.specifications || ''} onChange={(e) => setL(i.id, { specifications: e.target.value })} />
                    </td>
                    <td><input className="cell num" type="number" min="1" aria-label={`Quantity line ${i.line_no}`} disabled={dis} value={l.offeredQuantity || ''} onChange={(e) => setL(i.id, { offeredQuantity: e.target.value })} /></td>
                    <td><input className="cell num" type="number" min="0" step="0.01" aria-label={`Unit price line ${i.line_no}`} disabled={dis} value={l.unitPrice || ''} onChange={(e) => setL(i.id, { unitPrice: e.target.value })} /></td>
                    <td><input className="cell num" type="number" min="0" max="100" step="0.01" aria-label={`Discount line ${i.line_no}`} disabled={dis} value={l.discountPercent || ''} onChange={(e) => setL(i.id, { discountPercent: e.target.value })} /></td>
                    <td><input className="cell num" type="number" min="0" max="100" step="0.01" aria-label={`GST line ${i.line_no}`} disabled={dis} value={l.taxPercent || ''} onChange={(e) => setL(i.id, { taxPercent: e.target.value })} /></td>
                    <td>
                      <input className="cell num" type="number" min="0" placeholder="Stock" aria-label={`Stock line ${i.line_no}`} disabled={dis} value={l.availableStock ?? ''} onChange={(e) => setL(i.id, { availableStock: e.target.value })} />
                      <input className="cell num" style={{ marginTop: 6 }} type="number" min="0" placeholder="MOQ" aria-label={`MOQ line ${i.line_no}`} disabled={dis} value={l.moq ?? ''} onChange={(e) => setL(i.id, { moq: e.target.value })} />
                    </td>
                    <td><input className="cell num" type="number" min="0" step="1" aria-label={`Lead time line ${i.line_no}`} disabled={dis} value={l.leadTimeDays ?? ''} onChange={(e) => setL(i.id, { leadTimeDays: e.target.value })} /></td>
                    <td className="num">{l.quote && l.unitPrice !== '' ? inr(total) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <h3>Terms</h3>
        <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="form-cols">
            <label className="field"><span className="field-label">Payment terms *</span>
              <select value={h.paymentTerms} onChange={(e) => setH({ ...h, paymentTerms: e.target.value })}>{PAYMENT_TERMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
            <label className="field"><span className="field-label">Credit days</span><input type="number" min="0" step="1" value={h.creditDays} onChange={(e) => setH({ ...h, creditDays: e.target.value })} /></label>
            <label className="field"><span className="field-label">Lead time (days)</span><input type="number" min="0" step="1" value={h.leadTimeDays} onChange={(e) => setH({ ...h, leadTimeDays: e.target.value })} /></label>
            <label className="field"><span className="field-label">Expected dispatch date</span><input type="date" min={isoDay(0)} value={h.expectedDispatchDate} onChange={(e) => setH({ ...h, expectedDispatchDate: e.target.value })} /></label>
            <label className="field"><span className="field-label">Quotation valid until *</span><input type="date" min={isoDay(0)} value={h.validUntil} onChange={(e) => setH({ ...h, validUntil: e.target.value })} /></label>
            <label className="field"><span className="field-label">Your reference</span><input maxLength={100} value={h.vendorReference} onChange={(e) => setH({ ...h, vendorReference: e.target.value })} /></label>
            <label className="field"><span className="field-label">Freight ₹</span><input type="number" min="0" step="0.01" value={h.freight} onChange={(e) => setH({ ...h, freight: e.target.value })} /></label>
            <label className="field"><span className="field-label">Other charges ₹</span><input type="number" min="0" step="0.01" value={h.otherCharges} onChange={(e) => setH({ ...h, otherCharges: e.target.value })} /></label>
            <label className="field wide"><span className="field-label">Warranty / quality commitment</span><input maxLength={2000} value={h.warranty} onChange={(e) => setH({ ...h, warranty: e.target.value })} /></label>
            <label className="field wide"><span className="field-label">Remarks</span><textarea rows={2} maxLength={4000} value={h.remarks} onChange={(e) => setH({ ...h, remarks: e.target.value })} /></label>
          </div>
        </fieldset>
        <div className="row" style={{ alignItems: 'center' }}>
          <span>Subtotal {inr(totals.sub)} − discount {inr(totals.disc)} + GST {inr(totals.tax)} + charges = <b>{inr(totals.grand)}</b></span>
          {editable && (
            <span className="right row" style={{ gap: 8 }}>
              <button className="btn" disabled={busy} onClick={() => run(() => vapi.put(`/enquiries/${id}/quotation`, body()), 'Draft saved. It is not visible to BSC until you submit it.')}>Save draft</button>
              <button className="btn primary" disabled={busy} onClick={() => run(() => vapi.post(`/enquiries/${id}/quotation/submit`, body()), 'Quotation submitted to BSC.')}>Submit quotation</button>
            </span>
          )}
        </div>
        <p className="note">Totals are recalculated by BSC's server when you save. Editing a submitted quotation turns it back into a draft until you submit it again (a new version).</p>
      </div>

      {q && <QuoteDocuments quotation={q} editable={editable || ['submitted', 'revision_requested', 'draft'].includes(q.status)} onChanged={reload} />}
      {q?.versions?.length > 0 && (
        <div className="panel"><h3>Submitted versions</h3>
          <ul>{q.versions.map((v) => <li key={v.version}>Version {v.version} · {fmtDateTime(v.created_at)} · {inr(v.grand_total)}</li>)}</ul>
        </div>
      )}
      {declining && (
        <Modal title="Decline this enquiry" onClose={() => setDeclining(false)} busy={busy}>
          <label className="field"><span className="field-label">Reason (required)</span><textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <div className="row">
            <button className="btn danger" disabled={busy || !reason.trim()} onClick={() => run(async () => { await vapi.post(`/enquiries/${id}/decline`, { reason: reason.trim() }); setDeclining(false); }, 'Enquiry declined.')}>Decline</button>
            <button className="btn" onClick={() => setDeclining(false)}>Back</button>
          </div>
        </Modal>
      )}
    </>
  );
}

function QuoteDocuments({ quotation, editable, onChanged }) {
  const [files, setFiles] = useState([]);
  const [docType, setDocType] = useState('document');
  const [itemId, setItemId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function upload() {
    setBusy(true); setError('');
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    fd.append('docType', docType);
    if (itemId) fd.append('quotationItemId', itemId);
    try { await vapi.post(`/quotations/${quotation.id}/documents`, fd, { timeout: 120000 }); setFiles([]); onChanged(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  async function remove(docId) {
    setBusy(true); setError('');
    try { await vapi.delete(`/documents/${docId}`); onChanged(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  return (
    <div className="panel">
      <h3>Product images &amp; documents</h3>
      {error && <div className="alert error" role="alert">{error}</div>}
      <p className="note">Upload only photographs you took or have the right to share (no images copied from other brands or websites). Catalogues, test reports and price lists are welcome.</p>
      <ul>
        {(quotation.documents || []).map((d) => (
          <li key={d.id}>
            <a href={assetUrl(d.url)} target="_blank" rel="noreferrer">{d.file_name}</a> <span className="muted">· {label(d.doc_type)} · {formatBytes(d.size_bytes)}</span>
            {editable && <> <button className="btn ghost sm" disabled={busy} onClick={() => remove(d.id)}>Remove</button></>}
          </li>
        ))}
        {!quotation.documents?.length && <li className="muted">Nothing uploaded yet.</li>}
      </ul>
      {editable && (
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="field"><span className="field-label">Type</span>
            <select value={docType} onChange={(e) => setDocType(e.target.value)}><option value="document">Document</option><option value="product_image">Product image</option></select></label>
          <label className="field"><span className="field-label">For item</span>
            <select value={itemId} onChange={(e) => setItemId(e.target.value)}>
              <option value="">Whole quotation</option>
              {(quotation.items || []).map((i) => <option key={i.id} value={i.id}>{i.line_no}. {i.requested_product}</option>)}
            </select></label>
          <label className="field"><span className="field-label">Files (max 10)</span>
            <input type="file" multiple accept={docType === 'product_image' ? 'image/jpeg,image/png,image/webp' : undefined} onChange={(e) => setFiles([...e.target.files].slice(0, 10))} /></label>
          <button className="btn primary" disabled={busy || !files.length} onClick={upload}>{busy ? 'Uploading…' : 'Upload'}</button>
        </div>
      )}
    </div>
  );
}

// ─── Quotations ─────────────────────────────────────────────────────────────
const QUOTE_TITLES = { drafts: 'Draft quotations', submitted: 'Submitted quotations', revisions: 'Revision requests', won: 'Won quotations', lost: 'Lost quotations' };
export function Quotations({ filter }) {
  const { data, error } = useLoad('/quotations', filter ? { status: filter } : {});
  const navigate = useNavigate();
  return (
    <>
      <h1 className="page-title">{QUOTE_TITLES[filter] || 'My quotations'}</h1>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="panel" style={{ padding: 0 }}>
        {!data ? <TableSkeleton rows={5} columns={7} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>Quotation</th><th>Enquiry</th><th>Version</th><th className="num">Total</th><th>Valid until</th><th>Updated</th><th>Status</th></tr></thead>
              <tbody>
                {data.map((q) => (
                  <tr key={q.id} className="clickable" onClick={() => navigate(`/vendor/enquiries/${q.invitation_id}`)}>
                    <td><Link className="mono" to={`/vendor/enquiries/${q.invitation_id}`} onClick={(e) => e.stopPropagation()}>{q.quotation_number}</Link></td>
                    <td>{q.pr_number} — {q.requisition_title}{q.revision_note && q.status === 'revision_requested' ? <div className="muted">{q.revision_note}</div> : null}</td>
                    <td>{q.version}</td><td className="num">{inr(q.grand_total)}</td><td>{fmtDate(q.valid_until)}</td><td>{fmtDateTime(q.updated_at)}</td><td><Chip status={q.status} /></td>
                  </tr>
                ))}
                {!data.length && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 24 }}>No quotations here.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

// ─── Purchase orders ────────────────────────────────────────────────────────
function OrdersTable({ rows, empty }) {
  const navigate = useNavigate();
  return (
    <div className="table-responsive">
      <table className="grid">
        <thead><tr><th>PO</th><th>Date</th><th>Deliver to</th><th className="num">Quantity</th><th className="num">Value</th><th>Delivery due</th><th>Acknowledged</th><th>LR / dispatch</th><th>Status</th></tr></thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} className="clickable" onClick={() => navigate(`/vendor/orders/${p.id}`)}>
              <td><Link className="mono" to={`/vendor/orders/${p.id}`} onClick={(e) => e.stopPropagation()}>{p.po_number}</Link></td>
              <td>{fmtDate(p.po_date)}</td><td>{p.delivery_code}</td><td className="num">{qty(p.total_quantity)}</td><td className="num">{inr(p.grand_total)}</td>
              <td>{fmtDate(p.expected_delivery_date)}</td><td>{p.supplier_confirmed_at ? fmtDate(p.supplier_confirmed_at) : <span className="tag-exp">Pending</span>}</td>
              <td>{p.lr_number ? <span className="mono">{p.lr_number}</span> : '—'}{p.dispatch_date ? <div className="muted">{fmtDate(p.dispatch_date)}</div> : null}</td>
              <td><Chip status={p.status} /></td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 24 }}>{empty}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export function Orders() {
  const { data, error } = useLoad('/orders');
  return (
    <>
      <h1 className="page-title">Purchase Orders</h1>
      <p className="page-sub">Orders BSC has issued to you. Acknowledge each order, then record the dispatch and LR.</p>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="panel" style={{ padding: 0 }}>{!data ? <TableSkeleton rows={5} columns={9} /> : <OrdersTable rows={data} empty="No purchase orders yet." />}</div>
    </>
  );
}

export function Dispatches() {
  const { data, error } = useLoad('/orders');
  const open = (data || []).filter((p) => ['issued', 'partially_received'].includes(p.status));
  return (
    <>
      <h1 className="page-title">Dispatch &amp; LR</h1>
      <p className="page-sub">Open orders. Record each consignment with its LR number and transporter so the BSC store can expect it.</p>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="panel" style={{ padding: 0 }}>{!data ? <TableSkeleton rows={5} columns={9} /> : <OrdersTable rows={open} empty="No open orders to dispatch." />}</div>
    </>
  );
}

const emptyDispatch = { dispatchDate: isoDay(0), lrNumber: '', transporterName: '', vehicleNumber: '', invoiceNumber: '', packageCount: '', dispatchedQuantity: '', expectedDeliveryDate: '', remarks: '' };

export function OrderDetail() {
  const { id } = useParams();
  const { data: po, error, reload, setError } = useLoad(`/orders/${id}`);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [ackRef, setAckRef] = useState('');
  const [d, setD] = useState(emptyDispatch);
  async function run(fn, msg) {
    setBusy(true); setNotice(''); setError('');
    try { await fn(); setNotice(msg); await reload(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  if (!po && !error) return <TableSkeleton rows={6} columns={6} />;
  if (!po) return <div className="alert error" role="alert">{error}</div>;
  const open = ['issued', 'partially_received'].includes(po.status);
  const sizes = (v) => { const a = typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return []; } })() : v; return Array.isArray(a) ? a.filter((s) => s.size).map((s) => `${s.size}: ${s.quantity}`).join(', ') : ''; };
  return (
    <>
      <div className="page-head">
        <div>
          <div className="muted"><Link to="/vendor/orders">Purchase orders</Link> / <span className="mono">{po.po_number}</span></div>
          <h1 className="page-title">{po.po_number} <Chip status={po.status} /></h1>
          <p className="page-sub">Dated {fmtDate(po.po_date)} · deliver to {po.delivery_location}{po.delivery_street ? `, ${po.delivery_street}` : ''}{po.delivery_city ? `, ${po.delivery_city}` : ''} by {fmtDate(po.expected_delivery_date)}{po.pr_number ? ` · against ${po.pr_number} / ${po.quotation_number}` : ''}</p>
        </div>
        <div className="actions no-print"><button className="btn" onClick={() => window.print()}>Print</button></div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok" role="status">{notice}</div>}
      <div className="panel" style={{ padding: 0 }}>
        <div className="table-responsive">
          <table className="grid">
            <thead><tr><th>#</th><th>Product</th><th>Sizes</th><th className="num">Quantity</th><th className="num">Unit price</th><th className="num">Received</th><th className="num">Rejected</th></tr></thead>
            <tbody>
              {po.items.map((i) => (
                <tr key={i.id}>
                  <td>{i.line_no}</td><td>{i.product_name} <span className="muted mono">{i.sku}</span>{i.brand_name ? <div className="muted">{i.brand_name}</div> : null}</td>
                  <td>{sizes(i.sizes) || '—'}</td><td className="num">{qty(i.total_quantity)}</td><td className="num">{inr(i.purchase_price)}</td>
                  <td className="num">{qty(i.received_qty)}</td><td className="num">{qty(i.rejected_qty)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ padding: '12px 16px' }} className="note">
          Subtotal {inr(po.subtotal)}{Number(po.order_discount_amount) ? ` · discount ${inr(po.order_discount_amount)}` : ''}
          {po.taxes.map((t) => ` · ${t.tax_name} ${Number(t.rate)}% ${inr(t.tax_amount)}`).join('')}
          {po.charges.map((c) => ` · ${c.description || label(c.charge_type)} ${inr(c.amount)}`).join('')} · <b>Total {inr(po.grand_total)}</b>
          {po.payment_terms ? ` · payment: ${po.payment_terms}` : ''}
        </div>
      </div>

      <div className="panel no-print">
        <h3>1. Acknowledge</h3>
        {po.supplier_confirmed_at
          ? <p>Acknowledged on {fmtDateTime(po.supplier_confirmed_at)}{po.supplier_reference ? ` · your reference ${po.supplier_reference}` : ''}.</p>
          : open ? (
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <label className="field"><span className="field-label">Your sales-order reference (optional)</span><input maxLength={100} value={ackRef} onChange={(e) => setAckRef(e.target.value)} /></label>
              <button className="btn primary" disabled={busy} onClick={() => run(() => vapi.post(`/orders/${id}/acknowledge`, { reference: ackRef || undefined }), 'Purchase order acknowledged.')}>Acknowledge purchase order</button>
            </div>
          ) : <p className="muted">This order is {label(po.status)}.</p>}
      </div>

      <div className="panel">
        <h3>2. Dispatch &amp; LR</h3>
        {po.dispatches.length > 0 && (
          <table className="grid" style={{ marginBottom: 14 }}>
            <thead><tr><th>Dispatched</th><th>LR</th><th>Transporter / vehicle</th><th>Invoice</th><th className="num">Packages</th><th className="num">Quantity</th><th>Expected</th></tr></thead>
            <tbody>{po.dispatches.map((x) => <tr key={x.id}><td>{fmtDate(x.dispatch_date)}</td><td className="mono">{x.lr_number || '—'}</td><td>{x.transporter_name || '—'}{x.vehicle_number ? ` · ${x.vehicle_number}` : ''}</td><td>{x.invoice_number || '—'}</td><td className="num">{x.package_count ?? '—'}</td><td className="num">{x.dispatched_quantity ?? '—'}</td><td>{fmtDate(x.expected_delivery_date)}</td></tr>)}</tbody>
          </table>
        )}
        {open && po.supplier_confirmed_at ? (
          <div className="no-print">
            <div className="form-cols">
              <label className="field"><span className="field-label">Dispatch date *</span><input type="date" max={isoDay(0)} value={d.dispatchDate} onChange={(e) => setD({ ...d, dispatchDate: e.target.value })} /></label>
              <label className="field"><span className="field-label">LR number</span><input maxLength={100} value={d.lrNumber} onChange={(e) => setD({ ...d, lrNumber: e.target.value })} /></label>
              <label className="field"><span className="field-label">Transporter</span><input maxLength={150} value={d.transporterName} onChange={(e) => setD({ ...d, transporterName: e.target.value })} /></label>
              <label className="field"><span className="field-label">Vehicle number</span><input maxLength={50} value={d.vehicleNumber} onChange={(e) => setD({ ...d, vehicleNumber: e.target.value })} /></label>
              <label className="field"><span className="field-label">Your invoice number</span><input maxLength={100} value={d.invoiceNumber} onChange={(e) => setD({ ...d, invoiceNumber: e.target.value })} /></label>
              <label className="field"><span className="field-label">Packages</span><input type="number" min="0" step="1" value={d.packageCount} onChange={(e) => setD({ ...d, packageCount: e.target.value })} /></label>
              <label className="field"><span className="field-label">Quantity dispatched</span><input type="number" min="0" step="1" value={d.dispatchedQuantity} onChange={(e) => setD({ ...d, dispatchedQuantity: e.target.value })} /></label>
              <label className="field"><span className="field-label">Expected delivery</span><input type="date" min={d.dispatchDate} value={d.expectedDeliveryDate} onChange={(e) => setD({ ...d, expectedDeliveryDate: e.target.value })} /></label>
              <label className="field wide"><span className="field-label">Remarks</span><input maxLength={2000} value={d.remarks} onChange={(e) => setD({ ...d, remarks: e.target.value })} /></label>
            </div>
            <button className="btn primary" disabled={busy || !d.dispatchDate || (!d.lrNumber.trim() && !d.transporterName.trim())} onClick={() => run(async () => {
              await vapi.post(`/orders/${id}/dispatch`, {
                ...d, packageCount: d.packageCount === '' ? null : Number(d.packageCount),
                dispatchedQuantity: d.dispatchedQuantity === '' ? null : Number(d.dispatchedQuantity), expectedDeliveryDate: d.expectedDeliveryDate || null,
              });
              setD(emptyDispatch);
            }, 'Dispatch recorded — BSC has been notified.')}>Record dispatch</button>
            <p className="note">Give at least the LR number or the transporter.</p>
          </div>
        ) : open ? <p className="muted">Acknowledge the order before recording a dispatch.</p> : null}
      </div>
    </>
  );
}

// ─── Documents ──────────────────────────────────────────────────────────────
export function Documents() {
  const { data, error, reload, setError } = useLoad('/documents');
  const [busy, setBusy] = useState(false);
  async function remove(docId) {
    setBusy(true);
    try { await vapi.delete(`/documents/${docId}`); await reload(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  return (
    <>
      <h1 className="page-title">Documents</h1>
      <p className="page-sub">Everything you have uploaded with your quotations. Upload new files from the quotation itself.</p>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="panel" style={{ padding: 0 }}>
        {!data ? <TableSkeleton rows={4} columns={5} /> : (
          <table className="grid">
            <thead><tr><th>File</th><th>Type</th><th>Attached to</th><th className="num">Size</th><th>Uploaded</th><th /></tr></thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.id}>
                  <td><a href={assetUrl(d.url)} target="_blank" rel="noreferrer">{d.file_name}</a></td><td>{label(d.doc_type)}</td><td>{label(d.entity_type)}</td>
                  <td className="num">{formatBytes(d.size_bytes)}</td><td>{fmtDateTime(d.uploaded_at)}</td>
                  <td><button className="btn ghost sm" disabled={busy} onClick={() => remove(d.id)}>Remove</button></td>
                </tr>
              ))}
              {!data.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>No documents uploaded.</td></tr>}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

// ─── Company profile ────────────────────────────────────────────────────────
export function Profile() {
  const { data, error, reload, setError } = useLoad('/profile');
  const [f, setF] = useState(null);
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => { if (data) setF({ contactPerson: data.contact_person || '', mobile: data.mobile || '', email: data.email || '', address: data.address || '' }); }, [data]);
  async function run(fn, msg) {
    setBusy(true); setNotice(''); setError('');
    try { await fn(); setNotice(msg); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  if (!data || !f) return error ? <div className="alert error" role="alert">{error}</div> : <TableSkeleton rows={4} columns={3} />;
  const pwOk = pw.newPassword.length >= 8 && /[A-Za-z]/.test(pw.newPassword) && /\d/.test(pw.newPassword) && pw.newPassword === pw.confirm && pw.currentPassword;
  return (
    <>
      <h1 className="page-title">Company Profile</h1>
      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok" role="status">{notice}</div>}
      <div className="panel">
        <dl className="kv" style={{ marginBottom: 16 }}>
          <div><dt>Company</dt><dd>{data.company_name}</dd></div><div><dt>Vendor code</dt><dd className="mono">{data.code}</dd></div>
          <div><dt>GSTIN</dt><dd className="mono">{data.gstin || '—'}</dd></div><div><dt>PAN</dt><dd className="mono">{data.pan || '—'}</dd></div>
          <div><dt>Payment terms on file</dt><dd>{data.payment_terms || '—'}</dd></div>
        </dl>
        <p className="note">Tax and bank details are changed only by BSC (send a request to your buyer). You can update your contact details.</p>
        <div className="form-cols">
          <label className="field"><span className="field-label">Contact person</span><input value={f.contactPerson} onChange={(e) => setF({ ...f, contactPerson: e.target.value })} /></label>
          <label className="field"><span className="field-label">Mobile</span><input value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></label>
          <label className="field"><span className="field-label">Email</span><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
          <label className="field wide"><span className="field-label">Address</span><textarea rows={2} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></label>
        </div>
        <button className="btn primary" disabled={busy} onClick={() => run(async () => { await vapi.put('/profile', f); await reload(); }, 'Contact details saved.')}>Save contact details</button>
      </div>
      <div className="panel">
        <h3>Users of this vendor account</h3>
        <ul>{data.users.map((u) => <li key={u.id}>{u.full_name} · {u.email} · {label(u.status)} · last sign-in {fmtDateTime(u.last_login_at)}</li>)}</ul>
      </div>
      <div className="panel">
        <h3>Change password</h3>
        <div className="form-cols">
          <label className="field"><span className="field-label">Current password</span><input type="password" autoComplete="current-password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} /></label>
          <label className="field"><span className="field-label">New password (8+ letters and numbers)</span><input type="password" autoComplete="new-password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} /></label>
          <label className="field"><span className="field-label">Repeat new password</span><input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} /></label>
        </div>
        <button className="btn primary" disabled={busy || !pwOk} onClick={() => run(async () => {
          await vapi.post('/auth/change-password', { currentPassword: pw.currentPassword, newPassword: pw.newPassword });
          setPw({ currentPassword: '', newPassword: '', confirm: '' });
        }, 'Password changed. Other sessions were signed out.')}>Change password</button>
      </div>
    </>
  );
}
