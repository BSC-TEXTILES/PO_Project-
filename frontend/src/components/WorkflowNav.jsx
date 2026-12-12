import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink } from 'react-router-dom';
import api from '../api.js';
import Icon from './Icon.jsx';
import { useLiveRefresh } from '../hooks/useLiveRefresh.js';

// Live procurement workflow (purchase request → completed order). Counts come
// from /api/workflow/summary, which applies the user's permissions and
// division scope; each step opens the records waiting at that stage.
const ENTITIES = ['purchase_orders', 'requisitions', 'invoices', 'receipts', 'approvals', 'lr_tracking'];
const WORKFLOW_PERMS = ['requisitions.view', 'po.view', 'invoices.view', 'approvals.view', 'receipt.view'];

export default function WorkflowNav({ user, collapsed, onNavigate }) {
  const allowed = user?.isSuperAdmin || WORKFLOW_PERMS.some((p) => user?.permissions?.includes(p));
  const [stages, setStages] = useState([]);
  const [at, setAt] = useState(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const load = useCallback(() => {
    if (!allowed) return;
    const n = ++seq.current;
    api.get('/workflow/summary')
      .then((r) => {
        if (n !== seq.current) return;
        setStages(Array.isArray(r.data?.data) ? r.data.data : []);
        setAt(r.data?.generatedAt || null);
        setFailed(false);
      })
      .catch(() => { if (n === seq.current) setFailed(true); });
  }, [allowed]);

  useEffect(() => {
    load();
    const t = setInterval(load, 60000); // fallback when the live socket is offline
    return () => clearInterval(t);
  }, [load]);
  useLiveRefresh(ENTITIES, load);

  if (!allowed || (!stages.length && !failed)) return null;
  return (
    <details className="nav-section" open>
      <summary hidden={collapsed} className="nav-section-label">Live Workflow<Icon name="chevronDown" size={14} /></summary>
      <div className="wf-nav" role="group" aria-label="Procurement workflow">
        {failed && !stages.length ? (
          <div className="wf-meta">Workflow counts unavailable</div>
        ) : (
          <ol>
            {stages.map((s) => {
              const cls = `wf-step${s.count ? ' has' : ''}${s.attention ? ' attn' : ''}`;
              const name = `Step ${s.step}: ${s.label}, ${s.count} open${s.attention ? `, ${s.attention} need attention` : ''}`;
              return (
                <li key={s.key}>
                  <NavLink to={`/workflow/${s.key}`} title={name} aria-label={name} onClick={onNavigate}
                    className={({ isActive }) => `${cls}${isActive ? ' active' : ''}`}>
                    <span className="wf-dot" aria-hidden="true">{s.step}</span>
                    {!collapsed && <span className="wf-label" aria-hidden="true">{s.label}</span>}
                    {!collapsed && <span className="wf-count" aria-hidden="true">{s.count}</span>}
                  </NavLink>
                </li>
              );
            })}
          </ol>
        )}
        {!collapsed && at && <div className="wf-meta">Updated {new Date(at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</div>}
      </div>
    </details>
  );
}
