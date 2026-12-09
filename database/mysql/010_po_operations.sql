-- ============================================================================
-- 010 — Purchase Order operations: cancel, duplicate, rejection tracking,
--       supplier confirmation, internal remarks, overdue index, po.cancel right
--
-- Additive and idempotent. No table or column is dropped and no business
-- record is deleted. Works on MySQL 8.0.19+ and MariaDB 10.6+.
-- ============================================================================

-- 1. approval_instances.status only listed PO statuses, but the approval
--    engine writes 'rejected' and 'sent_back' when an approver rejects or sends
--    a PO back. Under STRICT_TRANS_TABLES that UPDATE failed and rolled the
--    whole rejection back (500). Non-strict servers silently stored ''.
ALTER TABLE `approval_instances`
  MODIFY COLUMN `status` ENUM('draft','submitted','under_review','approved','issued','partially_received',
                              'received','closed','cancelled','rejected','sent_back') NOT NULL DEFAULT 'under_review';

-- Repair rows a non-strict server stored as '' (enum index 0): restore the
-- outcome from the last approval action recorded for that instance.
UPDATE `approval_instances` ai
   SET ai.`status` = CASE (SELECT aa.`action` FROM `approval_actions` aa
                            WHERE aa.`instance_id` = ai.`id` ORDER BY aa.`acted_at` DESC LIMIT 1)
                       WHEN 'rejected' THEN 'rejected'
                       WHEN 'send_back' THEN 'sent_back'
                       ELSE 'cancelled' END
 WHERE ai.`status` = '' AND ai.`resolved_at` IS NOT NULL;

-- 2. Purchase-order lifecycle columns.
-- @column purchase_orders.rejected_at
ALTER TABLE `purchase_orders` ADD COLUMN `rejected_at` DATETIME(6) NULL;
-- @column purchase_orders.rejection_reason
ALTER TABLE `purchase_orders` ADD COLUMN `rejection_reason` TEXT NULL;
-- @column purchase_orders.cancelled_at
ALTER TABLE `purchase_orders` ADD COLUMN `cancelled_at` DATETIME(6) NULL;
-- @column purchase_orders.cancelled_by
ALTER TABLE `purchase_orders` ADD COLUMN `cancelled_by` CHAR(36) NULL;
-- @column purchase_orders.cancel_reason
ALTER TABLE `purchase_orders` ADD COLUMN `cancel_reason` TEXT NULL;
-- @column purchase_orders.supplier_confirmed_at
ALTER TABLE `purchase_orders` ADD COLUMN `supplier_confirmed_at` DATETIME(6) NULL;
-- @column purchase_orders.supplier_reference
ALTER TABLE `purchase_orders` ADD COLUMN `supplier_reference` VARCHAR(100) NULL;
-- @column purchase_orders.duplicated_from_id
ALTER TABLE `purchase_orders` ADD COLUMN `duplicated_from_id` CHAR(36) NULL;

-- Backfill: drafts whose most recent approval instance was rejected.
UPDATE `purchase_orders` po
  JOIN `approval_instances` ai ON ai.`po_id` = po.`id` AND ai.`status` = 'rejected'
   SET po.`rejected_at` = ai.`resolved_at`
 WHERE po.`status` = 'draft' AND po.`rejected_at` IS NULL
   AND ai.`created_at` = (SELECT MAX(x.`created_at`) FROM `approval_instances` x WHERE x.`po_id` = po.`id`);

-- 3. Indexes for the status summary, overdue filter and timelines.
-- @index purchase_orders.idx_po_status_expected
CREATE INDEX `idx_po_status_expected` ON `purchase_orders` (`status`, `expected_delivery_date`);
-- @index purchase_orders.idx_po_section_status
CREATE INDEX `idx_po_section_status` ON `purchase_orders` (`section_id`, `status`);
-- @index approval_instances.idx_ai_po_created
CREATE INDEX `idx_ai_po_created` ON `approval_instances` (`po_id`, `created_at`);

-- 4. Internal remarks on a purchase order (never printed on the supplier copy).
CREATE TABLE IF NOT EXISTS `purchase_order_remarks` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `po_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `body` TEXT NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_po_remarks_po` (`po_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- @fk purchase_order_remarks.purchase_order_remarks_po_id_fkey
ALTER TABLE `purchase_order_remarks` ADD CONSTRAINT `purchase_order_remarks_po_id_fkey`
  FOREIGN KEY (`po_id`) REFERENCES `purchase_orders` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;
-- @fk purchase_order_remarks.purchase_order_remarks_user_id_fkey
ALTER TABLE `purchase_order_remarks` ADD CONSTRAINT `purchase_order_remarks_user_id_fkey`
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- 5. Cancelling a PO is its own right; grant it to every role that may close POs.
INSERT INTO `permissions` (`code`, `module`, `description`) VALUES
  ('po.cancel', 'purchase_order', 'Cancel purchase orders that have no posted receipts')
ON DUPLICATE KEY UPDATE `description` = VALUES(`description`);

INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT rp.`role_id`, pc.`id`
  FROM `role_permissions` rp
  JOIN `permissions` pclose ON pclose.`id` = rp.`permission_id` AND pclose.`code` = 'po.close'
  JOIN `permissions` pc ON pc.`code` = 'po.cancel';
