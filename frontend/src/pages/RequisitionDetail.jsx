import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api, { assetUrl, errMessage } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { PageSkeleton, TableSkeleton } from '../components/Skeletons.jsx';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { Chip, PAYMENT_TERMS, fmtDate, fmtDateTime, inr, label, qty } from '../utils/format.jsx';
import { ProductPicker } from './RequisitionForm.jsx';
import '../sourcing.css';

const TABS = [
  ['overview', 'Requirement'], ['vendors', 'Vendors'], ['comparison', 'Comparison & recommendation'],
  ['approval', 'Approval'], ['orders', 'Purchase orders'], ['history', 'History'],
];
const TERMS = Object.fromEntries(PAYMENT_TERMS);

/** One confirm dialog for every action that needs a note or a reason. */
function ActionDialog({ dialog, onClose, onDone }) {
  const [text, setText] = useState(dialog.initial || '');
  const [extra, setExtra] = useState(dialog.extraInitial || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needText = dialog.textRequired;
  async function go() {
    setBusy(true); setError('');
    try {
      await dialog.run(text.trim(), extra);
      onDone();
    } catch (e) { setError(errMessage(e)); setBusy(false); }
  }
  return (
    <Modal title={dialog.title} onClose={onClose} busy={busy}>
      {dialog.description && <p className="muted" style={{ marginTop: 0 }}>{dialog.description}</p>}
      {error && <div className="alert error" role="alert">{error}</div>}
      {dialog.extra && dialog.extra(extra, setExtra)}
      {dialog.textLabel && (
        <label className="field">
          <span className="field-label">{dialog.textLabel}{needText ? ' (required)' : ' (optional)'}</span>
          <textarea rows={4} value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} />
        </label>
      )}
      <div className="row">
        <button className={`btn ${dialog.danger ? 'danger' : 'primary'}`} disabled={busy || (needText && !text.trim()) || (dialog.extraRequired && !extra)} onClick={go}>
          {busy ? 'Working…' : dialog.confirm || 'Confirm'}
        </button>
        <button className="btn" disabled={busy} onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

export default function RequisitionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user, hasPermission } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = TABS.some(([k]) => k === params.get('tab')) ? params.get('tab') : 'overview';
  const [rq, setRq] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState(null);

  const load = useCallback(() => api.get(`/requisitions/${id}`)
    .then((r) => { setRq(r.data.data); setError(''); })
    .catch((e) => setError(errMessage(e))), [id]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['requisitions', 'purchase_orders'], load);

  const setTab = (t) => { const p = new URLSearchParams(params); p.set('tab', t); setParams(p, { replace: true }); };
  const post = (path, body = {}) => api.post(`/requisitions/${id}${path}`, body);
  const done = (msg) => { setDialog(null); setNotice(msg); load(); };

  if (!rq && !error) return <PageSkeleton title="Loading purchase request…" />;
  if (!rq) return <div className="page"><div className="alert error" role="alert">{error}</div><Link to="/requisitions">Back to purchase requests</Link></div>;

  const can = rq.can || {};
  const pendingApproval = (rq.approvals || []).find((a) => a.status === 'pending');
  const lastApproval = (rq.approvals || []).at(-1);
  const canResubmit = rq.status === 'evaluation' && lastApproval?.status === 'clarification' && hasPermission('quotations.recommend');

  const actions = [];
  if (can.edit) actions.push(<Link key="edit" className="btn" to={`/requisitions/${id}/edit`}>Edit</Link>);
  if (can.submit) actions.push(<button key="submit" className="btn" onClick={() => setDialog({
    title: `Submit ${rq.pr_number}`, description: 'The purchase manager is notified to publish the enquiry to vendors.', confirm: 'Submit',
    run: () => post('/submit', { rowVersion: rq.row_version }), done: 'Submitted for publishing.',
  })}>Submit</button>);
  if (can.publish) actions.push(<button key="publish" className="btn primary" onClick={() => setDialog({
    title: `Publish enquiry ${rq.pr_number}`, confirm: 'Publish to vendors',
    description: rq.enquiry_type === 'private'
      ? 'Private enquiry: only the selected vendors are invited.'
      : 'Broadcast enquiry: every eligible, approved vendor that serves this location is invited, plus the selected vendors.',
    extraInitial: rq.quote_deadline ? String(rq.quote_deadline) : '',
    extra: (v, setV) => (
      <label className="field"><span className="field-label">Quotation deadline (required)</span>
        <input type="datetime-local" value={toLocal(v)} onChange={(e) => setV(e.target.value)} /></label>
    ),
    extraRequired: true,
    run: (_t, deadline) => post('/publish', { rowVersion: rq.row_version, quoteDeadline: new Date(deadline).toISOString() }),
    done: 'Enquiry published to vendors.',
  })}>Publish to vendors</button>);
  if (can.closeQuotes) actions.push(<button key="close" className="btn" onClick={() => setDialog({
    title: 'Close quotations', description: 'Vendors can no longer submit or change quotations. You can still request a revision from one vendor.',
    confirm: 'Close quotations', run: () => post('/close-quotes'), done: 'Quotations closed — evaluate and recommend.',
  })}>Close quotations</button>);
  if (can.generatePo) actions.push(<button key="gen" className="btn primary" onClick={() => setDialog({
    title: 'Generate purchase orders', confirm: 'Generate',
    description: 'One purchase order is created per awarded vendor from the approved prices, quantities and terms only. Generated orders are approved and ready to issue.',
    run: async () => { const r = await post('/generate-po'); setTab('orders'); return r; }, done: 'Purchase orders generated.',
  })}>Generate purchase orders</button>);
  if (hasPermission('requisitions.publish') && ['submitted', 'enquiry_open', 'evaluation'].includes(rq.status)) {
    actions.push(<button key="reject" className="btn" onClick={() => setDialog({
      title: `Reject ${rq.pr_number}`, textLabel: 'Reason', textRequired: true, danger: true, confirm: 'Reject',
      extraInitial: 'no', extra: (v, setV) => (
        <label className="row" style={{ marginBottom: 12 }}><input type="checkbox" checked={v === 'yes'} onChange={(e) => setV(e.target.checked ? 'yes' : 'no')} />
          Send back to the requester for changes instead of closing it</label>
      ),
      run: (reason, sendBack) => post('/reject', { reason, sendBack: sendBack === 'yes' }), done: 'Purchase request rejected.',
    })}>Reject</button>);
  }
  if (can.cancel) actions.push(<button key="cancel" className="btn danger" onClick={() => setDialog({
    title: `Cancel ${rq.pr_number}`, textLabel: 'Reason', textRequired: true, danger: true, confirm: 'Cancel request',
    description: 'Invited vendors are told the enquiry is cancelled.', run: (reason) => post('/cancel', { reason }), done: 'Purchase request cancelled.',
  })}>Cancel</button>);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="muted"><Link to="/requisitions">Purchase requests</Link> / <span className="mono">{rq.pr_number}</span></div>
          <h1 className="page-title" style={{ marginBottom: 4 }}>{rq.title} <Chip status={rq.status} /></h1>
          <p className="page-sub">{rq.division_code} — {rq.division_name}{rq.section_name ? ` · ${rq.section_name}` : ''} · raised by {rq.created_by_name || '—'} on {fmtDate(rq.created_at)}</p>
        </div>
        <div className="actions">{actions}</div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok" role="status">{notice}</div>}
      {pendingApproval && (
        <div className="warn-box">Awaiting approval at level {pendingApproval.current_level}
          {rq.approvalLevels?.length ? ` of ${rq.approvalLevels.length}` : ''} · value {inr(pendingApproval.total_value)}
          {pendingApproval.delegated_to_name ? ` · delegated to ${pendingApproval.delegated_to_name}` : ''}.{' '}
          <button className="btn ghost sm" onClick={() => setTab('approval')}>Open approval</button>
        </div>
      )}

      <div className="tabs" role="tablist">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`tab${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>
            {l}{k === 'vendors' ? ` (${rq.invitations?.length || 0})` : ''}{k === 'orders' && rq.purchaseOrders?.length ? ` (${rq.purchaseOrders.length})` : ''}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview rq={rq} onChanged={load} canLink={hasPermission('requisitions.create') && !['po_created', 'cancelled', 'closed'].includes(rq.status)} />}
      {tab === 'vendors' && <Vendors rq={rq} can={can} onChanged={load} setDialog={setDialog} canRevise={hasPermission('quotations.compare')} />}
      {tab === 'comparison' && (can.compare
        ? <Comparison rq={rq} can={can} onRecommended={() => { setNotice('Recommendation sent for approval.'); load(); setTab('approval'); }} />
        : <div className="panel muted">Comparing vendor prices needs the “compare quotations” permission.</div>)}
      {tab === 'approval' && <Approval rq={rq} can={can} user={user} setDialog={setDialog} post={post} canResubmit={canResubmit} />}
      {tab === 'orders' && <Orders rq={rq} />}
      {tab === 'history' && <History rq={rq} />}

      {dialog && <ActionDialog dialog={dialog} onClose={() => setDialog(null)} onDone={() => done(dialog.done || 'Done.')} />}
      {rq.status === 'po_created' && tab !== 'orders' && (
        <p className="note">Purchase orders were generated — <button className="btn ghost sm" onClick={() => navigate(`/requisitions/${id}?tab=orders`)}>view them</button>.</p>
      )}
    </div>
  );
}

function Overview({ rq, canLink, onChanged }) {
  const [err, setErr] = useState('');
  async function link(item, p) {
    setErr('');
    try {
      await api.patch(`/requisitions/${rq.id}/items/${item.id}`, { productId: p ? p.id : null });
      onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <>
      <div className="panel">
        <dl className="kv">
          <div><dt>Number</dt><dd className="mono">{rq.pr_number}</dd></div>
          <div><dt>Delivery location</dt><dd>{rq.division_code} — {rq.division_name}{rq.location_name ? ` (${rq.location_name})` : ''}</dd></div>
          <div><dt>Required by</dt><dd>{fmtDate(rq.required_by)}</dd></div>
          <div><dt>Quotation deadline</dt><dd>{fmtDateTime(rq.quote_deadline)}</dd></div>
          <div><dt>Enquiry</dt><dd>{rq.enquiry_type === 'private' ? 'Private (selected vendors)' : 'Broadcast (eligible vendors)'}</dd></div>
          {rq.budget_amount !== null && rq.budget_amount !== undefined && <div><dt>Budget (internal)</dt><dd>{inr(rq.budget_amount)}</dd></div>}
          <div><dt>Published</dt><dd>{rq.published_at ? `${fmtDateTime(rq.published_at)} by ${rq.published_by_name || '—'}` : '—'}</dd></div>
          {rq.rejection_reason && <div><dt>Rejection reason</dt><dd>{rq.rejection_reason}</dd></div>}
          {rq.remarks && <div style={{ gridColumn: '1 / -1' }}><dt>Remarks</dt><dd>{rq.remarks}</dd></div>}
        </dl>
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {err && <div className="alert error" role="alert" style={{ margin: 12 }}>{err}</div>}
        <div className="table-responsive">
          <table className="grid lines-table">
            <thead><tr><th>#</th><th>Image</th><th>Product</th><th>Specifications</th><th>Colour / size</th><th className="num">Quantity</th><th className="num">Target ₹</th><th>Catalogue link</th></tr></thead>
            <tbody>
              {(rq.items || []).map((i) => (
                <tr key={i.id}>
                  <td>{i.line_no}</td>
                  <td>{i.image_url ? <img className="thumb" src={assetUrl(i.image_url)} alt={i.product_name} loading="lazy" /> : <span className="muted">—</span>}</td>
                  <td><b>{i.product_name}</b><div className="muted">{[i.brand_name, i.product_type].filter(Boolean).join(' · ')}</div></td>
                  <td>{i.specifications || '—'}{i.quality_specs ? <div className="muted">Quality: {i.quality_specs}</div> : null}</td>
                  <td>{[i.colour, i.size_label].filter(Boolean).join(' / ') || '—'}</td>
                  <td className="num">{qty(i.quantity)} {i.unit}</td>
                  <td className="num">{i.target_price !== null && i.target_price !== undefined ? inr(i.target_price) : '—'}</td>
                  <td style={{ minWidth: 220 }}>
                    {canLink
                      ? <ProductPicker line={{ productId: i.product_id, productLabel: i.product_id ? `${i.catalogue_name || i.product_name} (${i.sku || '—'})` : '' }} onPick={(p) => link(i, p)} />
                      : (i.product_id ? <span className="mono">{i.sku}</span> : <span className="muted">not linked</span>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {rq.attachments?.length > 0 && (
        <div className="panel"><h3>Attachments</h3>
          <ul>{rq.attachments.map((a) => <li key={a.id}><a href={assetUrl(a.url)} target="_blank" rel="noreferrer">{a.file_name}</a></li>)}</ul>
        </div>
      )}
    </>
  );
}

function Vendors({ rq, can, onChanged, setDialog, canRevise }) {
  const [eligible, setEligible] = useState(null);
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const invited = new Set((rq.invitations || []).map((i) => i.supplier_id));
  const showEligible = can.invite || can.publish;
  useEffect(() => {
    if (!showEligible) return;
    api.get(`/requisitions/${rq.id}/eligible-vendors`).then((r) => setEligible(r.data.data || [])).catch((e) => setErr(errMessage(e)));
  }, [rq.id, showEligible]);
  async function invite() {
    setBusy(true); setErr('');
    try { await api.post(`/requisitions/${rq.id}/invite`, { supplierIds: picked }); setPicked([]); onChanged(); } catch (e) { setErr(errMessage(e)); } finally { setBusy(false); }
  }
  const quoteFor = (sid) => (rq.quotations || []).find((q) => q.supplier_id === sid || q.supplier_name === (rq.invitations || []).find((i) => i.supplier_id === sid)?.supplier_name);
  return (
    <>
      {err && <div className="alert error" role="alert">{err}</div>}
      <div className="panel" style={{ padding: 0 }}>
        <div className="table-responsive">
          <table className="grid">
            <thead><tr><th>Vendor</th><th>Invitation</th><th>Invited</th><th>Viewed</th><th>Acknowledged</th><th>Quotation</th><th /></tr></thead>
            <tbody>
              {(rq.invitations || []).map((i) => {
                const q = quoteFor(i.supplier_id);
                return (
                  <tr key={i.id}>
                    <td>{i.supplier_logo_url ? <img className="logo-sm" src={assetUrl(i.supplier_logo_url)} alt="" /> : null}{i.supplier_name} <span className="muted mono">{i.supplier_code}</span></td>
                    <td><Chip status={i.status} />{i.decline_reason ? <div className="muted">{i.decline_reason}</div> : null}</td>
                    <td>{fmtDateTime(i.invited_at)}</td>
                    <td>{fmtDateTime(i.viewed_at)}</td>
                    <td>{fmtDateTime(i.acknowledged_at)}</td>
                    <td>{q ? <><span className="mono">{q.quotation_number}</span> v{q.version} <Chip status={q.status} /></> : <span className="muted">—</span>}</td>
                    <td>
                      {q && canRevise && q.status === 'submitted' && ['enquiry_open', 'evaluation'].includes(rq.status) && (
                        <button className="btn sm" onClick={() => setDialog({
                          title: `Ask ${i.supplier_name} to revise ${q.quotation_number}`, textLabel: 'What should the vendor revise?', textRequired: true,
                          confirm: 'Request revision', run: (note) => api.post(`/requisitions/${rq.id}/quotations/${q.id}/request-revision`, { note }),
                          done: 'Revision requested — the vendor has been notified.',
                        })}>Request revision</button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!rq.invitations?.length && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 24 }}>No vendors invited yet. Publish the enquiry to invite vendors.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
      {showEligible && (
        <div className="panel">
          <h3>Eligible vendors</h3>
          <p className="note">Active, approved vendors that serve {rq.division_code} and match the collection, category, brand, catalogue keywords or past orders.</p>
          {!eligible ? <TableSkeleton rows={3} columns={3} /> : (
            <>
              <table className="grid">
                <thead><tr>{can.invite && <th />}<th>Vendor</th><th>Rating</th><th>Why eligible</th></tr></thead>
                <tbody>
                  {eligible.map((v) => (
                    <tr key={v.id}>
                      {can.invite && <td><input type="checkbox" aria-label={`Invite ${v.company_name}`} disabled={invited.has(v.id)} checked={invited.has(v.id) || picked.includes(v.id)}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, v.id] : p.filter((x) => x !== v.id)))} /></td>}
                      <td>{v.company_name} <span className="muted mono">{v.code}</span>{invited.has(v.id) ? <span className="muted"> · invited</span> : null}</td>
                      <td>{v.internal_rating ?? '—'}</td>
                      <td>{(v.reasons || []).join(', ')}</td>
                    </tr>
                  ))}
                  {!eligible.length && <tr><td colSpan={4} className="muted">No eligible vendors found. Register vendor capabilities under Suppliers → Vendor Portal Access, or use a private enquiry.</td></tr>}
                </tbody>
              </table>
              {can.invite && <button className="btn primary mt" disabled={busy || !picked.length} onClick={invite}>Invite {picked.length || ''} selected</button>}
            </>
          )}
        </div>
      )}
    </>
  );
}

function Comparison({ rq, can, onRecommended }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [alloc, setAlloc] = useState({}); // quotationItemId → { qty, reason }
  const [comments, setComments] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.get(`/requisitions/${rq.id}/comparison`).then((r) => {
    const d = r.data.data;
    setData(d);
    // Suggest: fill each line from the lowest valid offer upwards, within what each vendor offered.
    const next = {};
    for (const row of d.rows) {
      let left = Number(row.item.quantity);
      for (const o of row.offers.filter((x) => x.valid && x.status === 'submitted')) {
        if (left <= 0) break;
        const take = Math.min(left, o.offeredQuantity);
        if (take > 0) { next[o.quotationItemId] = { qty: String(take), reason: '' }; left -= take; }
      }
    }
    setAlloc(next);
  }).catch((e) => setErr(errMessage(e))), [rq.id]);
  useEffect(() => { load(); }, [load]);

  const totals = useMemo(() => {
    if (!data) return { value: 0, ok: false, byItem: {} };
    let value = 0; let ok = true; const byItem = {};
    for (const row of data.rows) {
      let got = 0;
      for (const o of row.offers) {
        const q = Number(alloc[o.quotationItemId]?.qty || 0);
        if (q > 0) { got += q; value += q * o.netUnitPrice * (1 + o.taxPercent / 100); }
      }
      byItem[row.item.id] = got;
      if (Math.abs(got - Number(row.item.quantity)) > 1e-9) ok = false;
    }
    return { value, ok, byItem };
  }, [data, alloc]);

  async function recommend() {
    setBusy(true); setErr('');
    const allocations = [];
    for (const row of data.rows) {
      for (const o of row.offers) {
        const a = alloc[o.quotationItemId];
        if (a && Number(a.qty) > 0) allocations.push({ requisitionItemId: row.item.id, quotationItemId: o.quotationItemId, quantity: Number(a.qty), reason: a.reason || undefined });
      }
    }
    try {
      await api.post(`/requisitions/${rq.id}/recommend`, { allocations, comments, rowVersion: rq.row_version });
      onRecommended();
    } catch (e) { setErr(errMessage(e)); } finally { setBusy(false); }
  }

  if (err && !data) return <div className="alert error" role="alert">{err}</div>;
  if (!data) return <TableSkeleton rows={4} columns={10} />;
  if (!data.quotations) return <div className="panel muted">No vendor has submitted a quotation yet.</div>;
  const editable = can.recommend;
  const missingReason = data.rows.some((row) => row.offers.some((o) => Number(alloc[o.quotationItemId]?.qty || 0) > 0 && !o.isLowest && !alloc[o.quotationItemId]?.reason?.trim()));

  return (
    <>
      {err && <div className="alert error" role="alert">{err}</div>}
      {data.rows.map((row) => (
        <div className="panel" key={row.item.id} style={{ padding: 0 }}>
          <div style={{ padding: '14px 16px' }}>
            <b>{row.item.line_no}. {row.item.product_name}</b> — {qty(row.item.quantity)} {row.item.unit}
            {row.item.target_price !== null && row.item.target_price !== undefined && <span className="muted"> · target {inr(row.item.target_price)}</span>}
            {row.previousPurchase && <span className="muted"> · last bought at {inr(row.previousPurchase.unitPrice)} ({row.previousPurchase.poNumber}, {row.previousPurchase.supplierName})</span>}
            {editable && <span style={{ float: 'right' }} className={totals.byItem[row.item.id] === Number(row.item.quantity) ? 'muted' : 'tag-exp'}>allocated {qty(totals.byItem[row.item.id])} / {qty(row.item.quantity)}</span>}
          </div>
          <div className="table-responsive">
            <table className="grid">
              <thead>
                <tr>
                  <th>Vendor</th><th>Offer</th><th className="num">Unit ₹</th><th className="num">Disc %</th><th className="num">Net ₹</th><th className="num">Tax %</th>
                  <th className="num">Offered</th><th className="num">Stock / MOQ</th><th>Dispatch / lead</th><th>Terms</th><th>Valid until</th>
                  <th>Performance</th><th className="num">Line total ₹</th>{editable && <th style={{ minWidth: 200 }}>Allocate</th>}
                </tr>
              </thead>
              <tbody>
                {row.offers.map((o) => {
                  const a = alloc[o.quotationItemId] || { qty: '', reason: '' };
                  const usable = o.valid && o.status === 'submitted';
                  return (
                    <tr key={o.quotationItemId} className={o.isLowest ? 'offer-best' : ''}>
                      <td>
                        {o.supplierLogoUrl ? <img className="logo-sm" src={assetUrl(o.supplierLogoUrl)} alt="" /> : null}
                        <b>{o.supplierName}</b><div className="muted mono">{o.quotationNumber} v{o.version}</div>
                        {o.isLowest && <span className="tag-low">Lowest</span>} {!o.valid && <span className="tag-exp">Expired</span>}
                        {o.status !== 'submitted' && <> <Chip status={o.status} /></>}
                      </td>
                      <td>
                        {o.imageUrl && <img className="thumb" src={assetUrl(o.imageUrl)} alt={`${o.supplierName} offer`} loading="lazy" style={{ float: 'left', marginRight: 8 }} />}
                        {o.offeredProductName || '—'}{o.brand ? <div className="muted">{o.brand}</div> : null}{o.specifications ? <div className="muted">{o.specifications}</div> : null}
                      </td>
                      <td className="num">{inr(o.unitPrice)}</td>
                      <td className="num">{o.discountPercent}</td>
                      <td className="num"><b>{inr(o.netUnitPrice)}</b></td>
                      <td className="num">{o.taxPercent}</td>
                      <td className="num">{qty(o.offeredQuantity)}</td>
                      <td className="num">{o.availableStock ?? '—'} / {o.moq ?? '—'}</td>
                      <td>{fmtDate(o.expectedDispatchDate)}{o.leadTimeDays !== null && o.leadTimeDays !== undefined ? <div className="muted">{o.leadTimeDays} days</div> : null}</td>
                      <td>{TERMS[o.paymentTerms] || label(o.paymentTerms)}{o.creditDays ? <div className="muted">{o.creditDays} days credit</div> : null}</td>
                      <td>{fmtDate(o.validUntil)}</td>
                      <td className="muted" style={{ fontSize: 12 }}>
                        Rating {o.internalRating ?? '—'}<br />{o.performance.poCount} POs · on-time {o.performance.onTimePercent ?? '—'}%<br />rejects {o.performance.rejectionPercent ?? '—'}%
                      </td>
                      <td className="num">{inr(o.lineTotal)}</td>
                      {editable && (
                        <td>
                          <input className="cell num" type="number" min="0" step="1" inputMode="numeric" disabled={!usable}
                            aria-label={`Quantity from ${o.supplierName}`} value={a.qty}
                            onChange={(e) => setAlloc((m) => ({ ...m, [o.quotationItemId]: { ...a, qty: e.target.value } }))} />
                          {Number(a.qty) > 0 && !o.isLowest && (
                            <input className="cell" style={{ marginTop: 6 }} aria-label={`Reason for choosing ${o.supplierName}`} placeholder="Reason (not the lowest price) *"
                              value={a.reason} onChange={(e) => setAlloc((m) => ({ ...m, [o.quotationItemId]: { ...a, reason: e.target.value } }))} />
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      {editable && (
        <div className="panel">
          <h3>Recommendation</h3>
          <p className="note">Split an item between vendors by entering quantities on several offers. Choosing a vendor that is not the lowest needs a reason. The recommendation follows the approval hierarchy that matches its value.</p>
          <label className="field"><span className="field-label">Comments for the approver</span>
            <textarea rows={3} value={comments} maxLength={2000} onChange={(e) => setComments(e.target.value)} /></label>
          <div className="row" style={{ alignItems: 'center' }}>
            <span>Estimated value incl. tax: <b>{inr(totals.value)}</b> (freight prorated by the server)</span>
            <button className="btn primary right" disabled={busy || !totals.ok || missingReason} onClick={recommend}>{busy ? 'Sending…' : 'Send recommendation for approval'}</button>
          </div>
          {!totals.ok && <p className="note">Allocate exactly the requested quantity for every line.</p>}
          {missingReason && <p className="note">Give a reason for every vendor that is not the lowest price.</p>}
        </div>
      )}
      {!editable && rq.awards?.length > 0 && <Awards awards={rq.awards} />}
    </>
  );
}

function Awards({ awards }) {
  return (
    <div className="panel" style={{ padding: 0 }}>
      <div style={{ padding: '14px 16px' }}><b>Recommended allocation</b></div>
      <table className="grid">
        <thead><tr><th>Vendor</th><th>Quotation</th><th className="num">Quantity</th><th className="num">Unit ₹</th><th className="num">Value ₹</th><th>Lowest?</th><th>Reason</th><th>Status</th><th>PO</th></tr></thead>
        <tbody>
          {awards.map((a) => (
            <tr key={a.id}>
              <td>{a.supplier_name}</td><td className="mono">{a.quotation_number}</td><td className="num">{qty(a.allocated_quantity)}</td>
              <td className="num">{inr(a.unit_price)}</td><td className="num">{inr(a.award_value)}</td><td>{Number(a.is_lowest) ? 'Yes' : 'No'}</td>
              <td>{a.reason || '—'}</td><td><Chip status={a.status} /></td><td>{a.po_number ? <Link to={`/purchase-orders/${a.po_id}`} className="mono">{a.po_number}</Link> : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Approval({ rq, can, user, setDialog, post, canResubmit }) {
  const pending = (rq.approvals || []).find((a) => a.status === 'pending');
  const currentAwards = (rq.awards || []).filter((a) => ['recommended', 'approved', 'converted'].includes(a.status));
  const isRecommender = pending && pending.created_by === user?.id;
  const act = (action, title, opts = {}) => setDialog({
    title, confirm: title, textLabel: opts.textLabel || 'Comments', textRequired: !!opts.required, danger: action === 'rejected',
    description: opts.description, extra: opts.extra, extraRequired: opts.extraRequired,
    run: (comments, extra) => post('/approval-action', { action, comments, ...(action === 'delegated' ? { delegateToUserId: extra } : {}) }),
    done: opts.done || 'Decision recorded.',
  });
  return (
    <>
      {currentAwards.length > 0 && <Awards awards={currentAwards} />}
      {can.approve && pending && (
        <div className="panel">
          <h3>Your decision — level {pending.current_level}</h3>
          {isRecommender && <div className="warn-box">You made this recommendation. Unless the self-approval policy allows it, the server will refuse your decision.</div>}
          <div className="row">
            <button className="btn ok" onClick={() => act('approved', 'Approve')}>Approve</button>
            <button className="btn" onClick={() => act('conditional', 'Approve with conditions', { textLabel: 'Conditions', required: true })}>Approve with conditions</button>
            <button className="btn" onClick={() => act('clarification', 'Ask for clarification', { textLabel: 'Question for the buyer', required: true })}>Ask for clarification</button>
            <button className="btn" onClick={() => act('delegated', 'Delegate', {
              description: 'The delegate decides this level instead of you.',
              extra: (v, setV) => <DelegatePicker rqId={rq.id} value={v} onChange={setV} />, extraRequired: true, done: 'Approval delegated.',
            })}>Delegate</button>
            <button className="btn danger" onClick={() => act('rejected', 'Reject', { textLabel: 'Reason', required: true })}>Reject</button>
          </div>
          <p className="note">Your authority for this level is checked by the server against the approval rule ({pending.rule_name || 'Administrator exception'}).</p>
        </div>
      )}
      {canResubmit && (
        <div className="panel">
          <h3>Clarification requested</h3>
          <p className="note">Answer the approver and resubmit the same allocation, or make a new recommendation on the comparison tab.</p>
          <button className="btn primary" onClick={() => setDialog({
            title: 'Resubmit recommendation', textLabel: 'What was clarified', textRequired: true, confirm: 'Resubmit',
            run: (comments) => post('/resubmit', { comments }), done: 'Recommendation resubmitted.',
          })}>Resubmit with answer</button>
        </div>
      )}
      {rq.approvalLevels?.length > 0 && (
        <div className="panel"><h3>Approval levels</h3>
          <ol>{rq.approvalLevels.map((l) => <li key={l.level_no}>Level {l.level_no}: {l.user_name || l.role_name || l.role_code}{pending && pending.current_level === l.level_no ? ' ← current' : ''}</li>)}</ol>
        </div>
      )}
      <div className="panel">
        <h3>Approval rounds</h3>
        {!(rq.approvals || []).length && <p className="muted">No recommendation has been made yet.</p>}
        {(rq.approvals || []).map((a, i) => (
          <div key={a.id} style={{ marginBottom: 16 }}>
            <div><b>Round {i + 1}</b> · <Chip status={a.status} /> · {inr(a.total_value)} · by {a.created_by_name} on {fmtDateTime(a.created_at)} · rule {a.rule_name || 'Administrator exception'}</div>
            {a.conditions && <div className="note">Conditions: {a.conditions}</div>}
            <ul className="timeline" style={{ marginTop: 8 }}>
              {(a.actions || []).map((x) => (
                <li key={x.id}>
                  <div><b>{label(x.action)}</b> at level {x.level_no} by {x.approver_name}{x.delegated_to_name ? ` → ${x.delegated_to_name}` : ''}</div>
                  {x.comments && <div>{x.comments}</div>}
                  <div className="t-time">{fmtDateTime(x.created_at)}</div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </>
  );
}

function DelegatePicker({ rqId, value, onChange }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => { api.get(`/requisitions/${rqId}/delegates`).then((r) => setList(r.data.data || [])).catch((e) => setErr(errMessage(e))); }, [rqId]);
  if (err) return <div className="alert error">{err}</div>;
  return (
    <label className="field"><span className="field-label">Delegate to (required)</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} disabled={!list}>
        <option value="">{list ? (list.length ? 'Choose an approver…' : 'No other approver in this location') : 'Loading…'}</option>
        {(list || []).map((u) => <option key={u.id} value={u.id}>{u.full_name}{u.designation ? ` — ${u.designation}` : ''}{u.employee_id ? ` (${u.employee_id})` : ''}</option>)}
      </select>
    </label>
  );
}

function Orders({ rq }) {
  return (
    <div className="panel" style={{ padding: 0 }}>
      <table className="grid">
        <thead><tr><th>PO</th><th>Vendor</th><th>Date</th><th>Status</th><th className="num">Value</th></tr></thead>
        <tbody>
          {(rq.purchaseOrders || []).map((p) => (
            <tr key={p.id}>
              <td><Link className="mono" to={`/purchase-orders/${p.id}`}>{p.po_number}</Link></td>
              <td>{p.supplier_name}</td><td>{fmtDate(p.po_date)}</td><td><Chip status={p.status} /></td><td className="num">{inr(p.grand_total)}</td>
            </tr>
          ))}
          {!rq.purchaseOrders?.length && <tr><td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 24 }}>No purchase orders yet. They are generated after the recommendation is approved.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function History({ rq }) {
  return (
    <div className="panel">
      <ul className="timeline">
        {(rq.timeline || []).map((t, i) => (
          <li key={`${t.at}-${i}`}>
            <div><b>{label(t.action)}</b> · {t.actor || (t.role === 'vendor' ? 'Vendor' : 'System')} <span className="muted">({label(t.entity_type)})</span></div>
            {t.reason && <div>{t.reason}</div>}
            <div className="t-time">{fmtDateTime(t.at)}{t.ip_address ? ` · ${t.ip_address}` : ''}</div>
          </li>
        ))}
        {!rq.timeline?.length && <li className="muted">No history yet.</li>}
      </ul>
    </div>
  );
}

function toLocal(v) {
  if (!v) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return v;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
