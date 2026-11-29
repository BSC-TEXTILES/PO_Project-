// Role dashboards + RBAC enforcement end-to-end test.
// Boots the API on MySQL, then for EVERY seeded role:
//   * GET /api/dashboard/me returns that role's own profile
//   * every widget in the layout loads real data with no error
//   * a widget outside the role's permissions is refused
//   * layout customisation is allowed only with dashboard.customize
// plus LR / PO / chat permission and scope checks, live WebSocket change events,
// a permission change taking effect on the same session, and the 30-minute
// server-side idle timeout.
//
// Requires: npm run db:migrate + npm run seed (demo accounts) on the target DB.
//   DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME    ROLE_E2E_PORT (default 4062)
// Run: node tests/role-dashboards.e2e.mjs
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import WebSocket from 'ws';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.ROLE_E2E_PORT || '4062';
const BASE = `http://localhost:${PORT}/api`;
const { query, pool } = await import('../src/config/db.js');
const { hashToken } = await import('../src/middleware/auth.js');

let passed = 0; const failures = [];
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✔ ${name}`); } else { failures.push(name); console.log(`  ✘ ${name} ${extra}`); }
}

async function api(method, p, { token, body } = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}

async function login(email, password) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await api('POST', '/auth/login', { body: { email, password } });
    if (r.status === 200) return r.json;
    if (r.status === 429) { console.log('    (login rate limit — waiting 61s)'); await sleep(61_000); continue; }
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.json)}`);
  }
  throw new Error(`login ${email} rate-limited`);
}

const ACCOUNTS = [
  ['admin@bsc.local', 'Admin@123', 'super_admin'],
  ['dvg.admin@bsc.local', 'Admin@123', 'admin'],
  ['pm.dvg@bsc.local', 'PM@12345', 'manager'],
  ['buyer.dvg@bsc.local', 'PE@12345', 'purchase'],
  ['approver.dvg@bsc.local', 'AP@12345', 'approver'],
  ['receiver.dvg@bsc.local', 'RC@12345', 'receiving'],
  ['product.team@bsc.local', 'PT@12345', 'product'],
  ['ops.dvg@bsc.local', 'OP@12345', 'operations'],
  ['auditor@bsc.local', 'AU@12345', 'auditor'],
  ['viewer@bsc.local', 'VW@12345', 'viewer'],
  ['men.supervisor@bsc.local', 'DS@12345', 'supervisor'],
];

async function main() {
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: BACKEND_DIR, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${BASE}/health`)).ok; } catch { /* booting */ } if (!up) await sleep(500); }
    check('server boots', up, log.slice(-600));
    if (!up) throw new Error('server did not boot');

    const sessions = {};
    for (const [email, pw, expected] of ACCOUNTS) sessions[expected] = { ...(await login(email, pw)), email };

    // ── Per-role dashboards ────────────────────────────────────────────────
    console.log('\nPer-role dashboards');
    const profilesSeen = new Set();
    for (const [, , expected] of ACCOUNTS) {
      const { token } = sessions[expected];
      const me = await api('GET', '/dashboard/me', { token });
      check(`${expected}: /dashboard/me → own profile`, me.status === 200 && me.json?.profile?.key === expected, JSON.stringify(me.json?.profile || me.json));
      profilesSeen.add(me.json?.profile?.key);
      const widgets = me.json?.widgets || [];
      if (expected === 'supervisor') {
        check('supervisor: restricted profile with no general widgets', me.json.profile.restricted === true && widgets.length === 0);
        continue;
      }
      check(`${expected}: has a non-empty widget layout`, widgets.length > 0);
      const data = await api('GET', `/dashboard/data?widgets=${widgets.join(',')}`, { token });
      const errs = data.json?.errors || {};
      check(`${expected}: all ${widgets.length} widgets load real data`, data.status === 200 && Object.keys(errs).length === 0
        && widgets.every((w) => data.json.data[w] !== undefined), JSON.stringify(errs));
      // Must never receive something outside the catalogue it was given.
      const notMine = ['system_health', 'company_overview', 'pending_approvals', 'my_orders'].filter((w) => !me.json.catalog[w]);
      if (notMine.length) {
        const forb = await api('GET', `/dashboard/data?widgets=${notMine.join(',')}`, { token });
        check(`${expected}: forbidden widgets refused (${notMine.join(', ')})`,
          notMine.every((w) => forb.json.errors[w] && forb.json.data[w] === undefined));
      }
    }
    check('11 roles → 11 distinct dashboards', profilesSeen.size === ACCOUNTS.length, [...profilesSeen].join(','));

    // Location scoping: Davanagere admin sees only their division in location breakdown.
    const adminLoc = await api('GET', '/dashboard/data?widgets=location_breakdown,company_overview', { token: sessions.admin.token });
    const locCodes = (adminLoc.json.data.location_breakdown?.locations || []).map((l) => l.code);
    check('admin (DVG): location widget never shows other divisions', locCodes.every((c) => c === 'DVG'), locCodes.join(','));
    check('admin (DVG): company overview scoped to 1 location', adminLoc.json.data.company_overview?.locations === 1);
    const superLoc = await api('GET', '/dashboard/data?widgets=company_overview', { token: sessions.super_admin.token });
    check('super admin: company overview covers every location', superLoc.json.data.company_overview?.locations >= 3);

    // Date-range filter changes the numbers (future range → zero orders).
    const future = await api('GET', '/dashboard/data?widgets=po_summary&from=2099-01-01&to=2099-01-31', { token: sessions.super_admin.token });
    const all = await api('GET', '/dashboard/data?widgets=po_summary', { token: sessions.super_admin.token });
    check('date filter applied: future range has 0 orders, all-time has > 0',
      future.json.data.po_summary.total === 0 && all.json.data.po_summary.total > 0);

    // ── Layout customisation ──────────────────────────────────────────────
    console.log('\nDashboard customisation');
    const buyerTok = sessions.purchase.token;
    const before = (await api('GET', '/dashboard/me', { token: buyerTok })).json;
    const newOrder = [...before.widgets].reverse();
    const hideOne = newOrder.pop();
    const put = await api('PUT', '/dashboard/layout', { token: buyerTok, body: { order: newOrder, hidden: [hideOne] } });
    check('buyer: can save a custom layout', put.status === 200);
    const after = (await api('GET', '/dashboard/me', { token: buyerTok })).json;
    check('buyer: saved order persists and hidden widget is gone',
      after.customized && after.widgets[0] === newOrder[0] && !after.widgets.includes(hideOne) && after.hidden.includes(hideOne));
    const sneaky = await api('PUT', '/dashboard/layout', { token: buyerTok, body: { order: ['system_health', ...newOrder] } });
    check('buyer: cannot smuggle a forbidden widget into the layout', sneaky.status === 200 && !sneaky.json.widgets.includes('system_health'));
    const reset = await api('DELETE', '/dashboard/layout', { token: buyerTok });
    check('buyer: reset restores the profile default', reset.status === 200 && reset.json.customized === false
      && JSON.stringify(reset.json.widgets) === JSON.stringify(before.widgets));
    const viewerPut = await api('PUT', '/dashboard/layout', { token: sessions.viewer.token, body: { order: ['po_summary'] } });
    check('viewer (read-only): layout customisation refused (403)', viewerPut.status === 403);

    // ── LR Tracking permissions ───────────────────────────────────────────
    console.log('\nLR Tracking permissions');
    const lrRow = { id: (await query('SELECT UUID() AS id')).rows[0].id };
    await query(`INSERT INTO lr_tracking (id, lr_number, transporter_code, transporter_name, destination_store, current_status, store_received_status, created_by)
                 VALUES ($1, $2, 'vrl', 'VRL Logistics', 'SHI', 'in_transit', 'pending', $3)`, [lrRow.id, `TEST${Date.now()}`.slice(0, 14), sessions.super_admin.user.id]);
    try {
      check('viewer: can view LR dashboard', (await api('GET', '/lr/dashboard', { token: sessions.viewer.token })).status === 200);
      check('viewer: cannot add shipment events (403)', (await api('POST', `/lr/shipments/${lrRow.id}/events`, { token: sessions.viewer.token, body: { status: 'delivered' } })).status === 403);
      check('viewer: cannot sync tracking (403)', (await api('POST', `/lr/shipments/${lrRow.id}/track`, { token: sessions.viewer.token })).status === 403);
      check('viewer: cannot confirm goods received (403)', (await api('POST', `/lr/shipments/${lrRow.id}/receive`, { token: sessions.viewer.token, body: {} })).status === 403);
      check('buyer: cannot confirm goods received (no receipt.create) (403)', (await api('POST', `/lr/shipments/${lrRow.id}/receive`, { token: buyerTok, body: {} })).status === 403);
      const dvgList = await api('GET', '/lr/shipments?pageSize=100', { token: sessions.receiving.token });
      const ids = (dvgList.json?.data || dvgList.json?.shipments || []).map((s) => s.id);
      check('receiver (DVG): Shivamogga shipment not in their list', dvgList.status === 200 && !ids.includes(lrRow.id));
      check('receiver (DVG): Shivamogga shipment detail refused (403)', (await api('GET', `/lr/shipments/${lrRow.id}`, { token: sessions.receiving.token })).status === 403);
      check('super admin: Shivamogga shipment detail visible', (await api('GET', `/lr/shipments/${lrRow.id}`, { token: sessions.super_admin.token })).status === 200);
    } finally {
      await query('DELETE FROM lr_tracking WHERE id = $1', [lrRow.id]);
    }

    // ── Permission change takes effect on the same session ────────────────
    console.log('\nLive permission changes');
    const viewerTok = sessions.viewer.token;
    const viewerId = sessions.viewer.user.id;
    check('viewer: can list POs (po.view)', (await api('GET', '/purchase-orders', { token: viewerTok })).status === 200);
    await query(`INSERT INTO user_permissions (user_id, permission_id, effect) SELECT $1, id, 'deny' FROM permissions WHERE code = 'po.view'`, [viewerId]);
    try {
      check('viewer: po.view denied → PO list refused on the SAME token (403)', (await api('GET', '/purchase-orders', { token: viewerTok })).status === 403);
      const me = await api('GET', '/dashboard/me', { token: viewerTok });
      check('viewer: po_summary widget disappears from dashboard', !me.json.widgets.includes('po_summary'));
    } finally {
      await query(`DELETE up FROM user_permissions up JOIN permissions p ON p.id = up.permission_id WHERE up.user_id = $1 AND p.code = 'po.view'`, [viewerId]);
    }
    check('viewer: access restored once the deny is removed', (await api('GET', '/purchase-orders', { token: viewerTok })).status === 200);

    // ── Chat scope ────────────────────────────────────────────────────────
    console.log('\nChat scope');
    const smg = (await query(`SELECT id FROM divisions WHERE code = 'SMG'`)).rows[0];
    const posted = await api('POST', '/chat/messages', { token: sessions.super_admin.token, body: { divisionId: smg.id, body: `SMG-only ${Date.now()}` } });
    check('super admin: posts a Shivamogga-only message', posted.status === 201);
    const buyerChat = await api('GET', '/chat/messages', { token: buyerTok });
    check('buyer (DVG): Shivamogga-only message not in unfiltered history', buyerChat.status === 200 && !buyerChat.json.data.some((m) => m.id === posted.json.data.id));

    // ── Live updates over WebSocket ───────────────────────────────────────
    console.log('\nLive updates');
    const ws = new WebSocket(`ws://localhost:${PORT}/ws/notify?token=${encodeURIComponent(buyerTok)}`);
    const events = [];
    ws.on('message', (m) => { try { events.push(JSON.parse(String(m))); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await sleep(400); // token verification
    const colour = await api('POST', '/colours', { token: sessions.super_admin.token, body: { code: `E2E${Date.now() % 1e9}`, name: `E2E Live ${Date.now()}` } });
    for (let i = 0; i < 20 && !events.some((e) => e.type === 'change'); i++) await sleep(100);
    const change = events.find((e) => e.type === 'change');
    check('another user\'s create pushes a change event to open tabs', colour.status < 300 && change?.entity === 'colors', JSON.stringify({ status: colour.status, change }));
    check('change event carries no record data', change && Object.keys(change).sort().join(',') === 'action,at,entity,type');
    ws.close();

    // ── Session idle timeout ──────────────────────────────────────────────
    console.log('\nSession lifetime');
    const aud = sessions.auditor;
    await query(`UPDATE user_sessions SET login_at = UTC_TIMESTAMP(6) - INTERVAL 2 HOUR WHERE token_hash = $1`, [hashToken(aud.token)]);
    check('active user 2h after login is NOT signed out', (await api('GET', '/auth/me', { token: aud.token })).status === 200);
    const ref = await api('POST', '/auth/refresh', { token: aud.token });
    check('active user 2h after login can refresh their token', ref.status === 200 && !!ref.json?.token);
    const t2 = ref.json?.token || aud.token;
    await query(`UPDATE user_sessions SET last_seen_at = UTC_TIMESTAMP(6) - INTERVAL 31 MINUTE WHERE token_hash = $1`, [hashToken(t2)]);
    check('31 minutes idle → request rejected (401)', (await api('GET', '/auth/me', { token: t2 })).status === 401);
    check('31 minutes idle → refresh rejected (401)', (await api('POST', '/auth/refresh', { token: t2 })).status === 401);
  } finally {
    server.kill();
    await pool.end?.().catch?.(() => {});
  }
  console.log(`\n=== ROLE DASHBOARD E2E: ${passed} passed, ${failures.length} failed ===`);
  if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exitCode = 1; }
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 200));
