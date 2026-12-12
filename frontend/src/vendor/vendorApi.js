import axios from 'axios';
import { API_BASE } from '../api.js';

// The vendor portal has its own session, separate from staff sign-in: a
// different token, a different storage key and its own API prefix. A vendor
// token is refused by the internal API and a staff token by the portal.
const KEY = 'poms_vendor_token';

export const getVendorToken = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
export const setVendorToken = (t) => {
  try { if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY); } catch { /* storage blocked */ }
};

const vapi = axios.create({ baseURL: `${API_BASE}/vendor-portal`, timeout: 30000 });

vapi.interceptors.request.use((cfg) => {
  const t = getVendorToken();
  if (t) cfg.headers.Authorization = `Bearer ${t}`;
  return cfg;
});

vapi.interceptors.response.use((r) => r, (err) => {
  const url = err.config?.url || '';
  if (err.response?.status === 401 && !url.includes('/auth/login')) {
    setVendorToken(null);
    window.dispatchEvent(new CustomEvent('poms:vendor-signed-out', { detail: 'Your session has ended. Please sign in again.' }));
  }
  return Promise.reject(err);
});

/** Public settings (demo vendor logins in demo mode only) come from the normal API. */
export const publicSettings = () => axios.get(`${API_BASE}/settings/public`, { timeout: 15000 });

export default vapi;
