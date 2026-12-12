import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query, withTransaction, newId } from '../config/db.js';
import { authenticate, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { ApiError, badRequest, notFoundError, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import { str } from '../utils/sourcing.js';

// Internal administration of vendor portal accounts and vendor capabilities
// (which drive enquiry eligibility). Vendor passwords are only ever stored as
// bcrypt hashes; they are never returned.
const r = Router();
r.use(authenticate);
const MANAGE = requirePermission('vendors.manage');
const roleOf = (req) => req.user.roles.join(',');

function strongPassword(p) {
  return typeof p === 'string' && p.length >= 8 && /[A-Za-z]/.test(p) && /\d/.test(p);
}

r.get('/', MANAGE, ah(async (req, res) => {
  const params = [];
  let where = '';
  if (req.query.supplierId) { params.push(String(req.query.supplierId)); where = `WHERE vu.supplier_id = $1`; }
  const { rows } = await query(
    `SELECT vu.id, vu.supplier_id, vu.email, vu.full_name, vu.mobile, vu.status, vu.last_login_at, vu.locked_until, vu.created_at,
            s.code AS supplier_code, s.company_name AS supplier_name
       FROM vendor_users vu JOIN suppliers s ON s.id = vu.supplier_id ${where}
      ORDER BY s.company_name, vu.full_name`, params);
  res.json({ data: rows });
}));

r.post('/', MANAGE, ah(async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 255)?.toLowerCase();
  const fullName = str(b.fullName, 160);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter a valid email address');
  if (!fullName) throw badRequest('Name is required');
  if (!strongPassword(b.password)) throw badRequest('The initial password needs at least 8 characters with letters and numbers');
  const { rows: [sup] } = await query(`SELECT id, company_name, status FROM suppliers WHERE id = $1`, [b.supplierId || null]);
  if (!sup) throw badRequest('Supplier not found');
  if (sup.status !== 'active') throw badRequest('The supplier is not active');
  const id = newId();
  try {
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO vendor_users (id, supplier_id, email, full_name, mobile, password_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, sup.id, email, fullName, str(b.mobile, 30), await bcrypt.hash(b.password, 10), req.user.id]);
      await logAudit(client, {
        userId: req.user.id, role: roleOf(req), actionType: 'vendor_user_created', entityType: 'vendor_user', entityId: id,
        afterValue: { supplier: sup.company_name, email, full_name: fullName },
      });
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new ApiError(409, 'A vendor account with this email already exists');
    throw e;
  }
  res.status(201).json({ data: { id, email, fullName, supplierId: sup.id } });
}));

r.patch('/:id', MANAGE, ah(async (req, res) => {
  const b = req.body || {};
  const out = await withTransaction(async (client) => {
    const { rows: [vu] } = await client.query(`SELECT * FROM vendor_users WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!vu) throw notFoundError('Vendor account not found');
    const next = {
      full_name: b.fullName !== undefined ? str(b.fullName, 160) : vu.full_name,
      mobile: b.mobile !== undefined ? str(b.mobile, 30) : vu.mobile,
      status: b.status !== undefined ? b.status : vu.status,
    };
    if (!next.full_name) throw badRequest('Name is required');
    if (!['active', 'inactive'].includes(next.status)) throw badRequest('status must be active or inactive');
    await client.query(`UPDATE vendor_users SET full_name=$2, mobile=$3, status=$4, failed_attempts = IF($4='active', 0, failed_attempts), locked_until = IF($4='active', NULL, locked_until) WHERE id=$1`,
      [vu.id, next.full_name, next.mobile, next.status]);
    if (next.status !== 'active') {
      await client.query(`UPDATE vendor_sessions SET logout_at = UTC_TIMESTAMP(6) WHERE vendor_user_id = $1 AND logout_at IS NULL`, [vu.id]);
    }
    await logAudit(client, {
      userId: req.user.id, role: roleOf(req), actionType: 'vendor_user_updated', entityType: 'vendor_user', entityId: vu.id,
      beforeValue: { full_name: vu.full_name, mobile: vu.mobile, status: vu.status }, afterValue: next,
    });
    return next;
  });
  res.json({ data: out });
}));

r.post('/:id/reset-password', MANAGE, ah(async (req, res) => {
  if (!strongPassword(req.body?.password)) throw badRequest('The new password needs at least 8 characters with letters and numbers');
  await withTransaction(async (client) => {
    const { rows: [vu] } = await client.query(`SELECT id FROM vendor_users WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!vu) throw notFoundError('Vendor account not found');
    await client.query(`UPDATE vendor_users SET password_hash = $2, failed_attempts = 0, locked_until = NULL WHERE id = $1`, [vu.id, await bcrypt.hash(req.body.password, 10)]);
    await client.query(`UPDATE vendor_sessions SET logout_at = UTC_TIMESTAMP(6) WHERE vendor_user_id = $1 AND logout_at IS NULL`, [vu.id]);
    await logAudit(client, { userId: req.user.id, role: roleOf(req), actionType: 'vendor_password_reset', entityType: 'vendor_user', entityId: vu.id });
  });
  res.json({ ok: true });
}));

// ─── Capabilities (eligibility for enquiries) ───────────────────────────────
r.get('/capabilities/:supplierId', requireAnyPermission(['vendors.manage', 'requisitions.publish']), ah(async (req, res) => {
  const { rows: [s] } = await query(`SELECT id, company_name, is_approved FROM suppliers WHERE id = $1`, [req.params.supplierId]);
  if (!s) throw notFoundError('Supplier not found');
  const { rows } = await query(
    `SELECT c.id, c.section_id, c.category_id, c.keyword, c.delivers_to, sec.name AS section_name, cat.name AS category_name
       FROM supplier_capabilities c LEFT JOIN sections sec ON sec.id = c.section_id LEFT JOIN categories cat ON cat.id = c.category_id
      WHERE c.supplier_id = $1 ORDER BY c.created_at`, [s.id]);
  res.json({ data: { supplier: s, capabilities: rows } });
}));

r.put('/capabilities/:supplierId', MANAGE, ah(async (req, res) => {
  const list = Array.isArray(req.body?.capabilities) ? req.body.capabilities.slice(0, 100) : [];
  const out = await withTransaction(async (client) => {
    const { rows: [s] } = await client.query(`SELECT id, company_name, is_approved FROM suppliers WHERE id = $1 FOR UPDATE`, [req.params.supplierId]);
    if (!s) throw notFoundError('Supplier not found');
    const { rows: before } = await client.query(`SELECT section_id, category_id, keyword FROM supplier_capabilities WHERE supplier_id = $1`, [s.id]);
    const clean = list.map((c) => ({ sectionId: c.sectionId || null, categoryId: c.categoryId || null, keyword: str(c.keyword, 120), deliversTo: str(c.deliversTo, 40) }))
      .filter((c) => c.sectionId || c.categoryId || c.keyword);
    for (const c of clean) {
      if (c.sectionId && !(await client.query(`SELECT 1 FROM sections WHERE id = $1`, [c.sectionId])).rows.length) throw badRequest('Unknown collection');
      if (c.categoryId && !(await client.query(`SELECT 1 FROM categories WHERE id = $1`, [c.categoryId])).rows.length) throw badRequest('Unknown category');
    }
    await client.query(`DELETE FROM supplier_capabilities WHERE supplier_id = $1`, [s.id]);
    for (const c of clean) {
      await client.query(`INSERT INTO supplier_capabilities (id, supplier_id, section_id, category_id, keyword, delivers_to) VALUES ($1,$2,$3,$4,$5,$6)`,
        [newId(), s.id, c.sectionId, c.categoryId, c.keyword, c.deliversTo]);
    }
    let approved = Number(s.is_approved);
    if (req.body?.isApproved !== undefined) {
      approved = req.body.isApproved ? 1 : 0;
      await client.query(`UPDATE suppliers SET is_approved = $2 WHERE id = $1`, [s.id, approved]);
    }
    await logAudit(client, {
      userId: req.user.id, role: roleOf(req), actionType: 'vendor_capabilities_updated', entityType: 'supplier', entityId: s.id,
      beforeValue: { capabilities: before, is_approved: Number(s.is_approved) }, afterValue: { capabilities: clean, is_approved: approved },
    });
    return { capabilities: clean.length, isApproved: !!approved };
  });
  res.json({ data: out });
}));

// Vendor portal activity (append-only), for auditors and vendor administrators.
r.get('/activity', requireAnyPermission(['audit.view', 'vendors.manage']), ah(async (req, res) => {
  const params = [];
  let where = '';
  if (req.query.supplierId) { params.push(String(req.query.supplierId)); where = 'WHERE v.supplier_id = $1'; }
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const { rows } = await query(
    `SELECT v.id, v.created_at, v.action_type, v.entity_type, v.entity_id, v.before_value, v.after_value, v.reason, v.ip_address, v.user_agent,
            vu.full_name AS vendor_user, vu.email AS vendor_email, s.company_name AS supplier_name
       FROM vendor_audit_logs v JOIN suppliers s ON s.id = v.supplier_id LEFT JOIN vendor_users vu ON vu.id = v.vendor_user_id
       ${where} ORDER BY v.created_at DESC LIMIT ${limit}`, params);
  res.json({ data: rows });
}));

export default r;
