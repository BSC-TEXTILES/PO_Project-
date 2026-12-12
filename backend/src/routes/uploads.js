import { Router } from 'express';
import path from 'node:path';
import { query, withTransaction, pool, newId } from '../config/db.js';
import { authenticate, requirePermission, requireAnyPermission, scopeDivision } from '../middleware/auth.js';
import { badRequest, forbidden, notFoundError, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import { upload, publicUrl, removeStored, uploadsDir, fileStorageKey } from '../utils/storage.js';
import { validateUploadedFiles } from '../middleware/fileSecurity.js';

// Uploads + attachment drawers — accepts EVERY file type (images, PDF, Excel,
// Word, video, audio, archives, anything else) up to uploads.policy maxSizeMb.
const r = Router();
r.use(authenticate);
// Product images: master-data managers or anyone allowed to edit products.
const PRODUCT_IMAGES = requireAnyPermission(['masters.manage', 'products.edit']);
// PO documents: reading needs po.view; attaching needs a role that works on the PO.
const PO_DOCS_VIEW = requirePermission('po.view');
const PO_DOCS_UPLOAD = requireAnyPermission(['po.create', 'po.edit', 'po.issue', 'approvals.act', 'receipt.create', 'lr.manage']);

function filePayload(file) {
  const storageKey = fileStorageKey(file.path);
  return {
    fileName: file.originalname,
    mimeType: file.mimetype || 'application/octet-stream',
    sizeBytes: file.size,
    storageKey,
    url: publicUrl(storageKey),
  };
}

// POST /api/uploads — generic single-file drop; returns metadata for later linking
r.post('/uploads', upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw badRequest('file is required (multipart field "file")');
  res.status(201).json({ data: filePayload(req.file) });
}));

// POST /api/uploads/bulk — up to 20 files at once
r.post('/uploads/bulk', upload.array('files', 20), ah(async (req, res) => {
  if (!req.files?.length) throw badRequest('files are required (multipart field "files")');
  res.status(201).json({ data: req.files.map(filePayload) });
}));

// ---------- PRODUCT IMAGE GALLERY ----------
r.get('/products/:id/images', ah(async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM product_images WHERE product_id = $1 ORDER BY is_primary DESC, sort_order, uploaded_at`,
    [req.params.id]);
  res.json({ data: rows.map((x) => ({ ...x, url: publicUrl(x.storage_key) })) });
}));

r.post('/products/:id/images', PRODUCT_IMAGES, upload.array('files', 20), validateUploadedFiles({ allowedTypes: 'image' }), ah(async (req, res) => {
  if (!req.files?.length) throw badRequest('files are required (multipart field "files")');
  // Where the photograph comes from and under which licence (kept with the image).
  const meta = {
    sourceUrl: typeof req.body?.sourceUrl === 'string' ? req.body.sourceUrl.trim().slice(0, 500) || null : null,
    license: typeof req.body?.license === 'string' ? req.body.license.trim().slice(0, 120) || null : null,
    attribution: typeof req.body?.attribution === 'string' ? req.body.attribution.trim().slice(0, 255) || null : null,
  };
  const product = (await query(`SELECT id FROM products WHERE id=$1`, [req.params.id])).rows[0];
  if (!product) throw badRequest('Product not found');
  const saved = await withTransaction(async (client) => {
    const { rows: [{ count }] } = await client.query(
      `SELECT count(*) AS count FROM product_images WHERE product_id=$1`, [req.params.id]);
    const out = [];
    let order = count;
    for (const f of req.files) {
      const p = filePayload(f);
      const newProductImageId = newId();
      await client.query(
        `INSERT INTO product_images (id, product_id, file_name, mime_type, size_bytes, storage_key, is_primary, sort_order, uploaded_by)
         VALUES ($9, $1,$2,$3,$4,$5,$6,$7,$8)`,
        [req.params.id, p.fileName, p.mimeType, p.sizeBytes, p.storageKey, count === 0 && order === 0, order++, req.user.id, newProductImageId]);
      if (meta.sourceUrl || meta.license || meta.attribution) {
        await client.query(`UPDATE product_images SET source_url=$2, license=$3, attribution=$4 WHERE id=$1`,
          [newProductImageId, meta.sourceUrl, meta.license, meta.attribution]);
      }
      const { rows } = await client.query(`SELECT id, file_name, is_primary FROM product_images WHERE id = $1`, [newProductImageId]);
      out.push({ ...rows[0], ...p });
    }
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'upload', entityType: 'product_image',
      entityId: req.params.id, afterValue: { files: out.map((o) => o.fileName), ...meta },
    });
    return out;
  });
  res.status(201).json({ data: saved });
}));

r.patch('/products/:productId/images/:imageId/primary', PRODUCT_IMAGES, ah(async (req, res) => {
  await withTransaction(async (client) => {
    await client.query(`UPDATE product_images SET is_primary=false WHERE product_id=$1`, [req.params.productId]);
    await client.query(`UPDATE product_images SET is_primary=true WHERE id=$1 AND product_id=$2`, [req.params.imageId, req.params.productId]);
  });
  res.json({ ok: true });
}));

r.delete('/products/:productId/images/:imageId', PRODUCT_IMAGES, ah(async (req, res) => {
  const { rows } = await query(
    `SELECT storage_key FROM product_images WHERE id=$1 AND product_id=$2`,
    [req.params.imageId, req.params.productId]);
  if (!rows[0]) throw notFoundError('Image not found');
  await query(`DELETE FROM product_images WHERE id=$1 AND product_id=$2`, [req.params.imageId, req.params.productId]);
  removeStored(rows[0].storage_key);
  res.status(204).end();
}));

// ---------- PURCHASE ORDER ATTACHMENTS (any file type) ----------
r.get('/purchase-orders/:id/attachments', PO_DOCS_VIEW, ah(async (req, res) => {
  const po = (await query(`SELECT division_id FROM purchase_orders WHERE id=$1`, [req.params.id])).rows[0];
  if (!po) throw notFoundError('Purchase order not found');
  scopeDivision(req, po.division_id);
  const { rows } = await query(
    `SELECT a.*, u.full_name AS uploaded_by_name
       FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
      WHERE a.entity_type='purchase_order' AND a.entity_id=$1
      ORDER BY a.uploaded_at DESC`, [req.params.id]);
  res.json({ data: rows.map((x) => ({ ...x, url: publicUrl(x.storage_key) })) });
}));

r.post('/purchase-orders/:id/attachments', PO_DOCS_UPLOAD, upload.array('files', 20), ah(async (req, res) => {
  const po = (await query(`SELECT id, division_id FROM purchase_orders WHERE id=$1`, [req.params.id])).rows[0];
  if (!po) throw notFoundError('Purchase order not found');
  scopeDivision(req, po.division_id);
  if (!req.files?.length) throw badRequest('files are required (multipart field "files")');
  const saved = await withTransaction(async (client) => {
    const out = [];
    for (const f of req.files) {
      const p = filePayload(f);
      const newAttachmentId = newId();
      await client.query(
        `INSERT INTO attachments (id, entity_type, entity_id, file_name, mime_type, size_bytes, storage_key, uploaded_by)
         VALUES ($7, 'purchase_order',$1,$2,$3,$4,$5,$6)`,
        [req.params.id, p.fileName, p.mimeType, p.sizeBytes, p.storageKey, req.user.id, newAttachmentId]);
      const { rows } = await client.query(`SELECT id, file_name, mime_type, size_bytes, uploaded_at FROM attachments WHERE id = $1`, [newAttachmentId]);
      out.push({ ...rows[0], url: p.url });
    }
    await logAudit(client, {
      userId: req.user.id, role: req.user.roles.join(','), actionType: 'upload', entityType: 'po_attachment',
      entityId: req.params.id, divisionId: po.division_id, afterValue: { files: out.map((o) => o.fileName) },
    });
    return out;
  });
  res.status(201).json({ data: saved });
}));

r.delete('/attachments/:id', ah(async (req, res) => {
  const row = (await query(`SELECT * FROM attachments WHERE id=$1`, [req.params.id])).rows[0];
  if (!row) throw notFoundError('Attachment not found');
  if (row.entity_type === 'purchase_order') scopeDivision(req, (await query(`SELECT division_id FROM purchase_orders WHERE id=$1`, [row.entity_id])).rows[0]?.division_id);
  if (String(row.uploaded_by) !== req.user.id && !req.user.isSuperAdmin && !req.user.permissions.includes('approvals.act')) {
    throw forbidden('Only the uploader, an approver or a super admin can remove an attachment');
  }
  await query(`DELETE FROM attachments WHERE id=$1`, [req.params.id]);
  removeStored(row.storage_key);
  res.status(204).end();
}));

// ---------- USER PROFILE PHOTO ----------
async function setPhoto(userId, file, actor) {
  if (!file) throw badRequest('file is required (multipart field "file")');
  if (!String(file.mimetype).startsWith('image/')) throw badRequest('Profile photo must be an image');
  const p = filePayload(file);
  await query(
    `UPDATE users SET profile_photo_url=$2, updated_at=now() WHERE id=$1`,
    [userId, p.url]);
  const { rows } = await query(`SELECT profile_photo_url FROM users WHERE id = $1`, [userId]);
  if (!rows[0]) throw notFoundError('User not found');
  await logAudit(pool, {
    userId: actor.id, role: actor.roles.join(','), actionType: 'edit', entityType: 'user', entityId: userId,
    afterValue: { profile_photo_url: p.url },
  });
  return rows[0].profile_photo_url;
}

// Self-service photo (any signed-in user)
r.post('/users/me/photo', upload.single('file'), ah(async (req, res) => {
  const url = await setPhoto(req.user.id, req.file, req.user);
  res.json({ data: { profilePhotoUrl: url } });
}));

// Admin sets anyone's photo
r.post('/users/:id/photo', requirePermission('users.manage'), upload.single('file'), ah(async (req, res) => {
  const url = await setPhoto(req.params.id, req.file, req.user);
  res.json({ data: { profilePhotoUrl: url } });
}));

export default r;
