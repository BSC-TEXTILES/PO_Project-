import { useCallback, useEffect, useState } from 'react';
import api, { API_BASE } from '../../api.js';
import Modal from '../../components/Modal.jsx';
import { useLogistics, fmtDateTime, errMsg } from './logistics.js';

const EMPTY = {
  code: '', name: '', company_name: '', contact_person: '', phone: '', email: '', tracking_url_template: '',
  integration_type: 'manual', api_endpoint: '', auth_type: 'none', api_key: '', response_mapping: '', poll_interval_minutes: 30, is_active: true,
};
const TYPE_LABEL = { manual: 'Manual updates', rest_api: 'REST API (polled)', webhook: 'Webhook (push)' };

export default function Transporters() {
  const { can } = useLogistics();
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null); // { original, form }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState(null);
  const [test, setTest] = useState({ lr: '', result: null });

  const load = useCallback(() => {
    api.get('/logistics/transporters').then((r) => setRows(r.data.data)).catch((e) => setError(errMsg(e)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const open = (t) => {
    setError(''); setSecret(null); setTest({ lr: '', result: null });
    setEdit(t ? {
      original: t,
      form: {
        ...EMPTY, ...Object.fromEntries(Object.entries(t).filter(([k]) => k in EMPTY).map(([k, v]) => [k, v ?? ''])),
        api_key: '', response_mapping: t.response_mapping ? JSON.stringify(t.response_mapping, null, 2) : '',
      },
    } : { original: null, form: { ...EMPTY } });
  };
  const set = (k, v) => setEdit((e) => ({ ...e, form: { ...e.form, [k]: v } }));

  const save = async (extra = {}) => {
    setBusy(true); setError('');
    try {
      const f = edit.form;
      const body = { ...f, ...extra };
      if (!body.api_key) delete body.api_key;
      const r = edit.original
        ? await api.put(`/logistics/transporters/${edit.original.code}`, body)
        : await api.post('/logistics/transporters', body);
      if (r.data.webhookSecret) setSecret(r.data.webhookSecret);
      setEdit((e) => ({ ...e, original: r.data.data, form: { ...e.form, code: r.data.data.code, api_key: '' } }));
      load();
      if (!r.data.webhookSecret) setEdit(null);
    } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };
  const runTest = async () => {
    setTest((t) => ({ ...t, result: { loading: true } }));
    try {
      const r = await api.post(`/logistics/transporters/${edit.original.code}/test`, { lrNumber: test.lr });
      setTest((t) => ({ ...t, result: r.data }));
    } catch (e) { setTest((t) => ({ ...t, result: { ok: false, message: errMsg(e) } })); }
  };

  const webhookUrl = edit?.original ? `${API_BASE.startsWith('http') ? API_BASE : window.location.origin + API_BASE}/logistics/webhooks/${edit.original.code}` : '';

  return (
    <div>
      <div className="lg-section-head">
        <div><h2>Transporters</h2><span className="muted">Transporter master and live-tracking integrations</span></div>
        {can.settings && <button className="btn primary sm" onClick={() => open(null)}>+ Add transporter</button>}
      </div>
      {error && !edit && <div className="lg-error">{error}</div>}
      {!rows ? <div className="lg-skeleton" style={{ height: 240 }} /> : (
        <div className="lg-table-wrap card" style={{ padding: 0 }}>
          <table className="grid lg-table">
            <thead><tr><th>Transporter</th><th>Contact</th><th>Tracking</th><th className="num">Active shipments</th><th>Last sync</th><th /></tr></thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.code} className={t.is_active ? '' : 'lg-muted-row'}>
                  <td><strong>{t.name}</strong><div className="mono muted lg-small">{t.code}{t.company_name ? ` · ${t.company_name}` : ''}</div></td>
                  <td>{[t.contact_person, t.phone].filter(Boolean).join(' · ') || '—'}<div className="muted lg-small">{t.email}</div></td>
                  <td>
                    <span className={`lg-badge ${t.integration_type === 'manual' ? 'tone-slate' : 'tone-green'}`}>{TYPE_LABEL[t.integration_type] || t.integration_type}</span>
                    {t.integration_type === 'rest_api' && !t.api_endpoint && <div className="lg-overdue lg-small">No endpoint configured</div>}
                    {t.tracking_url_template && <div className="muted lg-small">Public portal link available</div>}
                  </td>
                  <td className="num">{t.shipments}</td>
                  <td className="lg-small">{t.last_sync_at ? fmtDateTime(t.last_sync_at) : '—'}{t.last_error && <div className="lg-overdue">{t.last_error}</div>}</td>
                  <td>{can.settings && <button className="btn sm" onClick={() => open(t)}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted lg-small" style={{ marginTop: 10 }}>
        Transporters without an API stay in manual-update mode: their shipments are never given invented tracking data. Configure a REST endpoint
        (polled on schedule) or a webhook (transporter pushes updates) once the transporter provides API access.
      </p>

      {edit && (
        <Modal title={edit.original ? `Edit ${edit.original.name}` : 'Add transporter'} onClose={() => setEdit(null)} wide busy={busy}>
          <form onSubmit={(e) => { e.preventDefault(); save(); }} className="lg-modal-form">
            <div className="lg-grid3">
              {!edit.original && <label className="lg-field"><span>Code</span><input value={edit.form.code} onChange={(e) => set('code', e.target.value)} placeholder="auto from name" /></label>}
              <label className="lg-field"><span>Name *</span><input required value={edit.form.name} onChange={(e) => set('name', e.target.value)} /></label>
              <label className="lg-field"><span>Company</span><input value={edit.form.company_name} onChange={(e) => set('company_name', e.target.value)} /></label>
              <label className="lg-field"><span>Contact person</span><input value={edit.form.contact_person} onChange={(e) => set('contact_person', e.target.value)} /></label>
              <label className="lg-field"><span>Phone</span><input value={edit.form.phone} onChange={(e) => set('phone', e.target.value)} /></label>
              <label className="lg-field"><span>Email</span><input type="email" value={edit.form.email} onChange={(e) => set('email', e.target.value)} /></label>
              <label className="lg-field"><span>Public tracking page</span><input value={edit.form.tracking_url_template} onChange={(e) => set('tracking_url_template', e.target.value)} placeholder="https://…?lr={lr_number}" /></label>
              <label className="lg-field"><span>Tracking integration</span>
                <select value={edit.form.integration_type} onChange={(e) => set('integration_type', e.target.value)}>
                  {Object.entries(TYPE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </label>
              <label className="lg-check"><input type="checkbox" checked={Boolean(edit.form.is_active)} onChange={(e) => set('is_active', e.target.checked)} /> Active</label>
            </div>
            {edit.form.integration_type === 'rest_api' && (
              <div className="lg-grid3" style={{ marginTop: 10 }}>
                <label className="lg-field" style={{ gridColumn: 'span 2' }}><span>API endpoint</span><input value={edit.form.api_endpoint} onChange={(e) => set('api_endpoint', e.target.value)} placeholder="https://api.transporter.com/track?lr={lr_number}" /></label>
                <label className="lg-field"><span>Poll every (minutes)</span><input type="number" min="5" max="1440" value={edit.form.poll_interval_minutes} onChange={(e) => set('poll_interval_minutes', e.target.value)} /></label>
                <label className="lg-field"><span>Authentication</span>
                  <select value={edit.form.auth_type} onChange={(e) => set('auth_type', e.target.value)}>
                    <option value="none">None</option><option value="api_key">API key (X-API-Key)</option><option value="oauth">Bearer token</option><option value="basic">Basic (user:password)</option>
                  </select>
                </label>
                <label className="lg-field" style={{ gridColumn: 'span 2' }}><span>API key / token {edit.original?.has_api_key ? '(stored — leave empty to keep)' : ''}</span>
                  <input type="password" autoComplete="new-password" value={edit.form.api_key} onChange={(e) => set('api_key', e.target.value)} />
                </label>
                <label className="lg-field" style={{ gridColumn: '1 / -1' }}><span>Response mapping (optional JSON)</span>
                  <textarea rows={3} className="mono" value={edit.form.response_mapping} onChange={(e) => set('response_mapping', e.target.value)}
                    placeholder='{"status": "data.current_status", "events": "data.scans", "eventTime": "scan_time"}' />
                  <span className="lg-hint">Only needed when the transporter's JSON field names differ from common ones (status, location, events, time…).</span>
                </label>
              </div>
            )}
            {edit.form.integration_type === 'webhook' && edit.original && (
              <div className="lg-note" style={{ marginTop: 10 }}>
                Webhook URL: <code>{webhookUrl}</code><br />
                Header <code>X-Webhook-Secret</code> must carry the secret. {edit.original.has_webhook_secret ? 'A secret is set.' : ''}{' '}
                <button type="button" className="btn sm" onClick={() => save({ regenerate_webhook_secret: true })}>Generate new secret</button>
              </div>
            )}
            {secret && <div className="lg-note">New webhook secret (shown once — give it to the transporter): <code>{secret}</code></div>}
            {edit.original && edit.form.integration_type === 'rest_api' && edit.original.api_endpoint && (
              <div className="lg-actions-row" style={{ marginTop: 10 }}>
                <input placeholder="LR number to test" value={test.lr} onChange={(e) => setTest({ ...test, lr: e.target.value })} />
                <button type="button" className="btn sm" disabled={!test.lr} onClick={runTest}>Test connection</button>
                {test.result && !test.result.loading && (
                  <span className={test.result.ok ? 'lg-save saved' : 'lg-save error'}>
                    {test.result.ok ? `OK — status ${test.result.result.currentStatus || 'unknown'}, ${test.result.result.events.length} event(s)` : test.result.message}
                  </span>
                )}
              </div>
            )}
            {error && <div className="lg-error">{error}</div>}
            <div className="lg-form-foot">
              <button type="button" className="btn ghost" onClick={() => setEdit(null)}>Close</button>
              <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save transporter'}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
