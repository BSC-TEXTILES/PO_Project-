// ============================================================================
// LR Tracking & Logistics — end-to-end against a real MySQL database.
//   DB_HOST=127.0.0.1 DB_PORT=3307 DB_USER=root DB_PASSWORD= DB_NAME=poms_test node tests/logistics.e2e.mjs
// Spawns its own API server and a mock transporter API. Never run it against
// production data: it creates purchase orders, shipments and receipts.
// ============================================================================
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.LOGISTICS_E2E_PORT || '4406';
const BASE = `http://localhost:${PORT}/api`;
const { query, pool } = await import('../src/config/db.js');

let passed = 0; const failed = [];
const check = (name, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✔ ${name}`); } else { failed.push(name); console.log(`  ✘ ${name} ${extra}`); }
};

// ── Mock transporter API (stands in for a real REST integration) ────────────
let mockMode = 'ok';
const mock = http.createServer((req, res) => {
  if (mockMode === 'fail') { res.writeHead(503); return res.end('down'); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    lr: new URL(req.url, 'http://x').searchParams.get('lr'),
    status: 'In Transit', current_location: 'Hubballi Hub', expected_delivery: '2030-01-20',
    events: [
      { id: 'ev-1', time: '2026-12-01T06:00:00Z', status: 'Dispatched', location: 'Surat' },
      { id: 'ev-2', time: '2026-12-02T09:30:00Z', status: 'Arrived at hub', location: 'Hubballi Hub' },
      { id: 'ev-3', time: '2026-12-02T12:00:00Z', status: 'In Transit', location: 'Hubballi Hub', remarks: 'Departed hub' },
    ],
  }));
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const MOCK_URL = `http://127.0.0.1:${mock.address().port}/track`;

const server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
process.on('exit', () => { server.kill(); mock.close(); });
let up = false;
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${BASE}/health`)).ok; } catch { await sleep(300); } }
if (!up) { console.error(`server did not boot\n${log.slice(-1500)}`); process.exit(1); }

async function api(method, p, { token, body, form, raw, headers: extra = {} } = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  if (raw) return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, json, data: json?.data };
}
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;
const fileForm = (name, type, content, extra = {}) => {
  const fd = new FormData();
  fd.append('files', new Blob([content], { type }), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
};

try {
  const ADMIN = await login('admin@bsc.local', 'Admin@123');
  const PM = await login('pm.dvg@bsc.local', 'PM@12345');
  const BUYER = await login('buyer.dvg@bsc.local', 'PE@12345');
  const RECEIVER = await login('receiver.dvg@bsc.local', 'RC@12345');
  const VIEWER = await login('viewer@bsc.local', 'VW@12345');
  check('login: admin, manager, buyer, receiver, viewer', [ADMIN, PM, BUYER, RECEIVER, VIEWER].every(Boolean));

  // ── An issued DVG purchase order to ship against ──────────────────────────
  const shirts = (await query("SELECT id, department_id FROM sections WHERE code = 'MEN-SHIRTS'")).rows[0];
  const dvg = (await query("SELECT id FROM divisions WHERE code = 'DVG'")).rows[0].id;
  const supplier = (await query("SELECT id FROM suppliers WHERE code = 'SUP-001'")).rows[0].id;
  const shirt = (await query("SELECT id FROM products WHERE sku = 'LVS-FS-001'")).rows[0];
  const sizeM = (await query("SELECT z.id FROM sizes z JOIN sections s ON s.sizing_method_id = z.size_method_id WHERE s.code='MEN-SHIRTS' AND z.label='M'")).rows[0].id;
  const header = { divisionId: dvg, departmentId: shirts.department_id, sectionId: shirts.id, supplierId: supplier, taxScheme: 'GST_INTRA', expectedDeliveryDate: '2030-01-25' };
  const line = { productId: shirt.id, purchasePrice: 300, marginPercent: 10, quantities: [{ sizeId: sizeM, quantity: 10 }] };
  const created = await api('POST', '/purchase-orders', { token: BUYER, body: { ...header, idempotencyKey: crypto.randomUUID(), lines: [line, { ...line, purchasePrice: 250 }] } });
  const poId = created.data?.id;
  await api('POST', `/purchase-orders/${poId}/submit`, { token: BUYER });
  await api('POST', `/purchase-orders/${poId}/approval-action`, { token: ADMIN, body: { action: 'approved', comments: 'ok' } });
  const issued = await api('POST', `/purchase-orders/${poId}/issue`, { token: PM });
  check('setup: issued PO (2 lines × 10 pcs) in Davanagere', issued.status === 200, JSON.stringify(issued.json).slice(0, 200));
  const poNumber = (await query('SELECT po_number FROM purchase_orders WHERE id = $1', [poId])).rows[0].po_number;

  // ── 1-2. Location selection & permissions ─────────────────────────────────
  const recvLocs = (await api('GET', '/logistics/locations', { token: RECEIVER })).json;
  check('locations: single-location receiver sees only DAV, no All Locations', recvLocs.locations.map((l) => l.code).join() === 'DAV' && recvLocs.canAll === false);
  const adminLocs = (await api('GET', '/logistics/locations', { token: ADMIN })).json;
  check('locations: super admin sees BEL, DAV, SHI and All', adminLocs.locations.map((l) => l.code).join() === 'BEL,DAV,SHI' && adminLocs.canAll === true);
  check('locations: buyer (DVG only) cannot open BEL', (await api('GET', '/logistics/dashboard?location=BEL', { token: BUYER })).status === 403);
  check('locations: viewer (3 locations, no lr.all_locations) cannot open ALL', (await api('GET', '/logistics/dashboard?location=ALL', { token: VIEWER })).status === 403);
  check('locations: a location is mandatory', (await api('GET', '/logistics/tracking', { token: BUYER })).status === 400);
  const sel = await api('POST', '/logistics/location-selection', { token: BUYER, body: { location: 'DAV' } });
  const selAudit = (await query(`SELECT COUNT(*) AS n FROM lr_audit_logs WHERE action_type = 'select_location' AND details->>'$.location' = 'DAV'`)).rows[0].n;
  check('locations: selection is audited', sel.status === 200 && Number(selAudit) >= 1);

  // ── 3-4. PO search & auto-fill ────────────────────────────────────────────
  const search = await api('GET', `/logistics/po-search?location=DAV&q=${encodeURIComponent(poNumber)}`, { token: BUYER });
  check('po-search: finds the issued PO in DAV', search.data?.some((p) => p.id === poId));
  const searchBel = await api('GET', `/logistics/po-search?location=BEL&q=${encodeURIComponent(poNumber)}`, { token: ADMIN });
  check('po-search: DAV PO is not offered in BEL', searchBel.status === 200 && !searchBel.data.some((p) => p.id === poId));
  const poDetail = await api('GET', `/logistics/po/${poId}?location=DAV`, { token: BUYER });
  check('po detail: supplier, department, section, items with ordered qty', poDetail.data?.supplier_name && poDetail.data?.department_name && poDetail.data?.section_name
    && poDetail.json.items.length === 2 && poDetail.json.items.every((i) => i.ordered_qty === 10 && i.sku), JSON.stringify(poDetail.json).slice(0, 300));

  // ── 5-8. Auto-saved draft → active shipment ───────────────────────────────
  const clientKey = crypto.randomUUID();
  const draft = await api('POST', '/logistics/tracking', { token: BUYER, body: { clientKey, location: 'DAV', fields: { driverName: 'Ramesh' } } });
  const tid = draft.data?.id;
  check('create: draft saved with generated tracking ID', draft.status === 201 && /^LRT-DAV-\d{4}-\d{5}$/.test(draft.data?.tracking_code || '') && draft.data.record_state === 'draft', JSON.stringify(draft.json).slice(0, 300));
  const again = await api('POST', '/logistics/tracking', { token: BUYER, body: { clientKey, location: 'DAV' } });
  check('create: same clientKey (double submit) returns the same record', again.status === 200 && again.data?.id === tid);
  check('create: ALL is not a valid location for a new record', (await api('POST', '/logistics/tracking', { token: ADMIN, body: { clientKey: crypto.randomUUID(), location: 'ALL' } })).status === 400);
  check('create: viewer (no lr.manage) cannot create', (await api('POST', '/logistics/tracking', { token: VIEWER, body: { clientKey: crypto.randomUUID(), location: 'DAV' } })).status === 403);

  let v = draft.data.row_version;
  const linkPo = await api('PATCH', `/logistics/tracking/${tid}`, { token: BUYER, body: { version: v, poId } });
  check('autosave: selecting the PO fills supplier, PO value, quantity, expected date',
    linkPo.status === 200 && linkPo.data.po_number === poNumber && linkPo.data.supplier_name && Number(linkPo.data.po_value) > 0
    && linkPo.data.total_quantity === 20 && linkPo.data.expected_delivery_date === '2030-01-25', JSON.stringify(linkPo.json).slice(0, 300));
  v = linkPo.data.row_version;
  const stale = await api('PATCH', `/logistics/tracking/${tid}`, { token: BUYER, body: { version: v - 1, fields: { driverName: 'X' } } });
  check('autosave: stale version is refused (no lost updates)', stale.status === 409);
  const bad = await api('PATCH', `/logistics/tracking/${tid}`, { token: BUYER, body: { version: v, fields: { dispatchDate: '12/01/2026' } } });
  check('autosave: invalid date names the field', bad.status === 400 && bad.json?.error?.details?.field === 'dispatchDate', JSON.stringify(bad.json));
  const lrNo = `VRL${Date.now().toString().slice(-8)}`;
  const activate = await api('PATCH', `/logistics/tracking/${tid}`, { token: BUYER, body: {
    version: v, transporterCode: 'vrl', fields: {
      lrNumber: lrNo.toLowerCase(), lrDate: '2026-12-01', vehicleNumber: 'ka-17 a 1234', transportMode: 'road', invoiceNumber: 'INV-77',
      ewayBillNumber: '331234567890', dispatchDate: '2026-12-01', dispatchLocation: 'Surat', packageCount: 4, totalWeightKg: 82.5, shippingCharges: 1450,
    },
  } });
  check('autosave: LR number + transporter activate the shipment', activate.status === 200 && activate.data.record_state === 'active' && activate.data.activated === true
    && activate.data.lr_number === lrNo && activate.data.transporter_name === 'VRL Logistics Ltd' && activate.data.vehicle_number === 'KA-17 A 1234', JSON.stringify(activate.json).slice(0, 300));
  v = activate.data.row_version;

  // 9-10. "Refresh": everything is in MySQL
  const reload = await api('GET', `/logistics/tracking/${tid}`, { token: BUYER });
  const t1 = reload.data;
  check('refresh: all entered details come back from the database', t1.driver_name === 'Ramesh' && t1.eway_bill_number === '331234567890' && Number(t1.total_weight_kg) === 82.5
    && Number(t1.shipping_charges) === 1450 && t1.package_count === 4 && t1.department_name && t1.supplier_company);
  check('timeline: one honest "LR Created" event, nothing invented', reload.json.events.length === 1 && reload.json.events[0].status_code === 'lr_created');
  const drafts = await api('GET', '/logistics/tracking/drafts?location=DAV', { token: BUYER });
  check('drafts: activated record left the draft list', drafts.status === 200 && !drafts.data.some((d) => d.id === tid));
  const n1 = (await query(`SELECT COUNT(*) AS n FROM notifications WHERE event_type = 'logistics_lr_created' AND entity_id = $1`, [tid])).rows[0].n;
  check('notifications: new LR notified to DAV logistics users (not the creator)', Number(n1) >= 1);
  const poAfter = (await query('SELECT lr_number, shipment_status FROM purchase_orders WHERE id = $1', [poId])).rows[0];
  check('PO link: purchase order shows LR and logistics status', poAfter.lr_number === lrNo && poAfter.shipment_status === 'pending_dispatch', JSON.stringify(poAfter));

  // Duplicate LR on another record
  const d2 = await api('POST', '/logistics/tracking', { token: BUYER, body: { clientKey: crypto.randomUUID(), location: 'DAV' } });
  const dup = await api('PATCH', `/logistics/tracking/${d2.data.id}`, { token: BUYER, body: { transporterCode: 'vrl', fields: { lrNumber: lrNo } } });
  check('duplicate LR for the same transporter is refused', dup.status === 409 && dup.json?.error?.details?.code === 'DUPLICATE_LR', JSON.stringify(dup.json));

  // ── 7. Documents ──────────────────────────────────────────────────────────
  const up1 = await api('POST', `/logistics/tracking/${tid}/documents`, { token: BUYER, form: fileForm('lr-copy.pdf', 'application/pdf', '%PDF-1.4 test', { docType: 'lr' }) });
  const up2 = await api('POST', `/logistics/tracking/${tid}/documents`, { token: BUYER, form: fileForm('invoice.png', 'image/png', 'png', { docType: 'invoice' }) });
  check('documents: PDF and image uploaded', up1.status === 201 && up2.status === 201, JSON.stringify(up1.json));
  check('documents: executable refused', (await api('POST', `/logistics/tracking/${tid}/documents`, { token: BUYER, form: fileForm('x.exe', 'application/octet-stream', 'MZ') })).status === 400);
  const docs = (await api('GET', `/logistics/tracking/${tid}`, { token: BUYER })).json.documents;
  check('documents: listed with type and uploader', docs.length === 2 && docs.some((d) => d.doc_type === 'lr') && docs.every((d) => d.uploaded_by));
  const fileOk = (await fetch(`http://localhost:${PORT}${docs[0].file_url}`)).status === 200;
  check('documents: file is served', fileOk);

  // ── 11. External tracking ─────────────────────────────────────────────────
  const manual = await api('POST', `/logistics/tracking/${tid}/sync`, { token: BUYER });
  check('sync: VRL without API → manual mode, status unchanged', manual.status === 200 && manual.json.mode === 'manual' && manual.json.data.current_status === 'lr_created' && manual.json.portalUrl.includes(lrNo));

  const code = `mock_${Date.now().toString(36)}`;
  const mk = await api('POST', '/logistics/transporters', { token: ADMIN, body: { code, name: 'Mock Express', integration_type: 'rest_api', api_endpoint: MOCK_URL, auth_type: 'api_key', api_key: 'k-123', poll_interval_minutes: 15 } });
  check('transporters: admin adds an API transporter (key never returned)', mk.status === 201 && mk.data.has_api_key === true && !('api_key' in mk.data), JSON.stringify(mk.json));
  check('transporters: buyer cannot change integrations', (await api('POST', '/logistics/transporters', { token: BUYER, body: { name: 'Nope' } })).status === 403);
  const test = await api('POST', `/logistics/transporters/${code}/test`, { token: ADMIN, body: { lrNumber: 'ABC1' } });
  check('transporters: test call parses status and events', test.json.ok && test.json.result.currentStatus === 'in_transit' && test.json.result.events.length === 3, JSON.stringify(test.json).slice(0, 300));

  const d3 = await api('POST', '/logistics/tracking', { token: BUYER, body: { clientKey: crypto.randomUUID(), location: 'DAV', transporterCode: code, fields: { lrNumber: `MX${Date.now()}`, totalQuantity: 5 } } });
  const tid3 = d3.data.id;
  const s1 = await api('POST', `/logistics/tracking/${tid3}/sync`, { token: BUYER });
  const tl3 = (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).json;
  check('sync: API events saved, status/location/ETA updated', s1.json.mode === 'api' && s1.json.ok && tl3.data.current_status === 'in_transit'
    && tl3.data.current_location === 'Hubballi Hub' && tl3.data.expected_delivery_date === '2030-01-20' && tl3.events.filter((e) => e.source === 'transporter_api').length === 3, JSON.stringify(s1.json));
  await api('POST', `/logistics/tracking/${tid3}/sync`, { token: BUYER });
  const evCount = (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).json.events.length;
  check('sync: repeated sync does not duplicate events', evCount === tl3.events.length);

  // 18. Failed API + recovery
  mockMode = 'fail';
  const s2 = await api('POST', `/logistics/tracking/${tid3}/sync`, { token: BUYER });
  const after2 = (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).data;
  const failNotes = (await query(`SELECT COUNT(*) AS n FROM notifications WHERE event_type = 'logistics_sync_failed' AND entity_id = $1`, [tid3])).rows[0].n;
  check('sync failure: reported, logged, notified; status kept', s2.json.ok === false && after2.sync_status === 'failed' && after2.current_status === 'in_transit' && Number(failNotes) >= 1);
  const manualWhileDown = await api('POST', `/logistics/tracking/${tid3}/status`, { token: BUYER, body: { status: 'reached_destination_city', location: 'Davanagere' } });
  check('sync failure: manual update still possible', manualWhileDown.status === 200 && manualWhileDown.data.current_status === 'reached_destination_city');
  mockMode = 'ok';
  const s3 = await api('POST', `/logistics/tracking/${tid3}/sync`, { token: BUYER });
  check('sync recovery: next sync succeeds again', s3.json.ok === true && (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).data.sync_status === 'success');

  // Webhook
  const wh = await api('PUT', `/logistics/transporters/${code}`, { token: ADMIN, body: { regenerate_webhook_secret: true } });
  const secret = wh.json.webhookSecret;
  const lr3 = (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).data.lr_number;
  check('webhook: wrong secret refused', (await api('POST', `/logistics/webhooks/${code}`, { body: { lr_number: lr3, status: 'Out for delivery' }, headers: { 'x-webhook-secret': 'nope' } })).status === 401);
  const hook = await api('POST', `/logistics/webhooks/${code}`, { body: { lr_number: lr3, status: 'Out for delivery', location: 'Davanagere', event_id: 'wh-1' }, headers: { 'x-webhook-secret': secret } });
  check('webhook: pushes status into the shipment', hook.status === 200 && hook.json.matched === 1 && (await api('GET', `/logistics/tracking/${tid3}`, { token: BUYER })).data.current_status === 'out_for_delivery', JSON.stringify(hook.json));

  // ── 12. Manual status workflow & delivery confirmation rules ──────────────
  const st = await api('POST', `/logistics/tracking/${tid}/status`, { token: BUYER, body: { status: 'dispatched', location: 'Surat', remarks: 'Loaded' } });
  check('status: dispatched saved with time, location and user', st.status === 200 && st.data.current_status === 'dispatched' && st.data.dispatch_date === '2026-12-01');
  check('status: buyer (no lr.confirm_delivery) cannot mark delivered', (await api('POST', `/logistics/tracking/${tid}/status`, { token: BUYER, body: { status: 'delivered', confirmDelivery: true } })).status === 403);
  check('status: delivery needs explicit confirmation', (await api('POST', `/logistics/tracking/${tid}/status`, { token: RECEIVER, body: { status: 'delivered' } })).status === 400);
  check('status: goods received cannot be set by hand', (await api('POST', `/logistics/tracking/${tid}/status`, { token: RECEIVER, body: { status: 'goods_received' } })).status === 400);
  check('status: completed only after goods received', (await api('POST', `/logistics/tracking/${tid}/status`, { token: RECEIVER, body: { status: 'completed' } })).status === 400);
  check('status: future event time refused', (await api('POST', `/logistics/tracking/${tid}/status`, { token: BUYER, body: { status: 'in_transit', eventTime: '2099-01-01T00:00:00Z' } })).status === 400);
  const del = await api('POST', `/logistics/tracking/${tid}/status`, { token: RECEIVER, body: { status: 'delivered', confirmDelivery: true, location: 'Davanagere store' } });
  check('status: authorized delivery confirmation records who confirmed', del.status === 200 && del.data.current_status === 'delivered' && del.data.delivery_confirmed_by_name);
  const ev = (await api('GET', `/logistics/tracking/${tid}`, { token: BUYER })).json.events;
  const last = ev[ev.length - 1];
  check('timeline: previous/new status, location, user recorded', last.status_code === 'delivered' && last.previous_status === 'dispatched' && last.updated_by && last.location === 'Davanagere store');

  // ── 13. Dashboard & lists ─────────────────────────────────────────────────
  const dash = (await api('GET', '/logistics/dashboard?location=DAV', { token: BUYER })).json;
  check('dashboard: live counts by status', dash.cards.pendingReceipt >= 1 && dash.cards.outForDelivery >= 1 && dash.cards.totalPoValue > 0 && dash.cards.drafts >= 1, JSON.stringify(dash.cards));
  const listDelivered = await api('GET', '/logistics/tracking?location=DAV&group=delivered', { token: BUYER });
  check('lists: Delivered card opens delivered shipments', listDelivered.data.some((x) => x.id === tid) && listDelivered.data.every((x) => x.current_status === 'delivered'));
  const listOfd = await api('GET', '/logistics/tracking?location=DAV&group=out_for_delivery', { token: BUYER });
  check('lists: Out for Delivery filter', listOfd.data.some((x) => x.id === tid3) && !listOfd.data.some((x) => x.id === tid));
  const listSearch = await api('GET', `/logistics/tracking?location=DAV&lr=${lrNo}&po=${encodeURIComponent(poNumber)}`, { token: BUYER });
  check('lists: LR + PO filters', listSearch.json.total === 1 && listSearch.data[0].id === tid);
  check('lists: unknown group refused', (await api('GET', '/logistics/tracking?location=DAV&group=nonsense', { token: BUYER })).status === 400);
  const belList = await api('GET', '/logistics/tracking?location=BEL', { token: VIEWER });
  check('isolation: BEL list never contains DAV shipments', belList.status === 200 && !belList.data.some((x) => x.destination_store !== 'BEL'));
  const allList = await api('GET', '/logistics/tracking?location=ALL&pageSize=100', { token: ADMIN });
  check('All Locations: authorized admin sees DAV shipments', allList.data.some((x) => x.id === tid));

  // Cross-location PO mixing
  const belDraft = await api('POST', '/logistics/tracking', { token: ADMIN, body: { clientKey: crypto.randomUUID(), location: 'BEL' } });
  const mix = await api('PATCH', `/logistics/tracking/${belDraft.data.id}`, { token: ADMIN, body: { poId } });
  check('isolation: a DAV PO cannot be attached to a BEL shipment', mix.status === 400, JSON.stringify(mix.json));
  check('isolation: DVG buyer cannot open a BEL record', (await api('GET', `/logistics/tracking/${belDraft.data.id}`, { token: BUYER })).status === 403);

  // ── 14-15. Goods received → PO quantities ─────────────────────────────────
  const recv = (await api('GET', `/logistics/tracking/${tid}/receiving`, { token: RECEIVER })).json;
  check('receiving: ordered products with pending qty', recv.items.length === 2 && recv.items.every((i) => i.pending_qty === 10));
  check('receiving: buyer (no receipt.create) refused', (await api('POST', `/logistics/tracking/${tid}/receive`, { token: BUYER, body: { lines: [] } })).status === 403);
  const over = new FormData();
  over.append('data', JSON.stringify({ lines: [{ poItemId: recv.items[0].po_item_id, receivedQty: 50 }] }));
  check('receiving: over-receipt blocked (RB-013)', (await api('POST', `/logistics/tracking/${tid}/receive`, { token: RECEIVER, form: over })).status === 400);
  const fd = new FormData();
  fd.append('data', JSON.stringify({
    lines: [
      { poItemId: recv.items[0].po_item_id, receivedQty: 10, damagedQty: 1 },
      { poItemId: recv.items[1].po_item_id, receivedQty: 6, rejectedQty: 1 },
    ],
    packagesReceived: 4, conditionStatus: 'damaged', remarks: 'One carton torn', podNumber: 'POD-1',
  }));
  fd.append('photos', new Blob(['jpg'], { type: 'image/jpeg' }), 'carton.jpg');
  const rc = await api('POST', `/logistics/tracking/${tid}/receive`, { token: RECEIVER, form: fd });
  check('receiving: receipt posted from the LR', rc.status === 201 && rc.json.receipt?.status === 'posted' && rc.json.status === 'partially_received', JSON.stringify(rc.json).slice(0, 300));
  const po2 = (await query('SELECT status, shipment_status FROM purchase_orders WHERE id = $1', [poId])).rows[0];
  const pend = (await api('GET', `/logistics/tracking/${tid}/receiving`, { token: RECEIVER })).json.items;
  check('PO: status partially received, accepted / pending recalculated', po2.status === 'partially_received' && pend[0].accepted_qty === 9 && pend[0].pending_qty === 1
    && pend[1].accepted_qty === 5 && pend[1].pending_qty === 5, JSON.stringify({ po2, pend: pend.map((p) => [p.accepted_qty, p.pending_qty]) }));
  check('PO: original ordered quantities untouched', pend.every((p) => p.ordered_qty === 10));
  const t4 = (await api('GET', `/logistics/tracking/${tid}`, { token: RECEIVER })).json;
  check('receiving: shipment discrepancy, receipt + photo linked', t4.data.store_received_status === 'discrepancy' && t4.receipts.length === 1
    && t4.documents.some((d) => d.doc_type === 'receiving_photo') && t4.shipmentReceipts[0].pod_number === 'POD-1');
  // Second partial delivery for the same PO (multiple LRs per PO)
  const second = await api('POST', '/logistics/tracking', { token: BUYER, body: { clientKey: crypto.randomUUID(), location: 'DAV', poId, transporterCode: 'tci', fields: { lrNumber: `TCI${Date.now()}`, totalQuantity: 6 } } });
  check('multiple LRs per PO: second shipment for the remaining quantity', second.status === 201 && second.data.po_id === poId && second.data.record_state === 'active');
  const fd2 = new FormData();
  fd2.append('data', JSON.stringify({ lines: [{ poItemId: pend[0].po_item_id, receivedQty: 1 }, { poItemId: pend[1].po_item_id, receivedQty: 5 }] }));
  const rc2 = await api('POST', `/logistics/tracking/${second.data.id}/receive`, { token: RECEIVER, form: fd2 });
  const po3 = (await query('SELECT status FROM purchase_orders WHERE id = $1', [poId])).rows[0];
  check('PO: fully received after second LR', rc2.status === 201 && rc2.json.status === 'goods_received' && po3.status === 'received', JSON.stringify({ rc2: rc2.json?.error, po3 }));
  const comp = await api('POST', `/logistics/tracking/${second.data.id}/status`, { token: RECEIVER, body: { status: 'completed' } });
  check('status: completed after goods received', comp.status === 200 && comp.data.current_status === 'completed');
  check('status: completed shipment can no longer be edited', (await api('PATCH', `/logistics/tracking/${second.data.id}`, { token: BUYER, body: { fields: { driverName: 'x' } } })).status === 400);

  // ── 16. Reports ───────────────────────────────────────────────────────────
  for (const type of ['daily', 'weekly', 'monthly', 'location', 'supplier', 'transporter', 'delayed', 'delivered', 'pending_receipt', 'po_wise']) {
    const rep = await api('GET', `/logistics/reports/${type}?location=DAV`, { token: BUYER });
    check(`reports: ${type} (json)`, rep.status === 200 && Array.isArray(rep.json.rows) && rep.json.title.startsWith('BSC Textiles'), JSON.stringify(rep.json).slice(0, 200));
  }
  const xl = await api('GET', '/logistics/reports/po_wise?location=DAV&format=xlsx', { token: PM, raw: true });
  const pdf = await api('GET', '/logistics/reports/transporter?location=DAV&format=pdf', { token: PM, raw: true });
  const csv = await api('GET', '/logistics/reports/daily?location=DAV&format=csv', { token: PM, raw: true });
  check('reports: Excel export', xl.status === 200 && xl.buf.slice(0, 2).toString() === 'PK');
  check('reports: PDF export', pdf.status === 200 && pdf.buf.slice(0, 5).toString() === '%PDF-');
  check('reports: CSV export with branding', csv.status === 200 && csv.buf.toString('utf8').includes('BSC Textiles'));
  check('reports: buyer without export permission cannot download', (await api('GET', '/logistics/reports/daily?location=DAV&format=csv', { token: BUYER, raw: true })).status === 403);

  // ── History, settings, legacy API ─────────────────────────────────────────
  const hist = await api('GET', '/logistics/history?location=DAV', { token: BUYER });
  const audit = await api('GET', '/logistics/history?location=DAV&kind=audit', { token: BUYER });
  check('history: events and audit trail', hist.data.length > 0 && audit.data.some((a) => a.title === 'confirm_delivery') && audit.data.some((a) => a.title === 'upload_document'));
  const setOk = await api('PUT', '/logistics/settings', { token: ADMIN, body: { delayGraceDays: 1, notifyEvents: { in_transit: false } } });
  check('settings: admin saves, buyer refused', setOk.status === 200 && setOk.data.delayGraceDays === 1 && setOk.data.notifyEvents.in_transit === false
    && (await api('PUT', '/logistics/settings', { token: BUYER, body: { delayGraceDays: 2 } })).status === 403);
  await api('PUT', '/logistics/settings', { token: ADMIN, body: { delayGraceDays: 0, notifyEvents: { in_transit: true } } });
  const legacy = await api('GET', '/lr/shipments', { token: RECEIVER });
  check('legacy /api/lr/shipments: DVG receiver now sees DAV shipments (scope bug fixed)', legacy.status === 200 && legacy.json.shipments.some((s) => s.id === tid));
  const poView = (await api('GET', `/purchase-orders/${poId}`, { token: PM })).data;
  check('PO detail shows linked LR shipments', poView.lrTracking?.length >= 2);
} catch (e) {
  failed.push(`crash: ${e.message}`);
  console.error(e);
  console.error(log.slice(-2500));
} finally {
  console.log(`\n=== LOGISTICS E2E RESULT: ${passed} passed, ${failed.length} failed ===`);
  if (failed.length) console.log(failed.map((f) => ` - ${f}`).join('\n'));
  server.kill(); mock.close();
  await pool.end?.().catch?.(() => {});
  process.exit(failed.length ? 1 : 0);
}
