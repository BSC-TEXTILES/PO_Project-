// Role-based dashboard catalogue — pure functions, no database access.
//
// * WIDGETS: every dashboard widget and the permission(s) that unlock it. The
//   API never returns data for a widget the caller is not permitted to see, no
//   matter which profile or saved layout asked for it.
// * PROFILES: the default widget set and order for each persona (Super Admin,
//   Admin, Manager, Purchase, Receiving, Product, Operations, Viewer …).
// * resolveProfile(): which persona a user gets — from their roles (or a role's
//   dashboard_profile override for custom roles), falling back to what their
//   permissions allow, so a brand-new custom role still gets a sensible board.
// * buildLayout(): profile defaults + the user's saved order / hidden widgets,
//   always intersected with what the user is allowed to see right now, so a
//   permission change takes effect on the next load without a new account.

export const WIDGETS = {
  company_overview: { title: 'Company Overview', size: 'wide', any: ['users.manage', 'masters.manage'], description: 'Users, locations, products, collections and suppliers' },
  system_health: { title: 'System Health', size: 'half', superAdmin: true, description: 'Database, migrations, sessions and sync errors' },
  po_summary: { title: 'Purchase Order Summary', size: 'wide', any: ['po.view'], description: 'Order counts and value by status' },
  my_orders: { title: 'My Purchase Orders', size: 'half', any: ['po.create'], description: 'Orders you created, by status' },
  pending_approvals: { title: 'Pending Approvals', size: 'half', any: ['approvals.view'], description: 'Orders waiting for a decision' },
  approval_decisions: { title: 'My Approval Decisions', size: 'half', any: ['approvals.act'], description: 'Your approvals and rejections in the last 30 days' },
  delivery_schedule: { title: 'Expected Deliveries', size: 'half', any: ['po.view', 'receipt.view'], description: 'Overdue and upcoming deliveries' },
  lr_overview: { title: 'LR Tracking', size: 'half', any: ['lr.view'], description: 'Shipments in transit, delivered and delayed' },
  receiving_summary: { title: 'Goods Receiving', size: 'half', any: ['receipt.view'], description: 'Receipts, pending, shortage and damaged quantities' },
  monthly_trend: { title: 'Monthly Order Trend', size: 'half', any: ['reports.view'], description: 'Last 12 months with month and year comparisons' },
  brand_performance: { title: 'Top Brands', size: 'half', any: ['reports.view'], description: 'Brands ranked by ordered value' },
  location_breakdown: { title: 'Location-wise Orders', size: 'half', any: ['reports.view'], description: 'Orders and value per store' },
  product_catalogue: { title: 'Product Catalogue', size: 'half', any: ['products.view'], description: 'Catalogue size, status, images and recent changes' },
  pricing_overview: { title: 'Pricing', size: 'half', any: ['pricing.view'], description: 'Priced vs unpriced products and margins' },
  import_history: { title: 'Recent Imports', size: 'half', any: ['import.manage', 'masters.manage'], description: 'Latest bulk imports and their outcome' },
  team_activity: { title: 'Team Activity', size: 'wide', any: ['audit.view'], description: 'Who is online and the latest audited actions' },
  team_chat: { title: 'Team Chat', size: 'half', any: ['chat.view'], description: 'Latest messages from your team' },
  my_activity: { title: 'My Recent Activity', size: 'half', any: [], description: 'Your latest audited actions' },
  notifications: { title: 'Notifications', size: 'half', any: [], description: 'Your unread notifications' },
};

export const PROFILES = {
  super_admin: {
    title: 'Super Admin Dashboard',
    subtitle: 'Company-wide overview across every location',
    widgets: ['company_overview', 'po_summary', 'pending_approvals', 'lr_overview', 'receiving_summary',
      'brand_performance', 'location_breakdown', 'monthly_trend', 'team_activity', 'system_health', 'notifications'],
  },
  admin: {
    title: 'Admin Dashboard',
    subtitle: 'Operations, users and master data for your locations',
    widgets: ['company_overview', 'po_summary', 'pending_approvals', 'receiving_summary', 'lr_overview',
      'location_breakdown', 'product_catalogue', 'import_history', 'team_activity', 'notifications'],
  },
  manager: {
    title: 'Manager Dashboard',
    subtitle: 'Approvals, orders, receiving and team performance',
    widgets: ['pending_approvals', 'approval_decisions', 'po_summary', 'delivery_schedule', 'receiving_summary',
      'lr_overview', 'monthly_trend', 'brand_performance', 'pricing_overview', 'notifications'],
  },
  purchase: {
    title: 'Purchase Team Dashboard',
    subtitle: 'Your orders, approvals status and upcoming deliveries',
    widgets: ['my_orders', 'po_summary', 'delivery_schedule', 'lr_overview', 'monthly_trend', 'brand_performance', 'notifications'],
  },
  approver: {
    title: 'Approver Dashboard',
    subtitle: 'Orders waiting for your decision',
    widgets: ['pending_approvals', 'approval_decisions', 'po_summary', 'monthly_trend', 'notifications'],
  },
  receiving: {
    title: 'Receiving Team Dashboard',
    subtitle: 'Expected deliveries, LR status and goods received',
    widgets: ['delivery_schedule', 'receiving_summary', 'lr_overview', 'my_activity', 'notifications'],
  },
  product: {
    title: 'Product Team Dashboard',
    subtitle: 'Catalogue health, pricing and product imports',
    widgets: ['product_catalogue', 'pricing_overview', 'import_history', 'brand_performance', 'my_activity', 'notifications'],
  },
  operations: {
    title: 'Operations Team Dashboard',
    subtitle: 'Approvals, receiving, LR tracking and pricing operations',
    widgets: ['pending_approvals', 'receiving_summary', 'lr_overview', 'delivery_schedule', 'pricing_overview',
      'team_chat', 'my_activity', 'notifications'],
  },
  auditor: {
    title: 'Audit Dashboard',
    subtitle: 'Read-only activity and order oversight',
    widgets: ['team_activity', 'po_summary', 'location_breakdown', 'monthly_trend', 'notifications'],
  },
  viewer: {
    title: 'Overview Dashboard',
    subtitle: 'Read-only view of the information you are permitted to see',
    widgets: ['po_summary', 'monthly_trend', 'brand_performance', 'location_breakdown', 'lr_overview', 'notifications'],
  },
  // Division Supervisor keeps its dedicated restricted section summary
  // (RB-018); the client renders that view for this profile.
  supervisor: {
    title: 'Section Purchase Summary',
    subtitle: 'Restricted view — only your section\'s purchase details',
    widgets: [],
    restricted: true,
  },
};

export const ROLE_PROFILE = {
  super_admin: 'super_admin',
  domain_admin: 'admin',
  purchase_manager: 'manager',
  operations_team: 'operations',
  approver: 'approver',
  purchase_executive: 'purchase',
  receiving_user: 'receiving',
  product_team: 'product',
  auditor: 'auditor',
  division_supervisor: 'supervisor',
  viewer: 'viewer',
};

// When a user holds several roles, the broadest persona wins.
const PROFILE_RANK = ['super_admin', 'admin', 'manager', 'operations', 'approver', 'purchase',
  'receiving', 'product', 'auditor', 'supervisor', 'viewer'];

export function hasPerm(user, code) {
  return !!user && (user.isSuperAdmin || (user.permissions || []).includes(code));
}

// Persona for a custom role with no explicit dashboard_profile.
export function profileFromPermissions(user) {
  const can = (c) => hasPerm(user, c);
  if (can('users.manage')) return 'admin';
  if (can('approvals.act') && can('po.create')) return 'manager';
  if (can('approvals.act') && can('receipt.create')) return 'operations';
  if (can('approvals.act')) return 'approver';
  if (can('po.create')) return 'purchase';
  if (can('receipt.create')) return 'receiving';
  if (can('products.create') || can('products.edit') || can('masters.manage')) return 'product';
  if (can('audit.view')) return 'auditor';
  return 'viewer';
}

/**
 * @param user            req.user (roles, permissions, isSuperAdmin)
 * @param roleOverrides   { [roleCode]: dashboard_profile } from the roles table
 */
export function resolveProfile(user, roleOverrides = {}) {
  if (!user) return 'viewer';
  if (user.isSuperAdmin) return 'super_admin';
  const candidates = [];
  for (const code of user.roles || []) {
    const override = roleOverrides[code];
    if (override && PROFILES[override]) candidates.push(override);
    else if (ROLE_PROFILE[code]) candidates.push(ROLE_PROFILE[code]);
  }
  if (!candidates.length) return profileFromPermissions(user);
  // A super_admin profile override never elevates a non-super-admin's data
  // access (widgets stay permission-gated), but keep it out of the ranking so
  // a mis-configured override can't make the board claim company-wide scope.
  const ranked = candidates.filter((p) => p !== 'super_admin');
  if (!ranked.length) return 'admin';
  return ranked.sort((a, b) => PROFILE_RANK.indexOf(a) - PROFILE_RANK.indexOf(b))[0];
}

export function canSeeWidget(user, id) {
  const w = WIDGETS[id];
  if (!w || !user) return false;
  if (w.superAdmin) return !!user.isSuperAdmin;
  if (!w.any.length) return true;
  return w.any.some((code) => hasPerm(user, code));
}

export function availableWidgets(user) {
  return Object.keys(WIDGETS).filter((id) => canSeeWidget(user, id));
}

function cleanIds(list, allowed) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const id of list) {
    if (typeof id === 'string' && allowed.has(id) && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

/**
 * Visible widgets in order + the permitted widgets the user has hidden.
 * saved = { order: [...], hidden: [...] } | null
 */
export function buildLayout(profileKey, user, saved = null) {
  const allowed = new Set(availableWidgets(user));
  const defaults = cleanIds(PROFILES[profileKey]?.widgets || [], allowed);
  if (!saved) {
    return { widgets: defaults, hidden: [...allowed].filter((id) => !defaults.includes(id)), customized: false };
  }
  const hidden = new Set(cleanIds(saved.hidden, allowed));
  const order = cleanIds(saved.order, allowed).filter((id) => !hidden.has(id));
  // Widgets added to the profile after the layout was saved still appear,
  // unless the user explicitly hid them.
  for (const id of defaults) if (!order.includes(id) && !hidden.has(id)) order.push(id);
  return { widgets: order, hidden: [...allowed].filter((id) => !order.includes(id)), customized: true };
}

/** Validate a layout body from PUT /api/dashboard/layout. Returns null when invalid. */
export function sanitizeLayoutInput(body, user) {
  if (!body || !Array.isArray(body.order)) return null;
  const allowed = new Set(availableWidgets(user));
  const order = cleanIds(body.order, allowed);
  const hidden = cleanIds(body.hidden || [], allowed).filter((id) => !order.includes(id));
  if (body.order.length > 50 || (body.hidden || []).length > 50) return null;
  return { order, hidden };
}
