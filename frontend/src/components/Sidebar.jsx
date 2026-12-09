import { useEffect, useState, useRef } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import Icon from './Icon.jsx';
import CollectionIcon from './CollectionIcon.jsx';
import { useAuth } from '../auth.jsx';
import api from '../api.js';

const SECTIONS = [
  {
    label: null,
    items: [
      { to: '/dashboard', label: 'Dashboard', icon: 'dashboard', end: true, permission: 'dashboard.view' },
    ],
  },
  {
    label: 'Collections',
    items: [
      { to: '/catalogue', label: 'Product Catalogue', icon: 'catalogue', permission: 'catalogue.view' },
    ],
  },
  {
    label: 'Master Data',
    items: [
      { to: '/products', label: 'Products', icon: 'catalogue', permission: 'products.view' },
      { to: '/brands', label: 'Brands', icon: 'masters', permission: 'brands.view' },
      { to: '/categories', label: 'Categories', icon: 'masters', permission: 'categories.view' },
      { to: '/product-types', label: 'Product Types', icon: 'masters', permission: 'product_types.view' },
      { to: '/colors', label: 'Colors', icon: 'masters', permission: 'colors.view' },
      { to: '/sizes', label: 'Sizes', icon: 'masters', permission: 'sizes.view' },
      { to: '/manufacturers', label: 'Manufacturers', icon: 'building', permission: 'manufacturers.view' },
      { to: '/locations', label: 'Locations', icon: 'building', permission: 'locations.view' },
    ],
  },
  {
    label: 'Orders',
    items: [
      { to: '/purchase-orders', label: 'Purchase Orders', icon: 'po', permission: 'po.view' },
      { to: '/purchase-orders/new', label: 'Create Purchase Order', icon: 'plus', permission: 'po.create' },
      { to: '/approvals', label: 'Pending Approvals', icon: 'approvals', permission: 'approvals.view' },
      { to: '/receipts', label: 'Goods Receiving', icon: 'receipts', permission: 'receipt.view' },
      { to: '/suppliers', label: 'Suppliers', icon: 'building', permission: 'masters.view' },
      { to: '/calendar', label: 'PO Calendar', icon: 'calendar', permission: 'calendar.view' },
    ],
  },
  {
    label: 'LR Tracking',
    items: [
      { to: '/lr-tracking', label: 'Logistics Dashboard', icon: 'dashboard', permission: 'lr.view', end: true },
      { to: '/lr-tracking/all', label: 'All LR Tracking', icon: 'truck', permission: 'lr.view' },
      { to: '/lr-tracking/new', label: 'Create New Tracking', icon: 'plus', permission: 'lr.manage' },
      { to: '/lr-tracking/locations', label: 'Location-wise Tracking', icon: 'location', permission: 'lr.view' },
      { to: '/lr-tracking/in-transit', label: 'In Transit', icon: 'truck', permission: 'lr.view' },
      { to: '/lr-tracking/pending-dispatch', label: 'Pending Dispatch', icon: 'clock', permission: 'lr.view' },
      { to: '/lr-tracking/out-for-delivery', label: 'Out for Delivery', icon: 'package', permission: 'lr.view' },
      { to: '/lr-tracking/delivered', label: 'Delivered', icon: 'check', permission: 'lr.view' },
      { to: '/lr-tracking/delayed', label: 'Delayed Shipments', icon: 'bell', permission: 'lr.view' },
      { to: '/lr-tracking/goods-received', label: 'Goods Received', icon: 'receipts', permission: 'lr.view' },
      { to: '/lr-tracking/transporters', label: 'Transporters', icon: 'building', permission: 'lr.view' },
      { to: '/lr-tracking/history', label: 'Tracking History', icon: 'audit', permission: 'lr.view' },
      { to: '/lr-tracking/reports', label: 'Logistics Reports', icon: 'reports', permission: 'lr.view' },
      { to: '/lr-tracking/settings', label: 'Logistics Settings', icon: 'settings', permission: 'lr.view' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { to: '/chat', label: 'Team Chat', icon: 'chat', permission: 'chat.view' },
      { to: '/approvals', label: 'Approval Queue', icon: 'approvals', permission: 'approvals.view' },
      { to: '/receipts', label: 'Receiving', icon: 'receipts', permission: 'receipt.view' },
      { to: '/masters', label: 'Masters', icon: 'masters', permission: 'masters.view', hiddenRoles: ['purchase_executive'] },
      { to: '/pricing', label: 'Pricing', icon: 'reports', permission: 'pricing.view', hiddenRoles: ['purchase_executive'] },
      { to: '/export-data', label: 'Export Data', icon: 'reports', permission: 'reports.export', hiddenRoles: ['purchase_executive'] },
    ],
  },
  {
    label: 'Media',
    items: [
      { to: '/videos', label: 'Videos', icon: 'video', permission: 'videos.view' },
    ],
  },
  {
    label: 'Analytics',
    items: [
      { to: '/reports', label: 'Reports', icon: 'reports', permission: 'reports.view', hiddenRoles: ['purchase_executive'] },
      { to: '/brand-wise', label: 'Brand-wise Dashboard', icon: 'reports', permission: 'reports.view', hiddenRoles: ['purchase_executive'] },
    ],
  },
  {
    label: 'Administration',
    items: [
      { to: '/users', label: 'Users & Roles', icon: 'users', permission: 'users.manage' },
      { to: '/roles', label: 'Roles', icon: 'shield', permission: 'users.manage', superAdminOnly: true },
      { to: '/settings', label: 'Settings', icon: 'settings', permission: 'settings.manage' },
      { to: '/audit-logs', label: 'Audit Trail', icon: 'audit', permission: 'audit.view' },
      { to: '/import-data', label: 'Import Data', icon: 'reports', permission: 'import.manage' },
      { to: '/collections', label: 'Collections', icon: 'masters', permission: 'collections.view' },
      { to: '/dealers', label: 'Dealers', icon: 'building', permission: 'dealers.view' },
      { to: '/company', label: 'Company Settings', icon: 'settings', permission: 'company.view' },
      { to: '/attachments', label: 'Attachments', icon: 'catalogue', permission: 'attachments.view', hiddenRoles: ['purchase_executive'] },
    ],
  },
];

const DEPARTMENT_GROUPS = [
  { key: 'men', title: "Men's Collection", icon: 'men' },
  { key: 'women', title: "Women's Collection", icon: 'women' },
  { key: 'kids', title: "Kids Collection", icon: 'kids' },
  { key: 'home', title: "Home & Furnishing", icon: 'home' },
];

function canSee(item, user) {
  if (item.alwaysVisible) return true;
  if (item.permission && !user.isSuperAdmin && !user.permissions?.includes(item.permission)) return false;
  if (item.superAdminOnly && !user.isSuperAdmin) return false;
  // Role-level trimming: Purchase Executives (e.g. Sachin — DVG) get a focused
  // workspace — catalogue + orders + chat. Back-office/admin areas are hidden.
  if (item.hiddenRoles && !user.isSuperAdmin && user.roles?.some((r) => item.hiddenRoles.includes(r))) return false;
  return true;
}

export default function Sidebar({ collapsed, onToggle, mobileOpen, onCloseMobile }) {
  const { user } = useAuth();
  const location = useLocation();
  const [navQuery, setNavQuery] = useState('');
  const asideRef = useRef(null);
  const [smallScreen, setSmallScreen] = useState(() => window.matchMedia?.('(max-width: 900px)').matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 900px)');
    if (!media) return;
    const update = () => setSmallScreen(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!mobileOpen) return;
    const previous = document.activeElement;
    asideRef.current?.querySelector('button')?.focus();
    const close = e => {
      if (e.key === 'Escape') onCloseMobile();
      if (e.key === 'Tab') {
        const elements = [...asideRef.current.querySelectorAll('a, button, input, summary')].filter(el => el.getClientRects().length && !el.hidden);
        const first = elements[0], last = elements.at(-1);
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('keydown', close); previous?.focus(); };
  }, [mobileOpen, onCloseMobile]);
  const canBrowse = user.isSuperAdmin || user.permissions?.includes('masters.view') || user.permissions?.includes('catalogue.view');
  // Division Supervisor: strictly restricted — Men's collection and PO viewing
  // only. All other collections, masters and admin areas stay hidden.
  const isSupervisor = user.roles?.includes('division_supervisor') && !user.isSuperAdmin;

  // Dynamic collection navigation: known groups come from the hardcoded
  // DEPARTMENT_GROUPS; any NEW department created by the Admin in
  // Master Data (e.g. Lycra Men's, Women's Ethnic, Cricket) is
  // fetched from the API and merged in — the nav grows automatically.
  const [dynamicGroups, setDynamicGroups] = useState([]);
  useEffect(() => {
    if (!canBrowse) return;
    api.get('/departments')
      .then((depRes) => {
        const deps = depRes.data?.data || [];
        const defaultsByKey = new Map(DEPARTMENT_GROUPS.map((g) => [g.key, g]));
        const groups = new Map();

        deps.forEach((dept) => {
          const key = (dept.code || dept.name || '').toLowerCase();
          if (!groups.has(key)) {
            const base = defaultsByKey.get(key);
            groups.set(key, {
              key,
              title: base ? base.title : dept.name,
              icon: base ? base.icon : 'masters',
            });
          }
        });
        setDynamicGroups([...groups.values()]);
      })
      .catch(() => {});
  }, [canBrowse]);

  const departmentGroups = isSupervisor
    ? dynamicGroups.filter((g) => g.key === 'men')
    : dynamicGroups;
  const sectionOrder = [null, 'Orders', 'Operations', 'LR Tracking', 'Collections', 'Master Data', 'Analytics', 'Media', 'Administration'];
  const orderedSections = [...SECTIONS].sort((a, b) => sectionOrder.indexOf(a.label) - sectionOrder.indexOf(b.label));
  const navSections = isSupervisor
    ? orderedSections.filter((s) => !s.label || ['Collections', 'Orders'].includes(s.label))
    : orderedSections;
  return (
    <>
      {mobileOpen && <div className="sidebar-mobile-backdrop" onClick={onCloseMobile} />}
      <aside ref={asideRef} inert={smallScreen && !mobileOpen ? '' : undefined} role={mobileOpen ? 'dialog' : undefined} aria-modal={mobileOpen ? true : undefined} aria-label="Primary navigation" className={`sidebar ${collapsed ? 'collapsed' : ''} ${mobileOpen ? 'mobile-open' : ''}`}>
        <div className="sidebar-brand-wrapper">
          <div className="brand donezo-brand">
            <img src="/bsc-logo.png" alt="BSC Exclusive" className="brand-mark-img" style={{ width: 34, height: 34, borderRadius: 8 }} />
            {(!collapsed || mobileOpen) && (
              <div style={{ minWidth: 0 }}>
                <div className="brand-name">BSC Textiles</div>
                <div className="brand-sub">Enterprise POMS</div>
              </div>
            )}
          </div>
          <button
            type="button"
            className="sidebar-hamburger-btn"
            title={mobileOpen ? 'Close navigation' : collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={mobileOpen ? onCloseMobile : onToggle}
            aria-label={mobileOpen ? 'Close navigation' : collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <Icon name={mobileOpen ? 'x' : 'menu'} size={18} />
          </button>
        </div>
        <div className="sidebar-scroll">
          {(!collapsed || mobileOpen) && <label className="nav-filter"><Icon name="search" size={16} /><input aria-label="Find a module" placeholder="Find a module…" value={navQuery} onChange={e => setNavQuery(e.target.value)} /></label>}
          <nav>
            {navSections.map((section, si) => {
              const visible = section.items.filter((n) => canSee(n, user) && (!navQuery || collapsed || n.label.toLowerCase().includes(navQuery.toLowerCase()) || section.label?.toLowerCase().includes(navQuery.toLowerCase())));
              if (!visible.length) return null;
              return (
                <details key={`${si}-${navQuery}-${collapsed}-${location.pathname.split('/')[1]}`} className="nav-section" open={!!navQuery || collapsed || !section.label || ['Orders', 'Operations', 'Collections'].includes(section.label) || visible.some(n => location.pathname.startsWith(n.to))}>
                  <summary hidden={!section.label || (collapsed && !mobileOpen)} className="nav-section-label">{section.label}<Icon name="chevronDown" size={14} /></summary>
                  {visible.map((n) => (
                    <NavLink key={n.to} to={n.to} end={n.end} title={n.label} onClick={onCloseMobile}
                      className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
                      <Icon name={n.icon} size={18} />
                      {(!collapsed || mobileOpen) && <span>{n.label}</span>}
                    </NavLink>
                  ))}

                  {/* Flat Collection Links */}
                  {section.label === 'Collections' && canBrowse && (
                    departmentGroups.map((g) => (
                      <NavLink
                        key={g.key}
                        to={`/collection/${g.key}`}
                        title={g.title}
                        onClick={onCloseMobile}
                        className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
                      >
                        <CollectionIcon name={g.icon} size={18} className="icon" />
                        {(!collapsed || mobileOpen) && <span>{g.title}</span>}
                      </NavLink>
                    ))
                  )}
                </details>
              );
            })}
          </nav>
          {(!collapsed || mobileOpen) && (
            <div className="sidebar-foot" style={{ paddingTop: 14, borderTop: '1px solid var(--line)', marginTop: 14 }}>
              BSC Exclusive · POMS v2.0
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
