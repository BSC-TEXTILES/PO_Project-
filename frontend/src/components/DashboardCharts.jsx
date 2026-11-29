// Shared dashboard building blocks (real data only — no synthetic values).
// Used by the role-based Dashboard and the Analytics Dashboard.
import { useEffect, useState } from 'react';
import api from '../api.js';

export function fmtTime(d) {
  if (!d) return '';
  return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// Compact INR for chart labels: ₹2.65L / ₹1.2Cr / ₹45,200
export function inrCompact(n) {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(2)}Cr`;
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(2)}L`;
  return `₹${Math.round(v).toLocaleString('en-IN')}`;
}

export const STATUS_COLORS = {
  completed: '#16a34a', approved: '#16a34a', received: '#16a34a', closed: '#16a34a',
  submitted: '#2563eb', under_review: '#2563eb',
  draft: '#6b7280', pending: '#f59e0b',
  issued: '#f59e0b', partially_received: '#f97316',
  cancelled: '#dc2626', archived: '#dc2626',
};

export const ROUTE_NAMES = [
  [/^\/purchase-orders\/new/, 'Create Purchase Order'],
  [/^\/purchase-orders\/.+/, 'Purchase Order Details'],
  [/^\/purchase-orders/, 'Purchase Orders'],
  [/^\/products\/new/, 'New Product'],
  [/^\/products\/.+\/edit/, 'Edit Product'],
  [/^\/products\/.+/, 'Product Details'],
  [/^\/products/, 'Products'],
  [/^\/categories/, 'Categories'],
  [/^\/product-types/, 'Product Types'],
  [/^\/brands/, 'Brands'],
  [/^\/colors/, 'Colors'],
  [/^\/sizes/, 'Sizes'],
  [/^\/manufacturers/, 'Manufacturers'],
  [/^\/locations/, 'Locations'],
  [/^\/masters/, 'Masters'],
  [/^\/users/, 'Users & Roles'],
  [/^\/roles/, 'Roles & Permissions'],
  [/^\/reports/, 'Reports'],
  [/^\/export-data/, 'Export Data'],
  [/^\/approvals/, 'Approval Queue'],
  [/^\/receipts/, 'Receiving'],
  [/^\/calendar/, 'PO Calendar'],
  [/^\/catalogue/, 'Catalogue'],
  [/^\/chat/, 'Team Chat'],
  [/^\/videos/, 'Videos'],
  [/^\/settings/, 'Settings'],
  [/^\/pricing/, 'Pricing'],
  [/^\/attachments/, 'Attachments'],
  [/^\/collections/, 'Collections'],
  [/^\/dealers/, 'Dealers'],
  [/^\/company/, 'Company Settings'],
  [/^\/dashboard/, 'Dashboard'],
];

export function routeLabel(path = '') {
  for (const [re, name] of ROUTE_NAMES) if (re.test(path)) return name;
  return path || '—';
}

/* ---------- charts (custom SVG/CSS — real data only) ---------- */

// Horizontal bar chart: months run left → right in rows, bar grows rightwards.
export function MonthlyHBar({ data }) {
  const rows = data || [];
  const max = Math.max(1, ...rows.map((d) => d.orders));
  return (
    <div className="hbar-chart">
      {rows.map((m) => (
        <div key={m.key} className="hbar-row" title={`${m.label}: ${m.orders} orders · ${inrCompact(m.value)}`}>
          <span className="hbar-label">{m.label}</span>
          <span className="hbar-track">
            <span className="hbar-fill" style={{ width: `${(m.orders / max) * 100}%` }} />
          </span>
          <span className="hbar-value">{m.orders}</span>
        </div>
      ))}
      {!rows.length && <div className="muted">No order data yet</div>}
    </div>
  );
}

// Vertical bar chart for division-wise counts.
export function DivisionVBar({ data }) {
  const rows = data || [];
  const max = Math.max(1, ...rows.map((d) => d.pos));
  const palette = ['#17324d', '#b98a2f', '#2563eb', '#16a34a', '#db2777', '#7c3aed'];
  return (
    <div className="vbar-chart">
      {rows.map((d, i) => (
        <div key={d.code || d.name} className="vbar-col" title={`${d.name}: ${d.pos} orders · ${inrCompact(d.value)}`}>
          <span className="vbar-value">{d.pos}</span>
          <span className="vbar-track">
            <span className="vbar-fill" style={{ height: `${Math.max(4, (d.pos / max) * 100)}%`, background: palette[i % palette.length] }} />
          </span>
          <span className="vbar-label">{d.code || d.name}</span>
        </div>
      ))}
      {!rows.length && <div className="muted">No order data yet</div>}
    </div>
  );
}

// Horizontal share bars — collection-wise share of total order value.
export function CollectionShareBars({ data }) {
  const rows = data || [];
  const total = rows.reduce((a, r) => a + Number(r.value || 0), 0);
  const max = Math.max(1, ...rows.map((r) => Number(r.value || 0)));
  return (
    <div className="hbar-chart">
      {rows.map((r) => {
        const pct = total > 0 ? ((Number(r.value) / total) * 100) : 0;
        return (
          <div key={r.section} className="hbar-row" title={`${r.section}: ${r.pos} orders · ${inrCompact(r.value)}`}>
            <span className="hbar-label wide">{r.section}</span>
            <span className="hbar-track">
              <span className="hbar-fill gold" style={{ width: `${Math.max(2, (Number(r.value) / max) * 100)}%` }} />
            </span>
            <span className="hbar-value">{pct.toFixed(0)}%</span>
          </div>
        );
      })}
      {!rows.length && <div className="muted">No order data yet</div>}
    </div>
  );
}

// Work-done progress ring (SVG, real completed/total ratio).
export function ProgressRing({ pct, size = 132 }) {
  const r = (size - 16) / 2;
  const c = 2 * Math.PI * r;
  const done = Math.max(0, Math.min(100, pct));
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="progress-ring">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth="12" />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#16a34a" strokeWidth="12"
        strokeLinecap="round" strokeDasharray={`${(done / 100) * c} ${c}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        style={{ transition: 'stroke-dasharray .8s ease' }}
      />
      <text x="50%" y="47%" textAnchor="middle" dominantBaseline="middle" className="ring-num">{done.toFixed(0)}%</text>
      <text x="50%" y="62%" textAnchor="middle" dominantBaseline="middle" className="ring-sub">work done</text>
    </svg>
  );
}

// Live team monitor — polls the tracking feed every 15s (admin / audit.view).
export function LivePanel() {
  const [live, setLive] = useState(null);
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    const load = () => api.get('/tracking/live').then((r) => setLive(r.data)).catch(() => {});
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);
  if (!live) return <div className="card"><div className="card-title">Team Activity — Live</div><div className="muted">Connecting…</div></div>;

  const { online = [], counts = {}, recent = [] } = live;
  return (
    <div className="card">
      <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>Team Activity — Live</span>
        <span className="live-dot" title="Refreshes every 15 seconds" />
      </div>
      <div className="live-counts">
        <span className="chip live-chip">● {counts.online ?? online.length} online now</span>
        <span className="chip">{counts.logins_today ?? 0} logins today</span>
        <span className="chip">{counts.logouts_today ?? 0} signed out</span>
      </div>
      <button className="btn sm" style={{ margin: '8px 0' }} onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide members' : 'Show members'}</button>
      {expanded && (
        <div className="live-list">
          {online.map((s) => (
            <div key={s.id} className="live-row">
              <span className="live-pulse" />
              <div className="live-main">
                <strong>{s.full_name}</strong>
                <span className="muted">{s.roles || '—'} · {s.browser} on {s.os} ({s.device_type})</span>
                <span className="muted mono" style={{ fontSize: 11 }}>
                  IP {s.ip_address || '—'}
                  {s.latitude != null && ` · 📍 ${Number(s.latitude).toFixed(4)}, ${Number(s.longitude).toFixed(4)}`}
                </span>
              </div>
              <div className="live-right">
                <span className="chip">{routeLabel(s.current_route)}</span>
                <span className="muted" style={{ fontSize: 11 }}>since {fmtTime(s.login_at)}</span>
              </div>
            </div>
          ))}
          {!online.length && <div className="muted">No members online right now</div>}
        </div>
      )}
      <div className="table-wrap" style={{ marginTop: 10 }}>
        <table className="recent-table">
          <thead><tr><th>Member</th><th>Login</th><th>Logout</th><th>IP</th><th>Device</th><th>Reason</th></tr></thead>
          <tbody>
            {recent.slice(0, 8).map((s) => (
              <tr key={s.id}>
                <td><strong>{s.full_name}</strong></td>
                <td className="muted">{fmtTime(s.login_at)}</td>
                <td className="muted">{s.logout_at ? fmtTime(s.logout_at) : <span className="chip live-chip">online</span>}</td>
                <td className="mono">{s.ip_address || '—'}</td>
                <td className="muted">{s.browser} · {s.device_type}</td>
                <td>{s.ended_reason || '—'}</td>
              </tr>
            ))}
            {!recent.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 14 }}>No sessions recorded yet</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Brand logo strip — real uploaded logos in fixed, aligned tiles; a clean
// monogram tile when a brand has no logo (never a fake generated image).
export function BrandStrip({ brands }) {
  const list = (brands || []).slice(0, 24);
  if (!list.length) return null;
  return (
    <div className="card brand-strip-card" style={{ marginBottom: 24 }}>
      <div className="card-title">Brand Line-up</div>
      <div className="brand-grid">
        {list.map((b) => (
          <div key={b.id} className="brand-tile" title={`${b.brand_name}${b.brand_code ? ` · ${b.brand_code}` : ''}`}>
            {b.logo_url
              ? <img src={b.logo_url} alt={b.brand_name} className="brand-logo-img" />
              : <span className="brand-monogram">{(b.brand_name || '?').slice(0, 2).toUpperCase()}</span>}
            <span className="brand-tile-name">{b.brand_name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
