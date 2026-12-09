import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api, { assetUrl } from '../../api.js';
import { useLogistics, fmtDate, fmtMoney, errMsg } from './logistics.js';
import { StatusBadge, LocationPill } from './LogisticsUI.jsx';

const nowLocal = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export default function GoodsReceive() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useLogistics();
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [lines, setLines] = useState({});
  const [form, setForm] = useState({ packagesReceived: '', packagesDamaged: 0, packagesMissing: 0, conditionStatus: 'good', remarks: '', podNumber: '', receivedAt: nowLocal() });
  const [photos, setPhotos] = useState([]);
  const [docs, setDocs] = useState([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);

  useEffect(() => {
    api.get(`/logistics/tracking/${id}/receiving`).then((r) => {
      setD(r.data);
      setLines(Object.fromEntries(r.data.items.map((i) => [i.po_item_id, { receivedQty: '', damagedQty: '', rejectedQty: '', remarks: '' }])));
      setForm((f) => ({ ...f, packagesReceived: r.data.data.package_count ?? '' }));
    }).catch((e) => setError(errMsg(e)));
  }, [id]);

  const totals = useMemo(() => {
    const t = { received: 0, damaged: 0, rejected: 0, accepted: 0 };
    for (const l of Object.values(lines)) {
      const r = Number(l.receivedQty) || 0, dm = Number(l.damagedQty) || 0, rj = Number(l.rejectedQty) || 0;
      t.received += r; t.damaged += dm; t.rejected += rj; t.accepted += Math.max(0, r - dm - rj);
    }
    return t;
  }, [lines]);

  if (!can.receive) return <div className="lg-error">You do not have permission to record goods received.</div>;
  if (error) return <div className="lg-error">{error}</div>;
  if (!d) return <div className="lg-skeleton" style={{ height: 360 }} />;
  const t = d.data;

  const lineErrors = {};
  for (const i of d.items) {
    const l = lines[i.po_item_id] || {};
    const r = Number(l.receivedQty) || 0, dm = Number(l.damagedQty) || 0, rj = Number(l.rejectedQty) || 0;
    if (dm + rj > r) lineErrors[i.po_item_id] = 'Damaged + rejected cannot exceed received';
    else if (r - dm - rj > i.pending_qty) lineErrors[i.po_item_id] = `Only ${i.pending_qty} pending — accepted would exceed the order`;
  }
  const setLine = (pid, k, v) => setLines((ls) => ({ ...ls, [pid]: { ...ls[pid], [k]: v } }));
  const fillPending = () => setLines(Object.fromEntries(d.items.map((i) => [i.po_item_id, { ...lines[i.po_item_id], receivedQty: String(i.pending_qty) }])));

  const submit = async (e) => {
    e.preventDefault();
    if (Object.keys(lineErrors).length) return;
    if (d.items.length && totals.received + totals.damaged + totals.rejected === 0) { setError('Enter the received quantity for at least one product.'); return; }
    setBusy(true); setError('');
    try {
      const fd = new FormData();
      fd.append('data', JSON.stringify({
        lines: d.items.map((i) => ({ poItemId: i.po_item_id, ...lines[i.po_item_id] })),
        packagesReceived: form.packagesReceived === '' ? null : Number(form.packagesReceived),
        packagesDamaged: Number(form.packagesDamaged) || 0, packagesMissing: Number(form.packagesMissing) || 0,
        conditionStatus: form.conditionStatus, remarks: form.remarks, podNumber: form.podNumber,
        receivedAt: form.receivedAt ? new Date(form.receivedAt).toISOString() : null,
      }));
      photos.forEach((f) => fd.append('photos', f));
      docs.forEach((f) => fd.append('documents', f));
      const r = await api.post(`/logistics/tracking/${id}/receive`, fd);
      setDone(r.data);
    } catch (err) {
      setError(errMsg(err, 'Could not record the receipt'));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="card lg-done">
        <h2>✓ Goods received</h2>
        <p>{done.receipt ? <>Receipt <strong>{done.receipt.receipt_number}</strong> posted; inventory and the purchase order were updated. </> : 'Package receipt recorded. '}
          Shipment status: <StatusBadge status={done.status} /></p>
        <div className="lg-actions-row">
          <Link className="btn primary" to={`/lr-tracking/t/${id}`}>View shipment</Link>
          {t.po_id && <Link className="btn" to={`/purchase-orders/${t.po_id}`}>View purchase order</Link>}
          <button className="btn ghost" onClick={() => navigate('/lr-tracking/goods-received')}>Goods received list</button>
        </div>
      </div>
    );
  }

  return (
    <form className="lg-form" onSubmit={submit}>
      <div className="lg-form-head">
        <div>
          <h2>Record Goods Received — LR {t.lr_number}</h2>
          <div className="lg-form-meta">
            <span className="mono lg-code">{t.tracking_code}</span><LocationPill code={t.destination_store} /><StatusBadge status={t.current_status} />
            <span className="muted">{t.transporter_name}</span>
          </div>
        </div>
      </div>

      <section className="card lg-sec">
        <h3>Purchase order</h3>
        {t.po_id ? (
          <div className="lg-grid4">
            <div className="lg-ro"><span>PO number</span><strong className="mono">{t.po_number}</strong></div>
            <div className="lg-ro"><span>PO date</span><strong>{fmtDate(t.po_date)}</strong></div>
            <div className="lg-ro"><span>Supplier</span><strong>{t.supplier_company || t.supplier_name}</strong></div>
            <div className="lg-ro"><span>PO value</span><strong>{fmtMoney(t.po_value)}</strong></div>
            <div className="lg-ro"><span>Shipped in this LR</span><strong>{t.total_quantity ?? '—'} pcs</strong></div>
            <div className="lg-ro"><span>Already received on this LR</span><strong>{d.receivedForShipment} pcs</strong></div>
          </div>
        ) : <p className="muted">This shipment is not linked to a purchase order — record packages only.</p>}
      </section>

      {d.items.length > 0 && (
        <section className="card lg-sec">
          <div className="lg-sec-head">
            <h3>Products</h3>
            <button type="button" className="btn sm" onClick={fillPending}>Fill all pending quantities</button>
          </div>
          <div className="lg-table-wrap">
            <table className="grid lg-items lg-receive">
              <thead>
                <tr><th></th><th>Product</th><th className="num">Ordered</th><th className="num">Accepted so far</th><th className="num">Pending</th>
                  <th>Received</th><th>Damaged</th><th>Rejected</th><th className="num">Accept now</th><th>Remarks</th></tr>
              </thead>
              <tbody>
                {d.items.map((i) => {
                  const l = lines[i.po_item_id] || {};
                  const acc = Math.max(0, (Number(l.receivedQty) || 0) - (Number(l.damagedQty) || 0) - (Number(l.rejectedQty) || 0));
                  return (
                    <tr key={i.po_item_id} className={lineErrors[i.po_item_id] ? 'lg-row-error' : ''}>
                      <td>{i.image_url ? <img src={assetUrl(i.image_url)} alt="" className="lg-thumb" loading="lazy" /> : <span className="lg-thumb empty" />}</td>
                      <td>{i.product_name}<div className="mono muted lg-small">{i.sku}{i.colour_name ? ` · ${i.colour_name}` : ''}</div>
                        {lineErrors[i.po_item_id] && <div className="lg-field-error">{lineErrors[i.po_item_id]}</div>}</td>
                      <td className="num">{i.ordered_qty}</td><td className="num">{i.accepted_qty}</td><td className="num"><strong>{i.pending_qty}</strong></td>
                      {['receivedQty', 'damagedQty', 'rejectedQty'].map((k) => (
                        <td key={k}><input type="number" min="0" step="1" className="lg-qty" value={l[k]} aria-label={`${k} for ${i.sku}`}
                          onChange={(e) => setLine(i.po_item_id, k, e.target.value)} /></td>
                      ))}
                      <td className="num">{acc}</td>
                      <td><input className="lg-qty-remarks" value={l.remarks} onChange={(e) => setLine(i.po_item_id, 'remarks', e.target.value)} /></td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr><td colSpan={5}><strong>Total</strong></td><td>{totals.received}</td><td>{totals.damaged}</td><td>{totals.rejected}</td><td className="num"><strong>{totals.accepted}</strong></td><td /></tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      <section className="card lg-sec">
        <h3>Delivery &amp; condition</h3>
        <div className="lg-grid3">
          <label className="lg-field"><span>Received date &amp; time</span><input type="datetime-local" max={nowLocal()} value={form.receivedAt} onChange={(e) => setForm({ ...form, receivedAt: e.target.value })} required /></label>
          <label className="lg-field"><span>Packages received{t.package_count ? ` (of ${t.package_count})` : ''}</span><input type="number" min="0" value={form.packagesReceived} onChange={(e) => setForm({ ...form, packagesReceived: e.target.value })} required={!t.po_id} /></label>
          <label className="lg-field"><span>Packages damaged</span><input type="number" min="0" value={form.packagesDamaged} onChange={(e) => setForm({ ...form, packagesDamaged: e.target.value })} /></label>
          <label className="lg-field"><span>Packages missing</span><input type="number" min="0" value={form.packagesMissing} onChange={(e) => setForm({ ...form, packagesMissing: e.target.value })} /></label>
          <label className="lg-field"><span>Condition</span>
            <select value={form.conditionStatus} onChange={(e) => setForm({ ...form, conditionStatus: e.target.value })}>
              <option value="good">Good</option><option value="damaged">Damaged</option><option value="partial">Partial</option><option value="excess">Excess</option>
            </select>
          </label>
          <label className="lg-field"><span>POD / delivery receipt no.</span><input value={form.podNumber} onChange={(e) => setForm({ ...form, podNumber: e.target.value })} /></label>
        </div>
        <label className="lg-field" style={{ marginTop: 10 }}><span>Remarks</span><textarea rows={2} value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} /></label>
        <div className="lg-grid3" style={{ marginTop: 10 }}>
          <label className="lg-field"><span>Receiving photographs</span>
            <input type="file" multiple accept="image/*" capture="environment" onChange={(e) => setPhotos([...e.target.files].slice(0, 8))} />
            <span className="lg-hint">{photos.length ? `${photos.length} photo(s) selected` : 'Up to 8 photos'}</span>
          </label>
          <label className="lg-field"><span>Delivery documents</span>
            <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={(e) => setDocs([...e.target.files].slice(0, 4))} />
            <span className="lg-hint">{docs.length ? `${docs.length} file(s) selected` : 'Signed delivery receipt / POD'}</span>
          </label>
          <div className="lg-ro"><span>Received by</span><strong>You (recorded automatically)</strong></div>
        </div>
      </section>

      {error && <div className="lg-error">{error}</div>}
      <div className="lg-form-foot">
        <Link className="btn ghost" to={`/lr-tracking/t/${id}`}>Cancel</Link>
        <button className="btn primary" disabled={busy || Object.keys(lineErrors).length > 0}>{busy ? 'Saving…' : 'Confirm Goods Received'}</button>
      </div>
    </form>
  );
}
