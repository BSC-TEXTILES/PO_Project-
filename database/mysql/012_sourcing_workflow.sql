-- 012 — Sourcing workflow: purchase requisitions, vendor enquiries (RFQ),
-- vendor quotations + versions, comparison / recommendation (awards),
-- recommendation approvals on the existing approval_rules hierarchy,
-- vendor portal accounts, vendor dispatch notices, supplier invoices
-- (three-way match) and payments. Also image licence metadata.
--
-- Additive only: new tables, nullable columns, new permissions/roles.
-- No existing row is changed or removed.

-- ─── 1. Purchase requisitions ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `purchase_requisitions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `pr_number` VARCHAR(40) NOT NULL,
  `idempotency_key` CHAR(36) NULL,
  `title` VARCHAR(255) NOT NULL,
  `division_id` CHAR(36) NOT NULL,
  `department_id` CHAR(36) NULL,
  `section_id` CHAR(36) NULL,
  `location_id` CHAR(36) NULL,
  `category_label` VARCHAR(120) NULL,
  `required_by` DATE NULL,
  `quote_deadline` DATETIME(6) NULL,
  `enquiry_type` ENUM('broadcast','private') NOT NULL DEFAULT 'broadcast',
  `preferred_supplier_ids` JSON NULL,
  `budget_amount` DECIMAL(14,2) NULL,
  `remarks` TEXT NULL,
  `status` ENUM('draft','submitted','enquiry_open','evaluation','recommended','approved','po_created','rejected','cancelled','closed') NOT NULL DEFAULT 'draft',
  `row_version` INT NOT NULL DEFAULT 1,
  `created_by` CHAR(36) NOT NULL,
  `submitted_at` DATETIME(6) NULL,
  `published_by` CHAR(36) NULL,
  `published_at` DATETIME(6) NULL,
  `evaluation_at` DATETIME(6) NULL,
  `recommended_at` DATETIME(6) NULL,
  `approved_at` DATETIME(6) NULL,
  `rejected_at` DATETIME(6) NULL,
  `rejection_reason` TEXT NULL,
  `cancelled_at` DATETIME(6) NULL,
  `cancel_reason` TEXT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_pr_number` (`pr_number`),
  UNIQUE KEY `uq_pr_idempotency` (`created_by`, `idempotency_key`),
  KEY `idx_pr_div_status` (`division_id`, `status`),
  KEY `idx_pr_created` (`created_at`),
  CONSTRAINT `chk_pr_budget` CHECK ((`budget_amount` IS NULL) OR (`budget_amount` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `purchase_requisition_items` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `requisition_id` CHAR(36) NOT NULL,
  `line_no` INT NOT NULL,
  `product_id` CHAR(36) NULL,
  `product_name` VARCHAR(255) NOT NULL,
  `product_type` VARCHAR(120) NULL,
  `brand_id` CHAR(36) NULL,
  `brand_name` VARCHAR(160) NULL,
  `category_id` CHAR(36) NULL,
  `specifications` TEXT NULL,
  `quality_specs` TEXT NULL,
  `colour` VARCHAR(80) NULL,
  `size_label` VARCHAR(40) NULL,
  `variants` VARCHAR(255) NULL,
  `quantity` DECIMAL(14,3) NOT NULL,
  `unit` VARCHAR(20) NOT NULL DEFAULT 'pcs',
  `target_price` DECIMAL(14,2) NULL,
  `reference_image_key` VARCHAR(500) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_pri_line` (`requisition_id`, `line_no`),
  KEY `idx_pri_product` (`product_id`),
  CONSTRAINT `chk_pri_qty` CHECK ((`quantity` > 0)),
  CONSTRAINT `chk_pri_target` CHECK ((`target_price` IS NULL) OR (`target_price` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 2. Vendor enquiries (one invitation per vendor per requisition) ────────
CREATE TABLE IF NOT EXISTS `rfq_invitations` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `requisition_id` CHAR(36) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `invited_by` CHAR(36) NOT NULL,
  `invited_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `invite_reason` VARCHAR(255) NULL,
  `status` ENUM('invited','viewed','acknowledged','declined','quoted') NOT NULL DEFAULT 'invited',
  `viewed_at` DATETIME(6) NULL,
  `acknowledged_at` DATETIME(6) NULL,
  `declined_at` DATETIME(6) NULL,
  `decline_reason` TEXT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_rfq_req_supplier` (`requisition_id`, `supplier_id`),
  KEY `idx_rfq_supplier_status` (`supplier_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Vendor catalogue / expertise used for eligibility (category or free text).
CREATE TABLE IF NOT EXISTS `supplier_capabilities` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `supplier_id` CHAR(36) NOT NULL,
  `section_id` CHAR(36) NULL,
  `category_id` CHAR(36) NULL,
  `keyword` VARCHAR(120) NULL,
  `delivers_to` VARCHAR(40) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_supcap_supplier` (`supplier_id`),
  KEY `idx_supcap_section` (`section_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 3. Vendor quotations ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `vendor_quotations` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `quotation_number` VARCHAR(40) NOT NULL,
  `requisition_id` CHAR(36) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `invitation_id` CHAR(36) NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `status` ENUM('draft','submitted','revision_requested','withdrawn','won','partially_won','lost') NOT NULL DEFAULT 'draft',
  `vendor_reference` VARCHAR(100) NULL,
  `currency` CHAR(3) NOT NULL DEFAULT 'INR',
  `subtotal` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `discount_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `tax_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `freight_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `other_charges` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `grand_total` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `payment_terms` ENUM('advance','net_30','net_60','against_delivery','custom') NULL,
  `credit_days` INT NULL,
  `lead_time_days` INT NULL,
  `expected_dispatch_date` DATE NULL,
  `valid_until` DATE NULL,
  `warranty` TEXT NULL,
  `remarks` TEXT NULL,
  `revision_note` TEXT NULL,
  `submitted_at` DATETIME(6) NULL,
  `submitted_by` CHAR(36) NULL,
  `row_version` INT NOT NULL DEFAULT 1,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vq_number` (`quotation_number`),
  UNIQUE KEY `uq_vq_req_supplier` (`requisition_id`, `supplier_id`),
  KEY `idx_vq_supplier_status` (`supplier_id`, `status`),
  CONSTRAINT `chk_vq_amounts` CHECK ((`subtotal` >= 0) AND (`discount_amount` >= 0) AND (`tax_amount` >= 0)
                                     AND (`freight_amount` >= 0) AND (`other_charges` >= 0) AND (`grand_total` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `vendor_quotation_items` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `quotation_id` CHAR(36) NOT NULL,
  `requisition_item_id` CHAR(36) NOT NULL,
  `offered_product_name` VARCHAR(255) NULL,
  `brand` VARCHAR(160) NULL,
  `specifications` TEXT NULL,
  `offered_quantity` DECIMAL(14,3) NOT NULL,
  `unit_price` DECIMAL(14,2) NOT NULL,
  `discount_percent` DECIMAL(5,2) NOT NULL DEFAULT 0,
  `tax_percent` DECIMAL(5,2) NOT NULL DEFAULT 0,
  `line_subtotal` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `line_discount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `line_tax` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `line_total` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `moq` DECIMAL(14,3) NULL,
  `available_stock` DECIMAL(14,3) NULL,
  `lead_time_days` INT NULL,
  `price_slabs` JSON NULL,
  `image_key` VARCHAR(500) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vqi_line` (`quotation_id`, `requisition_item_id`),
  KEY `idx_vqi_req_item` (`requisition_item_id`),
  CONSTRAINT `chk_vqi_values` CHECK ((`offered_quantity` >= 0) AND (`unit_price` >= 0)
                                     AND (`discount_percent` BETWEEN 0 AND 100) AND (`tax_percent` BETWEEN 0 AND 100))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every submitted version, frozen. Append-only (no UPDATE/DELETE in code).
CREATE TABLE IF NOT EXISTS `vendor_quotation_versions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `quotation_id` CHAR(36) NOT NULL,
  `version` INT NOT NULL,
  `snapshot` JSON NOT NULL,
  `submitted_by_vendor_user` CHAR(36) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vqv_version` (`quotation_id`, `version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 4. Recommendation (awards, split allocation allowed) ───────────────────
CREATE TABLE IF NOT EXISTS `quotation_awards` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `requisition_id` CHAR(36) NOT NULL,
  `requisition_item_id` CHAR(36) NOT NULL,
  `quotation_id` CHAR(36) NOT NULL,
  `quotation_item_id` CHAR(36) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `quotation_version` INT NOT NULL,
  `allocated_quantity` DECIMAL(14,3) NOT NULL,
  `unit_price` DECIMAL(14,2) NOT NULL,
  `discount_percent` DECIMAL(5,2) NOT NULL DEFAULT 0,
  `tax_percent` DECIMAL(5,2) NOT NULL DEFAULT 0,
  `award_value` DECIMAL(14,2) NOT NULL,
  `is_lowest` TINYINT(1) NOT NULL DEFAULT 0,
  `reason` TEXT NULL,
  `status` ENUM('recommended','approved','rejected','superseded','converted') NOT NULL DEFAULT 'recommended',
  `recommended_by` CHAR(36) NOT NULL,
  `recommended_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `po_id` CHAR(36) NULL,
  PRIMARY KEY (`id`),
  KEY `idx_qa_req_status` (`requisition_id`, `status`),
  KEY `idx_qa_supplier` (`supplier_id`),
  KEY `idx_qa_po` (`po_id`),
  CONSTRAINT `chk_qa_qty` CHECK ((`allocated_quantity` > 0) AND (`unit_price` >= 0) AND (`award_value` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 5. Recommendation approvals (rules/levels come from approval_rules) ────
CREATE TABLE IF NOT EXISTS `requisition_approvals` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `requisition_id` CHAR(36) NOT NULL,
  `rule_id` CHAR(36) NULL,
  `current_level` INT NOT NULL DEFAULT 1,
  `total_value` DECIMAL(14,2) NOT NULL,
  `status` ENUM('pending','approved','rejected','clarification','superseded') NOT NULL DEFAULT 'pending',
  `delegated_to` CHAR(36) NULL,
  `conditions` TEXT NULL,
  `created_by` CHAR(36) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `resolved_at` DATETIME(6) NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ra_req` (`requisition_id`, `created_at`),
  KEY `idx_ra_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Append-only decision history.
CREATE TABLE IF NOT EXISTS `requisition_approval_actions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `approval_id` CHAR(36) NOT NULL,
  `level_no` INT NOT NULL,
  `approver_id` CHAR(36) NOT NULL,
  `action` ENUM('approved','conditional','rejected','clarification','delegated','resubmitted') NOT NULL,
  `comments` TEXT NULL,
  `delegated_to` CHAR(36) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_raa_approval` (`approval_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 6. Vendor portal accounts (separate from internal users) ───────────────
CREATE TABLE IF NOT EXISTS `vendor_users` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `supplier_id` CHAR(36) NOT NULL,
  `email` VARCHAR(255) NOT NULL,
  `full_name` VARCHAR(160) NOT NULL,
  `mobile` VARCHAR(30) NULL,
  `password_hash` VARCHAR(255) NOT NULL,
  `status` ENUM('active','inactive') NOT NULL DEFAULT 'active',
  `failed_attempts` INT NOT NULL DEFAULT 0,
  `locked_until` DATETIME(6) NULL,
  `last_login_at` DATETIME(6) NULL,
  `created_by` CHAR(36) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vendor_users_email` (`email`),
  KEY `idx_vendor_users_supplier` (`supplier_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `vendor_sessions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `vendor_user_id` CHAR(36) NOT NULL,
  `token_hash` CHAR(64) NOT NULL,
  `ip_address` VARCHAR(64) NULL,
  `user_agent` VARCHAR(255) NULL,
  `login_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `last_seen_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `logout_at` DATETIME(6) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vendor_sessions_token` (`token_hash`),
  KEY `idx_vendor_sessions_user` (`vendor_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `vendor_notifications` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `supplier_id` CHAR(36) NOT NULL,
  `event_type` VARCHAR(60) NOT NULL,
  `entity_type` VARCHAR(60) NULL,
  `entity_id` CHAR(36) NULL,
  `title` VARCHAR(255) NOT NULL,
  `body` TEXT NULL,
  `is_read` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_vn_supplier` (`supplier_id`, `is_read`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Vendor activity is audited here (audit_logs.user_id references internal users).
CREATE TABLE IF NOT EXISTS `vendor_audit_logs` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `vendor_user_id` CHAR(36) NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `action_type` VARCHAR(60) NOT NULL,
  `entity_type` VARCHAR(60) NULL,
  `entity_id` CHAR(36) NULL,
  `before_value` JSON NULL,
  `after_value` JSON NULL,
  `reason` TEXT NULL,
  `ip_address` VARCHAR(64) NULL,
  `user_agent` VARCHAR(255) NULL,
  `request_id` VARCHAR(64) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_val_supplier` (`supplier_id`, `created_at`),
  KEY `idx_val_entity` (`entity_type`, `entity_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Vendor dispatch notices (vendor-entered LR details; internal LR tracking stays authoritative).
CREATE TABLE IF NOT EXISTS `vendor_dispatches` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `po_id` CHAR(36) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `vendor_user_id` CHAR(36) NULL,
  `dispatch_date` DATE NOT NULL,
  `lr_number` VARCHAR(100) NULL,
  `transporter_name` VARCHAR(150) NULL,
  `vehicle_number` VARCHAR(50) NULL,
  `invoice_number` VARCHAR(100) NULL,
  `package_count` INT NULL,
  `dispatched_quantity` INT NULL,
  `expected_delivery_date` DATE NULL,
  `remarks` TEXT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_vd_po` (`po_id`),
  KEY `idx_vd_supplier` (`supplier_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Files uploaded by vendors (quotation documents, product images, dispatch papers).
-- Separate from `attachments`, whose uploaded_by references internal users.
CREATE TABLE IF NOT EXISTS `vendor_documents` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `supplier_id` CHAR(36) NOT NULL,
  `vendor_user_id` CHAR(36) NULL,
  `entity_type` ENUM('quotation','quotation_item','dispatch','profile') NOT NULL,
  `entity_id` CHAR(36) NOT NULL,
  `doc_type` VARCHAR(40) NOT NULL DEFAULT 'document',
  `file_name` VARCHAR(255) NOT NULL,
  `mime_type` VARCHAR(120) NOT NULL,
  `size_bytes` BIGINT NOT NULL,
  `storage_key` VARCHAR(500) NOT NULL,
  `uploaded_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `removed_at` DATETIME(6) NULL,
  PRIMARY KEY (`id`),
  KEY `idx_vdoc_entity` (`entity_type`, `entity_id`),
  KEY `idx_vdoc_supplier` (`supplier_id`, `uploaded_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 7. Supplier invoices (three-way match) and payments ────────────────────
CREATE TABLE IF NOT EXISTS `supplier_invoices` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `invoice_ref` VARCHAR(40) NOT NULL,
  `invoice_number` VARCHAR(100) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `po_id` CHAR(36) NOT NULL,
  `division_id` CHAR(36) NOT NULL,
  `invoice_date` DATE NOT NULL,
  `due_date` DATE NULL,
  `subtotal` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `tax_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `freight_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `other_charges` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `grand_total` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `paid_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `status` ENUM('pending_match','matched','mismatch','approved','partially_paid','paid','cancelled') NOT NULL DEFAULT 'pending_match',
  `match_result` JSON NULL,
  `matched_at` DATETIME(6) NULL,
  `approved_by` CHAR(36) NULL,
  `approved_at` DATETIME(6) NULL,
  `override_reason` TEXT NULL,
  `remarks` TEXT NULL,
  `row_version` INT NOT NULL DEFAULT 1,
  `created_by` CHAR(36) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_si_ref` (`invoice_ref`),
  UNIQUE KEY `uq_si_supplier_number` (`supplier_id`, `invoice_number`),
  KEY `idx_si_po` (`po_id`),
  KEY `idx_si_div_status` (`division_id`, `status`),
  CONSTRAINT `chk_si_amounts` CHECK ((`subtotal` >= 0) AND (`tax_amount` >= 0) AND (`freight_amount` >= 0)
                                     AND (`other_charges` >= 0) AND (`grand_total` >= 0) AND (`paid_amount` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `supplier_invoice_items` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `invoice_id` CHAR(36) NOT NULL,
  `po_item_id` CHAR(36) NOT NULL,
  `quantity` INT NOT NULL,
  `unit_price` DECIMAL(14,2) NOT NULL,
  `tax_amount` DECIMAL(14,2) NOT NULL DEFAULT 0,
  `line_total` DECIMAL(14,2) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sii_line` (`invoice_id`, `po_item_id`),
  KEY `idx_sii_po_item` (`po_item_id`),
  CONSTRAINT `chk_sii_values` CHECK ((`quantity` > 0) AND (`unit_price` >= 0) AND (`line_total` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `supplier_payments` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `payment_ref` VARCHAR(40) NOT NULL,
  `idempotency_key` CHAR(36) NULL,
  `invoice_id` CHAR(36) NOT NULL,
  `supplier_id` CHAR(36) NOT NULL,
  `amount` DECIMAL(14,2) NOT NULL,
  `payment_date` DATE NOT NULL,
  `mode` ENUM('neft','rtgs','imps','upi','cheque','cash','other') NOT NULL DEFAULT 'neft',
  `reference_no` VARCHAR(100) NULL,
  `remarks` TEXT NULL,
  `created_by` CHAR(36) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sp_ref` (`payment_ref`),
  UNIQUE KEY `uq_sp_idempotency` (`idempotency_key`),
  KEY `idx_sp_invoice` (`invoice_id`),
  CONSTRAINT `chk_sp_amount` CHECK ((`amount` > 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ─── 8. Links on purchase orders ────────────────────────────────────────────
-- @column purchase_orders.requisition_id
ALTER TABLE `purchase_orders` ADD COLUMN `requisition_id` CHAR(36) NULL;
-- @column purchase_orders.quotation_id
ALTER TABLE `purchase_orders` ADD COLUMN `quotation_id` CHAR(36) NULL;
-- @index purchase_orders.idx_po_requisition
CREATE INDEX `idx_po_requisition` ON `purchase_orders` (`requisition_id`);

-- ─── 9. Image source / licence metadata ─────────────────────────────────────
-- @column product_images.source_url
ALTER TABLE `product_images` ADD COLUMN `source_url` VARCHAR(500) NULL;
-- @column product_images.license
ALTER TABLE `product_images` ADD COLUMN `license` VARCHAR(120) NULL;
-- @column product_images.attribution
ALTER TABLE `product_images` ADD COLUMN `attribution` VARCHAR(255) NULL;
-- @column brands.logo_source_url
ALTER TABLE `brands` ADD COLUMN `logo_source_url` VARCHAR(500) NULL;
-- @column brands.logo_license
ALTER TABLE `brands` ADD COLUMN `logo_license` VARCHAR(120) NULL;
-- @column brands.logo_attribution
ALTER TABLE `brands` ADD COLUMN `logo_attribution` VARCHAR(255) NULL;
-- @column suppliers.logo_url
ALTER TABLE `suppliers` ADD COLUMN `logo_url` VARCHAR(500) NULL;
-- @column suppliers.is_approved
ALTER TABLE `suppliers` ADD COLUMN `is_approved` TINYINT(1) NOT NULL DEFAULT 1;

-- Device (user agent) next to the IP on every audit row.
-- @column audit_logs.user_agent
ALTER TABLE `audit_logs` ADD COLUMN `user_agent` VARCHAR(255) NULL;

-- ─── 10. Foreign keys ───────────────────────────────────────────────────────
-- @fk purchase_requisition_items.pri_requisition_fkey
ALTER TABLE `purchase_requisition_items` ADD CONSTRAINT `pri_requisition_fkey`
  FOREIGN KEY (`requisition_id`) REFERENCES `purchase_requisitions` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk purchase_requisitions.pr_division_fkey
ALTER TABLE `purchase_requisitions` ADD CONSTRAINT `pr_division_fkey`
  FOREIGN KEY (`division_id`) REFERENCES `divisions` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk purchase_requisitions.pr_created_by_fkey
ALTER TABLE `purchase_requisitions` ADD CONSTRAINT `pr_created_by_fkey`
  FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk rfq_invitations.rfq_requisition_fkey
ALTER TABLE `rfq_invitations` ADD CONSTRAINT `rfq_requisition_fkey`
  FOREIGN KEY (`requisition_id`) REFERENCES `purchase_requisitions` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk rfq_invitations.rfq_supplier_fkey
ALTER TABLE `rfq_invitations` ADD CONSTRAINT `rfq_supplier_fkey`
  FOREIGN KEY (`supplier_id`) REFERENCES `suppliers` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk supplier_capabilities.supcap_supplier_fkey
ALTER TABLE `supplier_capabilities` ADD CONSTRAINT `supcap_supplier_fkey`
  FOREIGN KEY (`supplier_id`) REFERENCES `suppliers` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk vendor_quotations.vq_requisition_fkey
ALTER TABLE `vendor_quotations` ADD CONSTRAINT `vq_requisition_fkey`
  FOREIGN KEY (`requisition_id`) REFERENCES `purchase_requisitions` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_quotations.vq_supplier_fkey
ALTER TABLE `vendor_quotations` ADD CONSTRAINT `vq_supplier_fkey`
  FOREIGN KEY (`supplier_id`) REFERENCES `suppliers` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_quotations.vq_invitation_fkey
ALTER TABLE `vendor_quotations` ADD CONSTRAINT `vq_invitation_fkey`
  FOREIGN KEY (`invitation_id`) REFERENCES `rfq_invitations` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_quotation_items.vqi_quotation_fkey
ALTER TABLE `vendor_quotation_items` ADD CONSTRAINT `vqi_quotation_fkey`
  FOREIGN KEY (`quotation_id`) REFERENCES `vendor_quotations` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk vendor_quotation_items.vqi_req_item_fkey
ALTER TABLE `vendor_quotation_items` ADD CONSTRAINT `vqi_req_item_fkey`
  FOREIGN KEY (`requisition_item_id`) REFERENCES `purchase_requisition_items` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_quotation_versions.vqv_quotation_fkey
ALTER TABLE `vendor_quotation_versions` ADD CONSTRAINT `vqv_quotation_fkey`
  FOREIGN KEY (`quotation_id`) REFERENCES `vendor_quotations` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk quotation_awards.qa_requisition_fkey
ALTER TABLE `quotation_awards` ADD CONSTRAINT `qa_requisition_fkey`
  FOREIGN KEY (`requisition_id`) REFERENCES `purchase_requisitions` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk quotation_awards.qa_quotation_item_fkey
ALTER TABLE `quotation_awards` ADD CONSTRAINT `qa_quotation_item_fkey`
  FOREIGN KEY (`quotation_item_id`) REFERENCES `vendor_quotation_items` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk quotation_awards.qa_po_fkey
ALTER TABLE `quotation_awards` ADD CONSTRAINT `qa_po_fkey`
  FOREIGN KEY (`po_id`) REFERENCES `purchase_orders` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk requisition_approvals.ra_requisition_fkey
ALTER TABLE `requisition_approvals` ADD CONSTRAINT `ra_requisition_fkey`
  FOREIGN KEY (`requisition_id`) REFERENCES `purchase_requisitions` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk requisition_approval_actions.raa_approval_fkey
ALTER TABLE `requisition_approval_actions` ADD CONSTRAINT `raa_approval_fkey`
  FOREIGN KEY (`approval_id`) REFERENCES `requisition_approvals` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk requisition_approval_actions.raa_approver_fkey
ALTER TABLE `requisition_approval_actions` ADD CONSTRAINT `raa_approver_fkey`
  FOREIGN KEY (`approver_id`) REFERENCES `users` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_users.vu_supplier_fkey
ALTER TABLE `vendor_users` ADD CONSTRAINT `vu_supplier_fkey`
  FOREIGN KEY (`supplier_id`) REFERENCES `suppliers` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk vendor_sessions.vs_user_fkey
ALTER TABLE `vendor_sessions` ADD CONSTRAINT `vs_user_fkey`
  FOREIGN KEY (`vendor_user_id`) REFERENCES `vendor_users` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk vendor_dispatches.vd_po_fkey
ALTER TABLE `vendor_dispatches` ADD CONSTRAINT `vd_po_fkey`
  FOREIGN KEY (`po_id`) REFERENCES `purchase_orders` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk supplier_invoices.si_po_fkey
ALTER TABLE `supplier_invoices` ADD CONSTRAINT `si_po_fkey`
  FOREIGN KEY (`po_id`) REFERENCES `purchase_orders` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk supplier_invoices.si_supplier_fkey
ALTER TABLE `supplier_invoices` ADD CONSTRAINT `si_supplier_fkey`
  FOREIGN KEY (`supplier_id`) REFERENCES `suppliers` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk supplier_invoice_items.sii_invoice_fkey
ALTER TABLE `supplier_invoice_items` ADD CONSTRAINT `sii_invoice_fkey`
  FOREIGN KEY (`invoice_id`) REFERENCES `supplier_invoices` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk supplier_invoice_items.sii_po_item_fkey
ALTER TABLE `supplier_invoice_items` ADD CONSTRAINT `sii_po_item_fkey`
  FOREIGN KEY (`po_item_id`) REFERENCES `purchase_order_items` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
-- @fk supplier_payments.sp_invoice_fkey
ALTER TABLE `supplier_payments` ADD CONSTRAINT `sp_invoice_fkey`
  FOREIGN KEY (`invoice_id`) REFERENCES `supplier_invoices` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- ─── 11. Permissions, roles and grants ──────────────────────────────────────
INSERT INTO `permissions` (`code`, `module`, `description`)
VALUES
  ('requisitions.view', 'requisition', 'View purchase requisitions, enquiries and quotations'),
  ('requisitions.create', 'requisition', 'Create, edit and submit purchase requisitions'),
  ('requisitions.publish', 'requisition', 'Approve requisitions and publish vendor enquiries'),
  ('quotations.compare', 'requisition', 'Compare vendor quotations and see competing prices'),
  ('quotations.recommend', 'requisition', 'Recommend vendors / split allocations for approval'),
  ('requisitions.convert', 'requisition', 'Generate purchase orders from approved recommendations'),
  ('invoices.view', 'finance', 'View supplier invoices and payment status'),
  ('invoices.manage', 'finance', 'Record supplier invoices and run three-way matching'),
  ('invoices.approve', 'finance', 'Approve matched invoices for payment (or override a mismatch with reason)'),
  ('payments.manage', 'finance', 'Record supplier payments'),
  ('vendors.manage', 'supplier', 'Create and manage vendor portal accounts')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `description` = VALUES(`description`);

INSERT INTO `roles` (`code`, `name`, `description`)
VALUES
  ('finance', 'Finance / Accounts', 'Invoice matching, invoice approval and payment tracking'),
  ('store_manager', 'Store Manager', 'Location operations: receiving, LR, requisitions and permitted approvals')
ON DUPLICATE KEY UPDATE `code` = `code`;

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('requisitions.view','requisitions.create','requisitions.publish','quotations.compare',
                  'quotations.recommend','requisitions.convert','invoices.view','invoices.manage',
                  'invoices.approve','payments.manage','vendors.manage')
 WHERE r.code = 'super_admin';

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('requisitions.view','requisitions.create','requisitions.publish','quotations.compare',
                  'quotations.recommend','requisitions.convert','invoices.view','vendors.manage')
 WHERE r.code IN ('domain_admin', 'purchase_manager');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('requisitions.view','requisitions.create','quotations.compare','quotations.recommend')
 WHERE r.code = 'purchase_executive';

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('requisitions.view','quotations.compare')
 WHERE r.code IN ('approver', 'operations_team');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('requisitions.view','invoices.view')
 WHERE r.code IN ('auditor', 'viewer');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('dashboard.view','po.view','receipt.view','inventory.view','reports.view','reports.export',
                  'masters.view','lr.view','invoices.view','invoices.manage','invoices.approve','payments.manage',
                  'requisitions.view','audit.view','dashboard.customize')
 WHERE r.code = 'finance';

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
    ON p.code IN ('dashboard.view','po.view','catalogue.view','products.view','masters.view','inventory.view',
                  'reports.view','receipt.view','receipt.create','lr.view','lr.manage','lr.confirm_delivery',
                  'requisitions.view','requisitions.create','approvals.view','approvals.act','dashboard.customize')
 WHERE r.code = 'store_manager';

-- Self-approval of one's own recommendation is off unless an administrator enables it.
INSERT IGNORE INTO `settings` (`key`, `value`, `description`)
VALUES ('sourcing_allow_self_approval', 'false', 'Allow a user to approve a vendor recommendation they submitted themselves'),
       ('invoice_price_tolerance_percent', '1', 'Invoice unit price may exceed the PO price by at most this percent before it is a mismatch');
