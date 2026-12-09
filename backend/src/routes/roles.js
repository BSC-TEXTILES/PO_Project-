import { Router } from 'express';
import { query, withTransaction, newId, fetchById } from '../config/db.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { badRequest, notFoundError, forbidden, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';

const r = Router();
r.use(authenticate, requirePermission('users.manage'));

// RBAC: defining roles and their permissions is the Administrator's decision.
const requireSuperAdmin = (req, res, next) => {
  if (req.user.isSuperAdmin || req.user.permissions?.includes('roles.manage')) return next();
  next(forbidden('Only the Administrator can manage roles and permissions'));
};

// Delegated role managers (roles.manage without Super Admin) may not escalate:
// they cannot edit a role they hold, and cannot grant a permission they lack.
// Permission ids are checked against the database, never trusted.
async function guardPermissionGrant(req, permissionIds) {
  if (!Array.isArray(permissionIds)) throw badRequest('permissionIds must be an array');
  const ids = [...new Set(permissionIds.map(String))];
  if (!ids.length) return [];
  const { rows } = await query(`SELECT id, code FROM permissions WHERE id IN ($1)`, [ids]);
  if (rows.length !== ids.length) throw badRequest('Unknown permission id in permissionIds');
  if (!req.user.isSuperAdmin) {
    const mine = new Set(req.user.permissions || []);
    const beyond = rows.filter((p) => !mine.has(p.code)).map((p) => p.code);
    if (beyond.length) throw forbidden(`You cannot grant permissions you do not hold: ${beyond.join(', ')}`);
  }
  return ids;
}

function guardOwnRole(req, role) {
  if (role.code === 'super_admin' && !req.user.isSuperAdmin) throw forbidden('Only a Super Admin can change the Super Admin role');
  if (!req.user.isSuperAdmin && (req.user.roles || []).includes(role.code)) {
    throw forbidden('You cannot change a role you hold. Ask another administrator.');
  }
}

const BUILT_IN_ROLES = ['super_admin', 'domain_admin', 'purchase_manager', 'purchase_executive', 'approver',
  'receiving_user', 'product_team', 'operations_team', 'viewer', 'auditor', 'division_supervisor'];

// GET /api/roles/meta/summary — numbers for the Roles & Permissions dashboard
r.get('/meta/summary', ah(async (req, res) => {
  const { rows: [u] } = await query(
    `SELECT count(*) AS total_users,
            SUM(status = 'active') AS active_users,
            SUM(status <> 'active') AS inactive_users,
            SUM(status = 'active' AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = users.id)) AS active_without_role,
            SUM(status = 'inactive' AND last_login_at IS NULL) AS awaiting_activation,
            SUM(EXISTS (SELECT 1 FROM user_permissions up WHERE up.user_id = users.id AND up.effect = 'deny')) AS users_with_denies
       FROM users`);
  const { rows: [ro] } = await query(
    `SELECT count(*) AS total_roles, SUM(status = 'active') AS active_roles,
            SUM(code NOT IN ($1)) AS custom_roles
       FROM roles`, [BUILT_IN_ROLES]);
  const num = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Number(v || 0)]));
  res.json({ data: { ...num(u), ...num(ro) } });
}));

// GET /api/roles/:id/history — permission change history for one role
r.get('/:id/history', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT al.occurred_at, al.action_type, al.before_value, al.after_value, al.request_id,
            COALESCE(u.full_name, 'System') AS actor
       FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
      WHERE al.entity_type = 'role' AND al.entity_id = $1
      ORDER BY al.occurred_at DESC LIMIT 100`, [req.params.id]);
  res.json({ data: rows });
}));

// List all roles with permission count and user count
r.get('/', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT r.*,
            (SELECT count(*) FROM role_permissions rp WHERE rp.role_id = r.id) AS permission_count,
            (SELECT count(*) FROM user_roles ur WHERE ur.role_id = r.id) AS user_count
       FROM roles r
      ORDER BY r.code`);
  res.json({ data: rows });
}));

// List all available permissions (MUST be before /:id to avoid shadowing)
r.get('/meta/permissions', ah(async (req, res) => {
  const { rows } = await query(`SELECT * FROM permissions ORDER BY module, code`);
  res.json({ data: rows });
}));

// Get single role with permissions and assigned users
r.get('/:id', ah(async (req, res) => {
  const { rows: roles } = await query(`SELECT * FROM roles WHERE id=$1`, [req.params.id]);
  if (!roles.length) throw notFoundError('Role');
  const { rows: perms } = await query(
    `SELECT p.* FROM permissions p JOIN role_permissions rp ON rp.permission_id = p.id WHERE rp.role_id=$1 ORDER BY p.code`,
    [req.params.id]);
  const { rows: users } = await query(
    `SELECT u.id, u.full_name, u.username, u.email, u.status, u.employee_id
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
      WHERE ur.role_id = $1
      ORDER BY u.full_name`,
    [req.params.id]);
  res.json({ data: { ...roles[0], permissions: perms, users } });
}));

// Create role (Administrator only)
r.post('/', requireSuperAdmin, ah(async (req, res) => {
  const { code, name, description, permissionIds = [] } = req.body || {};
  if (!code || !name) throw badRequest('code and name are required');
  const normalizedCode = String(code).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!normalizedCode) throw badRequest('Invalid role code');
  await guardPermissionGrant(req, permissionIds);

  const id = newId();
  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO roles (id, code, name, description, status) VALUES ($1,$2,$3,$4,'active')`,
      [id, normalizedCode, String(name).trim(), description || null]);
    if (Array.isArray(permissionIds) && permissionIds.length) {
      for (const pid of permissionIds) {
        await tx.query(
          `INSERT INTO role_permissions (role_id, permission_id) VALUES ($1,$2)
           ON DUPLICATE KEY UPDATE role_id = role_id`, [id, pid]);
      }
    }
    await logAudit(tx, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'create',
      entityType: 'role', entityId: id, afterValue: { code: normalizedCode, name, permissionCount: permissionIds.length },
    });
  });
  const created = await fetchById({ query }, 'roles', id);
  res.status(201).json({ data: created });
}));

// Duplicate role + permissions (Administrator only)
r.post('/:id/duplicate', requireSuperAdmin, ah(async (req, res) => {
  const { rows: srcRows } = await query(`SELECT * FROM roles WHERE id=$1`, [req.params.id]);
  if (!srcRows.length) throw notFoundError('Role');
  const src = srcRows[0];
  if (src.code === 'super_admin') throw badRequest('The Super Admin role cannot be duplicated; create a custom role and choose its permissions');
  const srcPermIds = (await query(`SELECT permission_id FROM role_permissions WHERE role_id = $1`, [src.id])).rows.map((x) => x.permission_id);
  await guardPermissionGrant(req, srcPermIds);

  const customName = req.body?.name ? String(req.body.name).trim() : `${src.name} (Copy)`;
  const customCode = req.body?.code
    ? String(req.body.code).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_')
    : `${src.code}_copy_${Date.now().toString(36).slice(-4)}`;

  const newRoleId = newId();
  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO roles (id, code, name, description, status) VALUES ($1,$2,$3,$4,'active')`,
      [newRoleId, customCode, customName, src.description || null]);
    await tx.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT $1, permission_id FROM role_permissions WHERE role_id = $2`,
      [newRoleId, src.id]);
    await logAudit(tx, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'create',
      entityType: 'role', entityId: newRoleId, afterValue: { duplicatedFrom: src.code, code: customCode, name: customName },
    });
  });
  const created = await fetchById({ query }, 'roles', newRoleId);
  res.status(201).json({ data: created });
}));

// Update role name/description/status (Administrator only)
r.patch('/:id', requireSuperAdmin, ah(async (req, res) => {
  const { rows: existing } = await query(`SELECT * FROM roles WHERE id=$1`, [req.params.id]);
  if (!existing.length) throw notFoundError('Role');
  const role = existing[0];
  guardOwnRole(req, role);
  if (req.body?.status !== undefined && !['active', 'inactive'].includes(req.body.status)) throw badRequest('status must be active or inactive');
  if (role.code === 'super_admin' && req.body?.status === 'inactive') {
    throw badRequest('Cannot deactivate Super Admin role');
  }
  const { name, description, status } = req.body || {};
  if (role.code === 'super_admin' && name && name !== role.name) {
    throw badRequest('Cannot rename Super Admin role');
  }
  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE roles SET name=COALESCE($2,name), description=COALESCE($3,description), status=COALESCE($4,status) WHERE id=$1`,
      [req.params.id, name ?? null, description ?? null, status ?? null]);
    const updated = await fetchById(tx, 'roles', req.params.id);
    await logAudit(tx, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'edit',
      entityType: 'role', entityId: req.params.id, beforeValue: role, afterValue: updated,
    });
  });
  res.json({ data: await fetchById({ query }, 'roles', req.params.id) });
}));

// Replace role permissions (full set, Administrator only)
r.put('/:id/permissions', requireSuperAdmin, ah(async (req, res) => {
  const { rows: existing } = await query(`SELECT * FROM roles WHERE id=$1`, [req.params.id]);
  if (!existing.length) throw notFoundError('Role');
  if (existing[0].code === 'super_admin') throw badRequest('Cannot modify Super Admin permissions');
  guardOwnRole(req, existing[0]);
  const permissionIds = await guardPermissionGrant(req, req.body?.permissionIds);

  const beforePerms = (await query(
    `SELECT p.code FROM permissions p JOIN role_permissions rp ON rp.permission_id = p.id WHERE rp.role_id=$1`,
    [req.params.id])).rows.map((x) => x.code);

  // All-or-nothing: a failure part-way must not leave the role with a partial permission set.
  await withTransaction(async (tx) => {
    await tx.query(`DELETE FROM role_permissions WHERE role_id=$1`, [req.params.id]);
    for (const pid of permissionIds) {
      await tx.query(
        `INSERT INTO role_permissions (role_id, permission_id) VALUES ($1,$2)
         ON DUPLICATE KEY UPDATE role_id = role_id`, [req.params.id, pid]);
    }
    const afterPerms = (await tx.query(
      `SELECT p.code FROM permissions p JOIN role_permissions rp ON rp.permission_id = p.id WHERE rp.role_id=$1`,
      [req.params.id])).rows.map((x) => x.code);
    await logAudit(tx, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'role_permissions_update',
      entityType: 'role', entityId: req.params.id,
      beforeValue: { role: existing[0].code, permissions: beforePerms },
      afterValue: { role: existing[0].code, permissions: afterPerms },
    });
  });
  const { rows: perms } = await query(
    `SELECT p.* FROM permissions p JOIN role_permissions rp ON rp.permission_id = p.id WHERE rp.role_id=$1 ORDER BY p.code`, [req.params.id]);
  res.json({ data: perms });
}));

export default r;
