import { useEffect, useRef, useState } from 'react';

// Live data updates.
//
// The Topbar keeps the single authenticated /ws/notify socket open. When the
// server reports that some entity changed (another user created, approved,
// received … something) it re-broadcasts the frame as a window event:
//   window.dispatchEvent(new CustomEvent('poms:change', { detail: { entity, action, at } }))
// Pages subscribe with useLiveRefresh() and simply refetch through the normal,
// permission-checked API — the event itself never carries record data.

export const LIVE_CHANGE_EVENT = 'poms:change';
export const LIVE_STATUS_EVENT = 'poms:live-status';

let currentStatus = 'connecting'; // 'connecting' | 'live' | 'offline'

export function publishLiveStatus(status) {
  currentStatus = status;
  window.dispatchEvent(new CustomEvent(LIVE_STATUS_EVENT, { detail: status }));
}

export function publishLiveChange(change) {
  window.dispatchEvent(new CustomEvent(LIVE_CHANGE_EVENT, { detail: change }));
}

/**
 * Call onChange (debounced) whenever one of `entities` changes on the server.
 * entities: array of entity names (e.g. ['purchase_orders']) or '*' for any.
 * While the tab is hidden, changes are remembered and applied when it becomes visible.
 */
export function useLiveRefresh(entities, onChange, { debounceMs = 700 } = {}) {
  const cbRef = useRef(onChange);
  cbRef.current = onChange;
  const key = Array.isArray(entities) ? [...entities].sort().join(',') : (entities || '*');

  useEffect(() => {
    const wanted = key === '*' ? null : new Set(key.split(','));
    let timer;
    let pending = null;
    const fire = () => {
      const change = pending;
      pending = null;
      cbRef.current?.(change);
    };
    const onEvent = (e) => {
      if (wanted && !wanted.has(e.detail?.entity)) return;
      pending = e.detail;
      if (document.hidden) return; // applied on visibilitychange
      clearTimeout(timer);
      timer = setTimeout(fire, debounceMs);
    };
    const onVisible = () => { if (!document.hidden && pending) fire(); };
    window.addEventListener(LIVE_CHANGE_EVENT, onEvent);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(LIVE_CHANGE_EVENT, onEvent);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, debounceMs]);
}

/** 'connecting' | 'live' | 'offline' — state of the live-update socket. */
export function useLiveStatus() {
  const [status, setStatus] = useState(currentStatus);
  useEffect(() => {
    const on = (e) => setStatus(e.detail);
    window.addEventListener(LIVE_STATUS_EVENT, on);
    setStatus(currentStatus);
    return () => window.removeEventListener(LIVE_STATUS_EVENT, on);
  }, []);
  return status;
}
