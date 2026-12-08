# Persistent Architectural Memory & Knowledge Base (MEMORY) — BSC Exclusive POMS

> **Purpose**: Serves as the authoritative source of truth for all historical decisions, critical bug resolutions, architectural constraints, and synchronization requirements across development iterations.

---

## 1. Resolved Critical Bugs & Architectural Decisions

### 1.1 MariaDB 11.8 Generated Column Limitation (Error 1901)
- **Problem**: Migration `001_schema.sql` failed with:
  `Function or expression 'ifnull(parent_category_id,'')' cannot be used in the GENERATED ALWAYS AS clause of parent_category_id_uk`.
- **Root Cause**: MariaDB 11.8 explicitly forbids functions (`IFNULL`, `COALESCE`, `ROUND`) inside virtual generated column expressions.
- **Resolution**: Dropped artificial `_uk` columns from `categories`, `departments`, `number_sequences`, and `product_variants`. Replaced with standard composite unique constraints in migration `008_remove_uk_columns.sql`.

### 1.2 LiteSpeed Idle SIGTERM Shutdown (300s Exit)
- **Problem**: Hostinger LiteSpeed `lsnode` process killed the Node.js backend every 5 minutes if no external requests arrived (`lsnode: no request in 300 seconds, exit`).
- **Resolution**: Added an automated 240s HTTP keep-alive ping loop in `backend/src/server.js` targeting `/api/health`.

### 1.3 Invisible Sidebar Navigation Text & Contrast
- **Problem**: In light mode, the sidebar was white (`#ffffff`) while `.nav-link` or `.sidebar .brand-name` retained white or low-opacity color rules (`color: #fff`, `rgba(255, 255, 255, 0.88)`), rendering text invisible.
- **Resolution**: Updated `frontend/src/styles.css` and `frontend/src/workspace.css` to enforce high-contrast slate (`#0f172a` and `#334155`) on light surfaces and crisp white/ice blue on navy surfaces.

### 1.4 MariaDB Reserved Keyword in SQL Query (`delayed`)
- **Problem**: `ER_PARSE_ERROR` on `/api/lr/dashboard` near `'delayed'`.
- **Root Cause**: `DELAYED` is a reserved SQL keyword in MariaDB/MySQL.
- **Resolution**: Renamed query alias `AS delayed` to `AS delayed_count` in `backend/src/routes/lrTracking.js`.

### 1.5 MariaDB `CAST(… AS JSON)` Parse Error on Purchase Order Save (POST /api/purchase-orders → 500)
- **Problem**: Creating, editing or submitting a PO failed with `ER_PARSE_ERROR` near `JSON), CAST('false' AS JSON))`, thrown from `persistLines` (`backend/src/routes/purchaseOrders.js`).
- **Root Cause**: `COLOUR_SNAPSHOT_SQL` used `CAST('true' AS JSON)` / `CAST('false' AS JSON)` for the `is_custom` snapshot flag. `CAST(… AS JSON)` is MySQL-only syntax; on MariaDB (whose `JSON` type is an alias for `LONGTEXT` with a `JSON_VALID` check) it is rejected while parsing, so the whole PO transaction aborted.
- **Resolution**: The colour snapshot now puts an unguessable sentinel string inside `JSON_OBJECT()` and wraps it in `REPLACE()` to swap the quoted sentinel for the bare `true`/`false` literal. `colour_snapshot` therefore still stores a real JSON boolean (`{"is_custom": true}`) and stays valid JSON on both MariaDB and MySQL. `product_snapshot` / `brand_snapshot` only use `CAST(… AS DOUBLE)`, which MariaDB supports.
- **Invariant**: Never use `CAST(… AS JSON)` or other MySQL-8-only JSON syntax in this codebase; build documents with `JSON_OBJECT()` / `JSON_ARRAYAGG()` / `JSON_SET()`.

### 1.6 Missing Product Detail Endpoint + Single-Field Product Edits
- **Problem**: `/products/:id` (product detail) and `/products/:id/edit` are routed pages, but the backend had no `GET /api/products/:id` (only list, create and PATCH), so both pages failed with 404. Separately, `PATCH /api/products/:id` only persisted name/description/category/attributes/hsn/status, silently discarding the prices, material, gender, season, neck/sleeve, `colourIds` and `sizeIds` the edit form submits; `POST /api/products` discarded the same fields.
- **Resolution**: Added `GET /api/products/:id` (`loadProduct()` returns the master row with brand/category/section joins plus `colours[]`, `sizes[]`, `images[]` with public URLs). POST and PATCH now write the complete product contract, recompute `profit_amount`/`profit_margin` server-side and replace the `product_colours`/`product_sizes` links inside the same transaction as the row.
- **Also fixed**: `GET /api/settings/public` (public boot flags used by the login/tracking bootstrap) was called by the frontend but never implemented; it is now registered before the auth middleware in `misc.js`.
- **Known gap**: `frontend/src/pages/AuctionPage.jsx` (supplier bidding, §21.1) is not routed in `App.jsx`, calls `/api/api/auctions` (double prefix), and has no backend routes or tables. It is dead code, not a working module.

---

## 2. Core Architectural Invariants (DO NOT VIOLATE)

1. **Collation Uniformity**: Every new or altered table must strictly use `COLLATE utf8mb4_unicode_ci` and `ENGINE=InnoDB`.
2. **Zero-Secret Commits**: Never stage `.env` or credential files to Git.
3. **No Destructive Drops**: Never drop production database tables without prior export and backward-compatible migration files.
4. **Parameter Binding**: Never concatenate raw variables into SQL queries; always use `?` placeholders with `db.query()`.

## Import review invariants (27 November 2026)

- Mapping preview does not apply product changes; confirmation remains an explicit separate action.
- Import execution locks the existing history row and writes product changes, row outcomes and final history status within the transaction. No new schema was introduced by the UI redesign.
- The isolated frontend review harness uses empty responses and rejects mutations. Never deploy it or treat it as real-record verification.
- Production readiness remains unverified; see `backend/docs/UI_UX_REDESIGN_REPORT.md` for test scope and remaining blockers.
