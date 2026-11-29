# 10. Complete MySQL Database Architecture & Data Dictionary

> **Document ID**: DOC-SAAS-10  
> **Database Engine**: MariaDB 11.8.9-log / MySQL 8.x  
> **Default Character Set & Collation**: `utf8mb4` / `utf8mb4_unicode_ci`  
> **Table Count**: 62 Tables in Production  
> **Audience**: Database Administrators, Backend Engineers, DevOps

---

## 1. Relational Principles & Architecture Conventions

The database schema is designed according to strict third-normal-form (3NF) relational principles, balancing write integrity with high-speed read performance for multi-location analytics:
1. **Engine**: Standardized on `InnoDB` across all tables, guaranteeing ACID transaction support and row-level locking.
2. **Collation Uniformity**: Normalized strictly to `utf8mb4_unicode_ci` (eliminating `ER_CANT_AGGREGATE_2COLLATIONS` errors common when joining across varied MySQL collations).
3. **No Synthetic Function Virtual Columns**: In compliance with MariaDB 11.8 requirements, virtual columns with function calls (e.g. `IFNULL()`) are avoided in favor of composite unique indexes.
4. **Foreign Key Integrity**: All relational links enforce strict `ON DELETE RESTRICT` or `ON DELETE CASCADE` cascades.
5. **Soft Deletes**: Major entity tables implement `deleted_at DATETIME NULL` to prevent permanent data loss while enabling full audit recovery.

---

## 2. Table-by-Table Data Dictionary (Core Subsystems)

### 2.1 Identity, Authentication & Permissions

#### Table: `users`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INT UNSIGNED` | PK, AUTO_INCREMENT | Unique user identifier. |
| `email` | `VARCHAR(191)` | UNIQUE, NOT NULL | Corporate login email address. |
| `password_hash` | `VARCHAR(255)` | NOT NULL | Bcrypt-hashed password (cost 10). |
| `full_name` | `VARCHAR(128)` | NOT NULL | User's full display name. |
| `phone` | `VARCHAR(32)` | NULL | Mobile number for WhatsApp alerts. |
| `is_active` | `TINYINT(1)` | DEFAULT 1 | Account activation status. |
| `is_super_admin` | `TINYINT(1)` | DEFAULT 0 | Global system bypass flag. |
| `profile_updated_at`| `DATETIME` | NULL | Timestamp of mandatory profile completion. |
| `created_at` | `DATETIME` | DEFAULT NOW() | Registration timestamp. |
| `updated_at` | `DATETIME` | ON UPDATE NOW() | Last update timestamp. |

#### Table: `user_sessions`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `BIGINT UNSIGNED` | PK, AUTO_INCREMENT | Session record ID. |
| `user_id` | `INT UNSIGNED` | FK -> `users(id)` | Authenticated user. |
| `token_hash` | `VARCHAR(64)` | INDEX, NOT NULL | SHA-256 hash of issued JWT for instant revocation. |
| `ip_address` | `VARCHAR(45)` | NOT NULL | Client IPv4 / IPv6 address. |
| `user_agent` | `VARCHAR(512)`| NOT NULL | Browser / device signature. |
| `expires_at` | `DATETIME` | INDEX, NOT NULL | Session validity expiration. |

#### Table: `roles` & `role_permissions`
- `roles`: `id`, `code` (UNIQUE), `name`, `description`. Standard roles: `super_admin`, `admin`, `purchase_manager`, `purchase_executive`, `store_manager`, `receiving_user`.
- `role_permissions`: Composite PK `(role_id, permission_id)`.

---

### 2.2 Master Data & Multi-Branch Structure

#### Table: `locations`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INT UNSIGNED` | PK, AUTO_INCREMENT | Store / warehouse identifier. |
| `code` | `VARCHAR(16)` | UNIQUE, NOT NULL | Branch code (`BEL`, `DVG`, `SHI`). |
| `name` | `VARCHAR(128)` | NOT NULL | Full branch name (Belagavi, Davanagere, Shivamogga). |
| `address` | `TEXT` | NOT NULL | Physical delivery address for PO header. |
| `gstin` | `VARCHAR(20)` | NULL | State GST identification number. |

#### Table: `brands`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INT UNSIGNED` | PK, AUTO_INCREMENT | Brand record ID. |
| `brand_number` | `VARCHAR(64)` | UNIQUE, NOT NULL | Business brand key (e.g. `BN-WFXV774`). |
| `brand_name` | `VARCHAR(128)` | NOT NULL | Brand trade name (Raymond, Siyaram, Linen Club). |
| `qr_code` | `MEDIUMTEXT` | NULL | Pre-generated SVG/Data URL QR code. |
| `image_url` | `VARCHAR(512)`| NULL | High-resolution logo asset path. |

---

### 2.3 Purchase Orders & Line Items

#### Table: `purchase_orders`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INT UNSIGNED` | PK, AUTO_INCREMENT | Internal PO ID. |
| `po_number` | `VARCHAR(64)` | UNIQUE, NOT NULL | Sequential number (`PO-YYMM-XXXX`). |
| `supplier_id` | `INT UNSIGNED` | FK -> `suppliers(id)` | Vendor entity. |
| `location_id` | `INT UNSIGNED` | FK -> `locations(id)` | Destination delivery store. |
| `status` | `ENUM` | INDEX, NOT NULL | `draft`, `submitted`, `approved`, `issued`, `in_transit`, `partially_received`, `closed`, `cancelled`. |
| `grand_total` | `DECIMAL(14,2)`| NOT NULL | Total payable value including taxes. |
| `qr_code` | `MEDIUMTEXT` | NULL | Embedded SVG QR payload. |
| `created_by` | `INT UNSIGNED` | FK -> `users(id)` | Authoring user. |
| `created_at` | `DATETIME` | INDEX, NOT NULL | Creation timestamp. |

#### Table: `purchase_order_items`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INT UNSIGNED` | PK, AUTO_INCREMENT | Line item ID. |
| `po_id` | `INT UNSIGNED` | FK -> `purchase_orders(id)`| Parent PO reference. |
| `product_id` | `INT UNSIGNED` | FK -> `products(id)` | Catalog product reference. |
| `quantity` | `DECIMAL(10,2)`| NOT NULL | Ordered item quantity. |
| `unit_price` | `DECIMAL(12,2)`| NOT NULL | Base cost per unit before tax. |
| `tax_rate` | `DECIMAL(5,2)` | NOT NULL | GST slab percentage (5, 12, 18, 28). |
| `tax_amount` | `DECIMAL(12,2)`| NOT NULL | Total computed tax value. |
| `total_price` | `DECIMAL(14,2)`| NOT NULL | Net line item payable total. |

---

### 2.4 Logistics, Lorry Receipts & Receiving

#### Table: `lr_tracking`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `BIGINT UNSIGNED` | PK, AUTO_INCREMENT | Shipment record ID. |
| `lr_number` | `VARCHAR(64)` | UNIQUE, NOT NULL | Transporter Lorry Receipt number. |
| `po_id` | `INT UNSIGNED` | FK -> `purchase_orders(id)`| Associated purchase order. |
| `transporter_code` | `VARCHAR(32)` | NOT NULL | Carrier identifier (`VRL`, `TCI`, `RIVIGO`). |
| `current_status` | `VARCHAR(64)` | INDEX, NOT NULL | Transit status (`IN_TRANSIT`, `DELIVERED`, `DELAYED`). |
| `last_synced_at` | `DATETIME` | INDEX, NULL | Last API tracking poll timestamp. |

#### Table: `goods_receipt_notes` (GRN)
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `BIGINT UNSIGNED` | PK, AUTO_INCREMENT | GRN unique ID. |
| `grn_number` | `VARCHAR(64)` | UNIQUE, NOT NULL | Formal receipt note (`GRN-YYMM-XXXX`). |
| `po_id` | `INT UNSIGNED` | FK -> `purchase_orders(id)`| Reference order. |
| `lr_id` | `BIGINT UNSIGNED` | FK -> `lr_tracking(id)` | Transit document reference. |
| `received_by` | `INT UNSIGNED` | FK -> `users(id)` | Receiving warehouse staff. |
| `total_accepted` | `DECIMAL(10,2)`| NOT NULL | Stock cleared for sale. |
| `total_damaged` | `DECIMAL(10,2)`| DEFAULT 0.00 | Damaged stock flagged for debit note. |
| `received_at` | `DATETIME` | DEFAULT NOW() | Timestamp of intake. |

---

### 2.5 Security & Cryptographic Auditing

#### Table: `audit_logs`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `BIGINT UNSIGNED` | PK, AUTO_INCREMENT | Log record ID. |
| `user_id` | `INT UNSIGNED` | INDEX, NULL | Acting user (NULL for system cron). |
| `action` | `VARCHAR(64)` | NOT NULL | Action identifier (`CREATE_PO`, `APPROVE_PO`, `RECEIVE_GOODS`). |
| `entity_type` | `VARCHAR(64)` | INDEX, NOT NULL | Target table / module name. |
| `entity_id` | `VARCHAR(64)` | INDEX, NOT NULL | Entity ID or UUID. |
| `changes_json` | `MEDIUMTEXT` | NOT NULL | JSON diff showing before vs after states. |
| `ip_address` | `VARCHAR(45)` | NOT NULL | Client IP address. |
| `created_at` | `DATETIME` | INDEX, DEFAULT NOW() | Immutable timestamp. |

---

## 3. Database Indexing Matrix for High-Concurrency Performance

```sql
-- Optimal query indexes for 1,000,000 user capacity
ALTER TABLE `purchase_orders` ADD INDEX `idx_po_status_date` (`status`, `created_at`);
ALTER TABLE `purchase_orders` ADD INDEX `idx_po_loc_date` (`location_id`, `created_at`);
ALTER TABLE `purchase_order_items` ADD INDEX `idx_poi_po_prod` (`po_id`, `product_id`);
ALTER TABLE `lr_tracking` ADD INDEX `idx_lr_sync_poll` (`current_status`, `last_synced_at`);
ALTER TABLE `audit_logs` ADD INDEX `idx_audit_composite` (`entity_type`, `entity_id`, `created_at`);
```

---

## 4. Backup & Disaster Recovery Architecture

1. **Hot Daily Dumps**: Daily compressed transactional dumps executed at 00:00 IST via `mysqldump --single-transaction --quick --routines`.
2. **Point-In-Time Recovery (PITR)**: MariaDB binary logging (`binlog`) enabled with a 7-day retention window, allowing second-by-second rollbacks in the event of human error.
3. **Fail-Safe Integrity Check**: Periodic table checksums (`CHECKSUM TABLE purchase_orders`) automatically monitored by SRE health scripts.
