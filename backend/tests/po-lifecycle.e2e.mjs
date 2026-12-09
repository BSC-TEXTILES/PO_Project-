// Purchase-order lifecycle E2E — boots the API on MySQL (DB_* env / backend/.env)
// and drives one order through the full workflow plus every PO operation:
//   create → reject (with reason) → resubmit → approve → issue → supplier
//   confirmation → remarks → partial receipt → duplicate → cancel rules,
//   status summary / filters, Excel + CSV export permissions, attachment rights.
//   node tests/po-lifecycle.e2e.mjs
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.PO_E2E_PORT || '4405';
const BASE = `http://localhost:${PORT}/api`;
const { query, pool } = await import('../src/config/db.js');

let passed = 0; const failed = [];
const check = (name, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✔ ${name}`); } else { failed.push(name); console.log(`  ✘ ${name} ${extra}`); }
};

const server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
process.on('exit', () => server.kill());
let up = false;
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${BASE}/health`)).ok; } catch { await sleep(300); } }
if (!up) { console.error(`server did not boot\n${log.slice(-1500)}`); process.exit(1); }

async function api(method, p, { token, body, form, raw } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  if (raw) return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
  let json = null; try { json = await r.json(); } catch { /* 204 */ }
  return { status: r.status, json, data: json?.data };
}
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;

try {
  const ADMIN = await login('admin@bsc.local', 'Admin@123');
  const PM = await login('pm.dvg@bsc.local', 'PM@12345');
  const BUYER = await login('buyer.dvg@bsc.local', 'PE@12345');
  const RECEIVER = await login('receiver.dvg@bsc.local', 'RC@12345');
  const VIEWER = await login('viewer@bsc.local', 'VW@12345');
  check('login: admin, manager, buyer, receiver and viewer accounts authenticate', [ADMIN, PM, BUYER, RECEIVER, VIEWER].every(Boolean));

  const shirts = (await query("SELECT id, department_id FROM sections WHERE code = 'MEN-SHIRTS'")).rows[0];
  const dvg = (await query("SELECT id FROM divisions WHERE code = 'DVG'")).rows[0].id;
  const supplier = (await query("SELECT id FROM suppliers WHERE code = 'SUP-001'")).rows[0].id;
  const shirt = (await query("SELECT id, name FROM products WHERE sku = 'LVS-FS-001'")).rows[0];
  const sizeM = (await query("SELECT z.id FROM sizes z JOIN sections s ON s.sizing_method_id = z.size_method_id WHERE s.code='MEN-SHIRTS' AND z.label='M'")).rows[0].id;
  const header = { divisionId: dvg, departmentId: shirts.department_id, sectionId: shirts.id, supplierId: supplier, taxScheme: 'GST_INTRA', expectedDeliveryDate: '2020-01-15' };
  const line = { productId: shirt.id, purchasePrice: 500, marginPercent: 10, quantities: [{ sizeId: sizeM, quantity: 10 }] };

  const sumBefore = (await api('GET', '/purchase-orders/summary', { token: ADMIN })).data;
  check('summary: returns numeric status counters', sumBefore && typeof sumBefore.total === 'number' && 'overdue' in sumBefore && 'total_value' in sumBefore, JSON.stringify(sumBefore));

  // ---------- create (multi-line, server-calculated) ----------
  const created = await api('POST', '/purchase-orders', { token: BUYER, body: { ...header, idempotencyKey: crypto.randomUUID(), lines: [line, { ...line, purchasePrice: 400 }] } });
  check('create: buyer creates a two-line draft PO', created.status === 201 && created.data?.status === 'draft', JSON.stringify(created.json).slice(0, 300));
  const poId = created.data.id;
  const detail0 = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('create: subtotal = Σ lines (server-side calculation)', detail0.items.length === 2
    && Math.abs(Number(detail0.subtotal) - detail0.items.reduce((a, i) => a + Number(i.line_total), 0)) < 0.01);
  check('create: grand total includes GST', Number(detail0.grand_total) > Number(detail0.subtotal));

  // ---------- edit draft: header fields persist, bad input refused ----------
  const loc = (await query("SELECT id FROM locations WHERE status <> 'archived' LIMIT 1")).rows[0];
  const edit = await api('PUT', `/purchase-orders/${poId}`, { token: BUYER, body: { ...header, locationId: loc?.id, paymentTerms: 'net_60', deliveryTerms: 'Door delivery', lines: [line, { ...line, purchasePrice: 400 }] } });
  check('edit: draft saves delivery location, payment and shipping terms', edit.status === 200, JSON.stringify(edit.json).slice(0, 200));
  const afterEdit = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('edit: values are stored', afterEdit.payment_terms === 'net_60' && afterEdit.delivery_terms === 'Door delivery' && (!loc || afterEdit.location_id === loc.id),
    JSON.stringify({ pt: afterEdit.payment_terms, dt: afterEdit.delivery_terms, loc: afterEdit.location_id }));
  check('edit: a save with no lines is refused (lines are never wiped)', (await api('PUT', `/purchase-orders/${poId}`, { token: BUYER, body: { ...header, lines: [] } })).status === 400
    && (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data.items.length === 2);
  check('edit: invalid payment terms are a 400, not a 500', (await api('PUT', `/purchase-orders/${poId}`, { token: BUYER, body: { ...header, paymentTerms: 'bogus', lines: [line] } })).status === 400);
  check('create: unknown delivery location is a 400', (await api('POST', '/purchase-orders', { token: BUYER, body: { ...header, locationId: crypto.randomUUID(), lines: [line] } })).status === 400);

  // ---------- reject → visible as rejected → resubmit ----------
  check('submit: draft goes to approval', (await api('POST', `/purchase-orders/${poId}/submit`, { token: BUYER })).status === 200);
  const rej = await api('POST', `/purchase-orders/${poId}/approval-action`, { token: ADMIN, body: { action: 'rejected', comments: 'Price too high' } });
  check('reject: rejection with a reason succeeds (approval_instances enum fix)', rej.status === 200 && rej.data?.poStatus === 'draft', JSON.stringify(rej.json));
  const afterRej = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('reject: PO records rejected_at and the reason', afterRej.rejected_at && afterRej.rejection_reason === 'Price too high');
  check('reject: approval instance stored as "rejected"', (await query('SELECT status FROM approval_instances WHERE po_id = ? ORDER BY created_at DESC LIMIT 1', [poId])).rows[0].status === 'rejected');
  const rejList = await api('GET', '/purchase-orders?rejected=1&pageSize=100', { token: ADMIN });
  check('filter: ?rejected=1 lists the rejected draft', rejList.data?.some((p) => p.id === poId));

  check('resubmit: rejected draft can be submitted again', (await api('POST', `/purchase-orders/${poId}/submit`, { token: BUYER })).status === 200);
  const afterResubmit = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('resubmit: clears the rejection flag', afterResubmit.rejected_at === null && afterResubmit.status === 'submitted');

  const pendingList = await api('GET', '/purchase-orders?status=submitted,under_review&pageSize=100', { token: ADMIN });
  check('filter: comma-separated status list (pending approval)', pendingList.data?.some((p) => p.id === poId));
  check('filter: invalid status is a 400, not a 500', (await api('GET', '/purchase-orders?status=nope', { token: ADMIN })).status === 400);

  const sendBack = await api('POST', `/purchase-orders/${poId}/approval-action`, { token: ADMIN, body: { action: 'send_back', comments: 'Fix the size split' } });
  check('send back: succeeds (approval_instances enum fix)', sendBack.status === 200, JSON.stringify(sendBack.json));
  await api('POST', `/purchase-orders/${poId}/submit`, { token: BUYER });

  // ---------- approve → issue → supplier confirmation ----------
  check('approve: buyer (no approvals.act) is refused', (await api('POST', `/purchase-orders/${poId}/approval-action`, { token: BUYER, body: { action: 'approved' } })).status === 403);
  const appr = await api('POST', `/purchase-orders/${poId}/approval-action`, { token: ADMIN, body: { action: 'approved', comments: 'ok' } });
  check('approve: PO approved', appr.data?.poStatus === 'approved', JSON.stringify(appr.json));
  check('confirm: supplier confirmation before issue is refused', (await api('POST', `/purchase-orders/${poId}/supplier-confirmation`, { token: PM, body: {} })).status === 400);
  check('issue: buyer (no po.issue) is refused', (await api('POST', `/purchase-orders/${poId}/issue`, { token: BUYER })).status === 403);
  check('issue: manager sends the PO to the supplier', (await api('POST', `/purchase-orders/${poId}/issue`, { token: PM })).status === 200);
  const conf = await api('POST', `/purchase-orders/${poId}/supplier-confirmation`, { token: PM, body: { reference: 'SO-7781' } });
  check('confirm: supplier confirmation recorded', conf.status === 200 && conf.data?.supplier_confirmed_at && conf.data.supplier_reference === 'SO-7781', JSON.stringify(conf.json));

  // ---------- overdue ----------
  const overdue = await api('GET', '/purchase-orders?overdue=1&pageSize=100', { token: ADMIN });
  check('overdue: issued PO past expected delivery is listed and flagged', overdue.data?.some((p) => p.id === poId && p.is_overdue === true));

  // ---------- remarks ----------
  const rm = await api('POST', `/purchase-orders/${poId}/remarks`, { token: BUYER, body: { body: 'Supplier promised dispatch Friday' } });
  check('remarks: internal remark saved', rm.status === 201 && rm.data?.body === 'Supplier promised dispatch Friday' && rm.data.author_name);
  check('remarks: empty remark refused', (await api('POST', `/purchase-orders/${poId}/remarks`, { token: BUYER, body: { body: '  ' } })).status === 400);
  const withRemarks = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('remarks: returned with the PO detail', withRemarks.internalRemarks?.length === 1);
  check('remarks: PO header remarks text is not overwritten', typeof withRemarks.remarks !== 'object' || withRemarks.remarks === null);
  check('history: timeline holds create/submit/reject/approve/issue/supplier_confirmed/remark',
    ['create', 'submit', 'reject', 'approve', 'issue', 'supplier_confirmed', 'remark'].every((a) => withRemarks.timeline.some((t) => t.title === a)),
    JSON.stringify(withRemarks.timeline.map((t) => t.title)));

  // ---------- partial receipt → cancel refused ----------
  const pending = (await api('GET', `/receipts/pending/${poId}`, { token: RECEIVER })).data;
  const rc = await api('POST', '/receipts', { token: RECEIVER, body: { poId, invoiceNumber: 'INV-E2E', lines: [{ poItemId: pending[0].po_item_id, receivedQty: 4 }], post: true } });
  check('receipt: partial goods receipt posted', rc.status === 201 && rc.data?.status === 'posted', JSON.stringify(rc.json).slice(0, 200));
  const afterRc = (await api('GET', `/purchase-orders/${poId}`, { token: BUYER })).data;
  check('receipt: PO moves to partially_received and accepted qty is reconciled', afterRc.status === 'partially_received'
    && afterRc.items.some((i) => Number(i.accepted_qty) === 4));
  const cancelReceived = await api('POST', `/purchase-orders/${poId}/cancel`, { token: PM, body: { reason: 'test' } });
  check('cancel: refused once goods were received', cancelReceived.status === 400, JSON.stringify(cancelReceived.json));

  // ---------- duplicate ----------
  const dup = await api('POST', `/purchase-orders/${poId}/duplicate`, { token: BUYER });
  check('duplicate: creates a new draft with a new PO number', dup.status === 201 && dup.data?.status === 'draft' && dup.data.po_number !== created.data.po_number && dup.data.duplicated_from_id === poId, JSON.stringify(dup.json).slice(0, 300));
  const dupDetail = (await api('GET', `/purchase-orders/${dup.data.id}`, { token: BUYER })).data;
  check('duplicate: lines, size quantities and totals copied', dupDetail.items.length === 2
    && dupDetail.items.every((i) => Number(i.total_quantity) === 10) && Number(dupDetail.grand_total) === Number(afterRc.grand_total));
  check('duplicate: copied line taxes point at the copy\'s own lines',
    Number((await query(`SELECT COUNT(*) n FROM purchase_order_taxes t LEFT JOIN purchase_order_items i ON i.id = t.po_item_id
      WHERE t.po_id = ? AND t.po_item_id IS NOT NULL AND (i.po_id IS NULL OR i.po_id <> t.po_id)`, [dup.data.id])).rows[0].n) === 0);
  check('duplicate: receipts are not copied', dupDetail.receipts.length === 0 && dupDetail.items.every((i) => Number(i.accepted_qty) === 0));
  check('duplicate: viewer (no po.create) is refused', (await api('POST', `/purchase-orders/${poId}/duplicate`, { token: VIEWER })).status === 403);

  // ---------- cancel ----------
  check('cancel: buyer (no po.cancel) is refused', (await api('POST', `/purchase-orders/${dup.data.id}/cancel`, { token: BUYER, body: { reason: 'x' } })).status === 403);
  check('cancel: reason is mandatory', (await api('POST', `/purchase-orders/${dup.data.id}/cancel`, { token: PM, body: {} })).status === 400);
  const cancel = await api('POST', `/purchase-orders/${dup.data.id}/cancel`, { token: PM, body: { reason: 'Duplicate order' } });
  check('cancel: manager cancels the draft', cancel.status === 200);
  const cancelled = (await api('GET', `/purchase-orders/${dup.data.id}`, { token: PM })).data;
  check('cancel: status, actor and reason stored', cancelled.status === 'cancelled' && cancelled.cancel_reason === 'Duplicate order' && cancelled.cancelled_by_name);
  check('cancel: a cancelled PO cannot be cancelled again', (await api('POST', `/purchase-orders/${dup.data.id}/cancel`, { token: PM, body: { reason: 'again' } })).status === 400);
  check('cancel: a cancelled PO cannot be submitted', (await api('POST', `/purchase-orders/${dup.data.id}/submit`, { token: BUYER })).status === 400);

  // ---------- summary reflects every change ----------
  const sumAfter = (await api('GET', '/purchase-orders/summary', { token: ADMIN })).data;
  check('summary: total grew by 2 and cancelled by 1', sumAfter.total === sumBefore.total + 2 && sumAfter.cancelled === sumBefore.cancelled + 1, JSON.stringify({ sumBefore, sumAfter }));
  check('summary: partially_received and overdue counted', sumAfter.partially_received >= 1 && sumAfter.overdue >= 1);
  check('summary: cancelled orders excluded from total value',
    Math.abs((sumAfter.total_value - sumBefore.total_value) - Number(afterRc.grand_total)) < 0.01, `${sumBefore.total_value} → ${sumAfter.total_value}`);
  const sumBuyer = (await api('GET', '/purchase-orders/summary', { token: BUYER })).data;
  check('summary: scoped per user (buyer sees ≤ admin)', sumBuyer.total <= sumAfter.total);

  const rep = (await api('GET', '/reports/dashboard', { token: ADMIN })).json;
  const repKpis = rep?.data?.kpis || rep?.kpis || rep?.data;
  check('reports: dashboard total value matches the PO summary (cancelled excluded)',
    repKpis && Math.abs(Number(repKpis.total_value) - sumAfter.total_value) < 0.01, `${repKpis?.total_value} vs ${sumAfter.total_value}`);

  // ---------- search ----------
  const s1 = await api('GET', `/purchase-orders?search=${encodeURIComponent(shirt.name.slice(0, 6))}&pageSize=100`, { token: ADMIN });
  check('search: register matches a product name on the order', s1.data?.some((p) => p.id === poId));
  const g = await api('GET', `/search?q=${encodeURIComponent(created.data.po_number)}`, { token: BUYER });
  check('global search: finds the PO by number', g.data?.purchaseOrders?.some((p) => p.id === poId) && Array.isArray(g.data.locations));

  // ---------- exports ----------
  const xlsx = await api('GET', '/purchase-orders/export/xlsx', { token: PM, raw: true });
  check('export: Excel workbook for users with reports.export', xlsx.status === 200 && xlsx.buf.slice(0, 2).toString() === 'PK', `${xlsx.status}`);
  check('export: bulk Excel refused without reports.export', (await api('GET', '/purchase-orders/export/xlsx', { token: BUYER, raw: true })).status === 403);
  check('export: bulk CSV refused without reports.export', (await api('GET', '/purchase-orders/export/csv', { token: BUYER, raw: true })).status === 403);
  const pdf = await api('GET', `/purchase-orders/${poId}/export/pdf`, { token: BUYER, raw: true });
  check('export: single-PO PDF', pdf.status === 200 && pdf.buf.slice(0, 4).toString() === '%PDF');

  // ---------- attachments ----------
  const fd = new FormData(); fd.append('files', new Blob(['quote'], { type: 'text/plain' }), 'quote.txt');
  check('attachments: viewer (read-only) cannot upload', (await api('POST', `/purchase-orders/${poId}/attachments`, { token: VIEWER, form: fd })).status === 403);
  const fd2 = new FormData(); fd2.append('files', new Blob(['quote'], { type: 'text/plain' }), 'quote.txt');
  const att = await api('POST', `/purchase-orders/${poId}/attachments`, { token: BUYER, form: fd2 });
  check('attachments: buyer uploads a document', att.status === 201 && att.data?.length === 1, JSON.stringify(att.json).slice(0, 200));
  check('attachments: listed on the PO', (await api('GET', `/purchase-orders/${poId}/attachments`, { token: VIEWER })).data?.length === 1);
  check('attachments: other user without approvals.act cannot delete', (await api('DELETE', `/attachments/${att.data[0].id}`, { token: RECEIVER })).status === 403);
  check('attachments: uploader can delete', (await api('DELETE', `/attachments/${att.data[0].id}`, { token: BUYER })).status === 204);
} catch (e) {
  failed.push(`crashed: ${e.stack}`);
  console.log(`  ✘ crashed: ${e.stack}`);
}

console.log(`\n=== PO LIFECYCLE E2E RESULT: ${passed} passed, ${failed.length} failed ===`);
if (failed.length) console.log(log.split('\n').filter((l) => /Error|SQL|\[ERROR\]/.test(l)).slice(-25).join('\n'));
server.kill();
await pool.end();
process.exit(failed.length ? 1 : 0);
