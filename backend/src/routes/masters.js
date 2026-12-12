import { Router } from 'express';
import crypto from 'node:crypto';
import { query, withTransaction, pool, newId, nextNumber } from '../config/db.js';
import { authenticate, requirePermission, requireAnyPermission, requireReferenceRead } from '../middleware/auth.js';
import { ApiError, badRequest, notFoundError, ah } from '../utils/httpError.js';
import { logAudit } from '../utils/audit.js';
import { computeProductProfit } from '../utils/pricing.js';
import { generateBrandQR } from '../utils/qrCode.js';
import { fetchBrandImage } from '../utils/brandImage.js';
import { upload, publicUrl, removeStored, fileStorageKey } from '../utils/storage.js';

// Grouped master-data routes — FRS §7 (Master Data Management), §8–§11.
// Lifecycle: active / inactive / archived; hard delete blocked by FK errors → RB-014 archive.
const r = Router();
r.use(authenticate);

const VIEW = requirePermission('masters.view');
const MANAGE = requirePermission('masters.manage');
// Granular master-data rights (assignable per role); masters.manage still covers all.
const MANAGE_CATEGORIES = requireAnyPermission(['masters.manage', 'categories.manage']);
const MANAGE_SIZES = requireAnyPermission(['masters.manage', 'sizes.manage']);
const MANAGE_COLOURS = requireAnyPermission(['masters.manage', 'colors.manage']);
const MANAGE_BRANDS = requireAnyPermission(['masters.manage', 'brands.manage']);

function dedupe(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter(Boolean))];
}

function trimStr(v) {
  return typeof v === 'string' ? v.trim() : v;
}

function trimOrNull(v) {
  if (typeof v !== 'string') return v ?? null;
  const t = v.trim();
  return t.length === 0 ? null : t;
}

function scopedDivisionFilter(req, column = 'division_id') {
  if (req.user.isSuperAdmin) return { sql: '', params: [] };
  return { sql: ` AND (${column} IS NULL OR ${column} IN ($1))`, params: [req.user.divisionIds] };
}

// ---------- DIVISIONS (§5/§7) ----------
r.get('/divisions', ah(async (req, res) => {

  const f = scopedDivisionFilter(req, 'id');
  const { rows } = await query(
    `SELECT * FROM divisions WHERE status <> 'archived' ${f.sql} ORDER BY code`, f.params);
  res.json({ data: rows });
}));

r.post('/divisions', MANAGE, ah(async (req, res) => {
  const { code, name, location, contactPhone, contactEmail } = req.body || {};
  if (!code || !name) throw badRequest('code and name are required');


  const row = await withTransaction(async (client) => {
    const newDivisionId = newId();
    await client.query(
      `INSERT INTO divisions (id, org_id, code, name, location, contact_phone, contact_email)
       VALUES ($6, (SELECT id FROM organizations LIMIT 1), $1,$2,$3,$4,$5)`,
      [code, name, location || null, contactPhone || null, contactEmail || null, newDivisionId]);
    const { rows } = await client.query(`SELECT * FROM divisions WHERE id = $1`, [newDivisionId]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'create', entityType: 'division', entityId: rows[0].id, afterValue: rows[0] });
    return rows[0];
  });
  res.status(201).json({ data: row });
}));

r.patch('/divisions/:id', MANAGE, ah(async (req, res) => {
  const { name, location, contactPhone, contactEmail, status } = req.body || {};


  const before = (await query(`SELECT * FROM divisions WHERE id=$1`, [req.params.id])).rows[0];
  if (!before) throw badRequest('Division not found');
  const row = await withTransaction(async (client) => {
    await client.query(
      `UPDATE divisions SET name=COALESCE($2,name), location=COALESCE($3,location),
              contact_phone=COALESCE($4,contact_phone), contact_email=COALESCE($5,contact_email),
              status=COALESCE($6,status) WHERE id=$1`,
      [req.params.id, name || null, location || null, contactPhone || null, contactEmail || null, status || null]);
    const { rows } = await client.query(`SELECT * FROM divisions WHERE id = $1`, [req.params.id]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'edit', entityType: 'division', entityId: req.params.id, beforeValue: before, afterValue: rows[0] });
    return rows[0];
  });
  res.json({ data: row });
}));

// ---------- DEPARTMENTS (§7) ----------
r.get('/departments', requireReferenceRead('masters.view'), ah(async (req, res) => {

  const { rows } = await query(
    `SELECT * FROM departments WHERE status <> 'archived' ORDER BY is_global DESC, code`);
  res.json({ data: rows });
}));

r.post('/departments', MANAGE, ah(async (req, res) => {
  const { code, name, divisionId, isGlobal } = req.body || {};
  if (!code || !name) throw badRequest('code and name are required');
  if (!isGlobal && !divisionId) throw badRequest('divisionId required unless isGlobal=true');


  const row = await withTransaction(async (client) => {
    const newDepartmentId = newId();
    await client.query(
      `INSERT INTO departments (id, code, name, division_id, is_global)
       VALUES ($5, $1,$2,$3,$4)`,
      [code, name, divisionId || null, !!isGlobal, newDepartmentId]);
    const { rows } = await client.query(`SELECT * FROM departments WHERE id = $1`, [newDepartmentId]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'create', entityType: 'department', entityId: rows[0].id, afterValue: rows[0] });
    return rows[0];
  });
  res.status(201).json({ data: row });
}));

r.patch('/departments/:id', MANAGE, ah(async (req, res) => {
  const { name, status } = req.body || {};


  await query(
    `UPDATE departments SET name=COALESCE($2,name), status=COALESCE($3,status) WHERE id=$1`,
    [req.params.id, name || null, status || null]);
  const { rows } = await query(`SELECT * FROM departments WHERE id = $1`, [req.params.id]);
  if (!rows[0]) throw badRequest('Department not found');
  res.json({ data: rows[0] });
}));

// ---------- SECTIONS (§8 — dynamic, configuration-driven; RB-014 archive) ----------
r.get('/sections', VIEW, ah(async (req, res) => {
  const { departmentId, status, search } = req.query;


  const clauses = []; const params = [];
  if (departmentId) { params.push(departmentId); clauses.push(`s.department_id = $${params.length}`); }
  if (status) { params.push(status); clauses.push(`s.status = $${params.length}`); }
  else clauses.push(`s.status <> 'archived'`);
  if (search) { params.push(`%${search}%`); clauses.push(`(s.name LIKE $${params.length} OR s.code LIKE $${params.length})`); }
  const { rows } = await query(
    `SELECT s.*, d.name AS department_name, sm.code AS sizing_method_code, sm.name AS sizing_method_name,
            (SELECT count(*) FROM purchase_orders po WHERE po.section_id = s.id) AS transaction_count
       FROM sections s
       JOIN departments d ON d.id = s.department_id
       JOIN size_methods sm ON sm.id = s.sizing_method_id
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY s.display_order, s.name`, params);
  res.json({ data: rows });
}));

r.post('/sections', MANAGE, ah(async (req, res) => {
  const { code, name, departmentId, parentGroup, sizingMethodId, displayOrder, attributes, iconUrl } = req.body || {};
  if (!code || !name || !departmentId || !sizingMethodId) throw badRequest('code, name, departmentId, sizingMethodId are required (§8.4 Add Section)');


  const row = await withTransaction(async (client) => {
    const newSectionId = newId();
    await client.query(
      `INSERT INTO sections (id, code, name, department_id, parent_group, sizing_method_id, display_order, attributes, icon_url, created_by)
       VALUES ($10, $1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [code, name, departmentId, parentGroup || null, sizingMethodId, displayOrder || 0,
       attributes ? JSON.stringify(attributes) : '{}', iconUrl || null, req.user.id, newSectionId]);
    const { rows } = await client.query(`SELECT * FROM sections WHERE id = $1`, [newSectionId]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'create', entityType: 'section', entityId: rows[0].id, afterValue: rows[0] });
    return rows[0];
  });
  res.status(201).json({ data: row });
}));

// Edit / activate / deactivate / archive — §8.4 lifecycle table
r.patch('/sections/:id', MANAGE, ah(async (req, res) => {
  const { name, parentGroup, sizingMethodId, displayOrder, attributes, iconUrl, status } = req.body || {};


  const before = (await query(`SELECT * FROM sections WHERE id=$1`, [req.params.id])).rows[0];
  if (!before) throw badRequest('Section not found');
  if (status === 'deleted') throw badRequest('Hard delete is not permitted for sections — use archive (RB-014)');
  const row = await withTransaction(async (client) => {
    await client.query(
      `UPDATE sections SET name=COALESCE($2,name), parent_group=COALESCE($3,parent_group),
              sizing_method_id=COALESCE($4,sizing_method_id), display_order=COALESCE($5,display_order),
              attributes=COALESCE($6,attributes), icon_url=COALESCE($7,icon_url), status=COALESCE($8,status)
        WHERE id=$1`,
      [req.params.id, name || null, parentGroup || null, sizingMethodId || null,
       displayOrder === undefined ? null : displayOrder,
       attributes ? JSON.stringify(attributes) : null, iconUrl || null, status || null]);
    const { rows } = await client.query(`SELECT * FROM sections WHERE id = $1`, [req.params.id]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'edit', entityType: 'section', entityId: req.params.id, divisionId: null, sectionId: req.params.id, beforeValue: before, afterValue: rows[0] });
    return rows[0];
  });
  res.json({ data: row });
}));

// Hard delete only when no dependencies (§8.4); FK violation surfaces as 409 RB-014 via error handler
r.delete('/sections/:id', MANAGE, ah(async (req, res) => {

  const { rowCount } = await query(`DELETE FROM sections WHERE id=$1`, [req.params.id]);
  if (!rowCount) throw badRequest('Section not found');
  res.status(204).end();
}));

// Sizes configured for a section's sizing method — drives the colour × size matrix (§9.3)
r.get('/sections/:id/sizes', VIEW, ah(async (req, res) => {

  const { rows } = await query(
    `SELECT z.id, z.label, z.numeric_value, z.display_order
       FROM sections s JOIN sizes z ON z.size_method_id = s.sizing_method_id
      WHERE s.id = $1 ORDER BY z.display_order, z.numeric_value IS NULL, z.numeric_value, z.label`, [req.params.id]);
  res.json({ data: rows });
}));

// ---------- CATEGORIES (§7) ----------
r.get('/categories', VIEW, ah(async (req, res) => {
  const { sectionId } = req.query;


  const params = sectionId ? [sectionId] : [];
  const { rows } = await query(
    `SELECT * FROM categories WHERE status <> 'archived' ${sectionId ? 'AND section_id=$1' : ''} ORDER BY code`, params);
  res.json({ data: rows });
}));

// A unique index cannot stop duplicate root categories: MySQL treats NULL
// parent_category_id values as distinct. Check with the NULL-safe <=> operator.
async function assertCategoryCodeFree(sectionId, parentId, code, exceptId = null) {
  const { rows } = await query(
    `SELECT id FROM categories
      WHERE section_id = $1 AND parent_category_id <=> $2 AND code = $3 AND status <> 'archived'
        ${exceptId ? 'AND id <> $4' : ''} LIMIT 1`,
    exceptId ? [sectionId, parentId, code, exceptId] : [sectionId, parentId, code]);
  if (rows.length) throw new ApiError(409, `Category code "${code}" already exists in this section`);
}

r.post('/categories', MANAGE_CATEGORIES, ah(async (req, res) => {
  const { sectionId, parentCategoryId, code, name } = req.body || {};
  if (!sectionId || !code || !name) throw badRequest('sectionId, code, name are required');
  await assertCategoryCodeFree(sectionId, parentCategoryId || null, code);

  const newCategoryId = newId();
  await query(
    `INSERT INTO categories (id, section_id, parent_category_id, code, name)
     VALUES ($5, $1,$2,$3,$4)`,
    [sectionId, parentCategoryId || null, code, name, newCategoryId]);
  const { rows } = await query(`SELECT * FROM categories WHERE id = $1`, [newCategoryId]);
  res.status(201).json({ data: rows[0] });
}));

r.delete('/categories/:id', MANAGE_CATEGORIES, ah(async (req, res) => {

  await query(`UPDATE categories SET parent_category_id = NULL WHERE parent_category_id = $1`, [req.params.id]);
  await query(`UPDATE products SET category_id = NULL WHERE category_id = $1`, [req.params.id]);
  const { rowCount } = await query(`DELETE FROM categories WHERE id = $1`, [req.params.id]);
  if (!rowCount) throw badRequest('Category not found');
  res.status(204).end();
}));

r.patch('/categories/:id', MANAGE_CATEGORIES, ah(async (req, res) => {
  const { status, name, code, parentCategoryId, sectionId } = req.body || {};
  if (code || sectionId || parentCategoryId) {
    const { rows: cur } = await query(`SELECT section_id, parent_category_id, code FROM categories WHERE id = $1`, [req.params.id]);
    if (!cur.length) throw notFoundError('Category not found');
    await assertCategoryCodeFree(sectionId || cur[0].section_id, parentCategoryId || cur[0].parent_category_id,
      code || cur[0].code, req.params.id);
  }
  await query(
    `UPDATE categories SET
       name = COALESCE($2, name),
       code = COALESCE($3, code),
       parent_category_id = COALESCE($4, parent_category_id),
       section_id = COALESCE($5, section_id),
       status = COALESCE($6, status)
     WHERE id = $1`,
    [req.params.id, name, code, parentCategoryId, sectionId, status]);
  const { rows } = await query(`SELECT * FROM categories WHERE id = $1`, [req.params.id]);
  if (!rows.length) throw badRequest('Category not found');
  res.json({ data: rows[0] });
}));

// ---------- SIZE METHODS + SIZES (§9.1) ----------
r.get('/size-methods', VIEW, ah(async (req, res) => {

  const { rows } = await query(`SELECT * FROM size_methods ORDER BY code`);
  res.json({ data: rows });
}));

r.get('/sizes', VIEW, ah(async (req, res) => {
  const { methodId } = req.query;


  const params = methodId ? [methodId] : [];
  const { rows } = await query(
    `SELECT z.*, m.code AS method_code FROM sizes z JOIN size_methods m ON m.id = z.size_method_id
     ${methodId ? 'WHERE z.size_method_id=$1' : ''} ORDER BY m.code, z.display_order, z.label`, params);
  res.json({ data: rows });
}));

r.post('/sizes', MANAGE_SIZES, ah(async (req, res) => {
  const { sizeMethodId, label, numericValue, displayOrder } = req.body || {};
  if (!sizeMethodId || !label) throw badRequest('sizeMethodId and label are required');


  await query(
    `INSERT INTO sizes (id, size_method_id, label, numeric_value, display_order) VALUES ($5,$1,$2,$3,$4)
     ON DUPLICATE KEY UPDATE display_order = VALUES(display_order)`,
    [sizeMethodId, label, numericValue || null, displayOrder || 0, newId()]);
  const { rows } = await query(
    `SELECT * FROM sizes WHERE size_method_id = $1 AND label = $2`, [sizeMethodId, label]);
  res.status(201).json({ data: rows[0] });
}));

// ---------- COLOURS (§9.2 — case-insensitive anti-duplicate) ----------
r.get('/colours', VIEW, ah(async (req, res) => {

  const { rows } = await query(`SELECT * FROM colours WHERE status <> 'archived' ORDER BY name`);
  res.json({ data: rows });
}));

r.post('/colours', MANAGE_COLOURS, ah(async (req, res) => {
  const { code, name, colourFamily, swatchHex, isCustom } = req.body || {};
  if (!name) throw badRequest('name is required');


  const dup = await query(`SELECT id FROM colours WHERE lower(name) = lower($1)`, [name]); // §9.2 duplicate guard
  if (dup.rows[0]) throw badRequest(`Colour "${name}" already exists (anti-duplicate check)`, { existingId: dup.rows[0].id });

  // `code` is UNIQUE. Deriving it from the first 12 characters of the name made any
  // two colours that share a prefix collide ("Navy Blue Premium" and "Navy Blue
  // Deluxe" both became NAVY-BLUE-PR and the second insert failed). Slug the whole
  // name and take the first free numeric suffix; an explicit code that is taken is
  // reported as a readable error instead of a raw duplicate-key failure.
  let colourCode = (code || name).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'COLOUR';
  if (code) {
    const { rows: clash } = await query(`SELECT id FROM colours WHERE code = $1`, [colourCode]);
    if (clash[0]) throw badRequest(`Colour code "${colourCode}" is already in use — choose a different code`, { existingId: clash[0].id });
  } else {
    const { rows: taken } = await query(
      `SELECT code FROM colours WHERE code = $1 OR code LIKE $2`, [colourCode, `${colourCode}-%`]);
    if (taken.some((row) => row.code === colourCode)) {
      const used = new Set(taken.map((row) => row.code));
      let suffix = 2;
      while (used.has(`${colourCode}-${suffix}`)) suffix += 1;
      colourCode = `${colourCode}-${suffix}`;
    }
  }

  const newColourId = newId();
  await query(
    `INSERT INTO colours (id, code, name, colour_family, swatch_hex, is_custom)
     VALUES ($6, $1,$2,$3,$4,$5)`,
    [colourCode, name, colourFamily || null, swatchHex || null, !!isCustom, newColourId]);
  const { rows } = await query(`SELECT * FROM colours WHERE id = $1`, [newColourId]);
  res.status(201).json({ data: rows[0] });
}));

r.patch('/colours/:id', MANAGE_COLOURS, ah(async (req, res) => {
  const { name, colourFamily, swatchHex, isCustom, status } = req.body || {};


  const before = (await query(`SELECT * FROM colours WHERE id=$1`, [req.params.id])).rows[0];
  if (!before) throw badRequest('Colour not found');
  const row = await withTransaction(async (client) => {
    await client.query(
      `UPDATE colours SET name=COALESCE($2,name), colour_family=COALESCE($3,colour_family),
              swatch_hex=COALESCE($4,swatch_hex), is_custom=COALESCE($5,is_custom), status=COALESCE($6,status)
       WHERE id=$1`,
      [req.params.id, name || null, colourFamily || null, swatchHex || null, isCustom !== undefined ? !!isCustom : null, status || null]);
    const { rows } = await client.query(`SELECT * FROM colours WHERE id = $1`, [req.params.id]);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'edit', entityType: 'colour', entityId: req.params.id, beforeValue: before, afterValue: rows[0] });
    return rows[0];
  });
  res.json({ data: row });
}));

// ---------- BRANDS (§10.1 — brand number ≠ brand serial, RB-005) ----------
r.get('/brands', VIEW, ah(async (req, res) => {
  const { search, sectionId, departmentId, collectionId } = req.query;


  const params = [];
  let where = `b.status <> 'archived'`;
  let countScope = '';
  if (search) {
    params.push(`%${search}%`);
    where += ` AND (b.brand_name LIKE $${params.length} OR b.brand_number LIKE $${params.length} OR b.brand_serial LIKE $${params.length})`;
  }
  if (sectionId) {
    params.push(sectionId);
    where += ` AND EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id AND p.section_id = $${params.length} AND p.status <> 'archived')`;
    countScope += ` AND p2.section_id = $${params.length}`;
  }
  if (departmentId) {
    params.push(departmentId);
    where += ` AND EXISTS (SELECT 1 FROM products p JOIN sections sec ON sec.id = p.section_id WHERE p.brand_id = b.id AND sec.department_id = $${params.length} AND p.status <> 'archived')`;
    countScope += ` AND EXISTS (SELECT 1 FROM sections sec2 WHERE sec2.id = p2.section_id AND sec2.department_id = $${params.length})`;
  }
  if (collectionId) {
    params.push(collectionId);
    where += ` AND EXISTS (SELECT 1 FROM brand_collections bc WHERE bc.brand_id = b.id AND bc.collection_id = $${params.length})`;
  }
  const { rows } = await query(
    `SELECT b.*,
            COALESCE((SELECT JSON_ARRAYAGG(sup.company_name) FROM supplier_brands sb JOIN suppliers sup ON sup.id = sb.supplier_id WHERE sb.brand_id = b.id), JSON_ARRAY()) AS providers,
            (SELECT count(*) FROM products p2 WHERE p2.brand_id = b.id AND p2.status <> 'archived'${countScope}) AS product_count,
            COALESCE((SELECT JSON_ARRAYAGG(JSON_OBJECT('id', c.id, 'name', c.name, 'code', c.code))
                      FROM brand_collections bc JOIN collections c ON c.id = bc.collection_id
                      WHERE bc.brand_id = b.id), JSON_ARRAY()) AS collections
       FROM brands b
      WHERE ${where}
     ORDER BY b.brand_name`, params);
  res.json({ data: rows });
}));

r.post('/brands', requireAnyPermission(['masters.manage', 'brands.manage', 'po.create']), ah(async (req, res) => {
  let { brandNumber, brandSerial, brandName, brandCode, manufacturer, collectionIds } = req.body || {};
  brandName = trimStr(brandName);
  if (!brandName) throw badRequest('Brand name is required');
  brandNumber = trimOrNull(brandNumber);
  brandSerial = trimOrNull(brandSerial);
  brandCode = trimOrNull(brandCode);
  manufacturer = trimOrNull(manufacturer);

  const randCode = Date.now().toString(36).slice(-5).toUpperCase();
  if (!brandNumber) brandNumber = `BN-${randCode}`;
  if (!brandSerial) brandSerial = `BS-${randCode}`;
  if (!brandCode) brandCode = brandName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase() || 'BRAND';


  const dup = await query(
    `SELECT id, brand_number, brand_name FROM brands WHERE lower(brand_name) = lower($1) OR (brand_number = $2 AND brand_number IS NOT NULL)`,
    [brandName, brandNumber]);
  if (dup.rows[0]) throw badRequest(`Brand "${brandName}" already exists.`, { matches: dup.rows });

  const [qrCode, imageUrl] = await Promise.all([
    generateBrandQR(brandNumber, brandName),
    fetchBrandImage(brandName),
  ]);

  const result = await withTransaction(async (client) => {
    const newBrandId = newId();
    await client.query(
      `INSERT INTO brands (id, brand_number, brand_serial, brand_name, brand_code, manufacturer, qr_code, image_url)
       VALUES ($8, $1,$2,$3,$4,$5,$6,$7)`,
      [brandNumber, brandSerial, brandName, brandCode || null, manufacturer || null, qrCode, imageUrl, newBrandId]);
    if (imageUrl) {
      // Automatic lookup (BRAND_IMAGE_AUTOFETCH): record where it came from; licence not verified.
      await client.query(`UPDATE brands SET logo_source_url = $2, logo_license = 'unverified (automatic lookup)' WHERE id = $1`, [newBrandId, imageUrl]);
    }
    const { rows: [brand] } = await client.query(`SELECT * FROM brands WHERE id = $1`, [newBrandId]);

    if (Array.isArray(collectionIds) && collectionIds.length) {
      for (const cid of collectionIds) {
        await client.query(`INSERT INTO brand_collections (brand_id, collection_id) VALUES ($1,$2) ON DUPLICATE KEY UPDATE brand_id = brand_id`, [brand.id, cid]);
      }
    }
    return brand;
  });

  res.status(201).json({ data: result });
}));

r.post('/brands/:id/logo', MANAGE_BRANDS, upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw badRequest('file is required (multipart field "file")');
  if (!/^image\/(jpeg|png|webp|gif|svg\+xml|avif)$/i.test(String(req.file.mimetype))) {
    removeStored(fileStorageKey(req.file.path));
    throw badRequest('Logos must be JPG, PNG, WEBP, GIF, SVG or AVIF images');
  }
  const meta = {
    sourceUrl: typeof req.body?.sourceUrl === 'string' ? req.body.sourceUrl.trim().slice(0, 500) || null : null,
    license: typeof req.body?.license === 'string' ? req.body.license.trim().slice(0, 120) || null : null,
    attribution: typeof req.body?.attribution === 'string' ? req.body.attribution.trim().slice(0, 255) || null : null,
  };


  const brand = (await query(`SELECT id, logo_url FROM brands WHERE id=$1`, [req.params.id])).rows[0];
  if (!brand) throw badRequest('Brand not found');
  if (brand.logo_url) removeStored(brand.logo_url.replace('/uploads/', ''));
  const storageKey = fileStorageKey(req.file.path);
  const url = `/uploads/${storageKey}`;
  await query(
    `UPDATE brands SET logo_url=$2 WHERE id=$1`,
    [req.params.id, url]);
  // Source / licence metadata (migration 012). Older databases simply skip it.
  await query(`UPDATE brands SET logo_source_url=$2, logo_license=$3, logo_attribution=$4 WHERE id=$1`,
    [req.params.id, meta.sourceUrl, meta.license || 'uploaded by BSC (owner to confirm rights)', meta.attribution]).catch(() => {});
  await logAudit({ query }, {
    userId: req.user.id, role: req.user.roles.join(','), actionType: 'logo_replaced', entityType: 'brand', entityId: req.params.id,
    beforeValue: { logo_url: brand.logo_url }, afterValue: { logo_url: url, ...meta },
  });
  const { rows } = await query(`SELECT * FROM brands WHERE id = $1`, [req.params.id]);
  res.json({ data: rows[0] });
}));

r.patch('/brands/:id', MANAGE_BRANDS, ah(async (req, res) => {
  const { brandName, brandCode, manufacturer, status, logoUrl, collectionIds } = req.body || {};


  const result = await withTransaction(async (client) => {
    await client.query(
      `UPDATE brands SET brand_name=COALESCE($2,brand_name), brand_code=COALESCE($3,brand_code),
              manufacturer=COALESCE($4,manufacturer), status=COALESCE($5,status),
              logo_url=COALESCE($6,logo_url) WHERE id=$1`,
      [req.params.id, brandName || null, brandCode || null, manufacturer || null, status || null, logoUrl || null]);
    const { rows } = await client.query(`SELECT * FROM brands WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw badRequest('Brand not found');

    if (Array.isArray(collectionIds)) {
      await client.query(`DELETE FROM brand_collections WHERE brand_id=$1`, [req.params.id]);
      for (const cid of collectionIds) {
        await client.query(`INSERT INTO brand_collections (brand_id, collection_id) VALUES ($1,$2) ON DUPLICATE KEY UPDATE brand_id = brand_id`, [req.params.id, cid]);
      }
    }
    return rows[0];
  });
  res.json({ data: result });
}));

r.delete('/brands/:id', MANAGE, ah(async (req, res) => {

  const { rowCount } = await query(`DELETE FROM brands WHERE id=$1`, [req.params.id]);
  if (!rowCount) throw badRequest('Brand not found');
  res.status(204).end();
}));

r.delete('/brands', MANAGE, ah(async (req, res) => {

  await query(`DELETE FROM supplier_brands`);
  await query(`DELETE FROM collection_brands`);
  await query(`DELETE FROM inventory_transactions`);
  await query(`DELETE FROM receipt_items`);
  await query(`DELETE FROM purchase_order_quantities`);
  await query(`DELETE FROM purchase_order_items`);
  await query(`DELETE FROM products`);
  await query(`DELETE FROM brands`);
  res.status(204).end();
}));

// ---------- PRODUCTS (§10.2 — serial generated, SKU unique RB-004) ----------
r.get('/products', VIEW, ah(async (req, res) => {
  const { sectionId, brandId, brand, categoryId, category, departmentId, search, status, page = 1, pageSize, limit: queryLimit, sort } = req.query;

  // Base filters drive the list, the total and the per-section facet counts.
  // The section filter is applied last so facets always show every section in
  // the current department/search/brand context.
  const clauses = []; const params = [];
  if (departmentId) { params.push(departmentId); clauses.push(`s.department_id = $${params.length}`); }
  const brandFilter = brandId || brand;
  if (brandFilter) {
    params.push(brandFilter);
    clauses.push(`(p.brand_id = $${params.length} OR b.brand_name = $${params.length})`);
  }
  const categoryFilter = categoryId || category;
  if (categoryFilter) {
    params.push(categoryFilter);
    clauses.push(`p.category_id = $${params.length}`);
  }
  if (status) { params.push(status); clauses.push(`p.status = $${params.length}`); } else clauses.push(`p.status <> 'archived'`);
  if (search && String(search).trim()) {
    const term = String(search).trim();
    params.push(`%${term}%`);
    // Search across product name, SKU, product serial, brand, manufacturer,
    // category and section (the section is the user-facing "category" on the
    // collection pages). LIKE is case-insensitive under utf8mb4_0900_ai_ci.
    clauses.push(`(p.name LIKE $${params.length} OR p.sku LIKE $${params.length}
      OR p.product_serial LIKE $${params.length} OR b.brand_name LIKE $${params.length}
      OR b.manufacturer LIKE $${params.length} OR c.name LIKE $${params.length}
      OR s.name LIKE $${params.length} OR p.hsn_sac LIKE $${params.length})`);
  }
  const baseWhere = 'WHERE ' + clauses.join(' AND ');

  const filterClauses = clauses.slice();
  if (sectionId) {
    params.push(sectionId);
    filterClauses.push(`p.section_id = $${params.length}`);
  }
  const where = 'WHERE ' + filterClauses.join(' AND ');

  const limit = Math.min(Number(pageSize || queryLimit) || 20, 1000);
  const pageNum = Math.max(Number(page) || 1, 1);
  const offset = (pageNum - 1) * limit;
  const listParams = params.slice();
  listParams.push(limit, offset);

  let orderClause = 'ORDER BY p.name';
  if (sort === 'sku') orderClause = 'ORDER BY p.sku';
  else if (sort === 'price_asc') orderClause = 'ORDER BY p.purchase_price ASC';
  else if (sort === 'price_desc') orderClause = 'ORDER BY p.purchase_price DESC';
  else if (sort === 'updated') orderClause = 'ORDER BY p.updated_at DESC';

  const { rows } = await query(
    `SELECT p.id, p.product_serial, p.sku, p.name, p.status, p.hsn_sac,
            p.brand_id, p.section_id, p.category_id, p.purchase_price,
            p.selling_price, p.profit_amount, p.profit_margin,
            c.name AS category_name,
            b.brand_name, b.brand_number, b.manufacturer,
            s.name AS section_name, dep.name AS department_name, dep.id AS department_id,
            (SELECT pi.storage_key FROM product_images pi WHERE pi.product_id = p.id
              ORDER BY pi.is_primary DESC, pi.sort_order, pi.uploaded_at LIMIT 1) AS primary_image_key,
            (SELECT count(*) FROM product_images pi WHERE pi.product_id = p.id) AS image_count,
            COALESCE((SELECT JSON_ARRAYAGG(sup.company_name)
                        FROM supplier_brands sb JOIN suppliers sup ON sup.id = sb.supplier_id
                       WHERE sb.brand_id = p.brand_id), JSON_ARRAY()) AS providers
       FROM products p
       JOIN brands b ON b.id = p.brand_id
       JOIN sections s ON s.id = p.section_id
       JOIN departments dep ON dep.id = s.department_id
       LEFT JOIN categories c ON c.id = p.category_id
       ${where}
       ${orderClause}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`, listParams);

  // Count query uses only the filter parameters (no LIMIT/OFFSET). The
  // categories join is required because the search clause references c.name.
  const { rows: [{ count }] } = await query(
    `SELECT count(*) AS count
       FROM products p
       JOIN brands b ON b.id = p.brand_id
       JOIN sections s ON s.id = p.section_id
       LEFT JOIN categories c ON c.id = p.category_id
       ${where}`, params);

  // Facet: products per section under the current department/search/brand
  // filters (but ignoring the selected section), so category counts always
  // match what selecting that category will display.
  const { rows: sectionFacetRows } = await query(
    `SELECT p.section_id, count(*) AS count
       FROM products p
       JOIN brands b ON b.id = p.brand_id
       JOIN sections s ON s.id = p.section_id
       LEFT JOIN categories c ON c.id = p.category_id
       ${baseWhere}
       GROUP BY p.section_id`, params.slice(0, params.length - (sectionId ? 1 : 0)));
  const sectionCounts = Object.fromEntries(sectionFacetRows.map((r) => [r.section_id, Number(r.count)]));

  res.json({ data: rows, total: Number(count), page: pageNum, pageSize: limit, sectionCounts });
}));

// Product facets live in link tables (product_colours / product_sizes). They are
// always written in the same transaction as the product row, so a product is
// never persisted half-saved (attributes without its colours/sizes).
async function linkProductFacets(client, productId, colourIds, sizeIds) {
  if (Array.isArray(colourIds)) {
    await client.query('DELETE FROM product_colours WHERE product_id = $1', [productId]);
    for (const colourId of [...new Set(colourIds.filter(Boolean))]) {
      await client.query('INSERT INTO product_colours (product_id, colour_id) VALUES ($1, $2)', [productId, colourId]);
    }
  }
  if (Array.isArray(sizeIds)) {
    await client.query('DELETE FROM product_sizes WHERE product_id = $1', [productId]);
    for (const sizeId of [...new Set(sizeIds.filter(Boolean))]) {
      await client.query('INSERT INTO product_sizes (product_id, size_id) VALUES ($1, $2)', [productId, sizeId]);
    }
  }
}

// Full product record (master row + brand/section/category joins + facets) — the
// shape the product detail page and the edit form both read.
async function loadProduct(id) {
  const { rows } = await query(
    `SELECT p.*, b.brand_name, b.brand_number, b.manufacturer,
            b.manufacturer AS manufacturer_name,
            c.name AS category_name, s.name AS section_name,
            dep.name AS department_name, dep.id AS department_id,
            pt.name AS product_type_name
       FROM products p
       JOIN brands b ON b.id = p.brand_id
       JOIN sections s ON s.id = p.section_id
       JOIN departments dep ON dep.id = s.department_id
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN product_types pt ON pt.id = p.product_type_id
      WHERE p.id = $1`, [id]);
  const product = rows[0];
  if (!product) throw notFoundError('Product not found');
  const [colours, sizes, images] = await Promise.all([
    query(`SELECT c.id, c.code, c.name, c.colour_family, c.swatch_hex, c.is_custom
             FROM product_colours pc JOIN colours c ON c.id = pc.colour_id
            WHERE pc.product_id = $1 ORDER BY c.name`, [id]).then((r) => r.rows),
    query(`SELECT s.id, s.label, s.numeric_value, s.display_order
             FROM product_sizes ps JOIN sizes s ON s.id = ps.size_id
            WHERE ps.product_id = $1 ORDER BY s.display_order, s.label`, [id]).then((r) => r.rows),
    query(`SELECT id, file_name, mime_type, size_bytes, storage_key, is_primary, sort_order, uploaded_at
             FROM product_images WHERE product_id = $1
            ORDER BY is_primary DESC, sort_order, uploaded_at`, [id]).then((r) => r.rows),
  ]);
  return { ...product, colours, sizes, images: images.map((x) => ({ ...x, url: publicUrl(x.storage_key) })) };
}

// Single product — used by /products/:id (detail page) and /products/:id/edit (edit form).
r.get('/products/:id', VIEW, ah(async (req, res) => {
  res.json({ data: await loadProduct(req.params.id) });
}));

r.post('/products', requireAnyPermission(['masters.manage', 'products.create']), ah(async (req, res) => {
  const {
    sku, name, description, brandId, sectionId, categoryId, subcategoryId, productTypeId,
    attributes, hsnSac, taxCategory, purchasePrice, sellingPrice,
    gender, collection, material, pattern, fit, neckType, sleeveType, season, manualSize,
    colourIds, sizeIds,
  } = req.body || {};
  if (!sku || !name || !brandId || !sectionId) throw badRequest('sku, name, brandId, sectionId are required');


  const createdId = await withTransaction(async (client) => {
    const year = new Date().getFullYear();
    const newProductId = newId();
    const productSerial = await nextNumber(client, 'PRD', null, year);
    const { profitAmount, profitMargin } = computeProductProfit(Number(purchasePrice) || 0, Number(sellingPrice) || 0);
    await client.query(
      `INSERT INTO products (id, product_serial, sku, name, description, brand_id, section_id,
              category_id, subcategory_id, product_type_id, attributes, hsn_sac, tax_category,
              purchase_price, selling_price, profit_amount, profit_margin,
              gender, collection, material, pattern, fit, neck_type, sleeve_type, season, manual_size)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
      [newProductId, productSerial, sku, name, description || null, brandId, sectionId,
       categoryId || null, subcategoryId || null, productTypeId || null,
       attributes ? JSON.stringify(attributes) : '{}', hsnSac || null, taxCategory || null,
       Number(purchasePrice) || 0, Number(sellingPrice) || 0, profitAmount, profitMargin,
       gender || 'men', collection || 'mens_wear', material || null, pattern || null,
       fit || null, neckType || null, sleeveType || null, season || null, manualSize || null]);
    await linkProductFacets(client, newProductId, colourIds, sizeIds);
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'create', entityType: 'product', entityId: newProductId, afterValue: { sku, name } });
    return newProductId;
  });
  res.status(201).json({ data: await loadProduct(createdId) });
}));

// Product edit. Every field the edit form submits is persisted (the previous
// version silently dropped prices, material, gender, season, neck/sleeve, sizes,
// colours…), and the row + its link tables are written in one transaction.
r.patch('/products/:id', requireAnyPermission(['masters.manage', 'products.edit']), ah(async (req, res) => {
  const b = req.body || {};
  const { rows: [current] } = await query('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (!current) throw notFoundError('Product not found');

  const EDITABLE = {
    name: 'name', description: 'description', categoryId: 'category_id',
    subcategoryId: 'subcategory_id', productTypeId: 'product_type_id',
    hsnSac: 'hsn_sac', taxCategory: 'tax_category', status: 'status',
    gender: 'gender', collection: 'collection', material: 'material', pattern: 'pattern',
    fit: 'fit', neckType: 'neck_type', sleeveType: 'sleeve_type', season: 'season',
    manualSize: 'manual_size',
  };

  const sets = []; const params = [req.params.id];
  for (const [field, column] of Object.entries(EDITABLE)) {
    if (b[field] === undefined) continue;
    params.push(b[field] === '' ? null : b[field]);
    sets.push(`${column} = $${params.length}`);
  }
  if (b.attributes !== undefined) {
    params.push(JSON.stringify(b.attributes ?? {}));
    sets.push(`attributes = $${params.length}`);
  }
  if (b.purchasePrice !== undefined || b.sellingPrice !== undefined) {
    const pp = Number(b.purchasePrice === undefined ? current.purchase_price : b.purchasePrice) || 0;
    const sp = Number(b.sellingPrice === undefined ? current.selling_price : b.sellingPrice) || 0;
    const { profitAmount, profitMargin } = computeProductProfit(pp, sp);
    params.push(pp, sp, profitAmount, profitMargin);
    sets.push(`purchase_price = $${params.length - 3}`, `selling_price = $${params.length - 2}`,
      `profit_amount = $${params.length - 1}`, `profit_margin = $${params.length}`);
  }

  await withTransaction(async (client) => {
    if (sets.length) await client.query(`UPDATE products SET ${sets.join(', ')} WHERE id = $1`, params);
    await linkProductFacets(client, req.params.id, b.colourIds, b.sizeIds);
  });

  res.json({ data: await loadProduct(req.params.id) });
}));

// ---------- SUPPLIERS / DEALERS (§11.1 + §11.2 ledger) ----------
r.get('/suppliers', VIEW, ah(async (req, res) => {
  const { search, divisionId, status } = req.query;


  const clauses = []; const params = [];
  if (status) { params.push(status); clauses.push(`s.status = $${params.length}`); } else clauses.push(`s.status <> 'archived'`);
  if (search) { params.push(`%${search}%`); clauses.push(`(s.company_name LIKE $${params.length} OR s.code LIKE $${params.length} OR s.gstin LIKE $${params.length})`); }
  if (divisionId) { params.push(divisionId); clauses.push(`EXISTS (SELECT 1 FROM supplier_divisions sd WHERE sd.supplier_id = s.id AND sd.division_id = $${params.length})`); }
  else if (!req.user.isSuperAdmin) { params.push(req.user.divisionIds); clauses.push(`EXISTS (SELECT 1 FROM supplier_divisions sd WHERE sd.supplier_id = s.id AND sd.division_id IN ($${params.length}))`); }
  const { rows } = await query(
    `SELECT s.*, COALESCE((SELECT JSON_ARRAYAGG(d.id) FROM supplier_divisions sd JOIN divisions d ON d.id = sd.division_id WHERE sd.supplier_id = s.id), JSON_ARRAY()) AS division_ids
       FROM suppliers s ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY s.company_name`, params);
  res.json({ data: rows });
}));

r.post('/suppliers', MANAGE, ah(async (req, res) => {
  const { code, companyName, contactPerson, mobile, email, address, gstin, pan, paymentTerms, divisionIds = [], notes } = req.body || {};
  if (!code || !companyName) throw badRequest('code and companyName are required');


  const row = await withTransaction(async (client) => {
    const newSupplierId = newId();
    await client.query(
      `INSERT INTO suppliers (id, code, company_name, contact_person, mobile, email, address, gstin, pan, payment_terms, notes)
       VALUES ($11, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [code, companyName, contactPerson || null, mobile || null, email || null, address || null, gstin || null, pan || null, paymentTerms || 'net_30', notes || null, newSupplierId]);
    const { rows } = await client.query(`SELECT * FROM suppliers WHERE id = $1`, [newSupplierId]);
    for (const d of divisionIds) {
      await client.query(`INSERT INTO supplier_divisions (supplier_id, division_id) VALUES ($1,$2) ON DUPLICATE KEY UPDATE supplier_id = supplier_id`, [rows[0].id, d]);
    }
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'create', entityType: 'supplier', entityId: rows[0].id, afterValue: rows[0] });
    return rows[0];
  });
  res.status(201).json({ data: row });
}));

r.patch('/suppliers/:id', MANAGE, ah(async (req, res) => {
  const { companyName, contactPerson, mobile, email, address, gstin, pan, paymentTerms, divisionIds, status, notes } = req.body || {};


  const before = (await query(`SELECT * FROM suppliers WHERE id=$1`, [req.params.id])).rows[0];
  if (!before) throw badRequest('Supplier not found');
  const row = await withTransaction(async (client) => {
    await client.query(
      `UPDATE suppliers SET company_name=COALESCE($2,company_name), contact_person=COALESCE($3,contact_person),
              mobile=COALESCE($4,mobile), email=COALESCE($5,email), address=COALESCE($6,address),
              gstin=COALESCE($7,gstin), pan=COALESCE($8,pan), payment_terms=COALESCE($9,payment_terms),
              status=COALESCE($10,status), notes=COALESCE($11,notes)
       WHERE id=$1`,
      [req.params.id, companyName || null, contactPerson || null, mobile || null, email || null, address || null,
       gstin || null, pan || null, paymentTerms || null, status || null, notes || null]);
    const { rows } = await client.query(`SELECT * FROM suppliers WHERE id = $1`, [req.params.id]);
    if (divisionIds) {
      await client.query(`DELETE FROM supplier_divisions WHERE supplier_id=$1`, [req.params.id]);
      for (const d of divisionIds) {
        await client.query(`INSERT INTO supplier_divisions (supplier_id, division_id) VALUES ($1,$2) ON DUPLICATE KEY UPDATE supplier_id = supplier_id`, [req.params.id, d]);
      }
    }
    await logAudit(client, { userId: req.user.id, role: req.user.roles.join(','), actionType: 'edit', entityType: 'supplier', entityId: req.params.id, beforeValue: before, afterValue: rows[0] });
    return rows[0];
  });
  res.json({ data: row });
}));

// GET /api/suppliers/:id/history — dealer ledger (§11.2)
r.get('/suppliers/:id/history', VIEW, ah(async (req, res) => {
  const { id } = req.params;


  const { rows: [ledger] } = await query(
    `SELECT count(*) AS total_pos,
            COALESCE(SUM(grand_total), 0) AS total_ordered_value,
            COALESCE(SUM(CASE WHEN status IN ('partially_received','received','closed') THEN grand_total ELSE 0 END), 0) AS received_value
       FROM purchase_orders WHERE supplier_id = $1`, [id]);
  const { rows: history } = await query(
    `SELECT po.id, po.po_number, po.po_date, po.status, po.grand_total, d.name AS division_name
       FROM purchase_orders po JOIN divisions d ON d.id = po.division_id
      WHERE po.supplier_id = $1 ORDER BY po.po_date DESC LIMIT 100`, [id]);
  res.json({ ledger, history });
}));

export default r;
