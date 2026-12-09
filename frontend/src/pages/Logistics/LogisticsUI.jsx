// Small presentational pieces shared by the logistics pages.
import { STATUS, statusLabel, LOCATION_META } from './logistics.js';

export function StatusBadge({ status, overdue }) {
  const tone = STATUS[status]?.tone || 'slate';
  return (
    <span className="lg-status-wrap">
      <span className={`lg-badge tone-${tone}`}>{statusLabel(status)}</span>
      {overdue && <span className="lg-badge tone-red" title="Past the expected delivery date">Overdue</span>}
    </span>
  );
}

export function LocationPill({ code }) {
  const m = LOCATION_META[code];
  return <span className="lg-loc-pill" style={{ '--tone': m?.tone || '#334155' }}>{code}{m ? ` · ${m.name}` : ''}</span>;
}

export function SaveIndicator({ state, error, onRetry, savedAt }) {
  if (state === 'saving') return <span className="lg-save saving" role="status"><span className="lg-dot" /> Saving…</span>;
  if (state === 'error') {
    return (
      <span className="lg-save error" role="alert">
        Save failed{error ? `: ${error}` : ''}
        {onRetry && <button type="button" className="btn sm" onClick={onRetry}>Retry</button>}
      </span>
    );
  }
  if (state === 'offline') return <span className="lg-save error" role="alert">Offline — changes will be saved when the connection returns</span>;
  if (state === 'saved') return <span className="lg-save saved" role="status">✓ Saved{savedAt ? ` ${new Date(savedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : ''}</span>;
  return <span className="lg-save idle">Changes save automatically</span>;
}

export function EmptyState({ title, children }) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      {children && <div>{children}</div>}
    </div>
  );
}

export function Pager({ page, totalPages, total, onPage }) {
  if (!total) return null;
  return (
    <div className="lg-pager">
      <span className="muted">{total.toLocaleString('en-IN')} record{total === 1 ? '' : 's'}</span>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>‹ Prev</button>
        <span className="muted">Page {page} of {totalPages}</span>
        <button className="btn sm" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>Next ›</button>
      </div>
    </div>
  );
}
