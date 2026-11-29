// Role-based dashboard catalogue + live-change mapping (pure, no database).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WIDGETS, PROFILES, resolveProfile, availableWidgets, canSeeWidget, buildLayout, sanitizeLayoutInput,
} from '../src/utils/dashboardCatalog.js';
import { changeEntity } from '../src/utils/liveChanges.js';

const VIEW = ['dashboard.view', 'po.view', 'reports.view', 'lr.view', 'products.view', 'pricing.view', 'chat.view'];
const user = (roles, extra = [], isSuperAdmin = false) => ({ roles, permissions: [...VIEW, ...extra], isSuperAdmin });

test('every profile only references widgets that exist', () => {
  for (const [key, p] of Object.entries(PROFILES)) {
    for (const id of p.widgets) assert.ok(WIDGETS[id], `${key} references unknown widget ${id}`);
  }
});

test('each built-in role gets its own dashboard profile', () => {
  assert.equal(resolveProfile(user(['super_admin'], [], true)), 'super_admin');
  assert.equal(resolveProfile(user(['domain_admin'], ['users.manage'])), 'admin');
  assert.equal(resolveProfile(user(['purchase_manager'])), 'manager');
  assert.equal(resolveProfile(user(['purchase_executive'])), 'purchase');
  assert.equal(resolveProfile(user(['approver'])), 'approver');
  assert.equal(resolveProfile(user(['receiving_user'])), 'receiving');
  assert.equal(resolveProfile(user(['product_team'])), 'product');
  assert.equal(resolveProfile(user(['operations_team'])), 'operations');
  assert.equal(resolveProfile(user(['auditor'])), 'auditor');
  assert.equal(resolveProfile(user(['viewer'])), 'viewer');
  assert.equal(resolveProfile(user(['division_supervisor'])), 'supervisor');
});

test('multiple roles: the broadest persona wins', () => {
  assert.equal(resolveProfile(user(['viewer', 'purchase_manager'])), 'manager');
  assert.equal(resolveProfile(user(['receiving_user', 'approver'])), 'approver');
});

test('custom roles: dashboard_profile override, else derived from permissions', () => {
  assert.equal(resolveProfile(user(['store_lead']), { store_lead: 'receiving' }), 'receiving');
  assert.equal(resolveProfile(user(['buyer_x'], ['po.create'])), 'purchase');
  assert.equal(resolveProfile(user(['dock_x'], ['receipt.create'])), 'receiving');
  assert.equal(resolveProfile(user(['ops_x'], ['approvals.act', 'receipt.create'])), 'operations');
  assert.equal(resolveProfile(user(['readonly_x'])), 'viewer');
  // An override can never hand a non-super-admin the super admin board.
  assert.notEqual(resolveProfile(user(['sneaky']), { sneaky: 'super_admin' }), 'super_admin');
});

test('widgets are permission-gated, independent of profile', () => {
  const viewer = user(['viewer']);
  assert.equal(canSeeWidget(viewer, 'po_summary'), true);
  assert.equal(canSeeWidget(viewer, 'pending_approvals'), false);
  assert.equal(canSeeWidget(viewer, 'company_overview'), false);
  assert.equal(canSeeWidget(viewer, 'system_health'), false);
  assert.equal(canSeeWidget(viewer, 'notifications'), true);
  assert.equal(canSeeWidget(user(['domain_admin'], ['users.manage']), 'system_health'), false, 'system health is super-admin only');
  assert.equal(canSeeWidget(user(['super_admin'], [], true), 'system_health'), true);
  assert.equal(availableWidgets(user(['super_admin'], [], true)).length, Object.keys(WIDGETS).length);
});

test('a profile default the user lacks permission for is dropped', () => {
  // Manager profile includes pending_approvals; without approvals.view it must not render.
  const pmWithoutApprovals = user(['purchase_manager']);
  const { widgets } = buildLayout('manager', pmWithoutApprovals);
  assert.ok(!widgets.includes('pending_approvals'));
  assert.ok(widgets.includes('po_summary'));
});

test('saved layout: order kept, hidden removed, new defaults appended, forbidden ids ignored', () => {
  const pe = user(['purchase_executive'], ['po.create']);
  const saved = { order: ['monthly_trend', 'my_orders', 'system_health', 'bogus'], hidden: ['notifications'] };
  const { widgets, hidden, customized } = buildLayout('purchase', pe, saved);
  assert.equal(customized, true);
  assert.deepEqual(widgets.slice(0, 2), ['monthly_trend', 'my_orders']);
  assert.ok(!widgets.includes('system_health'));
  assert.ok(!widgets.includes('bogus'));
  assert.ok(!widgets.includes('notifications'));
  assert.ok(hidden.includes('notifications'));
  assert.ok(widgets.includes('delivery_schedule'), 'profile default not in saved order is appended');
});

test('layout input validation', () => {
  const pe = user(['purchase_executive'], ['po.create']);
  assert.equal(sanitizeLayoutInput(null, pe), null);
  assert.equal(sanitizeLayoutInput({ order: 'x' }, pe), null);
  const clean = sanitizeLayoutInput({ order: ['my_orders', 'my_orders', 'system_health'], hidden: ['my_orders', 'po_summary'] }, pe);
  assert.deepEqual(clean.order, ['my_orders']);
  assert.deepEqual(clean.hidden, ['po_summary']);
  assert.equal(sanitizeLayoutInput({ order: new Array(60).fill('po_summary') }, pe), null);
});

test('live changes: mutating API paths map to entity names', () => {
  assert.equal(changeEntity('/api/purchase-orders/abc/submit'), 'purchase_orders');
  assert.equal(changeEntity('/api/products/123/images'), 'products');
  assert.equal(changeEntity('/api/lr/shipments/1/receive'), 'lr_tracking');
  assert.equal(changeEntity('/api/receipts'), 'receipts');
  assert.equal(changeEntity('/api/product-types/9'), 'product_types');
  assert.equal(changeEntity('/api/brands?x=1'), 'brands');
  assert.equal(changeEntity('/api/auth/login'), null);
  assert.equal(changeEntity('/api/tracking/heartbeat'), null);
  assert.equal(changeEntity('/api/dashboard/layout'), null);
  assert.equal(changeEntity('/uploads/x.png'), null);
});
