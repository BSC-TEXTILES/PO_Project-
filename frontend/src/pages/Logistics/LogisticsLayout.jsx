import { useCallback, useEffect, useMemo, useState } from 'react';
import { Outlet, useLocation, useSearchParams, Link } from 'react-router-dom';
import api from '../../api.js';
import Icon from '../../components/Icon.jsx';
import { useLiveStatus } from '../../hooks/useLiveRefresh.js';
import { LogisticsContext, LOCATION_KEY, LOCATION_META, errMsg } from './logistics.js';
import './logistics.css';

// Pages that work on one record or on global configuration do not need a
// location to be chosen first (e.g. a shipment opened from a notification).
const NO_GATE = [/^\/lr-tracking\/t\//, /^\/lr-tracking\/transporters/, /^\/lr-tracking\/settings/, /^\/lr-tracking\/scan/];

function LocationSelect({ meta, onSelect, busy }) {
  const options = [...meta.locations.map((l) => ({ code: l.code, name: l.city || LOCATION_META[l.code]?.name || l.name, address: l.address }))];
  if (meta.canAll) options.push({ code: 'ALL', name: 'All Locations', address: 'Combined view — authorized users only' });
  return (
    <div className="lg-select-screen">
      <div className="lg-select-card">
        <Icon name="location" size={30} />
        <h2>Select Your Location</h2>
        <p className="muted">Choose the store whose shipments you want to manage. Records, POs and reports are shown for this location only.</p>
        <div className="lg-select-grid">
          {options.map((o) => (
            <button key={o.code} type="button" className="lg-select-option" disabled={busy}
              style={{ '--tone': LOCATION_META[o.code]?.tone || '#334155' }} onClick={() => onSelect(o.code)}>
              <span className="lg-select-code">{o.code}</span>
              <span className="lg-select-name">{o.name}</span>
              {o.address && <span className="lg-select-addr">{o.address}</span>}
            </button>
          ))}
        </div>
        {!meta.locations.length && <p className="lg-error">You are not assigned to any location. Ask an administrator to assign your division.</p>}
      </div>
    </div>
  );
}

export default function LogisticsLayout() {
  const routeLoc = useLocation();
  const [params, setParams] = useSearchParams();
  const live = useLiveStatus();
  const [meta, setMeta] = useState(null);
  const [error, setError] = useState('');
  const [location, setLocationState] = useState(() => params.get('loc') || sessionStorage.getItem(LOCATION_KEY) || '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get('/logistics/meta').then((r) => setMeta(r.data)).catch((e) => setError(errMsg(e, 'Could not load LR Tracking')));
  }, []);

  const allowed = useMemo(() => {
    if (!meta) return [];
    return [...meta.locations.map((l) => l.code), ...(meta.canAll ? ['ALL'] : [])];
  }, [meta]);

  const setLocation = useCallback(async (code) => {
    setBusy(true);
    try {
      await api.post('/logistics/location-selection', { location: code }); // server validates + audits
      sessionStorage.setItem(LOCATION_KEY, code);
      setLocationState(code);
      if (params.get('loc')) { params.delete('loc'); setParams(params, { replace: true }); }
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }, [params, setParams]);

  // Drop a remembered location the user may no longer use; auto-pick the only one.
  useEffect(() => {
    if (!meta) return;
    if (location && !allowed.includes(location)) {
      sessionStorage.removeItem(LOCATION_KEY);
      setLocationState('');
      return;
    }
    if (!location && allowed.length === 1) setLocation(allowed[0]);
  }, [meta, allowed, location, setLocation]);

  if (error && !meta) return <div className="lg-page"><div className="lg-error">{error}</div></div>;
  if (!meta) return <div className="lg-page"><div className="lg-skeleton" style={{ height: 120 }} /></div>;

  const gated = !NO_GATE.some((re) => re.test(routeLoc.pathname));
  const ctx = { meta, location, setLocation, can: meta.can, locations: meta.locations, canAll: meta.canAll };
  const m = LOCATION_META[location];

  return (
    <LogisticsContext.Provider value={ctx}>
      <div className="lg-page">
        <div className="lg-topbar">
          <div className="lg-title">
            <Icon name="truck" size={22} />
            <div>
              <h1>LR Tracking &amp; Logistics Management</h1>
              <span className="muted">Manage supplier dispatches, shipment tracking, delivery status, and goods receipt across all BSC Textiles locations.</span>
            </div>
          </div>
          <div className="lg-topbar-right">
            <span className={`lg-live ${live}`} title="Live updates">{live === 'live' ? '● Live' : live === 'offline' ? '○ Offline' : '◌ Connecting'}</span>
            {allowed.length > 0 && (
              <label className="lg-loc-switch" style={{ '--tone': m?.tone || '#193653' }}>
                <Icon name="location" size={16} />
                <select aria-label="Location" value={location} disabled={busy} onChange={(e) => e.target.value && setLocation(e.target.value)}>
                  {!location && <option value="">Select location…</option>}
                  {allowed.map((c) => <option key={c} value={c}>{c} — {LOCATION_META[c]?.name || c}</option>)}
                </select>
              </label>
            )}
            {meta.can.manage && (
              <Link className="btn sm" to="/lr-tracking/scan"><Icon name="file" size={14} /> Upload LR Document</Link>
            )}
            {meta.can.manage && location && location !== 'ALL' && (
              <Link className="btn primary sm" to="/lr-tracking/new"><Icon name="plus" size={14} /> Create Tracking</Link>
            )}
            <Link className="btn sm" to="/lr-tracking/all"><Icon name="search" size={14} /> Track Shipment</Link>
          </div>
        </div>
        {error && <div className="lg-error" onClick={() => setError('')}>{error}</div>}
        {gated && !location ? <LocationSelect meta={meta} onSelect={setLocation} busy={busy} /> : <Outlet />}
      </div>
    </LogisticsContext.Provider>
  );
}
