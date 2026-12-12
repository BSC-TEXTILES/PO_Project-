// Sourcing workflow acceptance test (requisition → payment) on a real MySQL
// database. Boots the API, then drives the scenario from the specification:
//   a purchaser requests 500 men's white formal shirts; the enquiry is
//   published; three vendors quote independently; the purchaser compares and
//   recommends (split award, reason for not choosing the lowest price); the
//   recommendation goes through the configured approval hierarchy (with a
//   clarification round); POs are generated from the approved quotations; the
//   vendor acknowledges and dispatches; goods are partially received with
//   rejections; the invoice is three-way matched and paid. Security checks run
//   alongside: vendor isolation, token separation, self-approval, RBAC.
//
//   DB_* env → throwaway database.   node tests/sourcing.e2e.mjs
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.env.SOURCING_E2E_PORT || '4407';
const BASE = `http://localhost:${PORT}/api`;
const { query, pool } = await import('../src/config/db.js');

let passed = 0; const failed = [];
const check = (name, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✔ ${name}`); } else { failed.push(name); console.log(`  ✘ ${name} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`); }
};

const server = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env: { ...process.env, PORT, DEMO_MODE: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
process.on('exit', () => server.kill());
let up = false;
for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(`${BASE}/health`)).ok; } catch { await sleep(300); } }
if (!up) { console.error(`server did not boot\n${log.slice(-2000)}`); process.exit(1); }

async function api(method, p, { token, body } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, json, data: json?.data };
}
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;
const vlogin = async (email, password) => (await api('POST', '/vendor-portal/auth/login', { body: { email, password } })).json?.token;
const msg = (r) => `${r.status} ${JSON.stringify(r.json?.error || r.json?.message || r.json).slice(0, 300)}`;
// Supplier invoice numbers are unique per supplier: make them unique per run so the suite can be re-run.
const SINV = `SINV-${Date.now().toString(36).toUpperCase()}`;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

try {
  const ADMIN = await login('admin@bsc.local', 'Admin@123');
  const PM = await login('pm.dvg@bsc.local', 'PM@12345');
  const BUYER = await login('buyer.dvg@bsc.local', 'PE@12345');
  const RECEIVER = await login('receiver.dvg@bsc.local', 'RC@12345');
  const VIEWER = await login('viewer@bsc.local', 'VW@12345');
  const FINANCE = await login('finance@bsc.local', 'FN@12345');
  const APPROVER = await login('approver.dvg@bsc.local', 'AP@12345');
  const V1 = await vlogin('vendor1@demo.local', 'Vendor@123');
  const V2 = await vlogin('vendor2@demo.local', 'Vendor@123');
  const V3 = await vlogin('vendor3@demo.local', 'Vendor@123');
  check('login: internal roles (admin, manager, buyer, receiver, viewer, finance, approver) sign in',
    [ADMIN, PM, BUYER, RECEIVER, VIEWER, FINANCE, APPROVER].every(Boolean));
  check('login: three vendor portal accounts sign in', [V1, V2, V3].every(Boolean));

  // ── Token separation ──
  check('security: vendor token is rejected by the internal API', (await api('GET', '/purchase-orders', { token: V1 })).status === 401);
  check('security: internal token is rejected by the vendor portal', (await api('GET', '/vendor-portal/dashboard', { token: BUYER })).status === 401);
  check('security: wrong vendor password gives the same message as unknown email',
    (await api('POST', '/vendor-portal/auth/login', { body: { email: 'vendor1@demo.local', password: 'nope' } })).json?.error?.message
    === (await api('POST', '/vendor-portal/auth/login', { body: { email: 'nobody@demo.local', password: 'nope' } })).json?.error?.message);

  const dvg = (await query("SELECT id FROM divisions WHERE code = 'DVG'")).rows[0].id;
  const shirts = (await query("SELECT id, department_id FROM sections WHERE code = 'MEN-SHIRTS'")).rows[0];
  const shirt = (await query("SELECT id, name FROM products WHERE sku = 'LVS-FS-001'")).rows[0];
  const sups = Object.fromEntries((await query("SELECT code, id FROM suppliers WHERE code IN ('SUP-001','SUP-002','SUP-003')")).rows.map((x) => [x.code, x.id]));

  // ── 1. Requisition ──
  const prBody = {
    title: "Men's White Formal Shirts", divisionId: dvg, sectionId: shirts.id, requiredBy: inDays(30),
    budgetAmount: 400000, enquiryType: 'broadcast', preferredSupplierIds: [sups['SUP-001'], sups['SUP-002'], sups['SUP-003']],
    remarks: 'Summer formal range', idempotencyKey: crypto.randomUUID(),
    items: [{ productId: shirt.id, productName: "Men's White Formal Shirt", productType: 'Shirt', brandName: 'House brand',
      specifications: '100% cotton, full sleeve, regular fit', qualitySpecs: 'GSM 120, colour fast', colour: 'White',
      sizeLabel: 'M', quantity: 500, unit: 'pcs', targetPrice: 600 }],
  };
  check('rbac: viewer cannot create a requisition', (await api('POST', '/requisitions', { token: VIEWER, body: prBody })).status === 403);
  const created = await api('POST', '/requisitions', { token: BUYER, body: prBody });
  check('requisition: buyer creates PR for 500 shirts', created.status === 201 && /^PR-DVG-\d{4}-\d{5}$/.test(created.data?.pr_number), msg(created));
  const prId = created.data.id;
  const replay = await api('POST', '/requisitions', { token: BUYER, body: prBody });
  check('requisition: replaying the same idempotency key returns the same PR (no duplicate)', replay.data?.id === prId && replay.json?.created === false);

  check('requisition: buyer cannot publish (needs requisitions.publish)', (await api('POST', `/requisitions/${prId}/publish`, { token: BUYER, body: {} })).status === 403);
  check('requisition: buyer submits', (await api('POST', `/requisitions/${prId}/submit`, { token: BUYER, body: {} })).data?.status === 'submitted');
  const stale = await api('POST', `/requisitions/${prId}/publish`, { token: PM, body: { rowVersion: 1 } });
  check('concurrency: publishing with a stale rowVersion is a 409', stale.status === 409, msg(stale));

  // ── 2. Enquiry distribution ──
  const pub = await api('POST', `/requisitions/${prId}/publish`, { token: PM, body: { quoteDeadline: new Date(Date.now() + 5 * 86400000).toISOString() } });
  check('enquiry: manager publishes, the three vendors are invited', pub.status === 200 && ['SUP-001', 'SUP-002', 'SUP-003'].every((c) => pub.data.invited.some((v) => v.id === sups[c])), msg(pub));

  const inv = {};
  for (const [name, tok] of [['V1', V1], ['V2', V2], ['V3', V3]]) {
    const list = await api('GET', '/vendor-portal/enquiries?status=open', { token: tok });
    inv[name] = list.data?.find((e) => e.requisition_id === prId)?.invitation_id;
  }
  check('vendor dashboard: each invited vendor sees the enquiry', inv.V1 && inv.V2 && inv.V3);
  const detail = await api('GET', `/vendor-portal/enquiries/${inv.V1}`, { token: V1 });
  const raw = JSON.stringify(detail.json);
  check('vendor isolation: enquiry hides budget, target price and the requester', detail.status === 200 && !raw.includes('budget') && !raw.includes('target_price') && !raw.includes('400000') && !raw.includes('created_by'));
  check('vendor isolation: a vendor cannot open another vendor\'s invitation', (await api('GET', `/vendor-portal/enquiries/${inv.V2}`, { token: V1 })).status === 404);
  const itemId = detail.data.items[0].id;

  // ── 3. Three independent quotations ──
  const quote = (unitPrice, discountPercent, extra = {}) => ({
    paymentTerms: 'net_30', creditDays: 30, leadTimeDays: 10, expectedDispatchDate: inDays(12), validUntil: inDays(20),
    freight: 2000, otherCharges: 0, remarks: 'Ex-works',
    items: [{ requisitionItemId: itemId, offeredProductName: "Men's White Formal Shirt", brand: 'House brand',
      offeredQuantity: 500, unitPrice, discountPercent, taxPercent: 5, availableStock: 500, moq: 100, ...extra }],
  });
  const d1 = await api('PUT', `/vendor-portal/enquiries/${inv.V1}/quotation`, { token: V1, body: quote(620, 5) });
  check('quotation: vendor 1 saves a draft (server computes totals)', d1.status === 200 && Number(d1.data.grand_total) === Math.round((620 * 500 * 0.95 * 1.05 + 2000) * 100) / 100, msg(d1));
  const s1 = await api('POST', `/vendor-portal/enquiries/${inv.V1}/quotation/submit`, { token: V1, body: {} });
  check('quotation: vendor 1 submits (version 1)', s1.data?.status === 'submitted' && s1.data?.version === 1, msg(s1));
  check('quotation: submitting the same version twice is refused', (await api('POST', `/vendor-portal/enquiries/${inv.V1}/quotation/submit`, { token: V1, body: {} })).status === 409);
  const s2 = await api('POST', `/vendor-portal/enquiries/${inv.V2}/quotation/submit`, { token: V2, body: quote(600, 0) });
  check('quotation: vendor 2 saves and submits in one step', s2.data?.status === 'submitted', msg(s2));
  const s3 = await api('POST', `/vendor-portal/enquiries/${inv.V3}/quotation/submit`, { token: V3, body: quote(610, 2, { offeredQuantity: 300, availableStock: 300 }) });
  check('quotation: vendor 3 submits for 300 pieces', s3.data?.status === 'submitted', msg(s3));
  check('vendor isolation: vendor 1 cannot read vendor 2\'s quotation', (await api('GET', `/vendor-portal/quotations/${s2.data.id}`, { token: V1 })).status === 404);
  const bad = await api('PUT', `/vendor-portal/enquiries/${inv.V2}/quotation`, { token: V2, body: quote(-5, 0) });
  check('validation: a negative unit price is rejected', bad.status === 400);

  // Revision: buyer asks vendor 2 to revise; vendor 2 lowers the price → version 2.
  const revReq = await api('POST', `/requisitions/${prId}/quotations/${s2.data.id}/request-revision`, { token: BUYER, body: { note: 'Please sharpen the price' } });
  check('revision: purchaser requests a revision', revReq.data?.status === 'revision_requested', msg(revReq));
  const v2dash = await api('GET', '/vendor-portal/dashboard', { token: V2 });
  check('vendor dashboard: revision request is counted', v2dash.data?.counts?.revision_requests === 1);
  const s2b = await api('POST', `/vendor-portal/enquiries/${inv.V2}/quotation/submit`, { token: V2, body: quote(595, 0) });
  check('revision: vendor 2 re-submits as version 2 and keeps both versions', s2b.data?.version === 2 && s2b.data?.versions?.length === 2, msg(s2b));

  // ── 4. Comparison ──
  check('rbac: viewer cannot see the price comparison', (await api('GET', `/requisitions/${prId}/comparison`, { token: VIEWER })).status === 403);
  const viewerDetail = await api('GET', `/requisitions/${prId}`, { token: VIEWER });
  check('rbac: viewer sees quotations without prices', viewerDetail.status === 200 && viewerDetail.data.quotations.length === 3 && viewerDetail.data.quotations.every((q) => q.grand_total === undefined));
  const cmp = await api('GET', `/requisitions/${prId}/comparison`, { token: BUYER });
  const offers = cmp.data?.rows?.[0]?.offers || [];
  const o = (sid) => offers.find((x) => x.supplierId === sid);
  check('comparison: three offers with net prices, lowest flagged on vendor 1 (₹589)',
    offers.length === 3 && o(sups['SUP-001']).netUnitPrice === 589 && o(sups['SUP-001']).isLowest && !o(sups['SUP-002']).isLowest, offers.map((x) => [x.supplierName, x.netUnitPrice, x.isLowest]));
  check('comparison: shows stock, delivery, payment terms and validity', offers.every((x) => x.availableStock !== undefined && x.expectedDispatchDate && x.paymentTerms === 'net_30' && x.validUntil));

  // ── 5. Recommendation (split; reason required for the non-lowest vendor) ──
  const alloc = (sid, quantity, reason) => ({ requisitionItemId: itemId, quotationItemId: o(sups[sid]).quotationItemId, quantity, reason });
  const noReason = await api('POST', `/requisitions/${prId}/recommend`, { token: BUYER, body: { allocations: [alloc('SUP-002', 300), alloc('SUP-001', 200)] } });
  check('recommend: choosing a non-lowest vendor without a reason is refused', noReason.status === 400 && /reason/i.test(noReason.json?.error?.message || ''), msg(noReason));
  const short = await api('POST', `/requisitions/${prId}/recommend`, { token: BUYER, body: { allocations: [alloc('SUP-001', 200)] } });
  check('recommend: allocating less than the requested quantity is refused', short.status === 400);
  const over = await api('POST', `/requisitions/${prId}/recommend`, { token: BUYER, body: { allocations: [alloc('SUP-003', 500, 'test')] } });
  check('recommend: allocating more than a vendor offered is refused', over.status === 400);
  const rec = await api('POST', `/requisitions/${prId}/recommend`, { token: BUYER, body: {
    allocations: [alloc('SUP-002', 300, 'Better delivery record and stock on hand'), alloc('SUP-001', 200)], comments: 'Split to reduce supply risk' } });
  check('recommend: split award 300 + 200 recorded and routed to approval', rec.status === 200 && rec.data.status === 'recommended' && rec.data.rule && rec.data.totalValue > 100000, msg(rec));
  check('recommend: a second recommendation while one is pending is refused',
    (await api('POST', `/requisitions/${prId}/recommend`, { token: BUYER, body: { allocations: [alloc('SUP-001', 500)] } })).status === 400);

  // ── 6. Approval hierarchy (Tier 3: purchase manager → super admin) ──
  check('approval: PO generation before approval is refused', (await api('POST', `/requisitions/${prId}/generate-po`, { token: PM })).status === 400);
  check('approval: the buyer (no approvals.act) cannot approve', (await api('POST', `/requisitions/${prId}/approval-action`, { token: BUYER, body: { action: 'approved' } })).status === 403);
  check('approval: an approver whose role is not on this level is refused', (await api('POST', `/requisitions/${prId}/approval-action`, { token: APPROVER, body: { action: 'approved' } })).status === 403);
  const pmQueue = await api('GET', '/requisitions/approvals/queue', { token: PM });
  check('approval: the recommendation is in the purchase manager\'s queue', pmQueue.data?.some((q) => q.requisition_id === prId));
  check('delegation: the buyer (no approvals.act) cannot list delegates', (await api('GET', `/requisitions/${prId}/delegates`, { token: BUYER })).status === 403);
  const delegates = await api('GET', `/requisitions/${prId}/delegates`, { token: PM });
  const ids = (await query(`SELECT id, email FROM users WHERE email IN ('pm.dvg@bsc.local','buyer.dvg@bsc.local','approver.dvg@bsc.local')`)).rows;
  const idOf = (e) => ids.find((u) => u.email === e)?.id;
  check('delegation: delegates exclude the decider and the recommender, include another approver in the location',
    Array.isArray(delegates.data) && !delegates.data.some((u) => u.id === idOf('pm.dvg@bsc.local') || u.id === idOf('buyer.dvg@bsc.local'))
      && delegates.data.some((u) => u.id === idOf('approver.dvg@bsc.local')), msg(delegates));
  const clar = await api('POST', `/requisitions/${prId}/approval-action`, { token: PM, body: { action: 'clarification', comments: 'Confirm vendor 2 can deliver in 10 days' } });
  check('approval: manager asks for clarification', clar.data?.status === 'evaluation', msg(clar));
  const resub = await api('POST', `/requisitions/${prId}/resubmit`, { token: BUYER, body: { comments: 'Vendor 2 confirmed 10-day dispatch in writing' } });
  check('approval: buyer resubmits after clarification', resub.data?.status === 'recommended', msg(resub));
  const l1 = await api('POST', `/requisitions/${prId}/approval-action`, { token: PM, body: { action: 'approved', comments: 'OK' } });
  check('approval: level 1 (purchase manager) approves, moves to level 2', l1.data?.level === 2, msg(l1));
  check('approval: level 1 approver cannot also approve level 2', (await api('POST', `/requisitions/${prId}/approval-action`, { token: PM, body: { action: 'approved' } })).status === 403);
  const l2 = await api('POST', `/requisitions/${prId}/approval-action`, { token: ADMIN, body: { action: 'conditional', comments: 'Approved subject to a pre-dispatch quality check' } });
  check('approval: level 2 (super admin) gives final conditional approval', l2.data?.status === 'approved', msg(l2));

  // ── 7. PO generation from approved values only ──
  check('po: buyer (no requisitions.convert) cannot generate POs', (await api('POST', `/requisitions/${prId}/generate-po`, { token: BUYER })).status === 403);
  const gen = await api('POST', `/requisitions/${prId}/generate-po`, { token: PM });
  check('po: two POs generated (one per awarded vendor)', gen.status === 201 && gen.data.purchaseOrders.length === 2, msg(gen));
  const again = await api('POST', `/requisitions/${prId}/generate-po`, { token: PM });
  check('po: generating again returns the same POs (no duplicates)', again.data?.alreadyGenerated === true && again.data.purchaseOrders.length === 2);
  const po2Id = gen.data.purchaseOrders.find((p) => p.supplier_id === sups['SUP-002']).id;
  const po2 = await api('GET', `/purchase-orders/${po2Id}`, { token: PM });
  const line = po2.data?.items?.[0] || po2.data?.lines?.[0] || {};
  const expected = Math.round((300 * 595 * 1.05 + 2000 * (300 * 595) / (500 * 595)) * 100) / 100;
  check('po: approved price, quantity and 5% GST carried forward (₹595 × 300 + prorated freight)',
    po2.data?.status === 'approved' && Number(line.purchase_price) === 595 && Number(line.total_quantity) === 300 && Number(po2.data.grand_total) === expected,
    { status: po2.data?.status, price: line.purchase_price, qty: line.total_quantity, total: po2.data?.grand_total, expected });
  const { rows: [poRow] } = await query('SELECT requisition_id, quotation_id FROM purchase_orders WHERE id = $1', [po2Id]);
  check('po: PO is linked to its requisition and quotation', poRow.requisition_id === prId && poRow.quotation_id === s2.data.id);
  const outcomes = Object.fromEntries((await query('SELECT supplier_id, status FROM vendor_quotations WHERE requisition_id = $1', [prId])).rows.map((x) => [x.supplier_id, x.status]));
  check('po: quotation outcomes — vendors 1 and 2 won, vendor 3 lost', outcomes[sups['SUP-001']] === 'won' && outcomes[sups['SUP-002']] === 'won' && outcomes[sups['SUP-003']] === 'lost', outcomes);

  // ── 8. Issue, acknowledgement, dispatch ──
  check('vendor: an approved (not yet issued) PO is not visible to the vendor', (await api('GET', `/vendor-portal/orders/${po2Id}`, { token: V2 })).status === 404);
  check('po: manager issues the PO', (await api('POST', `/purchase-orders/${po2Id}/issue`, { token: PM })).status === 200);
  check('vendor isolation: vendor 3 cannot see vendor 2\'s PO', (await api('GET', `/vendor-portal/orders/${po2Id}`, { token: V3 })).status === 404);
  const vpo = await api('GET', `/vendor-portal/orders/${po2Id}`, { token: V2 });
  check('vendor: vendor 2 sees the issued PO with lines', vpo.status === 200 && vpo.data.items.length === 1 && !JSON.stringify(vpo.json).includes('margin'));
  const early = await api('POST', `/vendor-portal/orders/${po2Id}/dispatch`, { token: V2, body: { dispatchDate: inDays(0), lrNumber: 'LR-77' } });
  check('vendor: dispatch before acknowledgement is refused', early.status === 400);
  const ack = await api('POST', `/vendor-portal/orders/${po2Id}/acknowledge`, { token: V2, body: { reference: 'SO-2026-118' } });
  check('vendor: acknowledges the PO', ack.status === 200 && ack.data.alreadyAcknowledged === false, msg(ack));
  const disp = await api('POST', `/vendor-portal/orders/${po2Id}/dispatch`, { token: V2, body: { dispatchDate: inDays(0), lrNumber: 'LR-E2E-5521', transporterName: 'VRL Logistics', packageCount: 6, dispatchedQuantity: 300 } });
  check('vendor: records dispatch with LR number', disp.status === 201, msg(disp));
  const { rows: [poAfter] } = await query('SELECT lr_number, supplier_confirmed_at FROM purchase_orders WHERE id = $1', [po2Id]);
  check('dispatch: PO shows the vendor LR number and acknowledgement', poAfter.lr_number === 'LR-E2E-5521' && poAfter.supplier_confirmed_at);

  // ── 9. Partial goods receipt with rejections → GRN → inventory ──
  const pending = (await api('GET', `/receipts/pending/${po2Id}`, { token: RECEIVER })).data;
  const invBefore = Number((await query('SELECT COALESCE(SUM(quantity),0) AS q FROM inventory_transactions WHERE product_id = $1', [shirt.id])).rows[0].q);
  const grn = await api('POST', '/receipts', { token: RECEIVER, body: { poId: po2Id, invoiceNumber: SINV, lines: [{ poItemId: pending[0].po_item_id, receivedQty: 200, rejectedQty: 10 }], post: true } });
  check('grn: partial receipt of 200 with 10 rejected is posted', grn.status === 201 && grn.data.status === 'posted', msg(grn));
  const { rows: [poRecv] } = await query('SELECT status FROM purchase_orders WHERE id = $1', [po2Id]);
  check('grn: PO is partially received', poRecv.status === 'partially_received');
  const invAfter = Number((await query('SELECT COALESCE(SUM(quantity),0) AS q FROM inventory_transactions WHERE product_id = $1', [shirt.id])).rows[0].q);
  check('inventory: stock increased by the accepted 190', invAfter - invBefore === 190, { invBefore, invAfter });

  // ── 10. Invoice matching and payment ──
  check('rbac: buyer cannot record supplier invoices', (await api('POST', '/invoices', { token: BUYER, body: {} })).status === 403);
  const lines = await api('GET', `/invoices/po/${po2Id}/lines`, { token: FINANCE });
  const pl = lines.data?.lines?.[0];
  check('invoice: PO line shows 190 accepted, nothing invoiced, PO price ₹595', pl?.accepted_qty === 190 && pl?.invoiceable_qty === 190 && pl?.po_unit_price === 595, pl);
  const over200 = await api('POST', '/invoices', { token: FINANCE, body: { poId: po2Id, invoiceNumber: SINV, invoiceDate: inDays(0), taxAmount: 5950, items: [{ poItemId: pl.po_item_id, quantity: 200, unitPrice: 595 }] } });
  check('invoice: billing 200 when 190 were accepted is a mismatch', over200.status === 201 && over200.data.status === 'mismatch' && over200.data.match.issues.length >= 1, msg(over200));
  check('invoice: the same supplier invoice number cannot be recorded twice', (await api('POST', '/invoices', { token: FINANCE, body: { poId: po2Id, invoiceNumber: SINV, invoiceDate: inDays(0), taxAmount: 0, items: [{ poItemId: pl.po_item_id, quantity: 1, unitPrice: 595 }] } })).status === 409);
  check('invoice: approving a mismatch without a reason is refused', (await api('POST', `/invoices/${over200.data.id}/approve`, { token: FINANCE, body: {} })).status === 400);
  check('invoice: mismatched invoice is cancelled', (await api('POST', `/invoices/${over200.data.id}/cancel`, { token: FINANCE, body: { reason: 'Supplier billed rejected pieces' } })).data?.status === 'cancelled');
  const tax = Math.round(190 * 595 * 0.05 * 100) / 100;
  const good = await api('POST', '/invoices', { token: FINANCE, body: { poId: po2Id, invoiceNumber: `${SINV}-R`, invoiceDate: inDays(0), dueDate: inDays(30), taxAmount: tax, freight: 760, items: [{ poItemId: pl.po_item_id, quantity: 190, unitPrice: 595 }] } });
  check('invoice: 190 × ₹595 + 5% GST + freight matches PO and GRN', good.status === 201 && good.data.status === 'matched', msg(good));
  check('invoice: payment before approval is refused', (await api('POST', `/invoices/${good.data.id}/payments`, { token: FINANCE, body: { amount: 1000, paymentDate: inDays(0) } })).status === 400);
  check('invoice: finance approves', (await api('POST', `/invoices/${good.data.id}/approve`, { token: FINANCE, body: {} })).data?.status === 'approved');
  const total = good.data.grand_total;
  const key = crypto.randomUUID();
  const p1 = await api('POST', `/invoices/${good.data.id}/payments`, { token: FINANCE, body: { amount: 50000, paymentDate: inDays(0), mode: 'neft', referenceNo: 'UTR001', idempotencyKey: key } });
  check('payment: partial payment recorded', p1.status === 201 && p1.data.status === 'partially_paid', msg(p1));
  const p1again = await api('POST', `/invoices/${good.data.id}/payments`, { token: FINANCE, body: { amount: 50000, paymentDate: inDays(0), idempotencyKey: key } });
  check('payment: a retried payment with the same key is not recorded twice', p1again.json?.created === false);
  check('payment: paying more than outstanding is refused', (await api('POST', `/invoices/${good.data.id}/payments`, { token: FINANCE, body: { amount: total, paymentDate: inDays(0) } })).status === 400);
  const p2 = await api('POST', `/invoices/${good.data.id}/payments`, { token: FINANCE, body: { amount: Math.round((total - 50000) * 100) / 100, paymentDate: inDays(0), mode: 'rtgs' } });
  check('payment: balance paid, invoice is paid', p2.data?.status === 'paid', msg(p2));
  const vnotes = await api('GET', '/vendor-portal/notifications', { token: V2 });
  check('notifications: vendor was told about the award and the payment', vnotes.data?.some((n) => n.event_type === 'quotation_won') && vnotes.data?.some((n) => n.event_type === 'payment_recorded'));
  const v3notes = await api('GET', '/vendor-portal/notifications', { token: V3 });
  check('notifications: losing vendor is told without competitor details', v3notes.data?.some((n) => n.event_type === 'quotation_lost') && !JSON.stringify(v3notes.json).match(/595|589|Raymond|Pachaiyappa/));

  // ── 11. Workflow diagram + history ──
  const wf = await api('GET', '/workflow/summary', { token: ADMIN });
  check('workflow: 14 live stages with counts', wf.data?.length === 14 && wf.data.every((s) => typeof s.count === 'number'), wf.data?.map((s) => s.key));
  const inv1 = await api('GET', '/workflow/stage/invoices', { token: ADMIN });
  check('workflow: stage records are clickable rows', inv1.status === 200 && Array.isArray(inv1.data.rows));
  const ackStage = await api('GET', '/workflow/stage/acknowledgement', { token: ADMIN });
  const po1Id = gen.data.purchaseOrders.find((p) => p.supplier_id === sups['SUP-001']).id;
  check('workflow: an approved, not yet issued PO is in "Purchase Orders", not "Acknowledgement"',
    !ackStage.data.rows.some((x) => x.id === po1Id) && (await api('GET', '/workflow/stage/orders', { token: ADMIN })).data.rows.some((x) => x.id === po1Id));
  const fin = await api('GET', '/workflow/summary', { token: FINANCE });
  check('workflow: finance sees only the stages its permissions allow', fin.data && !fin.data.some((s) => s.key === 'comparison'));
  const chain = await api('GET', `/workflow/po/${po2Id}/chain`, { token: ADMIN });
  const acts = new Set(chain.data?.timeline?.map((t) => t.action));
  check('history: PO chain links requisition, quotation, approvals, GRN, invoice and payments',
    chain.data?.requisition?.id === prId && chain.data.quotation && chain.data.approvals.length >= 3 && chain.data.receipts.length === 1 && chain.data.invoices.length === 2 && chain.data.payments.length === 2);
  check('history: timeline holds create, publish, vendor quote, recommend, approvals, PO generation, vendor ack/dispatch, GRN, invoice, payment',
    ['create', 'publish_enquiry', 'submit_quotation', 'revise_quotation', 'recommend_vendor', 'level_approved', 'approve_conditional', 'create_from_quotation', 'issue', 'acknowledge_po', 'record_dispatch', 'invoice_recorded', 'payment_recorded'].every((a) => acts.has(a)),
    ['create', 'publish_enquiry', 'submit_quotation', 'revise_quotation', 'recommend_vendor', 'level_approved', 'approve_conditional', 'create_from_quotation', 'issue', 'acknowledge_po', 'record_dispatch', 'invoice_recorded', 'payment_recorded'].filter((a) => !acts.has(a)));
  const { rows: [aud] } = await query(`SELECT ip_address, user_agent FROM audit_logs WHERE entity_id = $1 AND action_type = 'recommend_vendor'`, [prId]);
  check('audit: rows carry IP address and device (user agent)', !!aud?.ip_address && !!aud?.user_agent, aud);
  let immutable = false;
  try { await query(`UPDATE audit_logs SET reason = 'x' WHERE entity_id = $1`, [prId]); } catch { immutable = true; }
  check('audit: audit log is append-only (UPDATE refused by the database)', immutable);

  // ── 12. Self-approval guard (separate small requisition) ──
  const pr2 = await api('POST', '/requisitions', { token: PM, body: { ...prBody, idempotencyKey: crypto.randomUUID(), title: 'Self-approval check', items: [{ ...prBody.items[0], quantity: 10 }] } });
  await api('POST', `/requisitions/${pr2.data.id}/publish`, { token: PM, body: {} });
  const inv2 = (await api('GET', '/vendor-portal/enquiries?status=open', { token: V1 })).data.find((e) => e.requisition_id === pr2.data.id).invitation_id;
  const it2 = (await api('GET', `/vendor-portal/enquiries/${inv2}`, { token: V1 })).data.items[0].id;
  await api('POST', `/vendor-portal/enquiries/${inv2}/quotation/submit`, { token: V1, body: { ...quote(500, 0), items: [{ requisitionItemId: it2, offeredQuantity: 10, unitPrice: 500, taxPercent: 5 }] } });
  const cmp2 = await api('GET', `/requisitions/${pr2.data.id}/comparison`, { token: PM });
  const rec2 = await api('POST', `/requisitions/${pr2.data.id}/recommend`, { token: PM, body: { allocations: [{ requisitionItemId: it2, quotationItemId: cmp2.data.rows[0].offers[0].quotationItemId, quantity: 10 }] } });
  check('self-approval: manager recommends a small purchase (tier 1)', rec2.data?.status === 'recommended', msg(rec2));
  const self = await api('POST', `/requisitions/${pr2.data.id}/approval-action`, { token: PM, body: { action: 'approved' } });
  check('self-approval: the recommender cannot approve it', self.status === 403 && /self-approval|recommended this/i.test(self.json?.error?.message || ''), msg(self));
  const q2 = await api('GET', '/requisitions/approvals/queue', { token: PM });
  check('self-approval: own recommendation is not in own queue', !q2.data?.some((q) => q.requisition_id === pr2.data.id));
  const del = await api('POST', `/requisitions/${pr2.data.id}/approval-action`, { token: ADMIN, body: { action: 'approved', comments: 'Approved by another approver' } });
  check('self-approval: another authorised approver can decide', del.data?.status === 'approved', msg(del));
} catch (e) {
  failed.push(`exception: ${e.stack || e.message}`);
  console.error(e);
} finally {
  console.log(`\n${passed} passed, ${failed.length} failed`);
  if (failed.length) { console.log('FAILED:\n - ' + failed.join('\n - ')); console.log(log.split('\n').filter((l) => /error|Error|→ 5\d\d/.test(l)).slice(-30).join('\n')); }
  server.kill();
  await pool.end();
  process.exit(failed.length ? 1 : 0);
}
