import { Fragment, useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate, useParams, useLocation, Link } from 'react-router-dom';
import api, { API_BASE, assetUrl, errMessage, uploadFile, formatBytes, fileKind } from '../api.js';
import { useAuth } from '../auth.jsx';
import StatusChip from '../components/StatusChip.jsx';
import Modal from '../components/Modal.jsx';
import Icon from '../components/Icon.jsx';
import ShareMenu from '../components/ShareMenu.jsx';
import { Money } from '../components/DataTable.jsx';
import { PageSkeleton } from '../components/Skeletons.jsx';
import { LiquidFill, LiquidBar, pctOf } from '../components/Fluid.jsx';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';

// Universal attachment drawer for a PO — PDF, Excel, Word, images, video, any
// format up to 200 MB. Anyone in the division can attach; uploader/approver/SA
// can remove. Images preview inline; video gets a player; everything downloads.
function AttachmentsPanel({ poId, onChanged }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const fileRef = useRef(null);

  const load = useCallback(() => {
    api.get(`/purchase-orders/${poId}/attachments`)
      .then((r) => setList(r.data.data || []))
      .catch((e) => setError(errMessage(e)));
  }, [poId]);
  useEffect(load, [load]);

  async function upload(e) {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setBusy(true); setError('');
    try { await uploadFile(`/purchase-orders/${poId}/attachments`, files); load(); onChanged?.(); }
    catch (err) { setError(errMessage(err)); }
    setBusy(false);
    e.target.value = '';
  }

  async function remove(a) {
    if (!window.confirm(`Remove "${a.file_name}"?`)) return;
    await api.delete(`/attachments/${a.id}`).catch((err) => setError(errMessage(err)));
    load(); onChanged?.();
  }

  return (
    <div className="panel">
      <div className="row" style={{ marginBottom: 8 }}>
        <h3 className="grow" style={{ margin: 0 }}>Attachments (PDF · Excel · Word · images · video · any format)</h3>
        <button className="btn sm primary" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Icon name="upload" size={14} /> {busy ? 'Uploading…' : 'Attach files'}
        </button>
        <input ref={fileRef} type="file" multiple hidden onChange={upload} />
      </div>
      {error && <div className="alert error">{error}</div>}
      <div className="attach-list">
        {(list || []).map((a) => {
          const kind = fileKind(a.mime_type, a.file_name);
          return (
            <div key={a.id} className="attach-item">
              {a.mime_type?.startsWith('image/')
                ? <img className="attach-thumb" src={a.url} alt={a.file_name} loading="lazy" onClick={() => setPreview(a)} />
                : <span className="attach-icon"><Icon name={kind.icon} size={20} /></span>}
              <span className="attach-meta">
                <a href={a.url} target="_blank" rel="noreferrer" download={a.file_name}><strong>{a.file_name}</strong></a>
                <span className="muted">{kind.label} · {formatBytes(a.size_bytes)} · {a.uploaded_by_name || '—'} · {new Date(a.uploaded_at).toLocaleString('en-IN')}</span>
              </span>
              <span className="right attach-actions">
                <button
                  className="btn sm"
                  title="View this file"
                  onClick={() => {
                    const inline = a.mime_type?.startsWith('image/') || a.mime_type?.startsWith('video/') || a.mime_type === 'application/pdf';
                    if (inline) setPreview(a); else window.open(a.url, '_blank', 'noopener');
                  }}
                >
                  <Icon name="file" size={13} /> View
                </button>
                {a.mime_type?.startsWith('video/') && <button className="btn sm" onClick={() => setPreview(a)}><Icon name="video" size={13} /> Play</button>}
                <a className="btn sm" href={a.url} target="_blank" rel="noreferrer"><Icon name="download" size={13} /></a>
                <button className="btn sm danger" onClick={() => remove(a)}><Icon name="trash" size={13} /></button>
              </span>
            </div>
          );
        })}
        {list && !list.length && <div className="muted" style={{ padding: 8 }}>No files attached yet — specs, quotes, invoices, photos, videos: anything goes (200 MB per file).</div>}
        {!list && <div className="muted" style={{ padding: 8 }}>Loading…</div>}
      </div>

      {preview && (
        <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && setPreview(null)}>
          <div className="modal wide preview-modal">
            <div className="modal-head">
              <h3>{preview.file_name}</h3>
              <button className="icon-btn" onClick={() => setPreview(null)}><Icon name="x" size={16} /></button>
            </div>
            <div className="modal-body preview-body">
              {preview.mime_type?.startsWith('image/') && <img src={preview.url} alt={preview.file_name} />}
              {preview.mime_type?.startsWith('video/') && <video src={preview.url} controls autoPlay />}
              {preview.mime_type === 'application/pdf' && <iframe src={preview.url} title={preview.file_name} />}
              {!(preview.mime_type?.startsWith('image/') || preview.mime_type?.startsWith('video/') || preview.mime_type === 'application/pdf') && (
                <p className="muted">No inline preview for this format — <a href={preview.url} target="_blank" rel="noreferrer">open/download it here</a>.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Internal remarks — team notes on the order, never printed on the supplier copy.
function RemarksPanel({ poId, initial }) {
  const [list, setList] = useState(initial || []);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setList(initial || []); }, [initial]);

  async function add(e) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const { data } = await api.post(`/purchase-orders/${poId}/remarks`, { body: text.trim() });
      setList((l) => [data.data, ...l]);
      setText('');
    } catch (err) { setError(errMessage(err)); } finally { setBusy(false); }
  }

  return (
    <div className="panel grow" style={{ minWidth: 300 }}>
      <h3>Internal remarks</h3>
      <form onSubmit={add} className="row" style={{ alignItems: 'flex-start', marginBottom: 10 }}>
        <textarea className="grow" rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)}
          placeholder="Add a note for the team (not shown to the supplier)…" aria-label="New internal remark" />
        <button className="btn primary sm" disabled={busy || !text.trim()} type="submit">{busy ? 'Saving…' : 'Add remark'}</button>
      </form>
      {error && <div className="alert error">{error}</div>}
      <ul className="timeline">
        {list.map((r) => (
          <li key={r.id}>
            <div className="t-time">{new Date(r.created_at).toLocaleString('en-IN')} — {r.author_name}</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{r.body}</div>
          </li>
        ))}
        {!list.length && <li className="muted">No remarks yet.</li>}
      </ul>
    </div>
  );
}

// Where this PO came from (requisition → quotation → approved award) and what
// happened after it was issued (vendor dispatches, supplier invoices, payments).
function SourcingPanel({ po }) {
  const sourcing = po.sourcing;
  const dispatches = po.vendorDispatches || [];
  const invoices = po.invoices;
  if (!sourcing && !dispatches.length && !(invoices && invoices.length)) return null;
  const payments = (v) => { if (!v) return []; if (Array.isArray(v)) return v; try { return JSON.parse(v) || []; } catch { return []; } };
  return (
    <div className="panel">
      <h3>Sourcing, dispatch &amp; invoices</h3>
      {sourcing && (
        <div style={{ marginBottom: 14 }}>
          <div>
            {sourcing.requisition && <>Purchase request <Link className="mono" to={`/requisitions/${sourcing.requisition.id}`}>{sourcing.requisition.pr_number}</Link> — {sourcing.requisition.title}{sourcing.requisition.requested_by ? ` (raised by ${sourcing.requisition.requested_by})` : ''}</>}
            {sourcing.quotation && <> · vendor quotation <span className="mono">{sourcing.quotation.quotation_number}</span> v{sourcing.quotation.version}, valid until {fmtDate(sourcing.quotation.valid_until)}</>}
          </div>
          {(sourcing.awards || []).map((a, i) => (
            <div key={i} className="muted" style={{ fontSize: 13 }}>
              Awarded {Number(a.allocated_quantity)} units at <Money value={a.unit_price} />{Number(a.discount_percent) ? ` less ${Number(a.discount_percent)}%` : ''} — {Number(a.is_lowest) ? 'lowest eligible price' : `not the lowest: ${a.reason || '—'}`}
            </div>
          ))}
          {(sourcing.approvalDecisions || []).length > 0 && (
            <ul className="timeline" style={{ marginTop: 8 }}>
              {sourcing.approvalDecisions.map((d, i) => (
                <li key={i}><b>{String(d.action).replace(/_/g, ' ')}</b> · level {d.level_no} · {d.approver_name}{d.comments ? ` — ${d.comments}` : ''}<div className="t-time">{new Date(d.created_at).toLocaleString('en-IN')}</div></li>
              ))}
            </ul>
          )}
        </div>
      )}
      {dispatches.length > 0 && (
        <>
          <div className="muted" style={{ fontSize: 12, fontWeight: 600, margin: '8px 0 4px' }}>Dispatches reported by the vendor</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead><tr><th>Dispatched</th><th>LR</th><th>Transporter</th><th>Vendor invoice</th><th className="num">Packages</th><th className="num">Quantity</th><th>Expected</th></tr></thead>
              <tbody>{dispatches.map((d, i) => <tr key={i}><td>{fmtDate(d.dispatch_date)}</td><td className="mono">{d.lr_number || '—'}</td><td>{d.transporter_name || '—'}{d.vehicle_number ? ` · ${d.vehicle_number}` : ''}</td><td>{d.invoice_number || '—'}</td><td className="num">{d.package_count ?? '—'}</td><td className="num">{d.dispatched_quantity ?? '—'}</td><td>{fmtDate(d.expected_delivery_date)}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
      {invoices && invoices.length > 0 && (
        <>
          <div className="muted" style={{ fontSize: 12, fontWeight: 600, margin: '12px 0 4px' }}>Supplier invoices &amp; payments</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead><tr><th>Invoice</th><th>Date</th><th>Status</th><th className="num">Total</th><th className="num">Paid</th><th>Payments</th></tr></thead>
              <tbody>{invoices.map((inv) => (
                <tr key={inv.id}>
                  <td><Link className="mono" to={`/invoices?poId=${po.id}`}>{inv.invoice_ref}</Link> · {inv.invoice_number}</td><td>{fmtDate(inv.invoice_date)}</td>
                  <td><span className={`chip st-${inv.status}`}>{String(inv.status).replace(/_/g, ' ')}</span></td>
                  <td className="num"><Money value={inv.grand_total} /></td><td className="num"><Money value={inv.paid_amount} /></td>
                  <td style={{ fontSize: 12 }}>{payments(inv.payments).map((p) => `${p.ref} · ₹${Number(p.amount).toLocaleString('en-IN')} (${String(p.mode).toUpperCase()})`).join(', ') || '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

const PAYMENT_TERMS = { advance: 'Advance', net_30: 'Net 30 days', net_60: 'Net 60 days', against_delivery: 'Against delivery', custom: 'Custom' };
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

export default function PODetails() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { hasPermission } = useAuth();
  const [po, setPo] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(location.state?.submitted ? 'PO submitted for approval.' : '');
  const [actModal, setActModal] = useState(null); // action string
  const [comments, setComments] = useState('');
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [modal, setModal] = useState(null); // 'cancel' | 'confirm'
  const [expandedItemId, setExpandedItemId] = useState(null);

  const load = useCallback(() => {
    api.get(`/purchase-orders/${id}`).then((r) => setPo(r.data.data || null)).catch((e) => setError(errMessage(e)));
  }, [id]);
  useEffect(load, [load]);
  // Approvals, receipts and shipment updates made elsewhere refresh this PO in place.
  useLiveRefresh(['purchase_orders', 'approvals', 'receipts', 'lr_tracking'], load);

  async function doAction(action, withComments = false) {
    setBusy(true); setError('');
    try {
      await api.post(`/purchase-orders/${id}/approval-action`, { action, comments: withComments ? comments : comments || undefined });
      setActModal(null); setComments('');
      if (action === 'approved') setNotice('Approval recorded.');
      load();
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  async function lifecycle(endpoint, successMsg, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setError('');
    try {
      const { data } = await api.post(`/purchase-orders/${id}/${endpoint}`);
      setNotice(successMsg);
      if (endpoint === 'amend' && data.data?.amendmentId) { navigate(`/purchase-orders/new?edit=${data.data.amendmentId}`); return; }
      load();
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  async function duplicate() {
    if (!window.confirm(`Create a new draft copy of ${po.po_number}?`)) return;
    setBusy(true); setError('');
    try {
      const { data } = await api.post(`/purchase-orders/${id}/duplicate`);
      navigate(`/purchase-orders/new?edit=${data.data.id}`, { state: { notice: `Draft ${data.data.po_number} created from ${po.po_number}.` } });
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  async function submitModal() {
    setBusy(true); setError('');
    try {
      if (modal === 'cancel') {
        await api.post(`/purchase-orders/${id}/cancel`, { reason: reason.trim() });
        setNotice('Purchase order cancelled.');
      } else if (modal === 'confirm') {
        await api.post(`/purchase-orders/${id}/supplier-confirmation`, { reference: reason.trim() || undefined });
        setNotice('Supplier confirmation recorded.');
      }
      setModal(null); setReason('');
      load();
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  async function downloadExport(format) {
    setBusy(true);
    try {
      const token = localStorage.getItem('poms_token');
      const res = await fetch(`${API_BASE}/purchase-orders/${id}/export/${format}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`Export failed with status ${res.status}`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${po.po_number || 'PO'}_v${po.version || 1}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (error && !po) return <div className="page"><div className="alert error">{error}</div></div>;
  if (!po) return <PageSkeleton title="Loading Purchase Order Details…" />;

  const qtyDisplay = (q) => Object.values(q || {}).map((x) => `${x.sizeLabel}:${x.quantity}`).join(' · ');
  const canAct = ['submitted', 'under_review'].includes(po.status) && hasPermission('approvals.act');
  const openInstance = po.approvals?.find((a) => !a.resolved_at);
  const canCancel = ['draft', 'submitted', 'under_review', 'approved', 'issued'].includes(po.status) && hasPermission('po.cancel');
  const awaitingGoods = ['issued', 'partially_received'].includes(po.status);
  const totalOrderedQty = (po.items || []).reduce((acc, it) => acc + (Number(it.total_quantity) || 0), 0);
  const totalReceivedQty = (po.items || []).reduce((acc, it) => acc + (Number(it.accepted_qty) || 0), 0);
  const totalPendingQty = Math.max(0, totalOrderedQty - totalReceivedQty);
  const totalLineDiscounts = (po.items || []).reduce((acc, it) => acc + (Number(it.discount_amount) || 0), 0);
  const taxableBase = Math.max(0, (Number(po.subtotal) || 0) - (Number(po.order_discount_amount) || 0));
  const primaryLr = po.lrTracking?.[0] || null;

  return (
    <div className="page">
      <nav className="breadcrumbs" aria-label="Breadcrumb">
        <button type="button" className="btn ghost sm" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/purchase-orders'))}>
          ← Back
        </button>
        <Link to="/dashboard">Dashboard</Link> <span>/</span> <Link to="/purchase-orders">Purchase Orders</Link> <span>/</span> <strong>{po.po_number}</strong>
      </nav>
      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="row" style={{ alignItems: 'center', gap: 14 }}>
          <img
            src="/bsc-logo.png"
            alt="BSC Textiles"
            style={{ width: 48, height: 48, objectFit: 'contain', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', padding: 4 }}
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
          />
          <div className="grow">
            <div className="row" style={{ alignItems: 'center', gap: 10 }}>
              <h1 className="page-title mono" style={{ margin: 0 }}>{po.po_number}</h1>
              <span className="chip">v{po.version}</span>
              <StatusChip status={po.status} />
              {po.is_overdue && <span className="chip st-overdue">Overdue</span>}
              {po.status === 'draft' && po.rejected_at && <span className="chip st-rejected">Rejected</span>}
            </div>
            <p className="page-sub" style={{ marginTop: 4, marginBottom: 0 }}>
              Created {new Date(po.created_at).toLocaleString('en-IN')} by <strong>{po.created_by_name}</strong>
              {po.created_by_employee_id ? <span className="mono muted"> ({po.created_by_employee_id})</span> : null}
              {' · '}{po.location_name || po.division_name}
              {' · '}{po.division_name} / {po.department_name} / {po.section_name}
              {' · '}Supplier: <strong>{po.supplier_name}</strong>
            </p>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <ShareMenu po={po} label="Share & Export" />
            <button className="btn sm" disabled={busy} onClick={() => downloadExport('pdf')} title="Download branded Purchase Order PDF">
              <Icon name="download" size={14} /> PDF
            </button>
            <button className="btn sm" disabled={busy} onClick={() => downloadExport('csv')} title="Download complete Purchase Order CSV">
              <Icon name="reports" size={14} /> CSV
            </button>
            <button className="btn sm" onClick={() => window.print()} title="Print Purchase Order">
              <Icon name="file" size={14} /> Print
            </button>
          </div>
        </div>
      </div>

      {notice && <div className="alert ok">{notice}</div>}
      {error && <div className="alert error">{error}</div>}
      {po.status === 'draft' && po.rejected_at && (
        <div className="alert error">Rejected on {new Date(po.rejected_at).toLocaleString('en-IN')}{po.rejection_reason ? ` — “${po.rejection_reason}”` : ''}. Correct the draft and submit it again.</div>
      )}
      {po.status === 'cancelled' && (
        <div className="alert error">Cancelled{po.cancelled_by_name ? ` by ${po.cancelled_by_name}` : ''}{po.cancelled_at ? ` on ${new Date(po.cancelled_at).toLocaleString('en-IN')}` : ''}{po.cancel_reason ? ` — “${po.cancel_reason}”` : ''}.</div>
      )}
      {po.is_overdue && <div className="alert warn">Delivery is overdue — expected by {fmtDate(po.expected_delivery_date)}.</div>}

      <div className="row po-actions" style={{ marginBottom: 14 }}>
        {po.status === 'draft' && hasPermission('po.submit') && <button className="btn accent" disabled={busy} onClick={() => lifecycle('submit', 'PO submitted for approval.')}>Submit for approval</button>}
        {po.status === 'draft' && hasPermission('po.edit') && <Link className="btn" to={`/purchase-orders/new?edit=${po.id}`}>Edit draft</Link>}
        {canAct && <button className="btn ok" disabled={busy} onClick={() => { setComments(''); setActModal('approved'); }}>Approve</button>}
        {canAct && <button className="btn danger" disabled={busy} onClick={() => { setComments(''); setActModal('rejected'); }}>Reject</button>}
        {canAct && <button className="btn" disabled={busy} onClick={() => { setComments(''); setActModal('send_back'); }}>Send Back</button>}
        {canAct && <button className="btn" disabled={busy} onClick={() => { setComments(''); setActModal('hold'); }}>Hold</button>}
        {canAct && openInstance?.rule_id && <button className="btn" disabled={busy} onClick={() => doAction('escalated')}>Escalate</button>}
        {po.status === 'approved' && hasPermission('po.issue') && <button className="btn primary" disabled={busy} onClick={() => lifecycle('issue', 'PO sent to supplier.', `Send ${po.po_number} to the supplier? The PO becomes final; later changes need an amendment.`)}>Send to Supplier</button>}
        {awaitingGoods && !po.supplier_confirmed_at && hasPermission('po.issue') && <button className="btn" disabled={busy} onClick={() => { setReason(''); setModal('confirm'); }}>Supplier Confirmed</button>}
        {awaitingGoods && hasPermission('receipt.create') && <Link className="btn ok" to={`/receipts?poId=${po.id}`}>Receive Goods</Link>}
        {po.lr_number && <Link className="btn" to={`/lr-tracking/track?q=${encodeURIComponent(po.lr_number)}`}>Track Shipment</Link>}
        {['approved', 'issued', 'partially_received'].includes(po.status) && hasPermission('po.amend') && <button className="btn" disabled={busy} onClick={() => lifecycle('amend', 'Amendment draft created.')}>Amend (new version)</button>}
        {['issued', 'partially_received', 'received'].includes(po.status) && hasPermission('po.close') && <button className="btn" disabled={busy} onClick={() => lifecycle('close', 'PO closed.', `Close ${po.po_number}? No further goods can be received against it.`)}>Close PO</button>}
        {hasPermission('po.create') && <button className="btn" disabled={busy} onClick={duplicate} title="Copy this order into a new draft">Duplicate</button>}
        {canCancel && <button className="btn danger" disabled={busy} onClick={() => { setReason(''); setModal('cancel'); }}>Cancel PO</button>}
      </div>

      <div className="row" style={{ alignItems: 'stretch' }}>
        <div className="panel grow" style={{ minWidth: 320 }}>
          <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
            {po.supplier_logo_url && <img src={assetUrl(po.supplier_logo_url)} alt="" style={{ width: 32, height: 32, objectFit: 'contain', borderRadius: 6, border: '1px solid var(--line)' }} />}
            <h3 style={{ margin: 0 }}>Supplier Details</h3>
            <div className="right row" style={{ gap: 6 }}>
              {po.supplier_status && <StatusChip status={po.supplier_status} />}
              <Link className="btn sm ghost" to="/dealers">Supplier Profile →</Link>
            </div>
          </div>
          <table className="grid">
            <tbody>
              <tr><td className="muted">Company name</td><td><strong>{po.supplier_name}</strong></td></tr>
              <tr><td className="muted">Supplier ID / Code</td><td className="mono">{po.supplier_code || '—'}</td></tr>
              <tr><td className="muted">Contact person</td><td>{po.supplier_contact_person || '—'}</td></tr>
              <tr><td className="muted">Mobile / Email</td><td>{[po.supplier_phone, po.supplier_email].filter(Boolean).join(' · ') || '—'}</td></tr>
              <tr><td className="muted">GSTIN</td><td className="mono">{po.supplier_gstin || '—'}</td></tr>
              <tr><td className="muted">PAN</td><td className="mono">{po.supplier_pan || '—'}</td></tr>
              <tr><td className="muted">Address</td><td>{po.supplier_address || '—'}</td></tr>
              <tr><td className="muted">Payment terms</td><td>{PAYMENT_TERMS[po.supplier_payment_terms || po.payment_terms] || po.supplier_payment_terms || po.payment_terms || '—'}</td></tr>
              {po.supplier_notes && <tr><td className="muted">Notes</td><td>{po.supplier_notes}</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="panel grow" style={{ minWidth: 320 }}>
          <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>Order, Delivery & Shipment</h3>
            <div className="right row" style={{ gap: 6 }}>
              {(primaryLr?.lr_number || po.lr_number) && (
                <Link className="btn sm ghost" to={`/lr-tracking/track?q=${encodeURIComponent(primaryLr?.lr_number || po.lr_number)}`}>LR Tracking →</Link>
              )}
              <Link className="btn sm ghost" to={`/receipts?poId=${po.id}`}>Receipts →</Link>
            </div>
          </div>
          <table className="grid">
            <tbody>
              <tr><td className="muted">Division / Dept / Section</td><td>{po.division_name} / {po.department_name} / {po.section_name}</td></tr>
              <tr><td className="muted">PO date</td><td>{fmtDate(po.po_date)}</td></tr>
              <tr><td className="muted">Expected delivery</td><td>{fmtDate(po.expected_delivery_date)}</td></tr>
              <tr>
                <td className="muted">Delivery location</td>
                <td>
                  <strong>{po.location_name || '—'}</strong>
                  {po.location_code ? <span className="mono muted"> ({po.location_code})</span> : null}
                  {po.location_address ? <div className="muted">{po.location_address}{po.location_city ? `, ${po.location_city}` : ''}{po.location_state ? `, ${po.location_state}` : ''}</div> : null}
                  {(po.location_contact_person || po.location_phone) ? <div className="muted">Store contact: {[po.location_contact_person, po.location_phone].filter(Boolean).join(' · ')}</div> : null}
                </td>
              </tr>
              <tr><td className="muted">Payment / Delivery terms</td><td>{PAYMENT_TERMS[po.payment_terms] || po.payment_terms || '—'} · {po.delivery_terms || 'Standard'}</td></tr>
              <tr><td className="muted">Tax scheme</td><td>{po.tax_scheme || '—'}</td></tr>
              <tr><td className="muted">Supplier confirmation</td><td>{po.supplier_confirmed_at ? `${new Date(po.supplier_confirmed_at).toLocaleString('en-IN')}${po.supplier_reference ? ` · ref ${po.supplier_reference}` : ''}` : 'Pending'}</td></tr>
              <tr>
                <td className="muted">LR & Shipment</td>
                <td>
                  {primaryLr ? (
                    <div>
                      <span className="mono"><strong>{primaryLr.lr_number}</strong></span> · {primaryLr.transporter_name}
                      {primaryLr.invoice_number ? ` · Inv ${primaryLr.invoice_number}` : ''}
                      <div className="muted">
                        Status: <strong>{String(primaryLr.current_status || '').replace(/_/g, ' ')}</strong>
                        {primaryLr.dispatch_date ? ` · Dispatched ${fmtDate(primaryLr.dispatch_date)}` : ''}
                        {primaryLr.current_location ? ` · At ${primaryLr.current_location}` : ''}
                      </div>
                    </div>
                  ) : po.lr_number ? (
                    `LR ${po.lr_number}${po.transporter_name ? ` · ${po.transporter_name}` : ''}${po.dispatch_date ? ` · dispatched ${fmtDate(po.dispatch_date)}` : ''}${po.shipment_status ? ` · ${String(po.shipment_status).replace(/_/g, ' ')}` : ''}`
                  ) : 'No LR recorded yet'}
                </td>
              </tr>
              <tr><td className="muted">Goods receipt summary</td><td><strong>{totalReceivedQty}</strong> received / <strong>{totalPendingQty}</strong> pending of <strong>{totalOrderedQty}</strong> ordered units</td></tr>
              <tr><td className="muted">Remarks</td><td>{po.remarks || '—'}</td></tr>
              {po.qr_code && (
                <tr>
                  <td className="muted">QR Code</td>
                  <td>
                    <div
                      className="po-qr-display"
                      dangerouslySetInnerHTML={{ __html: po.qr_code }}
                      title={`QR Code for ${po.po_number}`}
                    />
                    <div className="mono muted" style={{ fontSize: 11, marginTop: 2 }}>
                      {po.po_number} — scan to open this PO
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="panel grow" style={{ minWidth: 300 }}>
          <h3>Commercials</h3>
          <table className="grid">
            <tbody>
              <tr><td className="muted">Line items / Total units</td><td className="num">{(po.items || []).length} items · {totalOrderedQty} units</td></tr>
              <tr><td className="muted">Product subtotal</td><td className="num"><Money value={po.subtotal} /></td></tr>
              {totalLineDiscounts > 0 && (
                <tr><td className="muted">Product-wise discounts</td><td className="num">− <Money value={totalLineDiscounts} /></td></tr>
              )}
              <tr><td className="muted">Order discount</td><td className="num">− <Money value={po.order_discount_amount} /></td></tr>
              <tr><td className="muted">Taxable amount</td><td className="num"><Money value={taxableBase} /></td></tr>
              {po.taxes?.map((t) => (
                <tr key={t.id}><td className="muted">{t.tax_name} @ {t.rate}%</td><td className="num"><Money value={t.tax_amount} /></td></tr>
              ))}
              {po.charges?.map((c) => (
                <tr key={c.id}><td className="muted">Charge — {c.charge_type}{c.description ? ` (${c.description})` : ''}</td><td className="num"><Money value={c.amount} /></td></tr>
              ))}
              {Number(po.tax_amount) > 0 && (
                <tr><td className="muted">Total tax</td><td className="num"><Money value={po.tax_amount} /></td></tr>
              )}
              <tr><td><strong>Grand total</strong></td><td className="num"><strong><Money value={po.grand_total} /></strong></td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="row" style={{ alignItems: 'center', marginBottom: 8, gap: 16, flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0 }}>Products & Size Matrix ({(po.items || []).length})</h3>
          <div className="right" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <span className="muted" style={{ fontSize: 12, textAlign: 'right' }}>
              Ordered: <strong>{totalOrderedQty}</strong> · Received: <strong>{totalReceivedQty}</strong> · Pending: <strong>{totalPendingQty}</strong>
            </span>
            {po.status !== 'draft' && totalOrderedQty > 0 && (
              <LiquidFill size={84} value={pctOf(totalReceivedQty, totalOrderedQty)}
                tone={totalReceivedQty >= totalOrderedQty ? 'ok' : 'accent'}
                label="Goods received" title={`${totalReceivedQty} of ${totalOrderedQty} units accepted on posted receipts`} />
            )}
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="grid">
            <thead>
              <tr>
                <th>#</th>
                <th>Image</th>
                <th>Product & Codes</th>
                <th>Brand & Category</th>
                <th>Colour</th>
                <th>Sizes</th>
                <th className="num">Ordered</th>
                <th className="num">Received</th>
                <th className="num">Rejected</th>
                <th className="num">Pending</th>
                <th className="num">Unit Price</th>
                <th className="num">Disc.</th>
                <th className="num">Line Total</th>
                <th>Specs</th>
              </tr>
            </thead>
            <tbody>
              {po.items?.map((it) => {
                const isOpen = expandedItemId === it.id;
                const pending = Math.max(0, (Number(it.total_quantity) || 0) - (Number(it.accepted_qty) || 0));
                return (
                  <Fragment key={it.id}>
                    <tr>
                      <td>{it.line_no}</td>
                      <td>
                        {it.primary_image_url ? (
                          <img
                            src={it.primary_image_url}
                            alt={it.product_name}
                            style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 6, border: '1px solid #e2e8f0', background: '#fff' }}
                          />
                        ) : (
                          <div style={{ width: 44, height: 44, borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: 11 }}>
                            No img
                          </div>
                        )}
                      </td>
                      <td>
                        <Link to={`/products/${it.product_id}`} style={{ fontWeight: 600 }}>{it.product_name}</Link>
                        <div className="mono muted" style={{ fontSize: 11 }}>
                          SKU: {it.sku}
                          {it.product_serial ? ` · Code: ${it.product_serial}` : ''}
                          {it.barcode ? ` · Barcode: ${it.barcode}` : ''}
                        </div>
                      </td>
                      <td>
                        <div>{it.brand_name}</div>
                        <div className="muted" style={{ fontSize: 11 }}>{[it.category_name, it.subcategory_name, it.product_type_name].filter(Boolean).join(' · ') || '—'}</div>
                      </td>
                      <td>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {it.colour_hex && <span style={{ width: 10, height: 10, borderRadius: '50%', background: it.colour_hex, border: '1px solid #cbd5e1', display: 'inline-block' }} />}
                          {it.colour_name || '—'}
                        </span>
                      </td>
                      <td className="mono" style={{ maxWidth: 220, fontSize: 12 }}>{qtyDisplay(it.quantities)}</td>
                      <td className="num"><strong>{it.total_quantity}</strong></td>
                      <td className="num">
                        {it.accepted_qty || 0}
                        {Number(it.total_quantity) > 0 && po.status !== 'draft' && (
                          <div style={{ width: 72, marginLeft: 'auto', marginTop: 4 }}>
                            <LiquidBar height={5} showValue={false} value={pctOf(it.accepted_qty, it.total_quantity)}
                              tone={Number(it.accepted_qty) >= Number(it.total_quantity) ? 'ok' : 'accent'} label="Line received" />
                          </div>
                        )}
                      </td>
                      <td className="num">{Number(it.rejected_qty) > 0 ? <span style={{ color: 'var(--danger)' }}>{it.rejected_qty}</span> : 0}</td>
                      <td className="num">{pending}</td>
                      <td className="num">
                        <Money value={it.final_value_per_unit || it.purchase_price} />
                        {Number(it.margin_percent) > 0 && <div className="muted" style={{ fontSize: 11 }}>Base <Money value={it.purchase_price} /> (+{it.margin_percent}%)</div>}
                      </td>
                      <td className="num">{Number(it.discount_amount) > 0 ? <Money value={it.discount_amount} /> : '—'}</td>
                      <td className="num"><strong><Money value={it.line_total} /></strong></td>
                      <td>
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => setExpandedItemId(isOpen ? null : it.id)}
                        >
                          {isOpen ? 'Hide ▴' : 'Details ▾'}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={14} style={{ background: '#f8fafc', padding: '12px 16px' }}>
                          <div className="row" style={{ gap: 20, flexWrap: 'wrap', fontSize: 13 }}>
                            <div><span className="muted">HSN / SAC:</span> <span className="mono">{it.hsn_sac || '—'}</span></div>
                            <div><span className="muted">Tax Category:</span> {it.tax_category || '—'}</div>
                            <div><span className="muted">Manufacturer:</span> {it.manufacturer || '—'}</div>
                            <div><span className="muted">Collection:</span> {it.collection || '—'}</div>
                            <div><span className="muted">Season / Gender:</span> {[it.season, it.gender].filter(Boolean).join(' / ') || '—'}</div>
                            <div><span className="muted">Fabric / Material:</span> {it.material || '—'}</div>
                            <div><span className="muted">Pattern / Fit:</span> {[it.pattern, it.fit].filter(Boolean).join(' · ') || '—'}</div>
                            <div><span className="muted">Neck / Sleeve:</span> {[it.neck_type, it.sleeve_type].filter(Boolean).join(' · ') || '—'}</div>
                            {it.manual_size && <div><span className="muted">Manual Size:</span> {it.manual_size}</div>}
                            <div><span className="muted">Net / Unit:</span> <Money value={it.net_value_per_unit} /></div>
                          </div>
                          {(it.description || it.product_description) && (
                            <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>
                              <strong>Description:</strong> {it.description || it.product_description}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <SourcingPanel po={po} />

      <div className="row">
        <div className="panel grow" style={{ minWidth: 320 }}>
          <h3>Approval history</h3>
          {openInstance && (
            <p className="muted">Open instance at level {openInstance.current_level} {openInstance.rule_name ? `— rule: ${openInstance.rule_name}` : '— exception queue (SA-06)'}</p>
          )}
          <ul className="timeline">
            {po.approvalActions?.map((a) => (
              <li key={a.id}>
                <div className="t-time">{new Date(a.acted_at).toLocaleString('en-IN')}</div>
                <strong>{a.action.replace(/_/g, ' ')}</strong> — {a.approver_name} (L{a.level_no})
                {a.comments && <div className="muted">“{a.comments}”</div>}
              </li>
            ))}
            {!po.approvalActions?.length && <li className="muted">Not yet submitted.</li>}
          </ul>
        </div>

        <div className="panel grow" style={{ minWidth: 300 }}>
          <h3>Receipts & timeline</h3>
          {po.receipts?.map((r) => (
            <div key={r.id} className="row" style={{ justifyContent: 'space-between', borderBottom: '1px solid var(--line)', padding: '4px 0' }}>
              <span className="mono">{r.receipt_number}</span>
              <StatusChip status={r.status} />
              <span className="muted">{r.received_by_name}</span>
            </div>
          ))}
          {!po.receipts?.length && <p className="muted">No receipts yet.</p>}
          <h3 className="mt">Timeline</h3>
          <ul className="timeline">
            {po.timeline?.map((t, i) => (
              <li key={i}>
                <div className="t-time">{new Date(t.occurred_at).toLocaleString('en-IN')}</div>
                <strong>{t.title}</strong> — {t.actor}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="row">
        <RemarksPanel poId={po.id} initial={po.internalRemarks} />
      </div>

      <AttachmentsPanel poId={po.id} />

      {modal && (
        <Modal title={modal === 'cancel' ? `Cancel ${po.po_number}` : `Supplier confirmation — ${po.po_number}`} onClose={() => setModal(null)}>
          {modal === 'cancel' && <p className="muted" style={{ marginTop: 0 }}>Cancelling stops this order. The history stays on record. A reason is required.</p>}
          <label className="field">
            <span className="field-label">{modal === 'cancel' ? 'Reason for cancellation' : 'Supplier order / reference number (optional)'}</span>
            {modal === 'cancel'
              ? <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
              : <input value={reason} maxLength={100} onChange={(e) => setReason(e.target.value)} autoFocus />}
          </label>
          <div className="row">
            <button className={`btn ${modal === 'cancel' ? 'danger' : 'primary'}`} disabled={busy || (modal === 'cancel' && !reason.trim())} onClick={submitModal}>
              {modal === 'cancel' ? 'Cancel purchase order' : 'Record confirmation'}
            </button>
            <button className="btn" onClick={() => setModal(null)}>Back</button>
          </div>
        </Modal>
      )}

      {actModal && (
        <Modal title={`${actModal.replace(/_/g, ' ')} — ${po.po_number}`} onClose={() => setActModal(null)}>
          {['rejected', 'send_back'].includes(actModal) && <p className="muted" style={{ marginTop: 0 }}>You must give a reason.</p>}
          <label className="field">
            <span className="field-label">Comments</span>
            <textarea rows={4} value={comments} onChange={(e) => setComments(e.target.value)} />
          </label>
          <div className="row">
            <button className="btn primary" disabled={busy || (['rejected', 'send_back'].includes(actModal) && !comments.trim())} onClick={() => doAction(actModal, true)}>
              Confirm
            </button>
            <button className="btn" onClick={() => setActModal(null)}>Cancel</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
