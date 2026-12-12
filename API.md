# REST API Reference (API) — BSC Exclusive POMS

> **Base URL**: `https://po.bsctextiles.in/api`  
> **Auth Scheme**: HTTP Bearer Token (`Authorization: Bearer <JWT>`)  
> **Standard Response Envelope**: `{ "ok": true, "data": ... }` or `{ "ok": false, "error": "..." }`

---

## 1. Authentication & Security Endpoints

### 1.1 GET `/api/auth/captcha`
- **Auth**: Public
- **Description**: Generates an unambiguous 5-character SVG anti-bot challenge.
- **Response `200 OK`**:
  ```json
  { "ok": true, "data": { "id": "uuid-string", "svg": "<svg xmlns=...>...</svg>" } }
  ```

### 1.2 POST `/api/auth/login`
- **Auth**: Public (Rate-limited: 60/min)
- **Payload**:
  ```json
  { "email": "user@bsctextiles.in", "password": "Password123!", "captcha_id": "...", "captcha_solution": "..." }
  ```
- **Response `200 OK`**:
  ```json
  {
    "ok": true,
    "token": "eyJhbGciOiJIUzI1NiIsIn...",
    "user": {
      "id": 1,
      "email": "user@bsctextiles.in",
      "fullName": "Rajeshwar V. Rao",
      "roles": ["super_admin"],
      "permissions": ["dashboard.view", "po.view", "po.create", "..."]
    }
  }
  ```

### 1.3 GET `/api/auth/me`
- **Auth**: Bearer Token
- **Description**: Returns currently authenticated user context and active permissions.

### 1.4 POST `/api/auth/logout`
- **Auth**: Bearer Token
- **Description**: Revokes active session token in `user_sessions`.

### 1.5 POST `/api/auth/signup`
- **Auth**: none (rate-limited 5/min/IP)
- **Behaviour**: creates the account as **`inactive`** with no roles. Sign-in is refused until an administrator activates it (`PATCH /api/users/:id { status: 'active' }`); an activated account with no role has no permissions (default deny).
- **Response `201`**: `{ message, status: 'inactive' }`

### 1.6 Request ids
Every response carries `X-Request-Id` (the client's value if it is 8–64 plain characters, otherwise a server UUID). Audit rows written during the request store it in `audit_logs.request_id`.

## 1A. User & Role Administration (RBAC)

All routes need `users.manage`; changing access additionally needs the Administrator (`super_admin`) unless stated.

| Route | Notes |
|---|---|
| `PATCH /api/users/:id` | Validates `status` (`active`/`inactive`/`archived`), role codes, location and section ids (400 on unknown). Changing your **own** roles/locations/sections/status → 403 (unchanged values are allowed). Deactivation ends all of the user's sessions at once and is audited as `deactivate`. Newly granting `super_admin` requires `confirmPassword` (the acting admin's password) → 403 otherwise. |
| `PUT /api/users/:id/access` | Same validation; unknown permission ids in `permissionOverrides` → 400; own account → 403; `super_admin` grant needs `confirmPassword`. |
| `POST /api/users` | Same `super_admin` confirmation and validation. |
| `POST /api/users/:id/reset-password` | Not for your own account (use Profile → Change password). Ends all of the target's sessions, sets `force_password_reset`, clears lockout. Returns `{ ok, sessionsRevoked }`. |
| `POST /api/users/:id/revoke-sessions` | Signs the user out everywhere. `{ ok, sessionsRevoked }`. Audited `sessions_revoked`. |
| `GET /api/users/:id/sessions` | `{ data: current per-tab sessions, history: sign-in/out audit events, revocations }`. |
| `GET /api/users/:id/history` | Account and permission change history (audit trail, with `request_id`). |
| `GET /api/roles/meta/summary` | `total_users, active_users, inactive_users, awaiting_activation, active_without_role, users_with_denies, total_roles, active_roles, custom_roles`. |
| `GET /api/roles/:id/history` | Permission change history for one role. |
| `POST /api/roles`, `PUT /api/roles/:id/permissions`, `POST /api/roles/:id/duplicate`, `PATCH /api/roles/:id` | `super_admin` or `roles.manage`. Permission ids are validated (400). A non-Super-Admin manager cannot grant a permission they do not hold, cannot change a role they hold, and cannot touch `super_admin` (403). The Super Admin role cannot be duplicated (400). An `inactive` role grants nothing, effective on the holder's next request. |

Reference lists `GET /api/departments`, `/api/manufacturers[/:id]`, `/api/locations[/:id]`, `/api/product-types[/:id]`, `/api/collections` need the module's own `*.view` or one of `masters.view`, `catalogue.view`, `products.view`, `po.view`, `po.create`; `/api/videos*` need `videos.view` or `masters.view`. Previously any signed-in account could read them.

---

## 2. Purchase Orders Endpoints

All purchase-order routes require a Bearer token. Every read and write is limited to the caller's divisions (and assigned sections, when the user has any); super admins see everything. Monetary values are always recomputed on the server.

### 2.1 GET `/api/purchase-orders` — register
- **Auth**: `po.view`
- **Query params** (all optional, combinable):
  - `status` — one status or a comma-separated list: `draft`, `submitted`, `under_review`, `approved`, `issued`, `partially_received`, `received`, `closed`, `cancelled`. An unknown status returns `400`.
  - `overdue=1` — approved / issued / partially received orders whose `expected_delivery_date` is before today (business time zone).
  - `rejected=1` — drafts that an approver rejected and that have not been resubmitted.
  - `search` — PO number, supplier, section, division, LR number, or any product name / SKU on the order.
  - `divisionId`, `departmentId`, `sectionId`, `supplierId`, `from`, `to` (PO date, `YYYY-MM-DD`).
  - `page` (default 1), `pageSize` (default 20, max 100).
- **Response `200`**: `{ "data": [ { id, po_number, version, po_date, status, grand_total, subtotal, expected_delivery_date, lr_number, transporter_name, shipment_status, rejected_at, supplier_confirmed_at, cancelled_at, division_name, department_name, section_name, supplier_name, location_name, total_quantity, is_overdue } ], "total": 42, "page": 1, "pageSize": 20 }`

### 2.2 GET `/api/purchase-orders/summary` — dashboard cards
- **Auth**: `po.view`. Accepts the same non-status filters as the register (`divisionId`, `departmentId`, `sectionId`, `supplierId`, `from`, `to`, `search`).
- **Response `200`**: `{ "data": { total, draft, rejected, submitted, under_review, pending_approval, approved, issued, partially_received, received, closed, cancelled, overdue, total_value, open_value } }`. `total_value` excludes cancelled orders; `open_value` is the value still awaiting goods.

### 2.3 POST `/api/purchase-orders` — create draft
- **Auth**: `po.create`
- **Body**: `{ supplierId, departmentId, sectionId, divisionId?, locationId?, paymentTerms?, deliveryTerms?, taxScheme?, expectedDeliveryDate?, remarks?, idempotencyKey?, lines: [ { productId, colourId?, purchasePrice, marginPercent, discountType?, discountValue?, quantities: [ { sizeId | sizeLabel, quantity } ] } ] }`
- `paymentTerms`: `advance` | `net_30` | `net_60` | `against_delivery` | `custom`. `locationId` must be an existing, non-archived location. `idempotencyKey` (UUID, one per form session) makes retries return the PO already created instead of a duplicate.
- **Response `201`**: the stored PO row. **Errors**: `400` for missing lines, inactive supplier, unknown location or invalid payment terms.

### 2.4 PUT `/api/purchase-orders/:id` — edit draft
- **Auth**: `po.edit`. Draft only (`403` otherwise — approved orders are changed through an amendment). Same body as create; `lines` is required and must not be empty.

### 2.5 GET `/api/purchase-orders/:id` — detail
- **Auth**: `po.view`. `:id` is the UUID or the PO number.
- Returns the header (supplier contact, delivery location, payment / delivery terms, shipment fields, `rejected_at`, `rejection_reason`, `cancel_reason`, `cancelled_by_name`, `supplier_confirmed_at`, `supplier_reference`, `is_overdue`) plus `items`, `taxes`, `charges`, `approvals`, `approvalActions`, `receipts`, `timeline` (audit + approval events) and `internalRemarks`.

### 2.6 Lifecycle actions
| Method & path | Permission | Allowed from | Effect |
| :--- | :--- | :--- | :--- |
| POST `/:id/submit` | `po.submit` | `draft` | Recomputes totals, snapshots, routes to the matching approval rule; clears any earlier rejection. |
| POST `/:id/approval-action` `{ action, comments }` | `approvals.act` + configured approver | `submitted`, `under_review` | `approved`, `rejected`, `send_back`, `hold`, `escalated`. Comments are mandatory for `rejected` / `send_back`. Rejection returns the PO to `draft` and sets `rejected_at` / `rejection_reason`. |
| POST `/:id/issue` | `po.issue` | `approved` | Sends the PO to the supplier (`issued`). |
| POST `/:id/supplier-confirmation` `{ reference? }` | `po.issue` | `issued`, `partially_received` | Records the supplier's acknowledgement and order reference. |
| POST `/:id/amend` | `po.amend` | `approved`, `issued`, `partially_received` | Creates a new draft version (`-A{n}`). |
| POST `/:id/close` | `po.close` | `issued`, `partially_received`, `received` | `closed`. |
| POST `/:id/cancel` `{ reason }` | `po.cancel` | `draft` … `issued` with no posted receipt | `cancelled`; open approval and draft receipts are cancelled; reason, user and time are stored. |
| POST `/:id/duplicate` | `po.create` | any | New draft with a new PO number, same header (except delivery date), lines, quantities, taxes and charges. Prices are recomputed on submit. |

Receiving goods (`POST /api/receipts`) moves the PO to `partially_received` / `received` automatically.

### 2.7 Internal remarks
- GET `/api/purchase-orders/:id/remarks` — `po.view`.
- POST `/api/purchase-orders/:id/remarks` `{ body }` — `po.view`; 1–4000 characters; audited. Remarks are never printed on the supplier copy.

### 2.8 Documents
- GET `/api/purchase-orders/:id/attachments` — `po.view`.
- POST `/api/purchase-orders/:id/attachments` (multipart `files`) — any of `po.create`, `po.edit`, `po.issue`, `approvals.act`, `receipt.create`, `lr.manage`.
- DELETE `/api/attachments/:id` — the uploader, a user with `approvals.act`, or a super admin (`403` otherwise).

### 2.9 Exports
| Path | Permission | Output |
| :--- | :--- | :--- |
| GET `/:id/export/pdf` | `po.view` | Branded PO PDF (supplier copy) |
| GET `/:id/export/csv` | `po.view` | Single PO as CSV |
| GET `/export/csv` | `po.view` + `reports.export` | Register as CSV (register filters apply, max 5,000 rows, audited) |
| GET `/export/xlsx` | `po.view` + `reports.export` | Register as an Excel workbook (same filters, audited) |

---

## 3. Lorry Receipt (LR) & Logistics Endpoints

### 3.1 POST `/api/lr/upload`
- **Auth**: Bearer Token (`lr.upload` or authenticated user)
- **Form Data**:
  - `file`: Image/PDF document
  - `po_id`: Associated Purchase Order ID (optional)
  - `location_code`: Receiving hub (`BEL`, `DVG`, `SHI`)
- **Response `201 Created`**:
  ```json
  {
    "ok": true,
    "data": {
      "lr_id": 88,
      "lr_number": "1098234712",
      "transporter": "VRL Logistics",
      "extracted_data": { "origin": "SURAT", "destination": "BELAGAVI", "boxes": 12 }
    }
  }
  ```

### 3.2 GET `/api/lr/track/:id`
- **Auth**: Bearer Token
- **Description**: Returns live movement timeline and estimated arrival.

### 3.3 GET `/api/lr/dashboard`
- **Auth**: Bearer Token
- **Description**: Returns summary shipment metrics across stores (`in_transit`, `delayed_count`, `delivered`).

---

## 4. Reports & Analytics Endpoints

### 4.1 GET `/api/reports/dashboard`
- **Auth**: Bearer Token (`reports.view`)
- **Query Params**: `range` (`today`, `yesterday`, `week`, `month`, `custom`), `start`, `end`, `location`.
- **Response**: Summary metrics and branch performance totals. Notable fields:
  - `kpis`: `total_pos`, `total_value` (excludes cancelled), `pending_approvals`, `approved`, `issued`, `partially_received`, `completed`.
  - `lrSummary` (numbers; active, non-draft shipments; location-scoped): `total`, `in_transit`, `out_for_delivery`, `delivered`, `delayed_count`, `exceptions`, `goods_received`, `cancelled`, `pending_receipt`. Each uses the same status group as `GET /api/logistics/tracking?group=…` (`in_transit`, `out_for_delivery`, `delivered_all`, `delayed` incl. overdue with grace days, `goods_received`), so a dashboard count equals the list page it links to.
  - `goodsReceipt`: `{ ordered_qty, accepted_qty }` — units on POs sent to suppliers (issued / partially_received / received / closed) vs units accepted on posted receipts, same scope and date filter. Drives the "Goods received" water-fill gauge.

### 4.2 GET `/api/reports/export`
- **Auth**: Bearer Token (`reports.export`)
- **Query Params**: `format` (`xlsx`, `pdf`, `csv`), `type` (`po_summary`, `brand_wise`, `lr_shipments`).
- **Response**: Binary file stream with appropriate `Content-Disposition`.

## Import mapping preview

### POST `/api/import/:id/preview`

- Authentication: Bearer token; requires `masters.manage` or `import.manage`.
- Body: `{ "mapping": { ... } }`, using the column-to-field mapping from the import review workflow.
- Requires an existing import in `awaiting_confirmation` status. Re-parses the staged file and returns `{ data: { importId, preview } }` with mapped records and validation results; does not apply product changes.
- Returns 400 for a missing/invalid mapping or non-reviewable status, and 404 for an unknown import session.
- Apply changes separately through `POST /api/import/:id/confirm`; confirmation revalidates records and locks the history row transactionally to prevent concurrent duplicate application.

---

## Master Data — Products

### GET `/api/products/:id`
- **Auth**: Bearer Token (`masters.view`)
- **Description**: Full product record used by the product detail page and the edit form: master row, `brand_name`, `manufacturer`, `category_name`, `section_name`, `department_name`, plus `colours[]`, `sizes[]` and `images[]` (`{ id, file_name, mime_type, size_bytes, storage_key, url, is_primary, sort_order }`).
- **Response `200 OK`**: `{ "data": { ...product, "colours": [], "sizes": [], "images": [] } }`
- **Errors**: `404` unknown product id.

### POST `/api/products` and PATCH `/api/products/:id`
- **Auth**: Bearer Token (`masters.manage` / `products.create` / `products.edit`)
- **Write contract**: `sku`, `name`, `description`, `brandId`, `sectionId`, `categoryId`, `subcategoryId`, `productTypeId`, `attributes`, `hsnSac`, `taxCategory`, `purchasePrice`, `sellingPrice`, `gender`, `collection`, `material`, `pattern`, `fit`, `neckType`, `sleeveType`, `season`, `manualSize`, `colourIds[]`, `sizeIds[]`.
- `profit_amount` / `profit_margin` are always recomputed server-side from the prices.
- The product row and its `product_colours` / `product_sizes` links are written in one transaction; `colourIds` / `sizeIds` replace the existing links when those arrays are present.
- PATCH updates only the fields present in the body and returns the same shape as `GET /api/products/:id`.

## Public Boot Flags

### GET `/api/settings/public`
- **Auth**: Public (no token) — registered before the auth middleware.
- **Description**: Flags the login/tracking bootstrap needs before a session exists. Exposes no private data.
- **Response `200 OK`**: `{ "demoMode": true, "demoAccounts": [{ "role": "super_admin", "label": "Super Admin", "email": "admin@bsc.local", "password": "Admin@123" }, …] }` — one entry per role (11). Sent with `Cache-Control: no-store`.
- `demoMode` comes from `isDemoMode()` in `backend/src/utils/demoMode.js`: `DEMO_MODE=true|false` wins; when it is unset, demo mode is on unless `NODE_ENV=production`. When demo mode is off, `demoAccounts` is always `[]`.

## Logistics / LR Tracking — `/api/logistics` (December 2026)

All routes need a signed-in user except the webhook. **Permissions:** `lr.view` (read), `lr.manage` (create, edit, status, sync, documents), `receipt.create` (goods receipt), `lr.settings` (transporters, settings), `lr.export` or `reports.export` (report files), `lr.confirm_delivery` (mark Delivered), `lr.all_locations` (the "ALL" scope).

Location scope: pass `location=BEL|DAV|SHI|ALL`. Users without `lr.all_locations` are limited to their own locations. Asking for any other location is refused, so data from different locations is never mixed.

| Method | Path | Purpose |
|---|---|---|
| GET | `/meta` | Statuses, groups, the user's locations, `canAll`, and permission flags |
| GET | `/locations` | Locations the user may select |
| POST | `/location-selection` | Records (audits) a location selection |
| GET | `/dashboard?location=` | Card counts, status breakdown, recent events, per-location table |
| GET | `/tracking?group=&status=&q=&transporter=&supplier=&from=&to=&page=&pageSize=` | List. `group` is one of: pending_dispatch, in_transit, out_for_delivery, delivered, delayed, goods_received, exceptions, … |
| GET | `/filters` | Filter options (transporters, suppliers) |
| GET | `/tracking/drafts` | The user's unfinished drafts (used for recovery after a refresh) |
| POST | `/tracking` | Creates a draft. `clientKey` makes it idempotent. Returns `trackingCode` (e.g. `LRT-DAV-2026-00001`) and `row_version` |
| GET | `/tracking/:id` | Detail with events, documents, receipts, sync log and PO items |
| PATCH | `/tracking/:id` | Auto-save `{version, changes}`. Errors: `409 VERSION_CONFLICT`, `409 DUPLICATE_LR`, `400` with `details.field`. A draft becomes active once it has an LR number and a transporter |
| POST | `/tracking/:id/status` | `{status, location, remarks, eventTime, confirmDelivery}`. `delivered` needs `lr.confirm_delivery`. Receipt statuses can only be set by a goods receipt. Future times are refused |
| POST | `/tracking/:id/sync` | Fetches the transporter's tracking now (no-op in manual mode) |
| POST / DELETE | `/tracking/:id/documents[/:docId]` | Multipart `files` + `docType` (pdf/jpg/jpeg/png/webp/heic/doc/docx/xls/xlsx, ≤25 MB). Delete is a soft delete |
| GET / POST | `/tracking/:id/receiving`, `/tracking/:id/receive` | Pending lines; then a multipart `data` JSON with `lines[{poItemId, receivedQty, damagedQty, rejectedQty}]` plus `photos` / `documents`. Creates a regular receipt (the PO quantities are updated by the receipt logic and never overwritten) |
| GET | `/po-search?q=&location=`, `/po/:id` | PO lookup that auto-fills the form |
| GET | `/history?kind=events|audit` | Tracking history and audit trail |
| GET / POST / PUT | `/transporters[/:code]`, POST `/transporters/:code/test` | Transporter integration settings (manual, rest_api or webhook). Secrets are never returned |
| GET / PUT | `/settings` | Logistics settings (delay grace days, polling, notifications) |
| GET | `/reports/:type?format=json|csv|xlsx|pdf` | `type` is one of: daily, weekly, monthly, location, supplier, transporter, delayed, delivered, pending_receipt, po_wise |
| POST | `/webhooks/:code` | **Public.** Transporter push. Needs header `X-Webhook-Secret`. Events are deduplicated by `external_event_id` |

Live updates: every change broadcasts entity `lr_tracking` on `/ws/notify`.

## Sourcing workflow, vendor portal and finance (December 2026)

Migration `012_sourcing_workflow.sql` adds these routes. Money is returned as DECIMAL strings, with totals always recalculated by the server. Each write is transactional and audited (`audit_logs`, or `vendor_audit_logs` for vendor actions), and broadcasts a live change (`requisitions`, `invoices` or `purchase_orders`).

### Purchase requisitions — `/api/requisitions`
Permissions: `requisitions.view` / `.create` / `.publish` / `.convert`, `quotations.compare` / `.recommend`, `approvals.view` / `.act`. Division and collection scope apply to every route.

| Method | Path | Purpose |
|---|---|---|
| GET | `/?status=a,b&search=&mine=1&page=&pageSize=` | List with line, quantity, invited and quote counts |
| GET | `/approvals/queue` | Recommendations waiting at the caller's level. The author's own are hidden unless `sourcing_allow_self_approval` is `true` |
| GET | `/:id` | Detail: items, invitations, quotations (prices only with `quotations.compare`), awards, approval rounds with actions, levels, POs, attachments, timeline, and `can` flags |
| POST | `/` | Create a draft. Header plus `items[]`, where each item has `productName`, `quantity` and optionally `productId`, `brandName`, `specifications`, `qualitySpecs`, `colour`, `sizeLabel`, `unit` and `targetPrice`. `idempotencyKey` (UUID) makes it safe to retry |
| PUT | `/:id` | Edit a draft or rejected request. `rowVersion` returns 409 when stale |
| PATCH | `/:id/items/:itemId` | Link or unlink a catalogue product: `{productId}` |
| POST | `/:id/submit`, `/:id/publish`, `/:id/invite`, `/:id/close-quotes` | Workflow steps. `publish` takes `{quoteDeadline, supplierIds?}`. A broadcast invites every eligible approved vendor plus the preferred vendors; a private enquiry invites only the preferred vendors |
| POST | `/:id/reject` `{reason, sendBack?}`, `/:id/cancel` `{reason}` | Reject or send back; cancel |
| GET | `/:id/eligible-vendors` | Vendors that are active, approved and serve this location, matched by capability, brand, keyword or past orders. Each comes with `reasons[]` |
| GET | `/:id/comparison` | Per line: offers sorted by net price with `isLowest`, validity, stock, MOQ, lead time, terms, rating, performance (on-time and rejection %), and the previous purchase price |
| POST | `/:id/quotations/:qid/request-revision` | `{note}` — the vendor gets the quotation back for revision |
| POST | `/:id/recommend` | `{allocations:[{requisitionItemId, quotationItemId, quantity, reason?}], comments, rowVersion}`. The quantity for each line must be allocated exactly. A split between vendors is allowed. A vendor that is not the lowest needs a `reason`. Opens an approval round on the matching `approval_rules` |
| POST | `/:id/approval-action` | `{action: approved / conditional / rejected / clarification / delegated, comments, delegateToUserId?}`. Comments are required for conditional, rejected and clarification. Authority is checked against the level's role or user, or the delegate |
| GET | `/:id/delegates` | Active users in the request's location who may approve, excluding the caller and the recommender |
| POST | `/:id/resubmit` `{comments}` | Answer a clarification and start a new round with the same allocation |
| POST | `/:id/generate-po` | Idempotent. Creates one PO per vendor, collection and tax rate from the approved award only, with status `approved`. A second call returns `alreadyGenerated: true` |

### Vendor portal — `/api/vendor-portal`
Separate authentication: `vendor_sessions` bearer tokens, 60-minute idle timeout and 12-hour maximum. A staff token is refused here and a vendor token is refused by every staff route. Login is rate-limited and locks the account for 15 minutes after 5 failures. Unknown emails get the same error as wrong passwords.

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/login`, `/auth/logout`, `/auth/change-password`; GET `/auth/me` | Session |
| GET | `/dashboard`, `/notifications`; POST `/notifications/read` | Counts and notifications |
| GET | `/enquiries?status=open,closed,declined,all`, `/enquiries/:invitationId` | Only the vendor's own invitations. Budget, target price, requester and other vendors are never returned |
| POST | `/enquiries/:id/acknowledge`, `/enquiries/:id/decline` `{reason}` | Respond to an invitation |
| PUT | `/enquiries/:id/quotation` | Save a draft. Editing a submitted quotation turns it back into a draft |
| POST | `/enquiries/:id/quotation/submit` | Save and submit in one transaction, and snapshot a version. Submitting the same version twice returns 409 |
| GET | `/quotations?status=drafts,submitted,revisions,won,lost`, `/quotations/:id` | The vendor's own quotations |
| POST | `/quotations/:id/documents` | Multipart `files`, `docType` = `document` or `product_image` (images only), and optionally `quotationItemId` |
| GET | `/documents`; DELETE `/documents/:docId` | Delete is a soft delete |
| GET | `/orders`, `/orders/:id` | Only issued, partially received, received or closed POs of this vendor |
| POST | `/orders/:id/acknowledge` `{reference?}`, `/orders/:id/dispatch` | A dispatch needs an acknowledgement first. It needs `dispatchDate` and an LR number or transporter |
| GET / PUT | `/profile` | Contact fields only; tax and bank details change through BSC |

### Supplier invoices and payments — `/api/invoices`
Permissions: `invoices.view`, `invoices.manage`, `invoices.approve`, `payments.manage`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/?status=&poId=&search=&page=` | List |
| GET | `/po-candidates`, `/po/:poId/lines` | POs with accepted goods not yet invoiced; the matchable lines with accepted, invoiced and PO price, plus the PO tax rate |
| GET | `/:id` | Invoice with items, payments and outstanding amount |
| POST | `/` | `{poId, invoiceNumber, invoiceDate, dueDate?, taxAmount, freight, otherCharges, declaredTotal?, items:[{poItemId, quantity, unitPrice}]}`. Three-way match: quantity within accepted minus already invoiced, price within the PO price plus `invoice_price_tolerance_percent`, tax within ₹1 of the PO rate, and charges within the PO charges. The result is `matched` or `mismatch` with `issues[]`. A duplicate supplier invoice number returns 409 |
| POST | `/:id/rematch`, `/:id/approve` `{overrideReason}`, `/:id/cancel` `{reason}` | Approving a mismatch needs a reason |
| POST | `/:id/payments` | `{amount, paymentDate, mode, referenceNo, idempotencyKey}`. Approved invoices only. The amount cannot exceed the outstanding balance and the date cannot be in the future. Sets the status to `partially_paid` or `paid` |

### Live workflow — `/api/workflow`
| Method | Path | Purpose |
|---|---|---|
| GET | `/summary` | Database counts and the attention count for each of the 14 stages the caller may see (requests → completed), within the caller's scope |
| GET | `/stage/:key` | Up to 200 records at that stage, each with a `link` |
| GET | `/po/:id/chain` | Full requisition-to-payment history of one PO |

### Vendor administration — `/api/vendor-accounts` (`vendors.manage`)
GET `/` lists vendor users. POST `/` creates one; the initial password must have at least 8 characters with letters and digits. PATCH `/:id` changes name, mobile or status; deactivating a user ends their sessions. POST `/:id/reset-password` resets the password. GET and PUT `/capabilities/:supplierId` read and write `{capabilities:[{sectionId, categoryId, keyword}], isApproved}`. GET `/activity` returns the vendor audit (`audit.view` or `vendors.manage`).

### Changed endpoints
- `GET /api/purchase-orders/:id` now also returns `supplier_logo_url` and, per item, `received_qty`, `rejected_qty`, `remaining_qty` and `subcategory_name`. It also returns `sourcing` {requisition, quotation, approvalDecisions, awards}, `vendorDispatches`, and `invoices` (`invoices.view` only).
- `POST /api/brands/:id/logo` and `POST /api/products/:id/images` accept images only, plus optional `sourceUrl`, `license` and `attribution` fields. These are stored with the image and in the audit log.
- `GET /api/settings/public` also returns `demoVendorAccounts` (demo mode only).
- Automatic brand-image lookup (Wikipedia) runs only when `BRAND_IMAGE_AUTOFETCH=true`. Images found that way are marked `logo_license = 'unverified (automatic lookup)'`.
- Audit rows now record `user_agent` next to `ip_address`.
