// RBAC & account-security end-to-end test — boots the API on MySQL and checks
// permitted AND denied paths with separate accounts:
//   signup → inactive until activated, default deny after activation,
//   deactivation / password reset / manual revoke end sessions immediately,
//   live permission revocation (deny override) without re-login,
//   no self-modification, Super Admin grant needs password confirmation,
//   delegated role managers cannot escalate, client input validated,
//   request id returned and written to the audit trail.
//   node tests/rbac-security.e2e.mjs   (DB_* env → throwaway database only)
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.RBAC_E2E_PORT || '4411';
const BASE = `http://localhost:${PORT}/api`;
const { query, pool } = await import('../src/config/db.js');

const server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
process.on('exit', () => server.kill());
let up = false;
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${BASE}/health`)).ok; } catch { await sleep(300); } }
if (!up) { console.error(`server did not boot:\n${log.slice(-1500)}`); process.exit(1); }

let passed = 0; const failed = [];
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✔ ${name}`); } else { failed.push(name); console.log(`  ✘ ${name} ${detail}`); }
}
async function api(method, p, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: r.status, json, headers: r.headers };
}
async function login(email, password) {
  const r = await api('POST', '/auth/login', { body: { email, password } });
  return { status: r.status, token: r.json?.token || r.json?.accessToken || null, json: r.json };
}
const tag = Date.now().toString(36);

try {
  const ADMIN = (await login('admin@bsc.local', 'Admin@123')).token;
  const adminMe = (await api('GET', '/auth/me', { token: ADMIN })).json.user;
  check('setup: admin signs in as Super Admin', !!ADMIN && adminMe.isSuperAdmin);
  const roleIds = Object.fromEntries((await api('GET', '/roles', { token: ADMIN })).json.data.map((r) => [r.code, r.id]));
  const perms = Object.fromEntries((await api('GET', '/roles/meta/permissions', { token: ADMIN })).json.data.map((p) => [p.code, p.id]));
  const dvg = (await query(`SELECT id FROM divisions WHERE code = 'DVG'`)).rows[0]?.id;

  // ── 1. Self-signup → inactive, default deny ────────────────────────────────
  console.log('\n1. Self-signup and activation');
  const email = `signup.${tag}@bsc.local`, pw = 'Signup@12345';
  const su = await api('POST', '/auth/signup', { body: { email, username: `signup_${tag}`, fullName: 'Signup Probe', password: pw } });
  check('signup: account created', su.status === 201, JSON.stringify(su.json));
  check('signup: new account cannot sign in before activation', (await login(email, pw)).status === 401);
  const newId = (await query(`SELECT id, status FROM users WHERE email = $1`, [email])).rows[0];
  check('signup: stored as inactive', newId?.status === 'inactive');
  check('activate: admin activates the account', (await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { status: 'active' } })).status === 200);
  const NEW = (await login(email, pw)).token;
  check('activate: user can now sign in', !!NEW);
  const newMe = (await api('GET', '/auth/me', { token: NEW })).json?.user;
  check('default deny: activated account has no permissions', newMe && newMe.permissions.length === 0 && !newMe.isSuperAdmin);
  for (const p of ['/purchase-orders', '/reports/dashboard', '/users', '/roles', '/logistics/tracking', '/departments', '/manufacturers', '/audit-logs']) {
    const s = (await api('GET', p, { token: NEW })).status;
    check(`default deny: GET ${p} → 403`, s === 403, `got ${s}`);
  }
  check('default deny: cannot create a PO', (await api('POST', '/purchase-orders', { token: NEW, body: {} })).status === 403);

  // ── 2. Deactivation ends sessions immediately; history kept ───────────────
  console.log('\n2. Deactivation');
  check('deactivate: admin deactivates', (await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { status: 'inactive' } })).status === 200);
  check('deactivate: existing token rejected on the very next request', (await api('GET', '/auth/me', { token: NEW })).status === 401);
  const open = (await query(`SELECT count(*) AS n FROM user_sessions WHERE user_id = $1 AND logout_at IS NULL`, [newId.id])).rows[0].n;
  check('deactivate: no open sessions remain', Number(open) === 0);
  await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { status: 'active' } });
  check('reactivate: the old token stays revoked', (await api('GET', '/auth/me', { token: NEW })).status === 401);
  check('deactivate: user row and session history kept', Number((await query(`SELECT count(*) AS n FROM user_sessions WHERE user_id = $1`, [newId.id])).rows[0].n) > 0);

  // ── 3. Live permission revocation ──────────────────────────────────────────
  console.log('\n3. Live permission changes');
  const buyerId = (await query(`SELECT id FROM users WHERE email = 'buyer.dvg@bsc.local'`)).rows[0].id;
  const BUYER = (await login('buyer.dvg@bsc.local', 'PE@12345')).token;
  check('revoke: buyer can list POs before', (await api('GET', '/purchase-orders', { token: BUYER })).status === 200);
  const access = (await api('GET', `/users/${buyerId}/access`, { token: ADMIN })).json.data;
  const keepOverrides = access.overrides.map((o) => ({ permissionId: o.permission_id, effect: o.effect }));
  const deny = await api('PUT', `/users/${buyerId}/access`, { token: ADMIN, body: { permissionOverrides: [...keepOverrides, { permissionId: perms['po.view'], effect: 'deny' }] } });
  check('revoke: admin denies po.view', deny.status === 200, JSON.stringify(deny.json));
  check('revoke: the SAME session is refused at once (no re-login)', (await api('GET', '/purchase-orders', { token: BUYER })).status === 403);
  check('revoke: direct record access refused too', (await api('GET', `/purchase-orders/${(await query('SELECT id FROM purchase_orders LIMIT 1')).rows[0]?.id || 'x'}`, { token: BUYER })).status === 403);
  await api('PUT', `/users/${buyerId}/access`, { token: ADMIN, body: { permissionOverrides: keepOverrides } });
  check('restore: access returns when the deny is removed', (await api('GET', '/purchase-orders', { token: BUYER })).status === 200);

  // ── 4. No self-modification ────────────────────────────────────────────────
  console.log('\n4. Self-modification');
  check('self: admin cannot edit own access', (await api('PUT', `/users/${adminMe.id}/access`, { token: ADMIN, body: { roles: ['super_admin', 'auditor'] } })).status === 403);
  check('self: admin cannot change own locations', (await api('PATCH', `/users/${adminMe.id}`, { token: ADMIN, body: { divisionIds: [dvg] } })).status === 403);
  check('self: admin cannot deactivate self', (await api('PATCH', `/users/${adminMe.id}`, { token: ADMIN, body: { status: 'inactive' } })).status === 403);
  check('self: admin cannot reset own password via admin reset', (await api('POST', `/users/${adminMe.id}/reset-password`, { token: ADMIN, body: { newPassword: 'Bq7!Xz4#Mv2w' } })).status === 403);
  const sameSet = await api('PATCH', `/users/${adminMe.id}`, { token: ADMIN, body: { fullName: adminMe.fullName, roles: adminMe.roles, divisionIds: adminMe.divisionIds, sectionIds: adminMe.sectionIds } });
  check('self: editing own name with unchanged access is allowed', sameSet.status === 200, JSON.stringify(sameSet.json));
  check('self: buyer cannot reach user admin at all', (await api('PUT', `/users/${buyerId}/access`, { token: BUYER, body: { roles: ['super_admin'] } })).status === 403);

  // ── 5. Granting Super Admin needs password confirmation ───────────────────
  console.log('\n5. Super Admin grant');
  check('grant: without confirmPassword → 403', (await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { roles: ['super_admin'] } })).status === 403);
  check('grant: wrong password → 403', (await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { roles: ['super_admin'], confirmPassword: 'wrong-password' } })).status === 403);
  check('grant: still not Super Admin after refusals', !(await query(`SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND r.code = 'super_admin'`, [newId.id])).rows.length);
  check('grant: correct password → granted', (await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { roles: ['super_admin'], confirmPassword: 'Admin@123' } })).status === 200);
  check('grant: removing it again works (another Super Admin remains)', (await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { roles: [] } })).status === 200);
  check('create: new user as Super Admin needs password too', (await api('POST', '/users', { token: ADMIN, body: { email: `sa.${tag}@bsc.local`, username: `sa_${tag}`, fullName: 'SA Probe', password: 'Bq7!Xz4#Mv2w', roles: ['super_admin'] } })).status === 403);
  const denials = (await query(`SELECT count(*) AS n FROM audit_logs WHERE action_type = 'grant_super_admin_denied' AND entity_id = $1`, [newId.id])).rows[0].n;
  check('grant: failed confirmation is audited', Number(denials) >= 1);

  // ── 6. Validation of client-submitted access data ─────────────────────────
  console.log('\n6. Input validation');
  check('validate: unknown role code → 400', (await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { roles: ['not_a_role'] } })).status === 400);
  check('validate: unknown location id → 400', (await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { divisionIds: ['00000000-0000-0000-0000-000000000000'] } })).status === 400);
  check('validate: bad status → 400', (await api('PATCH', `/users/${newId.id}`, { token: ADMIN, body: { status: 'superuser' } })).status === 400);
  check('validate: unknown permission override → 400', (await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { permissionOverrides: [{ permissionId: '00000000-0000-0000-0000-000000000000', effect: 'allow' }] } })).status === 400);

  // ── 7. Delegated role manager cannot escalate ─────────────────────────────
  console.log('\n7. Delegated role manager');
  const mgrCode = `role_mgr_${tag}`;
  const mgrRole = await api('POST', '/roles', { token: ADMIN, body: { code: mgrCode, name: `Role Manager ${tag}`, permissionIds: [perms['users.manage'], perms['roles.manage'], perms['po.view']] } });
  check('setup: custom role created by admin', mgrRole.status === 201, JSON.stringify(mgrRole.json));
  await api('PUT', `/users/${newId.id}/access`, { token: ADMIN, body: { roles: [mgrCode] } });
  const MGR = (await login(email, pw)).token;
  check('setup: manager signs in', !!MGR);
  check('custom role: manager has exactly its permissions', ((await api('GET', '/auth/me', { token: MGR })).json.user.permissions.sort().join()) === ['po.view', 'roles.manage', 'users.manage'].sort().join());
  check('escalate: cannot add permissions to own role', (await api('PUT', `/roles/${mgrRole.json.data.id}/permissions`, { token: MGR, body: { permissionIds: [perms['users.manage'], perms['roles.manage'], perms['po.view'], perms['audit.view']] } })).status === 403);
  check('escalate: cannot create a role with permissions they lack', (await api('POST', '/roles', { token: MGR, body: { code: `x_${tag}`, name: 'X', permissionIds: [perms['audit.view']] } })).status === 403);
  check('escalate: cannot duplicate Super Admin', (await api('POST', `/roles/${roleIds.super_admin}/duplicate`, { token: MGR })).status === 400);
  check('escalate: cannot assign roles to anyone (Administrator only)', (await api('PUT', `/users/${buyerId}/access`, { token: MGR, body: { roles: ['super_admin'] } })).status === 403);
  check('escalate: cannot edit the Super Admin role', (await api('PATCH', `/roles/${roleIds.super_admin}`, { token: MGR, body: { description: 'x' } })).status === 403);
  const sub = await api('POST', '/roles', { token: MGR, body: { code: `viewer_${tag}`, name: `Viewer ${tag}`, permissionIds: [perms['po.view']] } });
  check('allowed: manager may create a role within their own permissions', sub.status === 201, JSON.stringify(sub.json));
  check('validate: unknown permission id in role → 400', (await api('POST', '/roles', { token: ADMIN, body: { code: `bad_${tag}`, name: 'Bad', permissionIds: ['00000000-0000-0000-0000-000000000000'] } })).status === 400);

  // ── 8. Inactive role grants nothing ───────────────────────────────────────
  console.log('\n8. Role deactivation');
  check('role off: admin deactivates the custom role', (await api('PATCH', `/roles/${mgrRole.json.data.id}`, { token: ADMIN, body: { status: 'inactive' } })).status === 200);
  check('role off: its holder loses access immediately', (await api('GET', '/users', { token: MGR })).status === 403);
  check('role history: change is listed', ((await api('GET', `/roles/${mgrRole.json.data.id}/history`, { token: ADMIN })).json.data || []).some((h) => h.action_type === 'edit'));

  // ── 9. Password reset & manual revoke end sessions ────────────────────────
  console.log('\n9. Password reset and session revoke');
  const B2 = (await login('buyer.dvg@bsc.local', 'PE@12345')).token;
  const rv = await api('POST', `/users/${buyerId}/revoke-sessions`, { token: ADMIN });
  check('revoke-sessions: reports sessions ended', rv.status === 200 && rv.json.sessionsRevoked >= 1, JSON.stringify(rv.json));
  check('revoke-sessions: buyer token now refused', (await api('GET', '/auth/me', { token: B2 })).status === 401);
  const MGR2 = (await login(email, pw)).token;
  check('reset: admin resets password', (await api('POST', `/users/${newId.id}/reset-password`, { token: ADMIN, body: { newPassword: 'Hw5!Kp9#Tn3y' } })).status === 200);
  check('reset: old session refused', (await api('GET', '/auth/me', { token: MGR2 })).status === 401);
  check('reset: old password refused', (await login(email, pw)).status === 401);
  check('reset: new password works', !!(await login(email, 'Hw5!Kp9#Tn3y')).token);
  const sess = await api('GET', `/users/${newId.id}/sessions`, { token: ADMIN });
  check('login history: every sign-in kept in the audit history', sess.status === 200 && sess.json.history.filter((h) => h.action_type === 'login').length >= 4, JSON.stringify(sess.json?.history?.length));
  check('login history: password-reset revocation listed with session count', sess.json.revocations.some((x) => x.action_type === 'password_reset' && (typeof x.after_value === 'string' ? JSON.parse(x.after_value) : x.after_value).sessionsRevoked >= 1));
  check('login history: not visible to non-admins', (await api('GET', `/users/${newId.id}/sessions`, { token: (await login('buyer.dvg@bsc.local', 'PE@12345')).token })).status === 403);

  // ── 10. Request id and audit trail ────────────────────────────────────────
  console.log('\n10. Audit trail');
  const rid = `rbac-test-${tag}`;
  const r = await fetch(`${BASE}/users/${newId.id}/access/reset`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'X-Request-Id': rid } });
  check('request id: echoed in the response header', r.headers.get('x-request-id') === rid);
  const hist = (await api('GET', `/users/${newId.id}/history`, { token: ADMIN })).json.data;
  check('audit: permission changes recorded with before/after', hist.some((h) => h.action_type === 'user_access_update' && h.before_value && h.after_value));
  check('audit: row carries the request id', hist.some((h) => h.request_id === rid));
  check('audit: deactivation recorded', hist.some((h) => h.action_type === 'deactivate'));
  check('request id: generated when the client sends none', !!(await fetch(`${BASE}/health`)).headers.get('x-request-id'));
  const summary = (await api('GET', '/roles/meta/summary', { token: ADMIN })).json?.data;
  check('summary: Roles & Permissions numbers returned', summary && summary.total_users > 0 && summary.total_roles > 0 && summary.custom_roles >= 2);

  // cleanup: leave the probe accounts inactive (history kept, nothing deleted)
  await query(`UPDATE users SET status = 'inactive' WHERE email = $1`, [email]);
  await query(`UPDATE roles SET status = 'inactive' WHERE code IN ($1)`, [[mgrCode, `viewer_${tag}`]]);
} catch (e) {
  failed.push(`crashed: ${e.stack || e}`);
  console.log(`  ✘ crashed: ${e.stack || e}`);
}

console.log(`\n=== RBAC SECURITY E2E RESULT: ${passed} passed, ${failed.length} failed ===`);
for (const f of failed) console.log(` - ${f}`);
server.kill();
await pool.end();
process.exit(failed.length ? 1 : 0);
