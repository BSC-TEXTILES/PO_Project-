// Auto-save engine for the tracking form.
//
// * The MySQL record is the source of truth. The record is created on the first
//   real input (POST with a clientKey, so a double submit returns the same row),
//   then every change is PATCHed with the row version (no lost updates).
// * Text fields are debounced; selections/dates/PO/transporter save immediately.
// * Exactly one request is in flight; edits made meanwhile are queued.
// * Unsent edits are mirrored in sessionStorage only as a short-lived buffer so
//   a refresh in the debounce window loses nothing; they are re-sent on load.
// * Network failures retry automatically with back-off and when the browser
//   comes back online; validation errors wait for the user to fix the field.
import { useCallback, useEffect, useRef, useState } from 'react';
import api from '../../api.js';
import { errMsg } from './logistics.js';

const BUFFER_PREFIX = 'poms_lr_unsaved:';

export function useAutoSave({ record, setRecord, location, clientKey, onCreated }) {
  const [state, setState] = useState('idle'); // idle | saving | saved | error | offline
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [savedAt, setSavedAt] = useState(null);
  const pending = useRef({ fields: {}, poId: undefined, transporterCode: undefined });
  const inFlight = useRef(false);
  const timer = useRef(null);
  const retryTimer = useRef(null);
  const attempts = useRef(0);
  const recordRef = useRef(record);
  recordRef.current = record;

  const bufferKey = () => `${BUFFER_PREFIX}${recordRef.current?.id || clientKey}`;
  const hasPending = () => Object.keys(pending.current.fields).length > 0
    || pending.current.poId !== undefined || pending.current.transporterCode !== undefined;
  const writeBuffer = () => {
    try {
      if (hasPending()) sessionStorage.setItem(bufferKey(), JSON.stringify({ ...pending.current, at: Date.now() }));
      else sessionStorage.removeItem(bufferKey());
    } catch { /* storage full / private mode: the server save still happens */ }
  };

  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (inFlight.current || !hasPending()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { setState('offline'); return; }
    inFlight.current = true;
    const batch = pending.current;
    pending.current = { fields: {}, poId: undefined, transporterCode: undefined };
    setState('saving');
    try {
      let res;
      const cur = recordRef.current;
      if (!cur?.id) {
        res = await api.post('/logistics/tracking', {
          clientKey, location, fields: batch.fields,
          ...(batch.poId !== undefined ? { poId: batch.poId } : {}),
          ...(batch.transporterCode !== undefined ? { transporterCode: batch.transporterCode } : {}),
        });
        try { sessionStorage.removeItem(`${BUFFER_PREFIX}${clientKey}`); } catch { /* ignore */ }
        onCreated?.(res.data.data);
      } else {
        res = await api.patch(`/logistics/tracking/${cur.id}`, {
          version: cur.row_version, fields: batch.fields,
          ...(batch.poId !== undefined ? { poId: batch.poId } : {}),
          ...(batch.transporterCode !== undefined ? { transporterCode: batch.transporterCode } : {}),
        });
      }
      recordRef.current = res.data.data;
      setRecord(res.data.data);
      setFieldErrors((fe) => {
        const next = { ...fe };
        for (const k of Object.keys(batch.fields)) delete next[k];
        if (batch.poId !== undefined) delete next.poId;
        if (batch.transporterCode !== undefined) delete next.transporterCode;
        return next;
      });
      attempts.current = 0;
      setError('');
      setSavedAt(Date.now());
      setState(hasPending() ? 'saving' : 'saved');
    } catch (e) {
      // Put the batch back underneath anything typed since (newer wins).
      pending.current = {
        fields: { ...batch.fields, ...pending.current.fields },
        poId: pending.current.poId !== undefined ? pending.current.poId : batch.poId,
        transporterCode: pending.current.transporterCode !== undefined ? pending.current.transporterCode : batch.transporterCode,
      };
      const status = e?.response?.status;
      const details = e?.response?.data?.error?.details || {};
      if (status === 409 && details.code === 'VERSION_CONFLICT' && recordRef.current?.id) {
        // Someone else saved: take the latest row, then re-apply our edits.
        const fresh = await api.get(`/logistics/tracking/${recordRef.current.id}`).catch(() => null);
        if (fresh) { recordRef.current = fresh.data.data; setRecord(fresh.data.data); }
        inFlight.current = false;
        return flush();
      }
      const msg = errMsg(e, 'Could not save');
      setError(msg);
      setState('error');
      if (details.field) {
        setFieldErrors((fe) => ({ ...fe, [details.field]: msg }));
        // Validation errors: drop the bad value from the retry queue; the field shows the error.
        delete pending.current.fields[details.field];
        if (details.field === 'transporterCode') pending.current.transporterCode = undefined;
      } else if (!status || status >= 500 || status === 429) {
        attempts.current += 1;
        clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => flush(), Math.min(30_000, 1500 * 2 ** (attempts.current - 1)));
      }
    } finally {
      inFlight.current = false;
      writeBuffer();
    }
    if (hasPending() && !retryTimer.current) timer.current = setTimeout(() => flush(), 300);
  }, [clientKey, location, onCreated, setRecord]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Queue a change. immediate=true for selects, dates, PO, transporter. */
  const queue = useCallback((key, value, { immediate = false } = {}) => {
    if (key === 'poId') pending.current.poId = value;
    else if (key === 'transporterCode') pending.current.transporterCode = value;
    else pending.current.fields[key] = value;
    setFieldErrors((fe) => { if (!fe[key]) return fe; const n = { ...fe }; delete n[key]; return n; });
    writeBuffer();
    clearTimeout(timer.current);
    clearTimeout(retryTimer.current); retryTimer.current = null;
    setState((s) => (s === 'error' ? 'error' : 'saving'));
    timer.current = setTimeout(() => flush(), immediate ? 0 : 800);
  }, [flush]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Load unsent edits left by a refresh; returns them so the form can show them. */
  const restoreBuffer = useCallback((id) => {
    try {
      const raw = sessionStorage.getItem(`${BUFFER_PREFIX}${id}`);
      if (!raw) return null;
      const buf = JSON.parse(raw);
      if (Date.now() - (buf.at || 0) > 24 * 3600 * 1000) { sessionStorage.removeItem(`${BUFFER_PREFIX}${id}`); return null; }
      pending.current = { fields: buf.fields || {}, poId: buf.poId, transporterCode: buf.transporterCode };
      setTimeout(() => flush(), 50);
      return buf;
    } catch { return null; }
  }, [flush]);

  // Retry when the connection returns; save before leaving; warn on close.
  useEffect(() => {
    const online = () => { attempts.current = 0; flush(); };
    const beforeUnload = (e) => { if (hasPending() || inFlight.current) { writeBuffer(); e.preventDefault(); e.returnValue = ''; } };
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('online', online);
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('visibilitychange', hidden);
      clearTimeout(timer.current);
      clearTimeout(retryTimer.current);
      if (hasPending()) flush(); // navigating away inside the app
    };
  }, [flush]); // eslint-disable-line react-hooks/exhaustive-deps

  return { state, error, fieldErrors, savedAt, queue, flush, restoreBuffer, retry: () => { attempts.current = 0; flush(); } };
}
