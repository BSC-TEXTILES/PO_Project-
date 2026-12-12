# Product Requirements Document (PRD) — BSC Exclusive POMS

> **Project Name**: BSC Exclusive Purchase Order Management System (POMS v2.0)  
> **Client**: BSC Textiles Pvt Ltd  
> **Target Audience**: Store Managers, Purchase Executives, Approval Authorities, Warehouse Receiving Teams, Central Finance & Auditors.  
> **Status**: Production Deployed (`po.bsctextiles.in`)

---

## 1. Product Overview & Strategic Goals

BSC Textiles operates large retail outlets and manufacturing fulfillment centers across Karnataka (Belagavi, Davanagere, Shivamogga). The POMS platform standardizes the end-to-end procurement pipeline, eliminating paper-based slips and manual messaging through an audited, multi-tier procurement portal.

### Strategic Objectives
1. **Zero Discrepancy Receiving**: Align supplier purchase orders with physical delivery manifests (LR) and warehouse dock receipts.
2. **Speed & Control**: Enforce automated approval policies preventing unauthorized purchases while keeping approval latency under 4 business hours.
3. **Audit Compliance**: Meet Indian statutory compliance (GST invoicing, state transit e-way matching) with immutable audit records.

---

## 2. User Personas & Permissions Matrix

| Persona | Code | Responsibilities & Access Scope |
| :--- | :--- | :--- |
| **Super Admin** | `super_admin` | Unrestricted system-wide control; user role provisioning, system settings, global migrations. |
| **Admin** | `admin` | Organization management, division configuration, master data authoring. |
| **Purchase Manager** | `purchase_manager` | Vendor onboarding, catalogue pricing approval, L2 approval threshold (up to ₹2,00,000). |
| **Purchase Executive** | `purchase_executive` | Day-to-day PO creation, product browsing, vendor communication (restricted workspace). |
| **Approver** | `approver` | Executive decision-maker (L1/L2/L3 queues); review, reject, or approve POs. |
| **Receiving User** | `receiving_user` | Warehouse/store dock user; LR intake, barcode scanning, damage recording, GRN generation. |
| **Division Supervisor**| `division_supervisor`| Scoped supervisor role restricted to Men's Collection & store-level purchase orders. |
| **Auditor** | `auditor` | Read-only access to historical purchase orders, pricing revisions, and the audit trail. |

---

## 3. Detailed Functional Requirements Catalog

### Module 1: Authentication & Identity Management
- **REQ-AUTH-001**: User login with email, password, and anti-bot SVG CAPTCHA.
- **REQ-AUTH-005**: In demo mode only (`DEMO_MODE`), the login page lists one demo login per role; selecting one fills in the email and password. Each demo account keeps its role permissions (RBAC). Hidden when demo mode is off.
- **REQ-AUTH-002**: Stateless JWT issuance paired with stateful revocation tracking in `user_sessions`.
- **REQ-AUTH-003**: Mandatory profile completion for newly provisioned user accounts prior to first application use.
- **REQ-AUTH-004**: Multi-location scoping enabling users to view data specific to Belagavi (`BEL`), Davanagere (`DVG`), Shivamogga (`SHI`), or aggregate `All Locations`.
- **REQ-AUTH-005**: Default deny — a self-registered account is inactive until an administrator activates it, and an account without roles or overrides can read no business data.
- **REQ-AUTH-006**: Deactivation, password reset and "Sign out everywhere" end all of the user's sessions immediately; permission and role changes apply on the user's next request and refresh their navigation without a reload.
- **REQ-AUTH-007**: No self-escalation — users cannot change their own access; delegated role managers cannot grant permissions they lack; granting Super Admin requires the acting administrator's password; every change is audited with before/after values and a request id.
- **REQ-AUTH-008**: Roles & Permissions page shows live counts (users active/inactive, awaiting activation, active without a role, users with denied permissions, roles, custom roles).

### Module 2: Purchase Order Lifecycle & Workflows
- **REQ-PO-001**: Draft PO creation with auto-generated sequential PO numbers (`PO-YYMM-XXXX`).
- **REQ-PO-002**: Multi-item line entry with live GST slab calculation (5%, 12%, 18%, 28%) and rounding.
- **REQ-PO-003**: Tiered approval routing based on monetary limits:
  - $\le \text{₹}50,000$: L1 Store Manager approval required.
  - $\text{₹}50,001$ to $\text{₹}2,00,000$: L2 Purchase Manager approval required.
  - $> \text{₹}2,00,000$: L3 Director / General Manager approval required.
- **REQ-PO-004**: Mandatory rejection / revision comments (`AP-012`) logged immutably.
- **REQ-PO-005**: Vector PDF and formatted Microsoft Excel (`.xlsx`) generation on demand.
- **REQ-PO-006** (Dec 2026): PO status dashboard on the main dashboard and the PO register — Total, Drafts, Pending Approval, Rejected, Approved, Sent to Supplier, Partially Received, Fully Received, Closed, Cancelled, Overdue and Total PO Value. Each card opens the matching filtered register in one click; filters are kept in the URL (shareable, Back-button safe) and refresh live.
- **REQ-PO-007**: Cancel a PO (`po.cancel`, mandatory reason) while no goods have been received; cancelled orders are excluded from purchase value in every report.
- **REQ-PO-008**: Duplicate any PO into a new draft (`po.create`); prices are recomputed on submit.
- **REQ-PO-009**: Rejected POs stay visibly "Rejected" (with the approver's reason) until resubmitted.
- **REQ-PO-010**: Record supplier confirmation and supplier order reference after the PO is sent.
- **REQ-PO-011**: Internal remarks on a PO (team-only, audited, never on the supplier copy).
- **REQ-PO-012**: Delivery location, payment terms (defaulting to the supplier's terms) and shipping terms captured on the PO form.
- **REQ-PO-013**: Overdue tracking — approved / issued / partially received orders past their expected delivery date are flagged and filterable.
- **REQ-PO-014**: One-click shortcuts on the PO: Receive Goods (opens receiving pre-selected), Track Shipment (opens LR tracking for the PO's LR number), Back / breadcrumbs.
- **REQ-PO-015**: Register exports (CSV, Excel) require `reports.export` and are written to the audit trail.
- **REQ-NAV-001**: Global search covers PO numbers, suppliers, products / SKUs on orders, LR numbers and delivery locations; supplier results open that supplier's POs. Sidebar "Orders" group: Purchase Orders, Create PO, Pending Approvals, Goods Receiving, Suppliers, PO Calendar.

### Module 3: Logistics & Lorry Receipt (LR) Tracking
- **REQ-LR-001**: Multipart document upload supporting PDF and image formats (JPEG, PNG).
- **REQ-LR-002**: Offline-first regex and pattern-matching OCR engine extracting carrier, LR number, and store destinations without external cloud costs.
- **REQ-LR-003**: Real-time integration and fallback scraper for VRL Logistics, TCI Express, and Rivigo.
- **REQ-LR-004**: Background recurring polling worker (every 20 minutes) updating shipment statuses automatically.

### Module 4: Dock Receiving & GRN Discrepancy Handling
- **REQ-REC-001**: Quick search and association between incoming physical LR and issued POs.
- **REQ-REC-002**: Line-item count verification with explicit Shortage, Overage, and Damaged stock recording.
- **REQ-REC-003**: Automatic Goods Receipt Note (GRN) generation and state transition of PO to `CLOSED` or `PARTIALLY_RECEIVED`.

### Module 5: Master Data & Catalog Engine
- **REQ-MST-001**: Hierarchical catalog: Division $\rightarrow$ Department $\rightarrow$ Category $\rightarrow$ Product Type $\rightarrow$ Product $\rightarrow$ Product Variant.
- **REQ-MST-002**: Dynamic Department Discovery: custom categories and departments created in Master Data automatically surface in Sidebar navigation.
- **REQ-MST-003**: Strict composite unique constraints on category names and product codes to prevent duplicates.

### Module 6: Enterprise Analytics & Reporting
- **REQ-REP-001**: Real-time dashboard KPI widgets (Total POs, Received, In-Transit, Pending Approvals).
- **REQ-REP-002**: Standard date-range bar presets: `All Time`, `Today`, `Yesterday`, `This Week`, `This Month`, and `Custom Range`.
- **REQ-REP-003**: Brand-wise volume, spend, and fulfillment timeliness reporting with one-click Excel export.
- **REQ-REP-004**: Operations dashboard shows 8 KPIs (Total POs, Pending Approvals, Approved, In Transit, Partially Received, Fully Received, Delayed Shipments, Total Purchase Value) as animated counters; each opens the matching filtered list, and each shipment count equals that list's row count.
- **REQ-REP-005**: Water-fill progress gauges (orders completed, goods received by accepted quantity, shipments delivered, approvals cleared; per-PO and per-line received; per-shipment stage) animate to the exact database ratio, show "—" when there is nothing to measure, and respect reduced-motion preferences.
- **REQ-REP-006**: Dashboard and PO details refresh in place when another user changes orders, approvals, receipts or shipments (WebSocket change bus — no page reload).

---

## 4. Non-Functional Requirements (NFR)

1. **Performance**: Page initial load under 1.5 seconds; API search endpoints under 150ms.
2. **Availability**: Target 99.95% uptime on Hostinger LiteSpeed Linux cloud; internal keep-alive loop (240s) eliminating idle process shutdowns.
3. **Security**: OWASP Top 10 compliance, bcrypt password hashing, zero credential leaks in version control, defense-in-depth SQL parameter binding.
4. **Compatibility**: Full mobile and desktop responsiveness (down to 320px mobile screens with sliding navigation drawer).
5. **Database Engine**: Optimized for MariaDB 11.8+ with `utf8mb4_unicode_ci` collation and transaction-safe storage engines.

---

## 5. Requirement-to-Code Traceability Matrix

| Requirement ID | Backend Handler | Frontend Component | Database Table |
| :--- | :--- | :--- | :--- |
| **REQ-AUTH-001** | `backend/src/routes/auth.js` | `frontend/src/pages/Login.jsx` | `users`, `user_sessions` |
| **REQ-PO-001** | `backend/src/routes/purchaseOrders.js` | `frontend/src/pages/POCreate.jsx` | `purchase_orders` |
| **REQ-PO-003** | `backend/src/routes/approvals.js` | `frontend/src/pages/Approvals.jsx` | `po_approvals` |
| **REQ-LR-002** | `backend/src/routes/lrTracking.js` | `frontend/src/pages/LRTracking/LRUpload.jsx` | `lr_tracking` |
| **REQ-REC-002** | `backend/src/routes/receipts.js` | `frontend/src/pages/Receipts.jsx` | `goods_receipt_notes` |
| **REQ-REP-002** | `backend/src/routes/reports.js` | `frontend/src/components/DateRangeBar.jsx`| `purchase_orders` |
| **REQ-MST-002** | `backend/src/routes/departments.js` | `frontend/src/components/Sidebar.jsx` | `departments` |

## Import review workflow

- **REQ-IMP-001**: Authorized users can upload supported product files, map columns, review actual parsed rows and validation errors, and explicitly confirm or cancel an import.
- **REQ-IMP-002**: Mapping changes can be previewed before applying product changes. History and per-row outcomes remain available for review.
- **REQ-IMP-003**: Concurrent confirmation must not apply the same staged import twice. Live database transaction verification remains required before production sign-off.

## Module 7: LR Tracking & Live Logistics (December 2026)

- **Sidebar:** the "LR Tracking" group has 14 pages: Dashboard, All, Create, Location-wise, In Transit, Pending Dispatch, Out for Delivery, Delivered, Delayed, Goods Received, Transporters, History, Reports and Settings.
- **Location:**
  - Users must select BEL, DAV or SHI. "All Locations" is shown only to users with `lr.all_locations`.
  - The selection is remembered for the session.
  - The server enforces the scope on every query.
- **Create and auto-save:** creating a record makes a server-side draft with a tracking ID.
  - Field edits auto-save (debounced) and status changes save immediately.
  - The form shows Saving / Saved / Failed and retries with back-off.
  - Version checks prevent lost updates.
  - Duplicate LR numbers are refused.
  - Drafts are recovered after a refresh.
- **Status workflow:**
  - 12 main steps plus exceptions (Delayed, Delivery Attempt Failed, Held, Returned to Supplier, Cancelled). Every change stores a timestamped event.
  - Delivered needs a transporter update or an authorised confirmation (`lr.confirm_delivery`).
  - Goods Received / Partially Received are set only by a goods receipt.
- **Transporter integration:** manual, REST API polling or webhook, configured per transporter. Without a configured API, tracking stays in manual mode. The system never creates tracking data.
- **PO integration:**
  - One PO can have many LRs.
  - Receipts update received quantities through the standard receipt logic and record received, damaged and rejected quantities and photos.
  - PO ordered quantities are never overwritten.
- **Notifications:** in-app for status changes, delays, sync failures and pending receipts. An optional outbound webhook can relay them to WhatsApp or email.
- **Reports:** 10 report types, exported as JSON, CSV, Excel or PDF with branding.
- **Tests:** `npm run test:logistics` (needs a test DB; see TESTING notes in MEMORY.md).

## Module 8: Sourcing, Vendor Portal, Invoice Matching and Nine-Module Navigation (December 2026)

**Goal:** one connected, auditable chain, using real database records at every step:

> Purchase request → vendor enquiry → vendor quotations → comparison → recommendation → approval → purchase order → vendor acknowledgement → dispatch & LR → goods receipt (GRN) → inventory → invoice matching → payment → closure

### Navigation
- **Modules:** the sidebar has nine modules: Dashboard, Products, Suppliers, Purchase Orders, Approvals, Goods Receiving, Inventory, Reports and Administration.
- **Permissions:** every link keeps its permission check, and the Division Supervisor still sees only Dashboard, Products, Purchase Orders and Approvals.
- **Live Workflow:** a block above the modules shows the 14 stages with live database counts and an attention count. It refreshes on live-change events and every 60 seconds. Clicking a stage opens `/workflow/:stage`, which lists the records waiting there.

### User stories
| ID | As a… | I can… |
|---|---|---|
| SRC-01 | Buyer | Raise a multi-line purchase request for BEL, DAV or SHI. Lines can be linked to catalogue products. Budget and target price stay internal |
| SRC-02 | Purchase manager | Publish it as a broadcast to eligible approved vendors (by capability, brand, keyword or history) or as a private enquiry to chosen vendors, with a deadline |
| SRC-03 | Vendor | Sign in to the separate vendor portal (`/vendor`). I see only my own enquiries, quotations and orders, and never competitors, budgets or target prices |
| SRC-04 | Vendor | Save a draft quotation, submit it (each submission is a stored version), upload product images and documents, and answer revision requests |
| SRC-05 | Buyer | Compare offers per line: net price, lowest flag, stock, MOQ, lead time, terms, validity, rating, on-time and rejection performance, and previous purchase price |
| SRC-06 | Buyer | Recommend an allocation, split across vendors if needed. The quantity must be allocated exactly, and a reason is required when a vendor is not the lowest |
| SRC-07 | Approver | Approve, approve with conditions, reject, ask for clarification, or delegate, on the existing approval hierarchy. I cannot approve my own recommendation unless policy allows it |
| SRC-08 | Purchase manager | Generate purchase orders from the approved award only, one per vendor. Generating again never duplicates them |
| SRC-09 | Vendor | Acknowledge an issued PO, then record the dispatch with LR number and transporter. BSC staff are notified |
| SRC-10 | Finance | Record a supplier invoice and have it matched three ways (PO price, GRN-accepted quantity, tax and charges). A mismatch can be approved only with a reason. Payments are recorded, partial or full, without overpayment |
| SRC-11 | Auditor | See an append-only history with user, role, time, IP and device for staff and vendor actions |
| IMG-01 | Admin | Upload a brand logo or product image only after recording its source and licence and confirming BSC's right to use it. Automatic image lookup is off by default |

### Roles added
- **Finance / Accounts** (`finance`): invoices and payments.
- **Store Manager** (`store_manager`): receiving and inventory.
- Existing roles keep their grants. The new sourcing permissions are added for the domain admin, purchase manager, purchase executive, approver, operations, viewer and auditor roles.

### Acceptance scenario (automated)
`node backend/tests/sourcing.e2e.mjs` runs on a test database and checks 89 assertions. The scenario is 500 men's white formal shirts with three vendors:
- One vendor's quotation is revised; the award is split 300/200 with a reason.
- A two-level approval includes a clarification round.
- Two POs are generated and issued, then acknowledged and dispatched by the vendor.
- The GRN records 10 rejected units; a mismatched invoice is caught and cancelled.
- The corrected invoice is approved and paid in two parts, so its status becomes `paid`. Closing the PO itself is not part of the scenario: 200 of the 300 units were received.
- Isolation and security checks run throughout.
