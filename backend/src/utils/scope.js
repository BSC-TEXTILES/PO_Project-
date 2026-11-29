// Shared data-scoping rules (RB-001 division scope, RB-018 no cross-division
// leakage, collection/section scope). Used by the reports API and the role
// dashboards so both always apply exactly the same visibility rules.
import { query } from '../config/db.js';

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Location codes used by the header dropdown / LR module that differ from division code.
export const LOCATION_CODE_ALIASES = { BGV: 'BLG', BEL: 'BLG', DAV: 'DVG', SHI: 'SMG' };
export const LR_STORE_ALIASES = { BLG: 'BEL', BGV: 'BEL', DVG: 'DAV', SMG: 'SHI' };
const escapeLike = (v) => v.replace(/[\\%_]/g, (c) => '\\' + c);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Resolve ?location= (division UUID, code, or name) to division IDs.
// null = no location filter. An unknown location matches nothing (never "everything").
export async function resolveLocationDivisionIds(req) {
  const locParam = req.query.location || req.query.locationId || req.query.divisionId || req.query.location_id || req.query.division_id;
  if (!locParam) return null;
  const str = String(locParam).trim();
  if (!str || str.toLowerCase().includes('all location') || str.toLowerCase() === 'all') return null;
  if (UUID_RE.test(str)) return [str];

  const code = LOCATION_CODE_ALIASES[str.toUpperCase()] || str;
  // "Davangere" vs "Davanagere": tolerate the optional 'a' before 'g'.
  const fuzzy = `%${escapeLike(str).replace(/an?g/i, 'a%g')}%`;
  const { rows } = await query(
    `SELECT id FROM divisions WHERE code = $1 OR name LIKE $2 OR location LIKE $2`, [code, fuzzy]);
  return rows.length ? rows.map((r) => r.id) : [NIL_UUID];
}

// Divisions this request may see: the requested location intersected with the
// user's assigned divisions (RB-001). null = all divisions (super admin, no filter).
export async function effectiveDivisionIds(req) {
  const locDivIds = await resolveLocationDivisionIds(req);
  if (req.user.isSuperAdmin) return locDivIds;
  const mine = (req.user.divisionIds || []).map(String);
  return locDivIds ? locDivIds.filter((id) => mine.includes(String(id))) : mine;
}

// Purchase-order scoping: division scope (RB-001) AND collection scope. A user
// assigned only the Men's collection sees Men's numbers only — no leakage,
// including through ?sectionId=. Optional ?from / ?to filter po_date unless
// dates: false (e.g. delivery schedules, which are not about the order date).
export async function poScope(req, { alias = 'po', dates = true } = {}) {
  const clauses = [];
  const params = [];
  const divIds = await effectiveDivisionIds(req);
  if (divIds) {
    params.push(divIds); // [] binds as NULL → matches nothing
    clauses.push(`${alias}.division_id IN ($${params.length})`);
  }

  const mySections = req.user.isSuperAdmin ? [] : (req.user.sectionIds || []).map(String);
  if (req.query.sectionId) {
    const wanted = String(req.query.sectionId);
    params.push(mySections.length && !mySections.includes(wanted) ? NIL_UUID : wanted);
    clauses.push(`${alias}.section_id = $${params.length}`);
  } else if (mySections.length) {
    params.push(mySections);
    clauses.push(`${alias}.section_id IN ($${params.length})`);
  }

  if (dates && req.query.from && DATE_RE.test(String(req.query.from))) {
    params.push(String(req.query.from));
    clauses.push(`${alias}.po_date >= $${params.length}`);
  }
  if (dates && req.query.to && DATE_RE.test(String(req.query.to))) {
    params.push(String(req.query.to));
    clauses.push(`${alias}.po_date <= $${params.length}`);
  }
  return { params, W: clauses.length ? clauses.join(' AND ') : 'TRUE', divIds };
}

// LR shipments are keyed by store code (BEL / DAV / SHI), not division id.
// Returns null for "no restriction", or the list of store codes the user may see
// ([] = none).
export async function lrStoreCodes(divIds) {
  if (divIds === null) return null;
  if (!divIds.length) return [];
  const { rows } = await query(`SELECT code FROM divisions WHERE id IN ($1)`, [divIds]);
  return rows.map((d) => LR_STORE_ALIASES[d.code] || d.code);
}
