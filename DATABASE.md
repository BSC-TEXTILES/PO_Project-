# Database Architecture Specification (DATABASE) — BSC Exclusive POMS

> **Target Engine**: MariaDB 11.8.9-log / MySQL 8.x  
> **Default Collation**: `utf8mb4_unicode_ci`  
> **Character Set**: `utf8mb4`  
> **Connection Pooler**: `mysql2` (Max 10 connections, keep-alive enabled)

---

## 1. Relational Schema Overview & Conventions

The database contains **60 production tables** organized into core business domains:
- **Identity & RBAC**: `users`, `roles`, `user_roles`, `permissions`, `role_permissions`, `user_sessions`, `password_resets`.
- **Master Data Hierarchy**: `divisions`, `departments`, `categories`, `product_types`, `brands`, `products`, `product_variants`, `colors`, `sizes`, `manufacturers`, `locations`.
- **Procurement & Orders**: `purchase_orders`, `po_items`, `po_approvals`, `po_attachments`, `po_status_history`, `number_sequences`.
- **Logistics & Shipments**: `lr_tracking`, `lr_extracted_details`, `lr_audit_logs`, `shipment_sync_logs`, `goods_receipt_notes`, `grn_items`.
- **Enterprise Operations**: `audit_logs`, `notifications`, `import_records`, `company_settings`, `chats`, `chat_messages`.

---

## 2. Entity Relationship Diagram (ERD — Key Core Tables)

```mermaid
erDiagram
    users ||--o{ user_roles : assigned
    roles ||--o{ user_roles : contains
    roles ||--o{ role_permissions : grants
    permissions ||--o{ role_permissions : mapped_to
    
    users ||--o{ purchase_orders : creates
    manufacturers ||--o{ purchase_orders : supplies
    locations ||--o{ purchase_orders : delivers_to
    purchase_orders ||--o{ po_items : contains
    products ||--o{ po_items : ordered_as
    
    purchase_orders ||--o{ lr_tracking : dispatched_under
    lr_tracking ||--o{ lr_extracted_details : parses
    lr_tracking ||--o{ shipment_sync_logs : logs_sync
    
    purchase_orders ||--o{ goods_receipt_notes : received_via
    goods_receipt_notes ||--o{ grn_items : records
    
    users ||--o{ audit_logs : logs_activity
```

---

## 3. MariaDB 11.8 Engine Compatibility & Collation Fixes

### 3.1 Resolving Error 1901 (`VIRTUAL` Column Expression Constraint)
In earlier revisions, schema files attempted to use MySQL 8-specific expressions such as:
```sql
-- INVALID ON MARIADB 11.8 (Raises ER_GENERATED_COLUMN_FUNCTION_IS_NOT_ALLOWED)
`parent_category_id_uk` varchar(64) GENERATED ALWAYS AS (ifnull(`parent_category_id`,'')) VIRTUAL
```
**Applied Solution**: Replaced synthetic virtual columns with composite standard indices:
```sql
-- MariaDB 11.8 Standard
UNIQUE KEY `uk_categories_parent_name` (`parent_category_id`, `name`)
```

### 3.2 Global Collation Standardization
MariaDB 11.8 does not support MySQL 8's default `utf8mb4_0900_ai_ci`. All 60 database tables have been explicitly migrated to `utf8mb4_unicode_ci` to prevent join collation mismatches (`ER_CANT_AGGREGATE_2COLLATIONS`).

---

## 4. Migration Safeguards & Version History

Migrations live in `database/mysql/` (mirrored in `backend/database/mysql/`). They are applied in order by `npm run db:migrate --prefix backend` and, on start-up, by `backend/src/config/autoMigrate.js`. Applied files are recorded with a SHA-256 checksum in `schema_migrations`; an applied file must never be edited — add a new one.

Statements preceded by `-- @fk table.name`, `-- @column table.col` or `-- @index table.name` are skipped when that object already exists, so every file is safe to re-run.

| Migration File | Description |
| :--- | :--- |
| `001_schema.sql` | Base tables, constraints and foreign keys |
| `002_audit_log_immutability.sql` | Append-only triggers on `audit_logs` (optional: needs TRIGGER privilege) |
| `003_password_reset_columns.sql` | Password-reset token columns on `users` |
| `004_import_history.sql` | Import sessions and per-row records |
| `005_brand_qr_code.sql` | Brand QR code column |
| `006_rbac_permission_catalog.sql` | Permission codes used by page guards and APIs, with role grants |
| `007_user_permissions_rbac.sql` | Per-user permission overrides, role status |
| `008_lr_tracking_system.sql` | LR tracking, transporters, shipment locations; shipment columns on `purchase_orders` |
| `009_role_dashboards.sql` | Role dashboard profiles and saved layouts |
| `010_po_operations.sql` | PO cancel / duplicate / rejection / supplier-confirmation columns, `purchase_order_remarks`, PO indexes, `po.cancel` permission; fixes the `approval_instances.status` enum (see below) |
| `011_logistics_management.sql` | Logistics management: LR tracking extensions (see 4.2) |
| `012_sourcing_workflow.sql` | Purchase requisitions, vendor enquiries and quotations, recommendations and their approvals, vendor portal, supplier invoices and payments, image licence columns, Finance and Store Manager roles (see 4.3) |

### 4.1 Migration 010 details (December 2026)
- **`approval_instances.status`** gains `rejected` and `sent_back`. The approval engine already wrote these values; under `STRICT_TRANS_TABLES` the write failed (`ERROR 1265 Data truncated`) and every rejection / send-back rolled back with a 500. Rows a non-strict server stored as `''` are repaired from the last recorded approval action.
- **`purchase_orders`** new nullable columns: `rejected_at`, `rejection_reason`, `cancelled_at`, `cancelled_by`, `cancel_reason`, `supplier_confirmed_at`, `supplier_reference`, `duplicated_from_id`. Existing drafts whose latest approval was a rejection are back-filled with `rejected_at`.
- **`purchase_order_remarks`** (`id`, `po_id` → `purchase_orders` ON DELETE CASCADE, `user_id` → `users`, `body`, `created_at`), InnoDB / `utf8mb4_unicode_ci`.
- **Indexes**: `idx_po_status_expected (status, expected_delivery_date)` for the overdue filter, `idx_po_section_status (section_id, status)` for section-scoped summaries, `idx_ai_po_created (po_id, created_at)` for approval look-ups.
- **Permission** `po.cancel`, granted to every role that holds `po.close` (seed: super_admin, domain_admin, purchase_manager).
- No data is deleted and no column is dropped.


### 4.3 Migration 012 — Sourcing workflow (December 2026)
All new tables use InnoDB and `utf8mb4_unicode_ci`, with `CHAR(36)` UUID keys, money as `DECIMAL(14,2)` and quantities as `DECIMAL(14,3)`. Every foreign key is declared. The file is re-runnable (`@column` / `@fk` / `@index` markers). No data is deleted and no column is dropped.

- **Requisitions:**
  - `purchase_requisitions`: `pr_number` is unique, and (`created_by`, `idempotency_key`) is unique. Status runs draft → submitted → enquiry_open → evaluation → recommended → approved → po_created, plus rejected, cancelled and closed. It also has `row_version` for optimistic locking.
  - `purchase_requisition_items` holds the lines.
- **Enquiry and quotations:**
  - `rfq_invitations`: unique (requisition, supplier).
  - `supplier_capabilities`: collection, category or keyword per vendor.
  - `vendor_quotations`: unique (requisition, supplier), with a version and DECIMAL totals.
  - `vendor_quotation_items`.
  - `vendor_quotation_versions`: an append-only JSON snapshot of each submitted version.
- **Recommendation and approval:**
  - `quotation_awards`: allocated quantity, net price, the `is_lowest` flag, the reason when not the lowest, and `po_id` once converted.
  - `requisition_approvals`: one row per round, on the existing `approval_rules` / `approval_levels`.
  - `requisition_approval_actions`: append-only decisions, including delegation.
- **Vendor portal:**
  - `vendor_users`: bcrypt hashes, lockout counters.
  - `vendor_sessions`: SHA-256 token hashes only.
  - `vendor_notifications`.
  - `vendor_audit_logs`: IP and user agent.
  - `vendor_dispatches`.
  - `vendor_documents`: soft delete. Vendors cannot use `attachments`, because `attachments.uploaded_by` references `users`.
- **Finance:**
  - `supplier_invoices`: `invoice_ref` is unique, and (`supplier_id`, `invoice_number`) is unique. It stores `match_result` as JSON and an `override_reason`.
  - `supplier_invoice_items`.
  - `supplier_payments`: `payment_ref` and `idempotency_key` are unique.
- **New columns:**
  - `purchase_orders.requisition_id` and `quotation_id`, with index `idx_po_requisition`.
  - `product_images.source_url`, `license` and `attribution`.
  - `brands.logo_source_url`, `logo_license` and `logo_attribution`.
  - `suppliers.logo_url` and `is_approved` (default 1).
  - `audit_logs.user_agent`.
- **Permissions and roles:**
  - 11 permissions: `requisitions.view/create/publish/convert`, `quotations.compare/recommend`, `invoices.view/manage/approve`, `payments.manage` and `vendors.manage`.
  - New roles `finance` and `store_manager`. Grants are made with `INSERT … SELECT`, so existing role grants are untouched.
- **Settings:** `sourcing_allow_self_approval` = `false` and `invoice_price_tolerance_percent` = `1`.
- **Production:** run `npm run db:backup --prefix backend` before `npm run db:migrate --prefix backend`.

---

## 5. Indexing & Query Optimization Matrix

| Table | Index Name | Columns Indexed | Query Target |
| :--- | :--- | :--- | :--- |
| `purchase_orders` | `idx_po_status_created` | `(status, created_at)` | Dashboard metrics & queues |
| `purchase_orders` | `idx_po_location` | `(location_id, created_at)` | Branch performance filters |
| `po_items` | `idx_poi_poid` | `(po_id)` | PO Details line loading |
| `lr_tracking` | `idx_lr_number` | `(lr_number)` | Fast live status tracking |
| `lr_tracking` | `idx_lr_status_synced` | `(status, last_synced_at)` | 20m background sync worker |
| `audit_logs` | `idx_audit_entity` | `(entity_type, entity_id)` | PO revision and history tabs |
| `purchase_orders` | `idx_po_status_expected` | `(status, expected_delivery_date)` | Overdue filter and PO summary (010) |
| `purchase_orders` | `idx_po_section_status` | `(section_id, status)` | Section-scoped register / summary (010) |
| `approval_instances` | `idx_ai_po_created` | `(po_id, created_at)` | Latest approval per PO (010) |
| `purchase_order_remarks` | `idx_po_remarks_po` | `(po_id, created_at)` | Internal remarks panel (010) |
| `user_sessions` | `idx_sessions_token` | `(token_hash, expires_at)` | Real-time auth verification |

### 4.2 Migration 011 — Logistics management (December 2026)

`011_logistics_management.sql` (identical copies in `database/mysql` and `backend/database/mysql`). It is additive and deletes no rows.

The spec's logistics tables map onto the existing LR tables instead of duplicating them:

| Spec table | Actual table |
|---|---|
| logistics_tracking | `lr_tracking` |
| tracking events | `lr_tracking_events` |
| locations | `shipment_locations` |
| transporters / integrations | `transporter_integrations` |
| sync logs | `shipment_sync_logs` |
| delivery receipts | `receipts` + `shipment_receipts` |
| documents | `logistics_documents` (**new**) |

- `lr_tracking`:
  - `current_status` changes from ENUM to `VARCHAR(40)`. Legacy values are mapped: booked→lr_created, at_hub→at_transit_hub, exception→held_at_location.
  - `lr_number` and `transporter_name` become nullable, so drafts can exist.
  - New columns: `tracking_code` (unique), `record_state` (draft/active), `client_key` (unique), `row_version`, the transport and dispatch fields, `integration_mode`, `status_changed_at`, `delivery_confirmed_by`, `delay_notified_at`, `updated_by`.
  - New FK `lr_tracking_po_id_fkey` → `purchase_orders(id)` ON DELETE SET NULL. Orphan `po_id` values are nulled first.
- `lr_tracking_events`: new columns `status_code`, `previous_status`, `previous_location`, `document_id`, `external_event_id`, with a unique key on (`lr_tracking_id`, `external_event_id`) for webhook/poll deduplication.
- `transporter_integrations`: new columns for contact details, `integration_type` (manual/rest_api/webhook), `response_mapping` JSON, `webhook_secret`, `last_sync_at`, `last_error`.
- `receipts.lr_tracking_id` and `shipment_receipts.receipt_id` link goods receipts to shipments.
- New permissions: `lr.all_locations`, `lr.confirm_delivery`, `lr.settings`, `lr.export`, with role grants. Adds a `settings` row with key `logistics`.
- **Back up before deploying** (`npm run db:backup`). `autoMigrate` applies 011 on the next boot.
