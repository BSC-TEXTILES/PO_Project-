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

### 1.7 MariaDB Rejects MySQL's `->>` JSON Operator (PO detail + reports 500)
- **Problem**: `GET /api/purchase-orders/:id`, the PO export bundle and `GET /api/reports/men-summary` failed with `ER_PARSE_ERROR` near `>>` on MariaDB.
- **Root Cause**: the queries unwrapped snapshot columns with `i.product_snapshot->>'$.name'`. The `->` / `->>` arrow operators are MySQL syntax; MariaDB only added them in **13.1**, so on 12.3 they are a parse error.
- **Resolution**: all snapshot reads now use `JSON_UNQUOTE(JSON_EXTRACT(col, '$.key'))`, which works on both engines (`backend/src/routes/purchaseOrders.js`, `backend/src/routes/reports.js`).
- **Invariant**: never use `->` / `->>` in this codebase — use `JSON_EXTRACT()` / `JSON_UNQUOTE(JSON_EXTRACT())` / `JSON_VALUE()`.

### 1.8 Company-Wide Document Numbers Repeated the Same Value (second product create → 409)
- **Problem**: the first `POST /api/products` succeeded, every later one failed with `409 A record with this unique identifier already exists` (duplicate `product_serial`).
- **Root Cause**: `nextNumber()` relied on `INSERT … ON DUPLICATE KEY UPDATE` against the unique key `(entity_type, division_id, seq_year)`. SQL unique indexes treat `NULL`s as distinct, so for company-wide counters (products pass `divisionId = null`) the key never matched: every call inserted a new row starting at 1 and returned `PRD-2026-00001` again.
- **Resolution**: `nextNumber()` now looks the counter row up (`… FOR UPDATE`), increments it, and only inserts when it is genuinely missing (`backend/src/config/db.js`). Verified: two consecutive product creates returned `PRD-2026-00002` and `PRD-2026-00003`.

### 1.9 `/api/settings/public` Was Shadowed by the `/api` Routers
- **Problem**: the login/tracking bootstrap call always answered `401 Authentication required`.
- **Root Cause**: the route was declared before `r.use(authenticate)` inside `misc.js`, but `misc.js` is mounted *after* routers such as `uploads.js`, `files.js` and `masters.js`, which are mounted on `/api` and run `r.use(authenticate)` for **every** `/api/*` request — so the public route was unreachable.
- **Resolution**: the handler is exported from `misc.js` and registered directly in `app.js` (`app.get('/api/settings/public', publicSettings)`) ahead of those mounts.

### 1.10 Colour `code` Collided on Shared Name Prefixes (409)
- **Problem**: creating a second colour whose name shared a prefix with an existing one failed with a duplicate-key error.
- **Root Cause**: `POST /api/colours` derived the unique `code` from `name` truncated to 12 characters, so `"Navy Blue Premium …"` and `"Navy Blue Deluxe …"` both became `NAVY-BLUE-PR`.
- **Resolution**: the code is now slugged from the whole name (32 chars) with the first free numeric suffix when taken; an explicitly supplied duplicate code returns a readable 400 instead of a raw duplicate-key error.

### 1.11 Stale Bundles in `backend/dist`, `dist` and `backend/public` (deploy served old code)
- **Problem**: the three distribution folders held **220** hashed asset files (three or more builds of every page) while a fresh build produces **56**. `app.js` registers the first candidate folder that contains `index.html`, so a deploy could serve an old bundle, and React lazy chunks could load code that no longer exists.
- **Resolution**: all three folders were emptied and re-synced from `frontend/dist` (`56` assets each, identical names).
- **Invariant**: after every `npm run build --prefix frontend`, replace — do not merge — the contents of `backend/dist`, `dist` and `backend/public`.

### 1.12 Receipt Response Reported the Pre-Post Status (`status: "draft"` on a posted receipt)
- **Problem**: `POST /api/receipts` with `post: true` posted the receipt and increased inventory, but the JSON body returned `status: "draft"`, so the UI showed an unposted receipt until a reload.
- **Root Cause**: `receipts.js` read the receipt row, called `postReceipt()` (which sets `status='posted'` and reconciles the PO), then returned the row it had read **before** the update.
- **Resolution**: the row is re-read after `postReceipt()` and that saved row is returned (`backend/src/routes/receipts.js`). Verified: `POST /api/receipts` now answers `status: "posted"`, stock goes `0 → 5`, and the PO moves to `received`.

### 1.13 Every PO Rejection / Send-Back Failed (approval_instances enum)
- **Problem**: `POST /api/purchase-orders/:id/approval-action` with `rejected` or `send_back` returned 500 and rolled back.
- **Root Cause**: `approval_instances.status` was declared with the PO status list, which has no `rejected` / `sent_back`; the engine writes those values. Strict SQL mode → `ERROR 1265 Data truncated`. On non-strict servers the value was silently stored as `''`.
- **Resolution**: migration `010_po_operations.sql` extends the enum and repairs `''` rows from the last approval action. Covered by `backend/tests/po-lifecycle.e2e.mjs`.
- **Invariant**: when code writes a new value into an ENUM column, the migration that adds the value must ship with it.

### 1.14 PO Operations Added (cancel, duplicate, supplier confirmation, remarks, summary, Excel)
- `POST /:id/cancel`, `/:id/duplicate`, `/:id/supplier-confirmation`, `GET|POST /:id/remarks`, `GET /summary`, `GET /export/xlsx` — see API.md §2. The e2e suite already called `/cancel` for cleanup before the route existed (it silently 404'd).
- The register filter is one helper (`buildPOFilter`) shared by list, summary and exports — change filters there only.
- PO detail returns internal remarks as **`internalRemarks`**: the header already has a `remarks` text column; reusing that key crashed the detail page (React error #31) and would have loaded an array into the edit form.
- Duplicating copies `purchase_order_taxes.po_item_id` remapped by `line_no`; never copy child rows with their old foreign keys.

### 1.15 Other Fixes (December 2026)
- **Duplicate root categories**: unique index ignored `NULL` parents; create/update now check with `parent_category_id <=> ?` and return 409.
- **PO edit**: department fell back to `departments[0]` when no collection was re-picked (moved the PO to another department); an edit with an empty `lines` array wiped all lines; payment terms / location were not validated (raw 500). All fixed; `locationId`, `paymentTerms`, `deliveryTerms` now saved.
- **Double PO on retry**: the create form sent no `idempotencyKey`; a retry after a failed submit created a second PO. The form now sends one key per session and switches to PUT after the first save.
- **PO attachments**: list/upload had no permission check (any authenticated user in the division); delete checked a non-existent `po.approve`. Now `po.view` / working-role permissions / `approvals.act`.
- **Reports**: cancelled POs were added into total purchase value; brand-wise status counts summed per line (a 3-line PO counted 3×), `rejected_pos` compared against a status that never exists, and pending value multiplied the PO total per line. All corrected; dashboard total now equals the PO summary.
- **Register KPI "In Progress"** card filtered to `issued` only; dashboard "Received & Closed" link excluded closed. Cards now use multi-status filters.
- **Install-app modal** blocked every page load in Chrome/Edge; it now shows once per browser.
- **Migrator** created the DB and `schema_migrations` with `utf8mb4_0900_ai_ci` (MariaDB-incompatible) — now `utf8mb4_unicode_ci`. `@index table.name` marker added to both migrators.

### 1.17 RBAC Hardening (9 December 2026)
- **Self-signup was active immediately** (comment and UI said "inactive until an admin activates"). Now `inactive`; admin activates from Users.
- **Reference data leaked to zero-permission accounts**: `GET /departments`, `/manufacturers`, `/locations`, `/product-types`, `/collections`, `/videos*` only checked sign-in. Now `requireReferenceRead()` / `VIDEO_READ` (see `middleware/auth.js`). Guarded by `tests/rbac-zero-access.mjs`.
- **Deactivation / password reset left sessions open** (blocked only while inactive; reactivation revived them). Both now end sessions; new `POST /users/:id/revoke-sessions`.
- **Escalation paths closed**: self-modification of access; delegated `roles.manage` granting beyond own permissions or editing own role; duplicating `super_admin`; unvalidated role codes / ids / status / permission ids (raw 500s or silent drops). Granting `super_admin` needs `confirmPassword`.
- **Request ids**: `utils/requestContext.js` (AsyncLocalStorage) — every response has `X-Request-Id`; `logAudit` stamps it automatically.
- **Invariant — session rows**: `user_sessions` has UNIQUE(user_id, tab_id); a new sign-in in the same tab replaces the row. Full sign-in history therefore lives in `audit_logs` (`action_type = 'login'`), which `GET /users/:id/sessions` returns as `history`.
- **Not changed**: login reveals "Account is not active" before checking the password (account enumeration, minor); `/uploads` is public static (see SECURITY.md residual risk); no HR module exists, so no HR role was invented.

### 1.16 Dashboard Shipment Counts & Fluid UI (9 December 2026)
- **Dashboard LR counts were wrong**: `/reports/dashboard` counted only legacy statuses (`at_hub`, `exception`), lumped out-for-delivery into In Transit, ignored `goods_received`/`completed` for Delivered, included draft LR records, and a bare `catch {}` hid errors as zeros. It now reuses `groupSql()` from `utils/logistics.js` (with `delayGraceDays`) plus `record_state = 'active'`; counts verified equal to the LR list pages. Errors are logged.
- **Fresh installs lacked `lr.confirm_delivery`** for `domain_admin` / `receiving_user`: migration 011 grants it with `INSERT … SELECT … WHERE r.code IN (…)`, which matches nothing when migrations run before the seed creates the roles. `scripts/seed.js` now grants it as well. Databases whose roles existed before 011 ran are unaffected.
- **Fluid components** (`frontend/src/components/Fluid.jsx`): `LiquidFill`, `LiquidBar`, `AnimatedNumber`. Invariant: they show only caller-supplied ratios of API data; unknown → "—" (never 0%); motion off under `prefers-reduced-motion`.
- **Live refresh**: Dashboard and PO details now subscribe to `useLiveRefresh` (WebSocket change bus); dashboard Retry refetches instead of `location.reload()`.
- **Design tokens**: spec palette in both `:root` blocks; ~270 hard-coded legacy hex colours in CSS now use `var(--accent|ink|muted|line|ok|warning|danger|brand)`. Inline colours in JSX are not migrated yet.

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

## Login demo accounts (9 December 2026)

- The login page lists one demo login per role (11 roles) **only in demo mode**. Clicking a card fills in the email and password; the user still signs in normally.
- Single source: `DEMO_ACCOUNTS` in `backend/src/utils/demoMode.js` (must match `backend/scripts/seed.js`). `GET /api/settings/public` returns them only when `isDemoMode()` is true.
- In demo mode, `autoMigrate` → `ensureDemoAccounts` creates any **missing** demo user with its role and division/section scope. Existing users are never changed (a changed password stays changed).
- Demo accounts are ordinary users: RBAC is enforced server-side exactly as for real users (verified: all 11 log in; only Super Admin gets 200 on `/api/users`; only Super Admin, Domain Admin and Auditor get 200 on `/api/audit-logs`).
- **Invariant:** set `DEMO_MODE=false` on any live system, otherwise the passwords are shown publicly on the login page.

## Full verification pass (9 December 2026)

- `backend/database/mysql/010_po_operations.sql` was still **PENDING** on the local test database. The PO reject/cancel/duplicate/remarks code (and `po.cancel`) fails with 500 until it is applied. Applied with `npm run db:migrate`; `npm run db:check` then reported no pending migration (75 tables).
- Any environment built before 010 must run `npm run db:migrate` before the PO operations endpoints are trusted.
- Suites that passed on the migrated database: backend unit 24/24, http-readonly 23/23, CRUD e2e 70/70, role dashboards 72/72, PO lifecycle 62/62 (incl. reject, supplier confirm, remarks, cancel, duplicate), API sweep 77 GET routes x 3 users with **no 5xx**, project e2e 54/54, db-integrity all checks (102 FKs, 75 tables CHECK OK), frontend vitest 25/25, frontend build OK.
- Frontend pages call 148 distinct API paths. A cross-check against the router table found one orphan: `frontend/src/pages/AuctionPage.jsx` calls `/api/auctions*` (four paths) that do not exist and the page has no route. It is dead code; it does not affect the running app.
- Distributions `frontend/dist`, `backend/dist`, `public`, `backend/public` and `dist` were re-copied after the build: 57 identical assets and one identical `index.html` in each.
- Still open: the production database rejects the configured account (`ER_ACCESS_DENIED_ERROR`), so migration 010 and all runtime checks are unproven on the live server.

## UI readability pass (9 December 2026)

- **Blocking profile popup.** `ProfileModal` was rendered for every account without `profileUpdatedAt` and passed `onComplete` (an undefined prop) as its close handler. The close button and Escape called `undefined`, and the popup returned on the next render, so no page could be used. `App.jsx` now keeps a dismissal flag and passes a real handler; the popup has a **“Do this later”** button and remembers the dismissal for the browser session (`sessionStorage` flag, UI state only).
- **Internal codes shown to users.** Page subtitles and hints printed FRS/rule codes (`§10`, `§15`, `§17.1`, `RB-005`, `RB-012`, `RB-013`, `RB-016`, `RB-017`, `SC-8`). These are removed from user-visible text in Catalogue, Calendar, Audit Trail, Chat, Masters, PO Details, Receipts and Approvals. Keep such codes in code comments and docs only.
- `Sizes` now prints “1 size” / “12 sizes” instead of “1 sizes”.
- The sidebar permission filter added in `c917f4f` made the navigation test fail (its test user had only `po.view`, so `LR Tracking` could not appear). The test now grants `lr.view` for the name-filter case and a new test asserts that a module without permission stays hidden. Frontend suite: 26 tests.
- All app routes were opened in the browser with the seeded admin account: no error banner on any page. Checked visually: dashboard, purchase orders, create purchase order, catalogue, masters, sizes, receipts.



## LR Tracking / Logistics module (9 December 2026)

- New API `/api/logistics` (`backend/src/routes/logistics.js`). It is mounted **before** `/api/auth` because the public `/webhooks/:code` route must not hit the blanket authentication on the bare `/api` routers.
- `delayed` is a reserved word in MySQL 8. Never use it as a column alias (use `delayed_count`).
- Location codes are BEL/DAV/SHI; division codes are BLG/DVG/SMG. Convert with `toStoreCode` / `toDivisionCode` in `utils/logistics.js`.
- Invariants:
  - Every status change goes through `applyStatusChange`, which stores the event, syncs the PO shipment fields and notifies.
  - Only `createReceipt` (receipts.js) changes PO received quantities or PO status.
  - Data from a transporter can never set the receipt statuses.
- Legacy bugs fixed in `routes/lrTracking.js`:
  - The scope filter used a literal `IN (1)`, which hid every shipment from non-admins.
  - The query used `s.name` where the column is `s.company_name`.
  - `/confirm` inserted a fake "In Transit" event.
  - Legacy receive overwrote the PO status.
- The old pages in `frontend/src/pages/LRTracking/*` are no longer routed, except `LRUpload` (`/lr-tracking/scan`). Old URLs (`/upload`, `/track`, `/receiving`) redirect.
- Tests: with the throwaway-DB env vars, `node tests/logistics.e2e.mjs` gives 86/86 passing.

## Final verification pass (10 December 2026)

- Removed the leftover diagnostic scripts `backend/tmp-api-verify.mjs`, `backend/tmp-check-users.mjs`, `backend/tmp-perms.mjs`. No code imports them.
- Rebuilt the client and re-synced `frontend/dist` → `backend/dist`, `backend/public`, `dist`. All four folders hold the same 68 assets and one identical `index.html` (`index-BbYKzpYS.js`).
- Checks on the throwaway `poms_verify` database (MySQL 8.0.46, 76 tables, 11 migrations, nothing pending):
  - backend unit 24/24, frontend vitest 33/33 (7 files)
  - `scripts/e2e.mjs` 54/54
  - `scripts/db-integrity.mjs` all checks OK (104 foreign keys, CHECK TABLE 76 OK)
  - live API on port 5055: 30 read routes answered 200, no 5xx; `/` served the new bundle and the asset answered 200
- Still open, needs the user:
  - Production MariaDB rejects the configured account (`ER_ACCESS_DENIED_ERROR`). Reset the password in Hostinger hPanel, update `DB_PASSWORD` in `backend/.env` and `.env.production`, add the IP in Remote MySQL, then run `npm run db:migrate --prefix backend` and `npm run db:check --prefix backend`.
  - Uploads still use the disk driver (`backend/uploads`, served at `/uploads/...`). Moving them to MySQL LONGBLOB needs a change in `utils/storage.js`, `app.js`, `import.js`, `poExport.js`, `videos.js`, `lrTracking.js` and `logistics.js`, so it needs your approval first.

## Sourcing workflow, vendor portal and finance (11 December 2026)

- **New backend routers:**
  - `requisitions.js`, `vendorPortal.js`, `invoices.js`, `workflow.js` and `vendorAccounts.js`, with helpers in `utils/sourcing.js`.
  - `/api/vendor-portal` is mounted before the blanket-authenticated `/api` routers. It has its own `authenticateVendor` over `vendor_sessions`.
  - The router ends with a 403 guard, so nothing else is reachable with a vendor token.
- **Migration:** `012_sourcing_workflow.sql` (identical in `database/mysql` and `backend/database/mysql`). It was applied twice on a fresh MySQL 8.0.46; the second run reported "Database schema is up to date".
- **Invariants:**
  - The server recalculates every quotation, award, PO and invoice total. Client totals are previews only.
  - `generate-po` uses only the approved award (`quotation_awards.status = 'approved'`) and is idempotent. Generated POs start as `approved` because the recommendation already went through the hierarchy. PO line value is purchase price + margin − discount: margin 0, vendor discount as a percent, GST from the quote.
  - Vendors can never use `attachments` (`uploaded_by` references `users`). Use `vendor_documents`. Likewise, vendor dispatches are notices in `vendor_dispatches`, never `lr_tracking` rows.
  - Vendor actions on POs are written to `audit_logs` with `user_id NULL` and `user_role = 'vendor'`, and also to `vendor_audit_logs`.
  - Self-approval guard: it applies to sourcing recommendations only (`sourcing_allow_self_approval`, default `false`). The existing PO approval engine is unchanged; whether it should get the same guard is the owner's decision.
  - `BRAND_IMAGE_AUTOFETCH` is off by default. The Wikipedia lookup used to attach brand images automatically; their licence cannot be verified, so it is opt-in. Fetched images are marked `unverified (automatic lookup)` and the brand card says so.
  - The vendor SPA lives under `/vendor/*` and is rendered by `App.jsx` before the staff `isSignedIn` check. It uses its own axios instance (`vendor/vendorApi.js`) and the `poms_vendor_token` storage key. `api.js` treats `/vendor` and `/vendor/…` as public paths, so a staff-token refresh failure never redirects a vendor. Note: `/vendor-accounts` is a staff page and is not public.
- **Frontend:**
  - Sidebar regrouped into 9 modules, plus `components/WorkflowNav.jsx`.
  - New pages: `Requisitions`, `RequisitionForm`, `RequisitionDetail`, `Invoices`, `WorkflowStage`, `Inventory` and `VendorAccounts`.
  - The Approvals page shows vendor recommendations. The PO details page shows the sourcing, dispatch and invoice panel and a rejected-quantity column.
  - Brand logo and product image uploads go through `ImageRightsDialog` (licence, source and confirmation).
- **Verification (throwaway MySQL 8.0.46 on :3307, fresh DB):**
  - Backend: unit 24/24, `test:po` 62/0, `test:rbac` 71/0, `test:crud` 70/0, `test:roles` 72/0, `test:logistics` 86/0.
  - `tests/sourcing.e2e.mjs` 89/0, re-runnable on the same DB (invoice numbers are unique per run).
  - `test:zero-access`: 122 GET routes, 113 × 4xx, and the 9 × 2xx return no protected data. `test:sweep`: no 5xx.
  - Frontend: vitest 38/38 (8 files, including the new `tests/sourcing.test.jsx`). Build OK.
  - Headless Edge smoke test: 24 staff and vendor screens rendered with no console errors.
  - `frontend/dist` replaced into `backend/dist`, `backend/public`, `public` and `dist`: 82 files each, `index-C5WncmQT.js`.
- **Not done or still open:**
  - Migration 012 has not been applied to production (the production DB is unreachable from this PC). Run `npm run db:backup` first.
  - No real brand logos were downloaded, because their licences cannot be verified. Upload them manually with licence details.
  - No email or WhatsApp delivery for vendor notifications (in-portal only).
  - No mobile-viewport visual test.
