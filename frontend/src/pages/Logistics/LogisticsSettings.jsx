import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api.js';
import { errMsg } from './logistics.js';

const EVENTS = [
  ['lr_created', 'New LR created'], ['dispatched', 'Shipment dispatched'], ['in_transit', 'Shipment in transit'],
  ['delayed', 'Shipment delayed / overdue'], ['expected_delivery', 'Delivery expected today'], ['out_for_delivery', 'Out for delivery'],
  ['delivered', 'Delivery completed'], ['receipt_pending', 'Goods receipt pending (24 h after delivery)'],
  ['goods_received', 'Goods received'], ['sync_failed', 'Transporter tracking update failed'],
];

export default function LogisticsSettings() {
  const [s, setS] = useState(null);
  const [canEdit, setCanEdit] = useState(false);
  const [state, setState] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/logistics/settings').then((r) => { setS(r.data.data); setCanEdit(r.data.canEdit); }).catch((e) => setError(errMsg(e)));
  }, []);

  const save = async (e) => {
    e.preventDefault();
    setState('saving'); setError('');
    try {
      const r = await api.put('/logistics/settings', s);
      setS(r.data.data); setState('saved');
    } catch (err) { setError(errMsg(err)); setState(''); }
  };

  if (error && !s) return <div className="lg-error">{error}</div>;
  if (!s) return <div className="lg-skeleton" style={{ height: 300 }} />;
  const dis = !canEdit;

  return (
    <form onSubmit={save} className="lg-form">
      <div className="lg-section-head">
        <div><h2>Logistics Settings</h2><span className="muted">{canEdit ? 'Changes apply to all locations' : 'Read-only — you need the “Manage logistics settings” permission to change these'}</span></div>
      </div>
      <section className="card lg-sec">
        <h3>Automatic transporter tracking</h3>
        <label className="lg-check"><input type="checkbox" disabled={dis} checked={s.pollingEnabled} onChange={(e) => setS({ ...s, pollingEnabled: e.target.checked })} /> Poll transporter APIs automatically</label>
        <div className="lg-grid3" style={{ marginTop: 10 }}>
          <label className="lg-field"><span>Minimum polling interval (minutes)</span><input type="number" min="5" max="1440" disabled={dis} value={s.pollIntervalMinutes} onChange={(e) => setS({ ...s, pollIntervalMinutes: e.target.value })} /></label>
          <label className="lg-field"><span>Mark delayed after expected date + (days)</span><input type="number" min="0" max="30" disabled={dis} value={s.delayGraceDays} onChange={(e) => setS({ ...s, delayGraceDays: e.target.value })} /></label>
        </div>
        <p className="muted lg-small">Each transporter can poll less often (Transporters → polling interval). Only transporters with a configured API are polled. <Link to="/lr-tracking/transporters">Manage transporters →</Link></p>
      </section>
      <section className="card lg-sec">
        <h3>Notifications</h3>
        <p className="muted lg-small">In-app notifications go to users with LR Tracking access at the shipment's location.</p>
        <div className="lg-check-grid">
          {EVENTS.map(([k, l]) => (
            <label key={k} className="lg-check"><input type="checkbox" disabled={dis} checked={s.notifyEvents[k] !== false}
              onChange={(e) => setS({ ...s, notifyEvents: { ...s.notifyEvents, [k]: e.target.checked } })} /> {l}</label>
          ))}
        </div>
        <label className="lg-field" style={{ marginTop: 12 }}><span>WhatsApp / e-mail gateway webhook (optional, https)</span>
          <input disabled={dis} value={s.outboundWebhookUrl} placeholder="https://your-gateway.example.com/hooks/logistics" onChange={(e) => setS({ ...s, outboundWebhookUrl: e.target.value })} />
          <span className="lg-hint">Every notification is also POSTed here as JSON, so a WhatsApp or e-mail gateway can forward it. Leave empty to use in-app notifications only.</span>
        </label>
      </section>
      {error && <div className="lg-error">{error}</div>}
      {canEdit && (
        <div className="lg-form-foot">
          {state === 'saved' && <span className="lg-save saved">✓ Saved</span>}
          <button className="btn primary" disabled={state === 'saving'}>{state === 'saving' ? 'Saving…' : 'Save settings'}</button>
        </div>
      )}
    </form>
  );
}
