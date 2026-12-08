// Temporary broad API sweep against the local verification database.
import mysql from 'mysql2/promise';

const BASE = 'http://127.0.0.1:5055';
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: 'root', database: 'poms_verify', timezone: 'Z', dateStrings: ['DATE'], decimalNumbers: true });

async function call(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let payload; try { payload = JSON.parse(text); } catch { payload = text.slice(0, 120); }
  return { status: res.status, payload };
}

let pass = 0; const fails = [];
function check(label, r, okStatuses = null) {
  const ok = okStatuses ? okStatuses.includes(r.status) : r.status >= 200 && r.status < 300;
  if (ok) { pass++; return true; }
  const msg = r.payload?.error?.message || (typeof r.payload === 'string' ? r.payload : '');
  fails.push(`${r.status} ${label} :: ${String(msg).slice(0, 150)}`);
  return false;
}

const pub = await call('GET', '/api/settings/public');
check('GET /api/settings/public (public)', pub);
console.log(`public settings -> ${JSON.stringify(pub.payload).slice(0, 120)}`);

const login = await call('POST', '/api/auth/login', { email: 'admin@bsc.local', password: 'Admin@123' });
check('POST /api/auth/login', login);
const token = login.payload?.accessToken || login.payload?.token || login.payload?.data?.accessToken;

const [[product]] = await db.query(`SELECT p.id, p.section_id FROM products p WHERE p.status='active' LIMIT 1`);
const [[brand]] = await db.query(`SELECT id FROM brands LIMIT 1`);
const [[cat]] = await db.query(`SELECT id, section_id FROM categories LIMIT 1`);
const [[colour]] = await db.query(`SELECT id FROM colours LIMIT 1`);
const [[size]] = await db.query(`SELECT id, size_method_id FROM sizes LIMIT 1`).catch(() => [[null]]);

const GETS = [
  '/api/auth/me', '/api/users/me', '/api/users', '/api/users/_meta/roles',
  '/api/divisions', '/api/departments', '/api/sections', '/api/categories',
  '/api/size-methods', '/api/sizes', '/api/colours', '/api/brands',
  '/api/products?limit=5', `/api/products/${product.id}`, '/api/suppliers',
  '/api/manufacturers', '/api/product-types', '/api/locations', '/api/pricing',
  '/api/pricing/stats', '/api/collections', '/api/collections/mine', '/api/dealers',
  '/api/company', '/api/files', '/api/videos', '/api/videos/meta', '/api/roles',
  '/api/roles/meta/permissions', '/api/chat/messages', '/api/search?q=shirt',
  '/api/reports/dashboard', '/api/reports/brand-wise', '/api/reports/calendar',
  '/api/dashboard/data?widgets=po_summary,lr_overview', '/api/dashboard/me', '/api/purchase-orders?limit=3',
  '/api/approvals/queue', '/api/receipts', '/api/inventory/balances',
  '/api/inventory/transactions', '/api/lr/dashboard', '/api/lr/shipments',
  '/api/lr/transporters', '/api/lr/locations', '/api/settings', '/api/audit-logs',
  '/api/notifications', '/api/import/history', '/api/tracking/live', '/api/tracking/sessions',
];
for (const p of GETS) {
  const r = await call('GET', p, null, token);
  check(`GET ${p}`, r);
  if (r.status === 200) pass++;
}

// ---- product create / detail / patch round trip (full field contract)
const newSku = 'VERIFY-' + Date.now();
// A second create must mint a different serial (regression: NULL-division numbering)
const second = await call('POST', '/api/products', {
  name: 'Serials Probe A ' + newSku, sku: 'PROBE-A-' + newSku, brandId: brand.id, sectionId: product.section_id,
  purchasePrice: 100, sellingPrice: 150, colourIds: [], sizeIds: [],
}, token);
const second2 = await call('POST', '/api/products', {
  name: 'Serials Probe B ' + newSku, sku: 'PROBE-B-' + newSku, brandId: brand.id, sectionId: product.section_id,
  purchasePrice: 100, sellingPrice: 150, colourIds: [], sizeIds: [],
}, token);
const serialA = second.payload?.data?.product_serial; const serialB = second2.payload?.data?.product_serial;
if (second.status === 201 && second2.status === 201 && serialA !== serialB) {
  pass++; console.log(`   product serials increment: ${serialA} -> ${serialB}`);
} else {
  fails.push(`product serial numbering: A=${second.status}/${serialA} B=${second2.status}/${serialB} ${second2.payload?.error?.message || ''}`);
}
const createProduct = await call('POST', '/api/products', {
  name: 'Verification Shirt ' + newSku,
  sku: newSku,
  brandId: brand.id,
  categoryId: null,
  sectionId: product.section_id,
  subcategoryId: null,
  productTypeId: null,
  purchasePrice: 500,
  sellingPrice: 800,
  hsnSac: '6205',
  gender: 'men',
  collection: 'Men',
  material: 'Cotton',
  pattern: 'Solid',
  fit: 'Regular',
  neckType: 'Collar',
  sleeveType: 'Full',
  season: 'All',
  manualSize: 'M',
  colourIds: colour ? [colour.id] : [],
  sizeIds: size ? [size.id] : [],
  attributes: { fabric: 'cotton' },
}, token);
const newId = createProduct.payload?.data?.id;
check('POST /api/products (create, full contract)', createProduct);
if (newId) {
  const d1 = await call('GET', `/api/products/${newId}`, null, token);
  check('GET /api/products/:id after create', d1);
  const p1 = d1.payload?.data || d1.payload;
  console.log(`   created product: name=${p1?.name} sku=${p1?.sku} cols=${JSON.stringify(p1?.colourIds ?? p1?.colour_ids)} sizes=${JSON.stringify(p1?.sizeIds ?? p1?.size_ids)} profit=${p1?.profit_amount ?? p1?.profitAmount}`);
  const patched = await call('PATCH', `/api/products/${newId}`, { name: 'Verification Shirt RENAMED', sellingPrice: 900, material: 'Linen' }, token);
  check('PATCH /api/products/:id', patched);
  const d2 = await call('GET', `/api/products/${newId}`, null, token);
  const p2 = d2.payload?.data || d2.payload;
  console.log(`   after patch: name=${p2?.name} selling=${p2?.selling_price} material=${p2?.material} profit=${p2?.profit_amount}`);
  if (p2?.name !== 'Verification Shirt RENAMED') fails.push('PATCH did not persist name');
  else pass++;
}

// ---- masters create round trip (brand)
const newBrandName = 'Verify Brand ' + Date.now();
const brandCreate = await call('POST', '/api/brands', { brandName: newBrandName, manufacturer: 'Verify Mfg', status: 'active' }, token);
check('POST /api/brands', brandCreate);

if (fails.length) {
  console.log(`\n--- FAILURES (${fails.length}) ---`);
  for (const f of fails) console.log('  ' + f);
} else {
  console.log('\nAll sweep checks passed.');
}
console.log(`\npasses=${pass + 0} failures=${fails.length}`);
await db.end();
