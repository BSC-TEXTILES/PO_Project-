import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import api, { setTokenGetter } from './api.js';
import { useLiveRefresh } from './hooks/useLiveRefresh.js';

// Cart context — pending purchase orders placed by ANY role (admin, supervisor,
// purchase executive). Shown in the top-navigation cart icon; reviewed and
// crosschecked at checkout before the order is finally placed, after which a
// complete summary invoice is generated. Persisted per browser.
const CartContext = createContext(null);

export function CartProvider({ children }) {
  const { user } = useAuth();
  const key = user?.id ? `poms_cart:${user.id}` : 'poms_cart:anonymous';
  return <UserCartProvider key={key} storageKey={key}>{children}</UserCartProvider>;
}

function UserCartProvider({ children, storageKey: KEY }) {
  const [items, setItems] = useState(() => {
    try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
  });

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(items)); } catch { /* ignore */ }
  }, [items]);

  function addItem(po) {
    if (!po?.id) return;
    setItems((list) => (list.some((i) => i.id === po.id)
      ? list
      : [...list, {
        id: po.id,
        poNumber: po.po_number,
        sectionName: po.section_name || '',
        supplierName: po.supplier_name || '',
        itemCount: po.item_count || null,
        grandTotal: po.grand_total ?? null,
        status: po.status || 'draft',
        addedAt: new Date().toISOString(),
      }]));
  }

  function removeItem(id) {
    setItems((list) => list.filter((i) => i.id !== id));
  }

  function clear() {
    setItems([]);
  }

  return (
    <CartContext.Provider value={{ items, addItem, removeItem, clear, count: items.length }}>
      {children}
    </CartContext.Provider>
  );
}

export const useCart = () => useContext(CartContext);

// ─── Local JWT auth context ────────────────────────────────────────────────
// Provides the same shape the rest of the app expects (user, hasPermission,
// etc.) by using local JWT tokens and fetching RBAC data from /api/auth/me.

const AuthContext = createContext(null);

const TOKEN_KEY = 'poms_token';

function getStoredToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

function setStoredToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
}

export function AuthProvider({ children }) {
  const [rbacUser, setRbacUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedSectionId, setSelectedSectionId] = useState(() => {
    try { return localStorage.getItem('poms_selected_section') || null; } catch { return null; }
  });
  const [selectedLocation, setSelectedLocation] = useState(() => {
    try {
      const saved = localStorage.getItem('poms_selected_location');
      if (!saved || saved.toLowerCase().includes('all location')) return 'All Locations';
      return saved;
    } catch { return 'All Locations'; }
  });
  const fetchedRef = useRef(false);

  const isSignedIn = !!getStoredToken() && !!rbacUser;

  // Expose the JWT getter to the Axios interceptor
  useEffect(() => {
    setTokenGetter(() => Promise.resolve(getStoredToken()));
    return () => setTokenGetter(null);
  }, [rbacUser]);

  // Fetch RBAC data from the backend whenever we have a token
  const fetchRbac = useCallback(async () => {
    const token = getStoredToken();
    if (!token) {
      setRbacUser(null);
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get('/auth/me');
      setRbacUser(data.user);
    } catch (error) {
      // A temporary outage must not invalidate a valid session.
      if (error.response?.status === 401) setStoredToken(null);
      setRbacUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchRbac();
  }, [fetchRbac]);

  // Live permission sync: when an administrator changes any user or role, every
  // open session re-reads its own /auth/me (the event names no user and carries
  // no data), so menus and actions follow the new permissions without a reload.
  // A revoked / deactivated session answers 401 and is signed out here.
  const recheckRbac = useCallback(async () => {
    if (!getStoredToken()) return;
    try {
      const { data } = await api.get('/auth/me');
      setRbacUser(data.user);
    } catch (error) {
      if (error.response?.status === 401) { setStoredToken(null); setRbacUser(null); }
    }
  }, []);
  useLiveRefresh(['users', 'roles'], recheckRbac, { debounceMs: 400 });
  useEffect(() => {
    const onFocus = () => { if (!document.hidden) recheckRbac(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [recheckRbac]);

  // Login: called from Login.jsx after successful POST /api/auth/login
  function login(token, user) {
    setStoredToken(token);
    setTokenGetter(() => Promise.resolve(getStoredToken()));
    setRbacUser(user);
    fetchedRef.current = true;
    // Refetch RBAC data with the new token to ensure everything is in sync
    fetchRbac();
  }

  function selectSection(sectionId) {
    localStorage.setItem('poms_selected_section', sectionId);
    setSelectedSectionId(sectionId);
  }

  function clearSection() {
    localStorage.removeItem('poms_selected_section');
    setSelectedSectionId(null);
  }

  function selectLocation(loc) {
    try {
      localStorage.setItem('poms_selected_location', loc);
    } catch { /* ignore */ }
    setSelectedLocation(loc);
  }

  function clearLocation() {
    try {
      localStorage.setItem('poms_selected_location', 'All Locations');
    } catch { /* ignore */ }
    setSelectedLocation('All Locations');
  }

  // Sync local RBAC fields back after a profile update
  function updateUser(fields) {
    setRbacUser((prev) => prev ? { ...prev, ...fields } : prev);
  }

  // Sign out: clear token + local state
  async function logout() {
    try { await api.post('/auth/logout').catch(() => {}); } catch { /* ignore */ }
    setStoredToken(null);
    setTokenGetter(null);
    localStorage.removeItem('poms_cart');
    if (rbacUser?.id) localStorage.removeItem(`poms_cart:${rbacUser.id}`);
    clearSection();
    clearLocation();
    setRbacUser(null);
    setLoading(false);
    fetchedRef.current = false;
    window.location.href = '/login';
  }

  // ─── 30-Minute Inactivity Auto-Logout ───────────────────────────────────────
  useEffect(() => {
    if (!isSignedIn) return;

    const INACTIVITY_LIMIT_MS = 30 * 60 * 1000; // 30 minutes
    const CHECK_INTERVAL_MS = 30 * 1000; // poll every 30 seconds
    let lastActivity = Date.now();

    const recordActivity = () => {
      lastActivity = Date.now();
    };

    const events = ['mousedown', 'keydown', 'scroll', 'touchstart', 'click'];
    events.forEach((ev) => window.addEventListener(ev, recordActivity, { passive: true }));

    const timer = setInterval(() => {
      if (Date.now() - lastActivity >= INACTIVITY_LIMIT_MS) {
        clearInterval(timer);
        try {
          sessionStorage.setItem('poms_logout_reason', 'You were automatically signed out after 30 minutes of inactivity.');
        } catch { /* ignore */ }
        logout();
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      events.forEach((ev) => window.removeEventListener(ev, recordActivity));
    };
  }, [isSignedIn]);

  const user = rbacUser || null;

  const hasPermission = useCallback((code) => !!user && (user.isSuperAdmin || user.permissions?.includes(code)), [user]);
  const hasRole = useCallback((code) => !!user && user.roles?.includes(code), [user]);
  const isSectionSelected = useCallback((sectionId) => !selectedSectionId || selectedSectionId === sectionId || user?.isSuperAdmin, [selectedSectionId, user]);
  const canAccessSection = useCallback((sectionId) => {
    if (!user) return false;
    if (user.isSuperAdmin) return true;
    if (!selectedSectionId) return user.sectionIds?.includes(String(sectionId));
    return selectedSectionId === String(sectionId);
  }, [user, selectedSectionId]);

  return (
    <AuthContext.Provider value={{
      user,
      loading,
      isSignedIn,
      hasPermission,
      hasRole,
      selectedSectionId,
      selectSection,
      clearSection,
      selectedLocation,
      selectLocation,
      clearLocation,
      isSectionSelected,
      canAccessSection,
      updateUser,
      login,
      logout,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

// Safe default so useAuth() never returns null (prevents destructuring crashes)
const _noop = () => {};
const _defaultAuth = {
  user: null, loading: true, isSignedIn: false,
  hasPermission: () => false, hasRole: () => false,
  selectedSectionId: null, selectSection: _noop, clearSection: _noop,
  selectedLocation: 'All locations (BGV + DVG + SMG)', selectLocation: _noop, clearLocation: _noop,
  isSectionSelected: () => false, canAccessSection: () => false,
  updateUser: _noop, login: _noop, logout: _noop,
};

export const useAuth = () => useContext(AuthContext) || _defaultAuth;
