// Temporary write-flow verification: masters CRUD, users, settings, uploads and
// the complete PO lifecycle (create -> submit -> approve -> issue -> receive).
import mysql from 'mysql2/promise';

const BASE = 'http://127.0.0.1:5055';
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: 'root', database: 'poms_verify' });

async function call(method, path, body, token, isForm = false) {
  const opts = { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) } };
  if (isForm) opts.body = body;
  else if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(BASE + path, opts);
  const text = await res.text();
  let payload; try { payload = JSON.parse(text); } catch { payload = text.slice(0, 120); }
  return { status: res.status, payload };
}

let pass = 0; const fails = [];
function check(label, r, okStatuses = null) {
  const ok = okStatuses ? okStatuses.includes(r.status) : r.status >= 200 && r.status < 300;
  if (ok) { pass++; console.log(`PASS  ${r.status} ${label}`); return true; }
  const msg = r.payload?.error?.message || (typeof r.payload === 'string' ? r.payload : '');
  fails.push(`${r.status} ${label} :: ${String(msg).slice(0, 180)}`);
  console.log(`FAIL  ${r.status} ${label} :: ${String(msg).slice(0, 180)}`);
  return false;
}

const login = await call('POST', '/api/auth/login', { email: 'admin@bsc.local', password: 'Admin@123' });
const token = login.payload.token;
const rand = Math.random().toString(36).slice(2, 7).toUpperCase();

const [[div]] = await db.query('SELECT id, code FROM divisions LIMIT 1');
const [[sec]] = await db.query("SELECT id FROM sections WHERE status='active' LIMIT 1");
const [[method]] = await db.query('SELECT id FROM size_methods LIMIT 1');
const [[prod]] = await db.query("SELECT id FROM products WHERE status='active' LIMIT 1");
const [[sup]] = await db.query("SELECT id FROM suppliers WHERE status='active' LIMIT 1");
const [[colour]] = await db.query('SELECT id FROM colours LIMIT 1');
const [[size]] = await db.query('SELECT id, label FROM sizes LIMIT 1');

// ---------- masters ----------
check('POST /api/colours', await call('POST', '/api/colours', { name: `Verify Blue ${rand}`, colourFamily: 'Blue', swatchHex: '#1234ab' }, token));
check('POST /api/categories', await call('POST', '/api/categories', { sectionId: sec.id, code: `VCAT-${rand}`, name: `Verify Cat ${rand}` }, token));
check('POST /api/suppliers', await call('POST', '/api/suppliers', { code: `VSUP-${rand}`, companyName: `Verify Supplier ${rand}`, divisionIds: [div.id], gstin: '29ABCDE1234F1Z5' }, token));
check('POST /api/sizes', await call('POST', '/api/sizes', { sizeMethodId: method.id, label: `Z${rand}` }, token));
check('POST /api/brands', await call('POST', '/api/brands', { brandName: `Verify Brand ${rand}`, manufacturer: 'Verify Mfg' }, token));

// ---------- users ----------
const newUser = await call('POST', '/api/users', {
  email: `verify.${rand.toLowerCase()}@bsc.local`, username: `verify${rand.toLowerCase()}`,
  fullName: `Verify User ${rand}`, password: 'Kx7#mQpz@R4', roles: ['viewer'], divisionIds: [div.id],
}, token);
check('POST /api/users', newUser);
const uid = newUser.payload?.data?.id;
if (uid) check('GET /api/users/:id/access', await call('GET', `/api/users/${uid}/access`, null, token));

// ---------- settings ----------
check('PUT /api/settings/gst_percent', await call('PUT', '/api/settings/gst_percent', { value: 18 }, token));

// ---------- product image upload (multipart) ----------
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082', 'hex');
const form = new FormData();
form.append('files', new Blob([png], { type: 'image/png' }), 'verify.png');
const up = await call('POST', `/api/products/${prod.id}/images`, form, token, true);
check('POST /api/products/:id/images (multipart)', up);
const imgs = await call('GET', `/api/products/${prod.id}/images`, null, token);
check('GET /api/products/:id/images', imgs);
check('POST /api/chat/messages', await call('POST', '/api/chat/messages', { body: 'verification message' }, token), [200, 201, 400]);
check('POST /api/uploads (single file)', await (async () => {
  const f = new FormData();
  f.append('file', new Blob([png], { type: 'image/png' }), 'single.png');
  return call('POST', '/api/uploads', f, token, true);
})());

// ---------- full PO lifecycle ----------
const create = await call('POST', '/api/purchase-orders', {
  departmentId: (await db.query('SELECT department_id FROM sections WHERE id=?', [sec.id]))[0][0].department_id,
  sectionId: sec.id, divisionId: div.id, supplierId: sup.id, taxScheme: 'GST_INTRA',
  lines: [{ productId: prod.id, colourId: colour?.id || null, purchasePrice: 750, marginPercent: 25,
    quantities: [{ sizeId: size?.id || null, sizeLabel: size?.label || 'M', quantity: 4 }] }],
}, token);
const poId = create.payload?.data?.id;
check('POST /api/purchase-orders (lifecycle)', create);
if (poId) {
  check('POST /:id/submit', await call('POST', `/api/purchase-orders/${poId}/submit`, {}, token));
  check('POST /:id/approval-action approved', await call('POST', `/api/purchase-orders/${poId}/approval-action`, { action: 'approved', comments: 'verified' }, token));
  const issued = await call('POST', `/api/purchase-orders/${poId}/issue`, {}, token);
  check('POST /:id/issue', issued);
  const detail = await call('GET', `/api/purchase-orders/${poId}`, null, token);
  const item = detail.payload?.data?.items?.[0];
  console.log(`   PO status=${detail.payload?.data?.status} item=${item?.id} qty=${item?.total_quantity}`);
  const rc = await call('POST', '/api/receipts', {
    poId, invoiceNumber: `INV-${rand}`, lines: [{ poItemId: item.id, receivedQty: item.total_quantity }],
  }, token);
  check('POST /api/receipts (post)', rc);
  const after = await call('GET', `/api/purchase-orders/${poId}`, null, token);
  check('GET PO after receipt', after);
  console.log(`   PO status after receipt=${after.payload?.data?.status}`);
  check('GET /api/inventory/balances', await call('GET', '/api/inventory/balances', null, token));
  check('GET /api/reports/dashboard after lifecycle', await call('GET', '/api/reports/dashboard', null, token));
  check('GET /api/reports/men-summary (admin -> 400 ok)', await call('GET', '/api/reports/men-summary', null, token), [400]);
}

// ---------- CSV import ----------
const csvText = `Brand,Product Name,SKU,Purchase Price,Margin,Quantity\nAcme ${rand},Blue Polo ${rand},ACME-${rand}-1,500,20,10`;
check('POST /api/purchase-orders/import/csv-preview', await call('POST', '/api/purchase-orders/import/csv-preview', { csvText }, token));
check('POST /api/purchase-orders/import/csv-commit', await call('POST', '/api/purchase-orders/import/csv-commit', { csvText }, token));
check('GET /api/products after import', await call('GET', '/api/products?limit=5', null, token));

console.log(`\npasses=${pass} failures=${fails.length}`);
if (fails.length) { console.log('--- FAILURES ---'); for (const f of fails) console.log('  ' + f); }
await db.end();
