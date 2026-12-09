-- ============================================================================
-- 011_logistics_management.sql
-- Complete LR Tracking & Logistics Management (location-wise, auto-saved
-- drafts, full status workflow, documents, transporter integrations,
-- goods-received linkage).
--
-- Builds on the 008 tables instead of duplicating them:
--   lr_tracking               = logistics tracking register
--   lr_tracking_events        = tracking timeline / status history
--   shipment_locations        = logistics locations (BEL / DAV / SHI)
--   transporter_integrations  = transporters + API / webhook configuration
--   shipment_sync_logs        = external tracking sync logs
--   shipment_receipts         = delivery receipts (package level)
--   logistics_documents (new) = categorized documents per shipment
--
-- Safe to re-run: every ADD COLUMN / ADD INDEX is marker-guarded, no business
-- row is deleted. Take a backup first (npm run db:backup --prefix backend).
-- ============================================================================

-- 1. Status workflow: ENUM -> VARCHAR so the 17-step workflow fits.
ALTER TABLE `lr_tracking` MODIFY COLUMN `current_status` VARCHAR(40) NOT NULL DEFAULT 'lr_created';
UPDATE `lr_tracking` SET `current_status` = 'lr_created' WHERE `current_status` = 'booked';
UPDATE `lr_tracking` SET `current_status` = 'at_transit_hub' WHERE `current_status` = 'at_hub';
UPDATE `lr_tracking` SET `current_status` = 'held_at_location' WHERE `current_status` = 'exception';

-- Drafts are saved before the LR number / transporter are known.
ALTER TABLE `lr_tracking` MODIFY COLUMN `lr_number` VARCHAR(100) NULL;
ALTER TABLE `lr_tracking` MODIFY COLUMN `transporter_name` VARCHAR(100) NULL;
ALTER TABLE `lr_tracking` MODIFY COLUMN `transporter_code` VARCHAR(50) NOT NULL DEFAULT 'other';

-- 2. New tracking columns
-- @column lr_tracking.tracking_code
ALTER TABLE `lr_tracking` ADD COLUMN `tracking_code` VARCHAR(40) NULL;
-- @column lr_tracking.record_state
ALTER TABLE `lr_tracking` ADD COLUMN `record_state` ENUM('draft','active') NOT NULL DEFAULT 'active';
-- @column lr_tracking.client_key
ALTER TABLE `lr_tracking` ADD COLUMN `client_key` CHAR(36) NULL;
-- @column lr_tracking.row_version
ALTER TABLE `lr_tracking` ADD COLUMN `row_version` INT NOT NULL DEFAULT 1;
-- @column lr_tracking.transport_company
ALTER TABLE `lr_tracking` ADD COLUMN `transport_company` VARCHAR(150) NULL;
-- @column lr_tracking.transporter_contact
ALTER TABLE `lr_tracking` ADD COLUMN `transporter_contact` VARCHAR(50) NULL;
-- @column lr_tracking.driver_name
ALTER TABLE `lr_tracking` ADD COLUMN `driver_name` VARCHAR(100) NULL;
-- @column lr_tracking.vehicle_number
ALTER TABLE `lr_tracking` ADD COLUMN `vehicle_number` VARCHAR(50) NULL;
-- @column lr_tracking.transport_mode
ALTER TABLE `lr_tracking` ADD COLUMN `transport_mode` VARCHAR(30) NULL;
-- @column lr_tracking.tracking_number
ALTER TABLE `lr_tracking` ADD COLUMN `tracking_number` VARCHAR(100) NULL;
-- @column lr_tracking.lr_date
ALTER TABLE `lr_tracking` ADD COLUMN `lr_date` DATE NULL;
-- @column lr_tracking.eway_bill_number
ALTER TABLE `lr_tracking` ADD COLUMN `eway_bill_number` VARCHAR(100) NULL;
-- @column lr_tracking.dispatch_location
ALTER TABLE `lr_tracking` ADD COLUMN `dispatch_location` VARCHAR(150) NULL;
-- @column lr_tracking.destination_location
ALTER TABLE `lr_tracking` ADD COLUMN `destination_location` VARCHAR(150) NULL;
-- @column lr_tracking.total_quantity
ALTER TABLE `lr_tracking` ADD COLUMN `total_quantity` INT NULL;
-- @column lr_tracking.shipping_charges
ALTER TABLE `lr_tracking` ADD COLUMN `shipping_charges` DECIMAL(12,2) NULL;
-- @column lr_tracking.po_value
ALTER TABLE `lr_tracking` ADD COLUMN `po_value` DECIMAL(14,2) NULL;
-- @column lr_tracking.integration_mode
ALTER TABLE `lr_tracking` ADD COLUMN `integration_mode` VARCHAR(20) NOT NULL DEFAULT 'manual';
-- @column lr_tracking.status_changed_at
ALTER TABLE `lr_tracking` ADD COLUMN `status_changed_at` DATETIME(6) NULL;
-- @column lr_tracking.delivery_confirmed_by
ALTER TABLE `lr_tracking` ADD COLUMN `delivery_confirmed_by` CHAR(36) NULL;
-- @column lr_tracking.delay_notified_at
ALTER TABLE `lr_tracking` ADD COLUMN `delay_notified_at` DATETIME(6) NULL;
-- @column lr_tracking.updated_by
ALTER TABLE `lr_tracking` ADD COLUMN `updated_by` CHAR(36) NULL;

-- Backfill a readable tracking ID for rows created before 011.
UPDATE `lr_tracking`
   SET `tracking_code` = CONCAT('LRT-', `destination_store`, '-', UPPER(LEFT(REPLACE(`id`, '-', ''), 10)))
 WHERE `tracking_code` IS NULL;
UPDATE `lr_tracking` SET `status_changed_at` = `updated_at` WHERE `status_changed_at` IS NULL;

-- @index lr_tracking.uq_lr_tracking_code
ALTER TABLE `lr_tracking` ADD UNIQUE KEY `uq_lr_tracking_code` (`tracking_code`);
-- @index lr_tracking.uq_lr_client_key
ALTER TABLE `lr_tracking` ADD UNIQUE KEY `uq_lr_client_key` (`client_key`);
-- @index lr_tracking.idx_lr_store_status
ALTER TABLE `lr_tracking` ADD KEY `idx_lr_store_status` (`destination_store`, `record_state`, `current_status`);
-- @index lr_tracking.idx_lr_tracking_number
ALTER TABLE `lr_tracking` ADD KEY `idx_lr_tracking_number` (`tracking_number`);
-- @index lr_tracking.idx_lr_expected
ALTER TABLE `lr_tracking` ADD KEY `idx_lr_expected` (`expected_delivery_date`);
-- @index lr_tracking.idx_lr_supplier
ALTER TABLE `lr_tracking` ADD KEY `idx_lr_supplier` (`supplier_id`);

-- PO link: orphan PO references (PO no longer exists) keep their po_number
-- snapshot but lose the dangling id so the foreign key can be created.
UPDATE `lr_tracking` t LEFT JOIN `purchase_orders` po ON po.id = t.po_id
   SET t.po_id = NULL
 WHERE t.po_id IS NOT NULL AND po.id IS NULL;
-- @fk lr_tracking.lr_tracking_po_id_fkey
ALTER TABLE `lr_tracking` ADD CONSTRAINT `lr_tracking_po_id_fkey` FOREIGN KEY (`po_id`) REFERENCES `purchase_orders` (`id`) ON DELETE SET NULL ON UPDATE NO ACTION;

-- 3. Timeline events: machine status code, previous state, dedupe of API events
-- @column lr_tracking_events.status_code
ALTER TABLE `lr_tracking_events` ADD COLUMN `status_code` VARCHAR(40) NULL;
-- @column lr_tracking_events.previous_status
ALTER TABLE `lr_tracking_events` ADD COLUMN `previous_status` VARCHAR(40) NULL;
-- @column lr_tracking_events.previous_location
ALTER TABLE `lr_tracking_events` ADD COLUMN `previous_location` VARCHAR(255) NULL;
-- @column lr_tracking_events.document_id
ALTER TABLE `lr_tracking_events` ADD COLUMN `document_id` CHAR(36) NULL;
-- @column lr_tracking_events.external_event_id
ALTER TABLE `lr_tracking_events` ADD COLUMN `external_event_id` VARCHAR(191) NULL;
-- @index lr_tracking_events.uq_lr_event_external
ALTER TABLE `lr_tracking_events` ADD UNIQUE KEY `uq_lr_event_external` (`lr_tracking_id`, `external_event_id`);
-- @index lr_tracking_events.idx_lr_events_time
ALTER TABLE `lr_tracking_events` ADD KEY `idx_lr_events_time` (`event_time`);

-- 4. Sync logs: allow 'not_supported' (transporter without an API)
ALTER TABLE `shipment_sync_logs` MODIFY COLUMN `status` VARCHAR(30) NOT NULL;

-- 5. Transporter master + integration configuration
-- @column transporter_integrations.company_name
ALTER TABLE `transporter_integrations` ADD COLUMN `company_name` VARCHAR(150) NULL;
-- @column transporter_integrations.contact_person
ALTER TABLE `transporter_integrations` ADD COLUMN `contact_person` VARCHAR(100) NULL;
-- @column transporter_integrations.phone
ALTER TABLE `transporter_integrations` ADD COLUMN `phone` VARCHAR(50) NULL;
-- @column transporter_integrations.email
ALTER TABLE `transporter_integrations` ADD COLUMN `email` VARCHAR(150) NULL;
-- @column transporter_integrations.integration_type
ALTER TABLE `transporter_integrations` ADD COLUMN `integration_type` ENUM('manual','rest_api','webhook') NOT NULL DEFAULT 'manual';
-- @column transporter_integrations.response_mapping
ALTER TABLE `transporter_integrations` ADD COLUMN `response_mapping` JSON NULL;
-- @column transporter_integrations.webhook_secret
ALTER TABLE `transporter_integrations` ADD COLUMN `webhook_secret` VARCHAR(100) NULL;
-- @column transporter_integrations.last_sync_at
ALTER TABLE `transporter_integrations` ADD COLUMN `last_sync_at` DATETIME(6) NULL;
-- @column transporter_integrations.last_error
ALTER TABLE `transporter_integrations` ADD COLUMN `last_error` TEXT NULL;

-- 6. Goods receipts created from a shipment keep the link
-- @column receipts.lr_tracking_id
ALTER TABLE `receipts` ADD COLUMN `lr_tracking_id` CHAR(36) NULL;
-- @index receipts.idx_receipts_lr_tracking
ALTER TABLE `receipts` ADD KEY `idx_receipts_lr_tracking` (`lr_tracking_id`);
-- @column shipment_receipts.receipt_id
ALTER TABLE `shipment_receipts` ADD COLUMN `receipt_id` CHAR(36) NULL;

-- 7. Categorized shipment documents
CREATE TABLE IF NOT EXISTS `logistics_documents` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `lr_tracking_id` CHAR(36) NOT NULL,
  `doc_type` ENUM('lr','transport_receipt','invoice','eway_bill','delivery_receipt','receiving_photo','other') NOT NULL DEFAULT 'other',
  `file_url` TEXT NOT NULL,
  `original_filename` VARCHAR(255) NOT NULL,
  `mime_type` VARCHAR(100) NOT NULL,
  `file_size` BIGINT NOT NULL DEFAULT 0,
  `sha256_hash` CHAR(64) NULL,
  `uploaded_by` CHAR(36) NOT NULL,
  `removed_at` DATETIME(6) NULL,
  `removed_by` CHAR(36) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_logistics_docs_tracking` (`lr_tracking_id`, `doc_type`),
  CONSTRAINT `logistics_documents_tracking_fkey` FOREIGN KEY (`lr_tracking_id`) REFERENCES `lr_tracking` (`id`) ON DELETE RESTRICT ON UPDATE NO ACTION
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Permissions
INSERT INTO `permissions` (`code`, `module`, `description`)
VALUES
  ('lr.all_locations', 'lr', 'View the All Locations logistics dashboard and records'),
  ('lr.confirm_delivery', 'lr', 'Confirm shipment delivery when no transporter update is available'),
  ('lr.settings', 'lr', 'Manage transporters, integrations and logistics settings'),
  ('lr.export', 'lr', 'Export logistics reports (PDF / Excel / CSV)')
ON DUPLICATE KEY UPDATE `module` = VALUES(`module`), `description` = VALUES(`description`);

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p ON p.code = 'lr.all_locations'
 WHERE r.code IN ('super_admin', 'auditor', 'operations_team', 'product_team');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p ON p.code = 'lr.confirm_delivery'
 WHERE r.code IN ('super_admin', 'domain_admin', 'operations_team', 'receiving_user');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p ON p.code = 'lr.settings'
 WHERE r.code IN ('super_admin', 'domain_admin');

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p ON p.code = 'lr.export'
 WHERE r.code IN ('super_admin', 'domain_admin', 'operations_team', 'purchase_manager', 'auditor', 'receiving_user');

-- 9. Default logistics settings (kept if already configured)
INSERT IGNORE INTO `settings` (`key`, `value`, `description`)
VALUES ('logistics', JSON_OBJECT(
  'pollingEnabled', TRUE,
  'pollIntervalMinutes', 30,
  'delayGraceDays', 0,
  'outboundWebhookUrl', '',
  'notifyEvents', JSON_OBJECT(
    'lr_created', TRUE, 'dispatched', TRUE, 'in_transit', TRUE, 'delayed', TRUE,
    'expected_delivery', TRUE, 'out_for_delivery', TRUE, 'delivered', TRUE,
    'receipt_pending', TRUE, 'goods_received', TRUE, 'sync_failed', TRUE)
), 'LR Tracking & logistics settings');
