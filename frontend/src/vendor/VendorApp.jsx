import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { errMessage } from '../api.js';
import Icon from '../components/Icon.jsx';
import { PageSkeleton } from '../components/Skeletons.jsx';
import vapi, { getVendorToken, publicSettings, setVendorToken } from './vendorApi.js';
import {
  VendorDashboard, Enquiries, EnquiryDetail, Quotations, Orders, OrderDetail, Dispatches, Documents, Profile,
} from './VendorPages.jsx';
import '../sourcing.css';

const VendorContext = createContext(null);
export const useVendor = () => useContext(VendorContext);

export default function VendorApp() {
  const [vendor, setVendor] = useState(null);
  const [loading, setLoading] = useState(() => Boolean(getVendorToken()));
  const [reason, setReason] = useState('');

  const refresh = useCallback(() => {
    if (!getVendorToken()) { setVendor(null); setLoading(false); return Promise.resolve(); }
    return vapi.get('/auth/me').then((r) => setVendor(r.data.vendor)).catch(() => setVendor(null)).finally(() => setLoading(false));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const out = (e) => { setVendor(null); setReason(e.detail || ''); };
    window.addEventListener('poms:vendor-signed-out', out);
    return () => window.removeEventListener('poms:vendor-signed-out', out);
  }, []);

  const signIn = (token, v) => { setVendorToken(token); setVendor(v); setReason(''); };
  const signOut = async () => {
    try { await vapi.post('/auth/logout'); } catch { /* the session may already be gone */ }
    setVendorToken(null); setVendor(null);
  };

  if (loading) return <PageSkeleton title="Opening the vendor portal…" />;
  return (
    <VendorContext.Provider value={{ vendor, signOut, refresh }}>
      <Routes>
        <Route path="/vendor/login" element={vendor ? <Navigate to="/vendor" replace /> : <VendorLogin onSignedIn={signIn} reason={reason} />} />
        <Route path="/vendor/*" element={vendor ? <VendorShell /> : <Navigate to="/vendor/login" replace />} />
      </Routes>
    </VendorContext.Provider>
  );
}

function VendorLogin({ onSignedIn, reason }) {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [demo, setDemo] = useState([]);
  useEffect(() => {
    let alive = true;
    publicSettings().then(({ data }) => { if (alive && data?.demoMode && Array.isArray(data.demoVendorAccounts)) setDemo(data.demoVendorAccounts); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      const { data } = await vapi.post('/auth/login', { email, password });
      onSignedIn(data.token, data.vendor);
      navigate('/vendor', { replace: true });
    } catch (err) { setError(errMessage(err)); } finally { setBusy(false); }
  }
  return (
    <main className="vp-login">
      <div className="panel">
        <div className="vp-brand" style={{ borderBottom: 0 }}>
          <img src="/bsc-logo.png" alt="" width={36} height={36} style={{ borderRadius: 8 }} />
          <div><b>BSC Textiles — Vendor Portal</b><span>Enquiries, quotations, purchase orders and dispatch</span></div>
        </div>
        {reason && <div className="alert error" role="status">{reason}</div>}
        {error && <div className="alert error" role="alert">{error}</div>}
        <form onSubmit={submit} noValidate>
          <label className="field"><span className="field-label">Email</span><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <label className="field"><span className="field-label">Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          <button className="btn primary" style={{ width: '100%' }} disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
        <p className="note">Accounts are created by BSC purchase administration. Forgot your password? Contact your BSC buyer.</p>
        {demo.length > 0 && (
          <section aria-label="Demo vendor accounts" className="mt">
            <div className="note"><b>Demo mode</b> — pick a vendor to fill in its login.</div>
            {demo.map((a) => (
              <button key={a.email} type="button" className="btn sm" style={{ margin: '6px 6px 0 0' }} onClick={() => { setEmail(a.email); setPassword(a.password); }}>
                {a.supplierCode} · {a.email}
              </button>
            ))}
          </section>
        )}
        <p className="note mt"><a href="/login">BSC staff sign-in</a></p>
      </div>
    </main>
  );
}

const NAV = [
  { to: '/vendor', label: 'Dashboard', icon: 'dashboard', end: true },
  { to: '/vendor/enquiries', label: 'New Purchase Enquiries', icon: 'mail', count: 'new_enquiries' },
  { to: '/vendor/quotations', label: 'My Quotations', icon: 'file', end: true },
  { to: '/vendor/quotations/drafts', label: 'Drafts', icon: 'edit', count: 'drafts' },
  { to: '/vendor/quotations/submitted', label: 'Submitted', icon: 'check', count: 'submitted' },
  { to: '/vendor/quotations/revisions', label: 'Revision Requests', icon: 'rotateCw', count: 'revision_requests' },
  { to: '/vendor/quotations/won', label: 'Won', icon: 'checkCircle', count: 'won' },
  { to: '/vendor/quotations/lost', label: 'Lost', icon: 'x', count: 'lost' },
  { to: '/vendor/orders', label: 'Purchase Orders', icon: 'po', count: 'awaiting_ack' },
  { to: '/vendor/dispatch', label: 'Dispatch & LR', icon: 'truck' },
  { to: '/vendor/documents', label: 'Documents', icon: 'upload' },
  { to: '/vendor/profile', label: 'Company Profile', icon: 'building' },
];

function VendorShell() {
  const { vendor, signOut } = useVendor();
  const location = useLocation();
  const [counts, setCounts] = useState({});
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => vapi.get('/dashboard').then((r) => { if (alive) setCounts(r.data.data.counts || {}); }).catch(() => {});
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, [location.pathname]);
  useEffect(() => { setOpen(false); }, [location.pathname]);
  return (
    <div className="vp-shell">
      <aside className={`vp-side${open ? ' open' : ''}`} aria-label="Vendor navigation">
        <div className="vp-brand">
          <img src="/bsc-logo.png" alt="" width={32} height={32} style={{ borderRadius: 8 }} />
          <div><b>Vendor Portal</b><span>{vendor.companyName}</span></div>
        </div>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name={n.icon} size={17} /><span>{n.label}</span>
            {n.count && counts[n.count] ? <span className="wf-count" aria-label={`${counts[n.count]} items`}>{counts[n.count]}</span> : null}
          </NavLink>
        ))}
      </aside>
      <div className="vp-main">
        <header className="vp-top">
          <button className="btn sm vp-menu-btn" aria-label="Open navigation" aria-expanded={open} onClick={() => setOpen((o) => !o)}><Icon name="menu" size={16} /></button>
          <b>{vendor.companyName}</b>
          <div className="who">{vendor.fullName}<br /><span className="mono">{vendor.email}</span></div>
          <button className="btn sm" onClick={signOut}>Sign out</button>
        </header>
        <main className="vp-content" id="main-content">
          <Routes>
            <Route index element={<VendorDashboard counts={counts} />} />
            <Route path="enquiries" element={<Enquiries />} />
            <Route path="enquiries/:id" element={<EnquiryDetail />} />
            <Route path="quotations" element={<Quotations key="all" />} />
            <Route path="quotations/:filter" element={<QuotationsByFilter />} />
            <Route path="orders" element={<Orders />} />
            <Route path="orders/:id" element={<OrderDetail />} />
            <Route path="dispatch" element={<Dispatches />} />
            <Route path="documents" element={<Documents />} />
            <Route path="profile" element={<Profile />} />
            <Route path="*" element={<Navigate to="/vendor" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

function QuotationsByFilter() {
  const { pathname } = useLocation();
  const filter = pathname.split('/').pop();
  return <Quotations key={filter} filter={filter} />;
}
