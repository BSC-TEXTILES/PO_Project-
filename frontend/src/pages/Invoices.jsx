import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api, { errMessage } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { useDebounce } from '../hooks/useDebounce.js';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';
import { Chip, fmtDate, fmtDateTime, inr, isoDay, label, newKey, qty } from '../utils/format.jsx';
import '../sourcing.css';

const STATUS = [['', 'All'], ['matched,mismatch,pending_match', 'To approve'], ['mismatch', 'Mismatch'], ['approved,partially_paid', 'To pay'], ['paid', 'Paid'], ['cancelled', 'Cancelled']];
const MODES = ['neft', 'rtgs', 'imps', 'upi', 'cheque', 'cash', 'other'];
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const parseMatch = (m) => { if (!m) return null; if (typeof m === 'object') return m; try { return JSON.parse(m); } catch { return null; } };

export default function Invoices() {
  const { hasPermission } = useAuth();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') || '';
  const poId = params.get('poId') || '';
  const [search, setSearch] = useState('');
  const q = useDebounce(search, 350);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState(null);
  const [recording, setRecording] = useState(false);
  const seq = useRef(0);

  const load = useCallback(() => {
    const n = ++seq.current;
    setLoading(true);
    api.get('/invoices', { params: { status: status || undefined, poId: poId || undefined, search: q || undefined, page, pageSize: 20 } })
      .then((r) => { if (n === seq.current) { setRows(r.data.data || []); setTotal(r.data.total || 0); setError(''); } })
      .catch((e) => { if (n === seq.current) setError(errMessage(e)); })
      .finally(() => { if (n === seq.current) setLoading(false); });
  }, [status, poId, q, page]);
  useEffect(load, [load]);
  useEffect(() => { setPage(1); }, [status, poId, q]);
  useLiveRefresh(['invoices', 'receipts'], load);
  // Arriving from the workflow (“Invoice matching” → a PO): open the record form for it.
  useEffect(() => { if (poId && hasPermission('invoices.manage')) setRecording(true); }, [poId, hasPermission]);

  const setFilter = (k, v) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); setParams(p, { replace: true }); };
  const pages = Math.max(1, Math.ceil(total / 20));
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Invoices &amp; Payments</h1>
          <p className="page-sub">Three-way match: supplier invoice ↔ purchase order price ↔ goods accepted at GRN. Payments only against approved invoices.</p>
        </div>
        <div className="actions">{hasPermission('invoices.manage') && <button className="btn primary" onClick={() => setRecording(true)}>Record supplier invoice</button>}</div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="filters">
        {STATUS.map(([v, l]) => <button key={v || 'all'} className={`btn sm${status === v ? ' primary' : ''}`} aria-pressed={status === v} onClick={() => setFilter('status', v)}>{l}</button>)}
        {poId && <button className="btn sm" onClick={() => setFilter('poId', '')}>PO filter ✕</button>}
        <input type="search" aria-label="Search invoices" placeholder="Invoice, PO or supplier…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ marginLeft: 'auto', minWidth: 240 }} />
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {loading && !rows.length ? <TableSkeleton rows={6} columns={9} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>Reference</th><th>Supplier invoice</th><th>Supplier</th><th>PO</th><th>Date</th><th>Due</th><th className="num">Total</th><th className="num">Paid</th><th>Status</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => setOpenId(r.id)}>
                    <td><button className="btn ghost sm mono" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}>{r.invoice_ref}</button></td>
                    <td>{r.invoice_number}</td><td>{r.supplier_name}</td>
                    <td><Link className="mono" to={`/purchase-orders/${r.po_id}`} onClick={(e) => e.stopPropagation()}>{r.po_number}</Link></td>
                    <td>{fmtDate(r.invoice_date)}</td><td>{fmtDate(r.due_date)}</td>
                    <td className="num">{inr(r.grand_total)}</td><td className="num">{inr(r.paid_amount)}</td><td><Chip status={r.status} /></td>
                  </tr>
                ))}
                {!rows.length && !loading && <tr><td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 24 }}>No invoices found.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {pages > 1 && (
        <div className="row" style={{ alignItems: 'center' }}>
          <button className="btn sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
          <span className="muted">Page {page} of {pages}</span>
          <button className="btn sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
        </div>
      )}
      {recording && <RecordInvoice initialPoId={poId} onClose={() => setRecording(false)} onSaved={(id) => { setRecording(false); load(); setOpenId(id); }} />}
      {openId && <InvoiceDetail id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

function RecordInvoice({ initialPoId, onClose, onSaved }) {
  const [candidates, setCandidates] = useState([]);
  const [poId, setPoId] = useState(initialPoId || '');
  const [lines, setLines] = useState(null);
  const [h, setH] = useState({ invoiceNumber: '', invoiceDate: isoDay(0), dueDate: '', taxAmount: '', freight: '', otherCharges: '', declaredTotal: '', remarks: '' });
  const [entries, setEntries] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  useEffect(() => { api.get('/invoices/po-candidates').then((r) => setCandidates(r.data.data || [])).catch((e) => setError(errMessage(e))); }, []);
  useEffect(() => {
    if (!poId) { setLines(null); return; }
    setLines(null);
    api.get(`/invoices/po/${poId}/lines`).then((r) => {
      const d = r.data.data;
      setLines(d);
      setEntries(Object.fromEntries(d.lines.map((l) => [l.po_item_id, { quantity: String(l.invoiceable_qty), unitPrice: String(l.po_unit_price) }])));
    }).catch((e) => setError(errMessage(e)));
  }, [poId]);

  const subtotal = useMemo(() => round2(Object.values(entries).reduce((s, e) => s + (Number(e.quantity) || 0) * (Number(e.unitPrice) || 0), 0)), [entries]);
  const expectedTax = lines ? round2(subtotal * lines.taxRate / 100) : 0;
  const taxValue = h.taxAmount === '' ? expectedTax : Number(h.taxAmount);
  const grand = round2(subtotal + taxValue + (Number(h.freight) || 0) + (Number(h.otherCharges) || 0));
  const set = (k) => (e) => setH((x) => ({ ...x, [k]: e.target.value }));

  async function save() {
    setBusy(true); setError('');
    try {
      const r = await api.post('/invoices', {
        poId, ...h, taxAmount: taxValue, freight: Number(h.freight) || 0, otherCharges: Number(h.otherCharges) || 0,
        declaredTotal: h.declaredTotal === '' ? null : Number(h.declaredTotal), dueDate: h.dueDate || null,
        items: Object.entries(entries).map(([poItemId, e]) => ({ poItemId, quantity: Number(e.quantity) || 0, unitPrice: Number(e.unitPrice) || 0 })),
      });
      setResult(r.data.data);
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }

  if (result) {
    return (
      <Modal title={`Invoice ${result.invoice_ref} recorded`} onClose={() => onSaved(result.id)}>
        <p>Match result: <Chip status={result.status} /></p>
        {result.match?.issues?.length ? <ul className="issues">{result.match.issues.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p className="muted">Quantities, prices, tax and charges agree with the PO and the goods received.</p>}
        <button className="btn primary" onClick={() => onSaved(result.id)}>Open invoice</button>
      </Modal>
    );
  }
  return (
    <Modal title="Record supplier invoice" onClose={onClose} busy={busy} wide>
      {error && <div className="alert error" role="alert">{error}</div>}
      <label className="field"><span className="field-label">Purchase order (with goods accepted and not fully invoiced)</span>
        <select value={poId} onChange={(e) => setPoId(e.target.value)}>
          <option value="">Choose…</option>
          {initialPoId && !candidates.some((c) => c.id === initialPoId) && <option value={initialPoId}>Selected purchase order</option>}
          {candidates.map((c) => <option key={c.id} value={c.id}>{c.po_number} — {c.supplier_name} (accepted {qty(c.accepted_qty)}, invoiced {qty(c.invoiced_qty)})</option>)}
        </select>
      </label>
      {poId && !lines && !error && <TableSkeleton rows={2} columns={5} />}
      {lines && (
        <>
          <div className="form-cols">
            <label className="field"><span className="field-label">Supplier invoice number *</span><input value={h.invoiceNumber} maxLength={100} onChange={set('invoiceNumber')} /></label>
            <label className="field"><span className="field-label">Invoice date *</span><input type="date" max={isoDay(0)} value={h.invoiceDate} onChange={set('invoiceDate')} /></label>
            <label className="field"><span className="field-label">Due date</span><input type="date" value={h.dueDate} onChange={set('dueDate')} /></label>
          </div>
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>#</th><th>Product</th><th className="num">Ordered</th><th className="num">Accepted</th><th className="num">Already invoiced</th><th className="num">PO price ₹</th><th className="num">Invoiced qty</th><th className="num">Invoice price ₹</th></tr></thead>
              <tbody>
                {lines.lines.map((l) => {
                  const e = entries[l.po_item_id] || { quantity: '', unitPrice: '' };
                  const setE = (patch) => setEntries((m) => ({ ...m, [l.po_item_id]: { ...e, ...patch } }));
                  return (
                    <tr key={l.po_item_id}>
                      <td>{l.line_no}</td><td>{l.product_name} <span className="muted mono">{l.sku}</span></td>
                      <td className="num">{qty(l.ordered_qty)}</td><td className="num">{qty(l.accepted_qty)}{l.rejected_qty ? <div className="muted">rejected {qty(l.rejected_qty)}</div> : null}</td>
                      <td className="num">{qty(l.invoiced_qty)}</td><td className="num">{inr(l.po_unit_price)}</td>
                      <td><input className="cell num" type="number" min="0" step="1" aria-label={`Invoiced quantity line ${l.line_no}`} value={e.quantity} onChange={(ev) => setE({ quantity: ev.target.value })} /></td>
                      <td><input className="cell num" type="number" min="0" step="0.01" aria-label={`Invoice price line ${l.line_no}`} value={e.unitPrice} onChange={(ev) => setE({ unitPrice: ev.target.value })} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="form-cols mt">
            <label className="field"><span className="field-label">Tax ₹ (PO rate {lines.taxRate}% → {inr(expectedTax)})</span>
              <input type="number" min="0" step="0.01" placeholder={String(expectedTax)} value={h.taxAmount} onChange={set('taxAmount')} /></label>
            <label className="field"><span className="field-label">Freight ₹ (PO charges {inr(lines.po.charges_amount)})</span><input type="number" min="0" step="0.01" value={h.freight} onChange={set('freight')} /></label>
            <label className="field"><span className="field-label">Other charges ₹</span><input type="number" min="0" step="0.01" value={h.otherCharges} onChange={set('otherCharges')} /></label>
            <label className="field"><span className="field-label">Total printed on the invoice ₹</span><input type="number" min="0" step="0.01" value={h.declaredTotal} onChange={set('declaredTotal')} /></label>
            <label className="field wide"><span className="field-label">Remarks</span><input maxLength={2000} value={h.remarks} onChange={set('remarks')} /></label>
          </div>
          <div className="row" style={{ alignItems: 'center' }}>
            <span>Lines {inr(subtotal)} + tax {inr(taxValue)} + charges = <b>{inr(grand)}</b></span>
            <button className="btn primary right" disabled={busy || !h.invoiceNumber.trim() || !h.invoiceDate} onClick={save}>{busy ? 'Matching…' : 'Record and match'}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

function InvoiceDetail({ id, onClose, onChanged }) {
  const { hasPermission } = useAuth();
  const [inv, setInv] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState(null); // 'approve' | 'cancel' | 'pay'
  const [text, setText] = useState('');
  const [pay, setPay] = useState({ amount: '', paymentDate: isoDay(0), mode: 'neft', referenceNo: '', remarks: '' });
  const payKey = useRef(newKey());

  const load = useCallback(() => api.get(`/invoices/${id}`).then((r) => setInv(r.data.data)).catch((e) => setError(errMessage(e))), [id]);
  useEffect(() => { load(); }, [load]);

  async function run(fn) {
    setBusy(true); setError('');
    try { await fn(); setMode(null); setText(''); await load(); onChanged(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  const match = parseMatch(inv?.match_result);
  return (
    <Modal title={inv ? `Invoice ${inv.invoice_ref} · ${inv.invoice_number}` : 'Invoice'} onClose={onClose} busy={busy} wide>
      {error && <div className="alert error" role="alert">{error}</div>}
      {!inv ? <TableSkeleton rows={4} columns={4} /> : (
        <>
          <dl className="kv">
            <div><dt>Status</dt><dd><Chip status={inv.status} /></dd></div>
            <div><dt>Supplier</dt><dd>{inv.supplier_name}</dd></div>
            <div><dt>Purchase order</dt><dd><Link className="mono" to={`/purchase-orders/${inv.po_id}`}>{inv.po_number}</Link></dd></div>
            <div><dt>Invoice date / due</dt><dd>{fmtDate(inv.invoice_date)} / {fmtDate(inv.due_date)}</dd></div>
            <div><dt>Total</dt><dd><b>{inr(inv.grand_total)}</b></dd></div>
            <div><dt>Paid / outstanding</dt><dd>{inr(inv.paid_amount)} / <b>{inr(inv.outstanding)}</b></dd></div>
            {inv.override_reason && <div><dt>Approved despite mismatch</dt><dd>{inv.override_reason}</dd></div>}
          </dl>
          {match && (match.issues?.length
            ? <div className="warn-box mt"><b>Match issues</b><ul className="issues">{match.issues.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
            : <div className="alert ok mt">Matched: quantities, prices, tax and charges agree with the PO and GRN.</div>)}
          <table className="grid mt">
            <thead><tr><th>#</th><th>Product</th><th className="num">Qty</th><th className="num">Price</th><th className="num">Tax</th><th className="num">Line total</th></tr></thead>
            <tbody>{inv.items.map((i) => <tr key={i.id}><td>{i.line_no}</td><td>{i.product_name} <span className="muted mono">{i.sku}</span></td><td className="num">{qty(i.quantity)}</td><td className="num">{inr(i.unit_price)}</td><td className="num">{inr(i.tax_amount)}</td><td className="num">{inr(i.line_total)}</td></tr>)}</tbody>
          </table>
          <p className="note">Lines {inr(inv.subtotal)} · tax {inr(inv.tax_amount)} · freight {inr(inv.freight_amount)} · other {inr(inv.other_charges)}</p>

          <h3 className="mt">Payments</h3>
          <table className="grid">
            <thead><tr><th>Reference</th><th>Date</th><th>Mode</th><th>UTR / cheque</th><th className="num">Amount</th><th>Recorded by</th></tr></thead>
            <tbody>
              {inv.payments.map((p) => <tr key={p.id}><td className="mono">{p.payment_ref}</td><td>{fmtDate(p.payment_date)}</td><td>{label(p.mode).toUpperCase()}</td><td>{p.reference_no || '—'}</td><td className="num">{inr(p.amount)}</td><td>{p.recorded_by || '—'} <span className="muted">{fmtDateTime(p.created_at)}</span></td></tr>)}
              {!inv.payments.length && <tr><td colSpan={6} className="muted">No payments yet.</td></tr>}
            </tbody>
          </table>

          {!mode && (
            <div className="row mt">
              {hasPermission('invoices.manage') && ['pending_match', 'matched', 'mismatch'].includes(inv.status) && <button className="btn" disabled={busy} onClick={() => run(() => api.post(`/invoices/${id}/rematch`))}>Re-run match</button>}
              {hasPermission('invoices.approve') && ['matched', 'mismatch'].includes(inv.status) && <button className="btn ok" onClick={() => setMode('approve')}>Approve for payment</button>}
              {hasPermission('payments.manage') && ['approved', 'partially_paid'].includes(inv.status) && <button className="btn primary" onClick={() => { setPay((p) => ({ ...p, amount: String(inv.outstanding) })); setMode('pay'); }}>Record payment</button>}
              {hasPermission('invoices.manage') && inv.status !== 'cancelled' && Number(inv.paid_amount) === 0 && <button className="btn danger" onClick={() => setMode('cancel')}>Cancel invoice</button>}
            </div>
          )}
          {mode === 'approve' && (
            <div className="panel mt">
              {inv.status === 'mismatch' && <label className="field"><span className="field-label">Reason to approve despite the mismatch (required)</span><textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>}
              <div className="row"><button className="btn ok" disabled={busy || (inv.status === 'mismatch' && !text.trim())} onClick={() => run(() => api.post(`/invoices/${id}/approve`, { overrideReason: text.trim() || undefined }))}>Confirm approval</button><button className="btn" onClick={() => setMode(null)}>Back</button></div>
            </div>
          )}
          {mode === 'cancel' && (
            <div className="panel mt">
              <label className="field"><span className="field-label">Reason (required)</span><textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>
              <div className="row"><button className="btn danger" disabled={busy || !text.trim()} onClick={() => run(() => api.post(`/invoices/${id}/cancel`, { reason: text.trim() }))}>Cancel invoice</button><button className="btn" onClick={() => setMode(null)}>Back</button></div>
            </div>
          )}
          {mode === 'pay' && (
            <div className="panel mt">
              <div className="form-cols">
                <label className="field"><span className="field-label">Amount ₹ (max {inr(inv.outstanding)})</span><input type="number" min="0.01" step="0.01" max={inv.outstanding} value={pay.amount} onChange={(e) => setPay((p) => ({ ...p, amount: e.target.value }))} /></label>
                <label className="field"><span className="field-label">Payment date</span><input type="date" max={isoDay(0)} value={pay.paymentDate} onChange={(e) => setPay((p) => ({ ...p, paymentDate: e.target.value }))} /></label>
                <label className="field"><span className="field-label">Mode</span><select value={pay.mode} onChange={(e) => setPay((p) => ({ ...p, mode: e.target.value }))}>{MODES.map((m) => <option key={m} value={m}>{m.toUpperCase()}</option>)}</select></label>
                <label className="field"><span className="field-label">UTR / cheque number</span><input maxLength={100} value={pay.referenceNo} onChange={(e) => setPay((p) => ({ ...p, referenceNo: e.target.value }))} /></label>
                <label className="field wide"><span className="field-label">Remarks</span><input maxLength={1000} value={pay.remarks} onChange={(e) => setPay((p) => ({ ...p, remarks: e.target.value }))} /></label>
              </div>
              <div className="row">
                <button className="btn primary" disabled={busy || !(Number(pay.amount) > 0)} onClick={() => run(async () => {
                  await api.post(`/invoices/${id}/payments`, { ...pay, amount: Number(pay.amount), idempotencyKey: payKey.current });
                  payKey.current = newKey();
                })}>Record payment</button>
                <button className="btn" onClick={() => setMode(null)}>Back</button>
              </div>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
