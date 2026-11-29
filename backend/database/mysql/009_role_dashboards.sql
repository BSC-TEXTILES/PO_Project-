-- ============================================================================
-- 009 — Role-based dashboards, LR Tracking permissions, Product / Operations
--       team roles.
--
-- * lr.view / lr.manage: the LR Tracking API previously accepted ANY signed-in
--   user for every action (upload, confirm, sync, add events, receive goods).
--   These codes let the API enforce read vs write independently of the UI.
-- * dashboard.customize: lets a user reorder / hide their own dashboard widgets.
-- * product_team / operations_team: two personas from the role-dashboard spec
--   that had no role. Super Admin can change their grants from the Roles screen.
-- * roles.dashboard_profile: optional per-role dashboard layout override, so a
--   custom role can be pointed at any built-in dashboard profile.
-- * user_dashboard_layouts: one row per user holding their saved widget layout.
--
-- Additive and idempotent: no existing grant, role, user or data row is removed.
-- ============================================================================

INSERT INTO `permissions` (`code`, `module`, `description`) VALUES
  ('lr.view', 'lr', 'View LR tracking dashboards, shipments and timelines'),
  ('lr.manage', 'lr', 'Upload LR documents, confirm, sync and add shipment events'),
  ('dashboard.customize', 'dashboard', 'Customise own dashboard widgets and layout')
ON DUPLICATE KEY UPDATE `code` = `code`;

INSERT INTO `roles` (`code`, `name`, `description`) VALUES
  ('product_team', 'Product Team', 'Catalogue, product master data, images and product imports'),
  ('operations_team', 'Operations Team', 'Approvals, receiving, LR tracking, pricing and team coordination')
ON DUPLICATE KEY UPDATE `code` = `code`;

-- @column roles.dashboard_profile
ALTER TABLE `roles` ADD COLUMN `dashboard_profile` VARCHAR(40) NULL;

CREATE TABLE IF NOT EXISTS `user_dashboard_layouts` (
  `user_id` CHAR(36) NOT NULL,
  `widget_order` JSON NOT NULL,
  `hidden_widgets` JSON NOT NULL,
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- @fk user_dashboard_layouts.user_dashboard_layouts_user_id_fkey
ALTER TABLE `user_dashboard_layouts` ADD CONSTRAINT `user_dashboard_layouts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- Super Admin: every permission in the catalogue (the API also bypasses checks
-- for super_admin; explicit grants keep the Roles screen truthful).
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r CROSS JOIN `permissions` p
 WHERE r.code = 'super_admin'
ON DUPLICATE KEY UPDATE `role_id` = `role_id`;

-- LR read access: every role that can already see purchase orders or receipts
-- (all LR screens were open to them before this migration).
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT DISTINCT rp.role_id, lr.id
  FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id AND p.code IN ('po.view', 'receipt.view')
  JOIN `permissions` lr ON lr.code = 'lr.view'
ON DUPLICATE KEY UPDATE `role_permissions`.`role_id` = `role_permissions`.`role_id`;

-- LR write access: roles that create POs or receive goods.
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT DISTINCT rp.role_id, lr.id
  FROM `role_permissions` rp
  JOIN `permissions` p ON p.id = rp.permission_id AND p.code IN ('po.create', 'receipt.create')
  JOIN `permissions` lr ON lr.code = 'lr.manage'
ON DUPLICATE KEY UPDATE `role_permissions`.`role_id` = `role_permissions`.`role_id`;

-- Dashboard customisation: every working role except read-only personas.
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p ON p.code = 'dashboard.customize'
 WHERE r.code IN ('domain_admin', 'purchase_manager', 'purchase_executive', 'approver',
                  'receiving_user', 'product_team', 'operations_team')
ON DUPLICATE KEY UPDATE `role_id` = `role_id`;

-- Product Team: read-only browsing + full product / catalogue master data.
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
 WHERE r.code = 'product_team' AND p.code IN (
  'masters.view', 'dashboard.view', 'catalogue.view', 'products.view', 'brands.view',
  'categories.view', 'product_types.view', 'colors.view', 'sizes.view',
  'manufacturers.view', 'locations.view', 'collections.view', 'dealers.view',
  'company.view', 'attachments.view', 'pricing.view', 'calendar.view', 'chat.view',
  'videos.view', 'inventory.view', 'reports.view', 'po.view', 'lr.view',
  'products.create', 'products.edit', 'brands.manage', 'categories.manage',
  'product_types.manage', 'colors.manage', 'sizes.manage', 'manufacturers.manage',
  'collections.manage', 'import.manage', 'reports.export', 'dashboard.customize')
ON DUPLICATE KEY UPDATE `role_id` = `role_id`;

-- Operations Team: approvals, receiving, LR, pricing and exports.
INSERT INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.id, p.id FROM `roles` r JOIN `permissions` p
 WHERE r.code = 'operations_team' AND p.code IN (
  'masters.view', 'dashboard.view', 'catalogue.view', 'products.view', 'brands.view',
  'categories.view', 'product_types.view', 'colors.view', 'sizes.view',
  'manufacturers.view', 'locations.view', 'collections.view', 'dealers.view',
  'company.view', 'attachments.view', 'pricing.view', 'calendar.view', 'chat.view',
  'videos.view', 'inventory.view', 'reports.view', 'po.view', 'lr.view', 'lr.manage',
  'approvals.view', 'approvals.act', 'receipt.view', 'receipt.create',
  'pricing.manage', 'reports.export', 'dashboard.customize')
ON DUPLICATE KEY UPDATE `role_id` = `role_id`;
