import { useCallback, useEffect, useState } from 'react';
import api, { errMessage } from '../api.js';
import { useAuth } from '../auth.jsx';
import Modal from '../components/Modal.jsx';
import { TableSkeleton } from '../components/Skeletons.jsx';
import { Chip, fmtDateTime, label } from '../utils/format.jsx';
import '../sourcing.css';

const strong = (p) => typeof p === 'string' && p.length >= 8 && /[A-Za-z]/.test(p) && /\d/.test(p);

// Vendor portal logins, vendor capabilities (what each vendor can supply) and portal activity.
export default function VendorAccounts() {
  const { hasPermission } = useAuth();
  const [tab, setTab] = useState('accounts');
  const [suppliers, setSuppliers] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => { api.get('/suppliers').then((r) => setSuppliers(r.data.data || [])).catch((e) => setError(errMessage(e))); }, []);
  const tabs = [['accounts', 'Portal accounts'], ['capabilities', 'Capabilities & approval']];
  if (hasPermission('audit.view') || hasPermission('vendors.manage')) tabs.push(['activity', 'Portal activity']);
  return (
    <div className="page">
      <h1 className="page-title">Vendor Portal Access</h1>
      <p className="page-sub">Vendors sign in at <span className="mono">/vendor</span> with their own accounts. They see only their own enquiries, quotations and purchase orders.</p>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="tabs" role="tablist">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={`tab${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'accounts' && <Accounts suppliers={suppliers} />}
      {tab === 'capabilities' && <Capabilities suppliers={suppliers} />}
      {tab === 'activity' && <Activity suppliers={suppliers} />}
    </div>
  );
}

function Accounts({ suppliers }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null);
  const [reset, setReset] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.get('/vendor-accounts').then((r) => setRows(r.data.data || [])).catch((e) => setError(errMessage(e))), []);
  useEffect(() => { load(); }, [load]);

  async function run(fn) {
    setBusy(true); setError('');
    try { await fn(); setForm(null); setReset(null); await load(); } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  return (
    <>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="row" style={{ marginBottom: 12 }}><button className="btn primary" onClick={() => setForm({ supplierId: '', fullName: '', email: '', mobile: '', password: '' })}>Add vendor login</button></div>
      <div className="panel" style={{ padding: 0 }}>
        {!rows ? <TableSkeleton rows={5} columns={6} /> : (
          <table className="grid">
            <thead><tr><th>Vendor</th><th>Name</th><th>Email</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td>{u.supplier_name} <span className="muted mono">{u.supplier_code}</span></td><td>{u.full_name}</td><td>{u.email}</td>
                  <td><Chip status={u.status} />{u.locked_until && new Date(u.locked_until) > new Date() ? <span className="tag-exp"> locked</span> : null}</td>
                  <td>{fmtDateTime(u.last_login_at)}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn sm" disabled={busy} onClick={() => run(() => api.patch(`/vendor-accounts/${u.id}`, { status: u.status === 'active' ? 'inactive' : 'active' }))}>{u.status === 'active' ? 'Deactivate' : 'Activate'}</button>{' '}
                    <button className="btn sm" onClick={() => setReset({ id: u.id, email: u.email, password: '' })}>Reset password</button>
                  </td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>No vendor logins yet.</td></tr>}
            </tbody>
          </table>
        )}
      </div>
      {form && (
        <Modal title="Add vendor login" onClose={() => setForm(null)} busy={busy}>
          <label className="field"><span className="field-label">Vendor</span>
            <select value={form.supplierId} onChange={(e) => setForm({ ...form, supplierId: e.target.value })}>
              <option value="">Choose…</option>
              {suppliers.filter((s) => s.status === 'active').map((s) => <option key={s.id} value={s.id}>{s.company_name} ({s.code})</option>)}
            </select></label>
          <label className="field"><span className="field-label">Full name</span><input value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} /></label>
          <label className="field"><span className="field-label">Email (sign-in)</span><input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
          <label className="field"><span className="field-label">Mobile</span><input value={form.mobile} onChange={(e) => setForm({ ...form, mobile: e.target.value })} /></label>
          <label className="field"><span className="field-label">Initial password (8+ characters, letters and numbers)</span><input type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
          <p className="note">Share the password with the vendor through a separate channel and ask them to change it after signing in.</p>
          <div className="row"><button className="btn primary" disabled={busy || !form.supplierId || !form.fullName.trim() || !form.email.trim() || !strong(form.password)} onClick={() => run(() => api.post('/vendor-accounts', form))}>Create login</button><button className="btn" onClick={() => setForm(null)}>Cancel</button></div>
        </Modal>
      )}
      {reset && (
        <Modal title={`Reset password — ${reset.email}`} onClose={() => setReset(null)} busy={busy}>
          <label className="field"><span className="field-label">New password</span><input type="password" autoComplete="new-password" value={reset.password} onChange={(e) => setReset({ ...reset, password: e.target.value })} /></label>
          <p className="note">All of this vendor user's open sessions are signed out.</p>
          <div className="row"><button className="btn primary" disabled={busy || !strong(reset.password)} onClick={() => run(() => api.post(`/vendor-accounts/${reset.id}/reset-password`, { password: reset.password }))}>Reset</button><button className="btn" onClick={() => setReset(null)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}

function Capabilities({ suppliers }) {
  const [supplierId, setSupplierId] = useState('');
  const [sections, setSections] = useState([]);
  const [categories, setCategories] = useState([]);
  const [data, setData] = useState(null);
  const [caps, setCaps] = useState([]);
  const [approved, setApproved] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get('/sections').then((r) => setSections(r.data.data || [])).catch(() => {});
    api.get('/categories').then((r) => setCategories(r.data.data || [])).catch(() => {});
  }, []);
  useEffect(() => {
    if (!supplierId) { setData(null); return; }
    setNotice(''); setError('');
    api.get(`/vendor-accounts/capabilities/${supplierId}`).then((r) => {
      setData(r.data.data);
      setApproved(Number(r.data.data.supplier.is_approved) === 1);
      setCaps(r.data.data.capabilities.map((c) => ({ sectionId: c.section_id || '', categoryId: c.category_id || '', keyword: c.keyword || '' })));
    }).catch((e) => setError(errMessage(e)));
  }, [supplierId]);
  async function save() {
    setBusy(true); setError(''); setNotice('');
    try {
      await api.put(`/vendor-accounts/capabilities/${supplierId}`, { capabilities: caps, isApproved: approved });
      setNotice('Saved. Eligibility for new enquiries uses these capabilities.');
    } catch (e) { setError(errMessage(e)); } finally { setBusy(false); }
  }
  const setCap = (i, patch) => setCaps((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="panel">
      {error && <div className="alert error" role="alert">{error}</div>}
      {notice && <div className="alert ok" role="status">{notice}</div>}
      <label className="field"><span className="field-label">Vendor</span>
        <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
          <option value="">Choose…</option>
          {suppliers.map((s) => <option key={s.id} value={s.id}>{s.company_name} ({s.code})</option>)}
        </select></label>
      {data && (
        <>
          <label className="row" style={{ marginBottom: 12 }}><input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} /> Approved vendor (only approved vendors are invited to broadcast enquiries)</label>
          <p className="note">A vendor with no capabilities, brands or order history is treated as a general supplier and is eligible for every enquiry in the locations it serves.</p>
          <table className="grid">
            <thead><tr><th>Collection</th><th>Category</th><th>Keyword</th><th /></tr></thead>
            <tbody>
              {caps.map((c, i) => (
                <tr key={i}>
                  <td><select className="cell" aria-label="Collection" value={c.sectionId} onChange={(e) => setCap(i, { sectionId: e.target.value })}><option value="">Any</option>{sections.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td>
                  <td><select className="cell" aria-label="Category" value={c.categoryId} onChange={(e) => setCap(i, { categoryId: e.target.value })}><option value="">Any</option>{categories.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td>
                  <td><input className="cell" aria-label="Keyword" placeholder="e.g. formal shirt" value={c.keyword} onChange={(e) => setCap(i, { keyword: e.target.value })} /></td>
                  <td><button className="btn ghost sm" onClick={() => setCaps((cs) => cs.filter((_, j) => j !== i))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row mt">
            <button className="btn sm" onClick={() => setCaps((cs) => [...cs, { sectionId: '', categoryId: '', keyword: '' }])}>Add capability</button>
            <button className="btn primary right" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </>
      )}
    </div>
  );
}

function Activity({ suppliers }) {
  const [supplierId, setSupplierId] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setRows(null);
    api.get('/vendor-accounts/activity', { params: { supplierId: supplierId || undefined, limit: 200 } })
      .then((r) => setRows(r.data.data || [])).catch((e) => setError(errMessage(e)));
  }, [supplierId]);
  return (
    <>
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="filters">
        <select aria-label="Vendor" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
          <option value="">All vendors</option>
          {suppliers.map((s) => <option key={s.id} value={s.id}>{s.company_name}</option>)}
        </select>
      </div>
      <div className="panel" style={{ padding: 0 }}>
        {!rows ? <TableSkeleton rows={6} columns={6} /> : (
          <div className="table-responsive">
            <table className="grid">
              <thead><tr><th>When</th><th>Vendor</th><th>User</th><th>Action</th><th>Record</th><th>IP / device</th></tr></thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.id}>
                    <td>{fmtDateTime(a.created_at)}</td><td>{a.supplier_name}</td><td>{a.vendor_user || '—'}</td>
                    <td>{label(a.action_type)}{a.reason ? <div className="muted">{a.reason}</div> : null}</td><td>{label(a.entity_type)}</td>
                    <td className="muted" style={{ fontSize: 12, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={a.user_agent || ''}>{a.ip_address || '—'} · {a.user_agent || '—'}</td>
                  </tr>
                ))}
                {!rows.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>No portal activity.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
