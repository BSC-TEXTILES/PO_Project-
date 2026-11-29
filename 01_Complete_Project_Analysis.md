# 01. Complete Existing Project Analysis

> **Document ID**: DOC-SAAS-01  
> **System Name**: BSC Exclusive Purchase Order Management System (POMS)  
> **Target Production**: `po.bsctextiles.in`  
> **Audience**: Principal Architects, Lead Developers, QA Engineers, DevOps, Product Managers  
> **Status**: Comprehensive Technical Audit & Feature Inventory

---

## 1. Executive System Overview

The BSC Exclusive POMS is an enterprise textile procurement, logistics, and store fulfillment application designed for retail multi-branch operations across Karnataka, India (**Belagavi [BEL]**, **Davanagere [DVG]**, **Shivamogga [SHI]**).

The current software stack consists of:
- **Backend**: Node.js 20+ LTS, Express 4.x, MariaDB 11.8.9-log (`mysql2` driver), native WebSocket (`ws`), Node.js built-in test runner (`node:test`).
- **Frontend**: React 18 Single Page Application (SPA) bundled with Vite 6, React Router DOM v6, native responsive CSS design system (`styles.css`, `workspace.css`).
- **Production Server**: LiteSpeed Web Server (`lsnode.js`) on Hostinger Cloud Linux with an internal 240s HTTP keep-alive loop.

---

## 2. Comprehensive Inventory of Implemented vs Missing Features

Every feature across the project has been rigorously audited and categorized into one of five definitive states:
1. **Existing & Verified**: Code exists, tested, fully functional in production.
2. **Partially Implemented**: Working UI or backend, but missing edge-case handling, automated updates, or deep integration.
3. **Existing but Broken**: Code exists in codebase but fails during runtime execution or contains logical/SQL errors.
4. **Not Implemented**: Feature referenced in business requirements but completely absent from the codebase.
5. **Proposed Improvement**: High-impact production upgrade required for enterprise scalability.

### Detailed Feature Audit Table

| Module / Feature | UI Component | Backend Route / Controller | Database Table(s) | Status | Detailed Finding & Required Action |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Authentication & CAPTCHA** | `Login.jsx` | `/api/auth/login`, `/api/auth/captcha` | `users`, `user_sessions` | **Existing & Verified** | 5-char SVG CAPTCHA with unambiguous alphabet; JWT issued with server-side session hash in `user_sessions`. |
| **Profile Completion** | `ProfilePage.jsx` | `/api/users/me`, `/api/auth/profile` | `users` | **Existing & Verified** | Forces users created without completed profiles to complete details before full workspace unlock. |
| **Purchase Order Creation** | `POCreate.jsx` | `POST /api/purchase-orders` | `purchase_orders`, `purchase_order_items` | **Existing & Verified** | Supports supplier selection, location selection, dynamic line items, multi-tax GST calculation, and auto-generated sequence number. |
| **PO Approval Workflow (AP-01)** | `Approvals.jsx` | `/api/purchase-orders/:id/approval-action` | `approval_instances`, `approval_actions` | **Existing & Verified** | Hierarchical thresholds (L1 $\le$ 50k, L2 50k–200k, L3 $>$ 200k). Mandatory rejection reason enforced. |
| **PO Vector PDF & Excel Generation**| `PODetails.jsx`, `POList.jsx`| `GET /api/purchase-orders/:id/pdf`, `/api/reports/export` | `purchase_orders`, `po_items` | **Existing & Verified** | Generates vector PDF with embedded QR code and formatted `.xlsx` files using `exceljs`. |
| **PO QR Code Generation** | `PODetails.jsx` | `/api/purchase-orders/:id/qr`, `qrCode.js` | `purchase_orders.qr_code` | **Existing & Verified** | QR generated via `qrcode` library; points to deep link `/purchase-orders/PO-...`. |
| **Brand QR Generation** | `Brands.jsx` | `POST /api/masters/brands` | `brands.qr_code` | **Existing & Verified** | Unique QR code SVG generated on brand creation and stored as data URL in `brands.qr_code`. |
| **LR Document Ingestion & OCR** | `LRUpload.jsx` | `POST /api/lr/upload` | `lr_tracking`, `lr_extracted_details` | **Existing & Verified** | Regex and pattern-matching OCR extracts transporter (e.g. VRL), 10-digit LR number, and destination store code. |
| **Live Carrier Tracking** | `LRTrackOrder.jsx` | `GET /api/lr/track/:id`, `/api/lr/track/:id/sync` | `lr_tracking`, `shipment_sync_logs` | **Existing & Verified** | VRL Logistics live scraper adapter with fallback to cached tracking timeline upon carrier timeout. |
| **Dock Receiving & GRN** | `LRGoodsReceiving.jsx`, `Receipts.jsx`| `/api/receipts`, `/api/lr/receiving` | `receipts`, `receipt_items`, `goods_receipt_notes` | **Partially Implemented** | Dock intake records quantity delivered; however, automatic damage debit notes and supplier discrepancy alerts are not yet automated. |
| **Master Data CRUD** | `Masters.jsx`, `Categories.jsx`, `Brands.jsx`, etc. | `/api/masters/*`, `/api/categories`, `/api/brands` | `categories`, `brands`, `departments`, `colours`, `sizes` | **Existing & Verified** | Full CRUD with MariaDB 11.8 compatible composite unique keys. |
| **Dynamic Department Discovery** | `Sidebar.jsx` | `GET /api/departments` | `departments` | **Existing & Verified** | Dynamic navigation merging hardcoded core collections with newly created DB departments. |
| **Bulk CSV Import Engine** | `ImportData.jsx`, `CSVImportModal.jsx` | `POST /api/import/process` | `import_jobs`, `import_records` | **Existing & Verified** | Streamed CSV parsing with foreign key lookup and row-by-row error reporting. |
| **Reports & Brand-Wise Dashboard** | `Reports.jsx`, `BrandWiseDashboard.jsx` | `GET /api/reports/dashboard`, `/api/reports/brand-wise` | `purchase_orders`, `po_items`, `brands` | **Existing & Verified** | Real-time SQL aggregations with date-range preset filtering and Excel export. |
| **Audit Trail Logging** | `AuditLogs.jsx` | `GET /api/audit-logs` | `audit_logs` | **Existing & Verified** | Immutable action logging tracking user, action, entity type, diff JSON, and client IP. |
| **Real-Time WebSockets** | Topbar bell & chat | `/api/chat`, WS server in `server.js` | `chat_messages`, `notifications` | **Existing & Verified** | Broadcasts notifications and team chat messages over WebSocket connections. |
| **Centralized DMS (Document Management)** | `Attachments.jsx` (basic upload) | `/api/uploads`, `/api/files` | `attachments`, `file_attachments` | **Partially Implemented** | Files can be uploaded and attached to POs, but document numbering, automated lifecycle states (Draft, Under Review, Expired), and expiry alerts are missing. |
| **End-to-End Inventory Tracking** | `Products.jsx` (quantity) | `/api/inventory` (stub) | `inventory_transactions` | **Partially Implemented** | `inventory_transactions` table exists in schema, but receipts do not automatically increment warehouse bins or calculate real-time weighted average cost. |
| **WhatsApp Notifications** | None | None | None | **Not Implemented** | Zero WhatsApp code exists in repository. Requires non-Meta API gateway architecture (see Doc 08). |
| **Automated QR Mobile Action Scanner** | In-app QR display only | None (scan endpoint) | None | **Partially Implemented** | QR is generated and printed on POs/Brands, but a mobile in-app camera scanning endpoint that validates and updates dock receiving status is not built. |

---

## 3. Architecture & Code Quality Audit

### 3.1 Frontend Audit
- **Strengths**: Lightweight, zero heavyweight UI library overhead (no MUI/AntD bloat), fast load times (< 350ms), native SVG charting primitives.
- **Weaknesses**: Some pages duplicate date formatting logic; modal dialogs in older pages use DOM overlays instead of standard `<dialog>` or accessible portal patterns; lack of centralized client-side schema validation (Yup/Zod).

### 3.2 Backend Audit
- **Strengths**: Robust parameter normalization (`backend/src/db.js`) protecting against SQL injection, resilient MySQL reconnect logic, LiteSpeed 240s keep-alive loop, idempotent schema auto-migration (`autoMigrate.js`).
- **Weaknesses**: Route files (`purchaseOrders.js`) are large (> 1,200 lines) combining HTTP routing, validation, business logic, and raw SQL queries; lack of dedicated service layer separation for complex domain logic.

### 3.3 Database Audit
- **Strengths**: 60 tables normalized with foreign keys and indexes on key search paths; MariaDB 11.8 collation compatibility fixed with universal `utf8mb4_unicode_ci`.
- **Weaknesses**: Soft-deletes (`deleted_at`) are inconsistently implemented across minor lookup tables; some financial transactions lack explicit row-level locking (`SELECT ... FOR UPDATE`).

---

## 4. Immediate Architectural Recommendations

1. **Implement DMS Core**: Enhance the file attachment tables into a full Document Management System with unique document IDs, approval states, and expiry tracking.
2. **Formalize Inventory State Machine**: Connect dock receiving (`receipt_items`) directly to `inventory_transactions` so physical stock counts match purchase order receipts.
3. **Establish WhatsApp Proxy Architecture**: Implement a decoupled notification queue with pluggable transport adapters (official BSP webhook / bridge) without requiring Meta Developer credentials on the client side.
4. **Deploy Dedicated QR Scanner Route**: Build `/api/qr/scan` verifying tokenized QR payloads for authorized warehouse stock check-ins.
