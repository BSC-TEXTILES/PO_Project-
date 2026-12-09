// RBAC default-deny probe: a signed-in account with NO roles, NO locations and NO
// permission overrides calls EVERY GET route (parsed from the route files).
// Only self-service routes may answer 2xx with data; anything else is a leak.
//   node tests/rbac-zero-access.mjs   (MySQL target from DB_* env; use a throwaway DB)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.ZERO_PORT || '4409';
const BASE = `http://localhost:${PORT}`;
const { query, pool } = await import('../src/config/db.js');

// mount points from src/app.js
const appSrc = fs.readFileSync(path.join(BACKEND, 'src/app.js'), 'utf8');
const imports = Object.fromEntries([...appSrc.matchAll(/import (\w+) from '\.\/routes\/(\w+)\.js'/g)].map((m) => [m[1], m[2]]));
const mounts = [...appSrc.matchAll(/app\.use\('([^']+)',\s*(\w+)\)/g)].filter((m) => imports[m[2]]).map((m) => ({ base: m[1], file: imports[m[2]] }));

const routes = [];
for (const { base, file } of mounts) {
  const src = fs.readFileSync(path.join(BACKEND, 'src/routes', `${file}.js`), 'utf8');
  for (const m of src.matchAll(/\br\.get\('([^']+)'/g)) routes.push({ file, path: (base + m[1]).replace(/\/+/g, '/').replace(/\/$/, '') });
}

// real ids for path parameters
const one = async (sql, p = []) => (await query(sql, p)).rows[0];
const ids = {
  purchase_orders: (await one('SELECT id FROM purchase_orders ORDER BY created_at LIMIT 1'))?.id,
  users: (await one("SELECT id FROM users WHERE email='buyer.dvg@bsc.local'"))?.id,
  roles: (await one('SELECT id FROM roles LIMIT 1'))?.id,
  sections: (await one("SELECT id FROM sections WHERE code='MEN-SHIRTS'"))?.id || (await one('SELECT id FROM sections LIMIT 1'))?.id,
  products: (await one('SELECT id FROM products LIMIT 1'))?.id,
  brands: (await one('SELECT id FROM brands LIMIT 1'))?.id,
  collections: (await one('SELECT id FROM collections LIMIT 1'))?.id,
  videos: (await one('SELECT id FROM videos LIMIT 1'))?.id,
  locations: (await one('SELECT id FROM locations LIMIT 1'))?.id,
  product_types: (await one('SELECT id FROM product_types LIMIT 1'))?.id,
  manufacturers: (await one('SELECT id FROM manufacturers LIMIT 1'))?.id,
  file_attachments: (await one('SELECT id FROM file_attachments LIMIT 1'))?.id,
  import_history: (await one('SELECT id FROM import_history LIMIT 1'))?.id,
  receipts: (await one('SELECT id FROM receipts LIMIT 1'))?.id,
  suppliers: (await one('SELECT id FROM suppliers LIMIT 1'))?.id,
  divisions: (await one('SELECT id FROM divisions LIMIT 1'))?.id,
  dealers: (await one('SELECT id FROM dealers LIMIT 1'))?.id,
};
const MISSING = '00000000-0000-0000-0000-000000000000';
const FILE_TABLE = { purchaseOrders: 'purchase_orders', users: 'users', roles: 'roles', videos: 'videos', locations: 'locations',
  productTypes: 'product_types', manufacturers: 'manufacturers', files: 'file_attachments', import: 'import_history',
  receipts: 'receipts', collections: 'collections', uploads: 'products' };
function fill(route) {
  return route.path.replace(/:(\w+)/g, (_, name, offset) => {
    if (name === 'name') return 'po-register';
    if (name === 'date') return new Date().toISOString().slice(0, 10);
    if (name === 'key') return 'security';
    if (name === 'poId') return ids.purchase_orders;
    if (name === 'productId') return ids.products;
    const seg = route.path.slice(0, offset).split('/').filter(Boolean).pop()?.replace(/-/g, '_');
    const table = ids[seg] !== undefined ? seg : FILE_TABLE[route.file];
    return ids[table] || MISSING;
  });
}


// ── the zero-access account (created directly in the throwaway DB) ──────────
const bcrypt = (await import('bcryptjs')).default;
const EMAIL = 'zero.access.probe@bsc.local';
const PASSWORD = 'ZeroProbe@123';
await query(`DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)`, [EMAIL]);
await query(`DELETE FROM users WHERE email = $1`, [EMAIL]).catch(() => {});
await query(
  `INSERT INTO users (id, email, username, full_name, password_hash, status, profile_updated_at)
   VALUES (UUID(), $1, 'zero.access.probe', 'Zero Access Probe', $2, 'active', now())`,
  [EMAIL, await bcrypt.hash(PASSWORD, 10)]);

const server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
process.on('exit', () => server.kill());
let up = false;
for (let i = 0; i < 50 && !up; i++) { try { up = (await fetch(`${BASE}/api/health`)).ok; } catch { await sleep(300); } }
if (!up) { console.error(`server did not boot:\n${log.slice(-1500)}`); process.exit(1); }

const lr = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
const lj = await lr.json();
const token = lj.token || lj.accessToken;
if (!token) { console.error('zero-access login failed', lj); process.exit(1); }

// Routes a signed-in user may legitimately read about THEMSELVES (or public info).
const SELF_SERVICE = new Set([
  '/api/auth/me', '/api/users/me', '/api/auth/captcha', '/api/health',
  '/api/notifications', '/api/notifications/unread-count', '/api/dashboard/me',
]);

// "Empty" = the response carries no records (empty list / zero counts / nulls).
function hasRecords(v, depth = 0) {
  if (v === null || v === undefined || v === '' || v === false) return false;
  if (typeof v === 'number') return false; // counts alone are judged by the list fields
  if (typeof v === 'string') return depth > 1; // a bare string field inside a record
  if (Array.isArray(v)) return v.some((x) => (typeof x === 'object' ? hasRecords(x, depth + 1) : true));
  if (typeof v === 'object') return Object.values(v).some((x) => hasRecords(x, depth + 1));
  return true;
}

const skip = new Set(['/api/auth/captcha']);
const leaks = []; const tally = {};
for (const route of routes) {
  if (skip.has(route.path)) continue;
  const url = fill(route) + (route.path.endsWith('/search') ? '?q=a' : '');
  const r = await fetch(BASE + url, { headers: { Authorization: `Bearer ${token}` } });
  const cls = `${String(r.status)[0]}xx`;
  tally[cls] = (tally[cls] || 0) + 1;
  if (r.status >= 500) leaks.push(`${r.status} GET ${url} (server error)`);
  if (r.status >= 200 && r.status < 300 && !SELF_SERVICE.has(route.path)) {
    const type = r.headers.get('content-type') || '';
    if (!type.includes('json')) { leaks.push(`${r.status} GET ${url} → ${type || 'binary'} body`); continue; }
    const body = await r.json().catch(() => null);
    if (hasRecords(body)) leaks.push(`${r.status} GET ${url} → ${JSON.stringify(body).slice(0, 140)}`);
  }
}
console.log(`${routes.length} GET routes as a zero-permission account: ${JSON.stringify(tally)}`);
for (const l of leaks) console.log(`  ✘ ${l}`);
console.log(leaks.length ? `=== RBAC ZERO-ACCESS: ${leaks.length} route(s) returned data without a permission ===` : '=== RBAC ZERO-ACCESS: no data returned without a permission ===');
await query(`DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)`, [EMAIL]).catch(() => {});
await query(`UPDATE users SET status = 'inactive' WHERE email = $1`, [EMAIL]).catch(() => {});
server.kill();
await pool.end();
process.exit(leaks.length ? 1 : 0);
