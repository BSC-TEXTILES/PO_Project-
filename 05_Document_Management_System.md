# 05. Complete Document Management System (DMS) Specification

> **Document ID**: DOC-SAAS-05  
> **Module Target**: Document Management, PO Attachments, Regulatory & Quality Artifacts  
> **Target Schema**: `documents`, `document_versions`, `document_approvals`, `document_audit_logs`  
> **Audience**: Full-Stack Engineers, Compliance Officers, Operations Leads

---

## 1. System Overview & Objectives

The Document Management System (DMS) provides an auditable, version-controlled document repository seamlessly integrated with the purchase order, supplier contracting, and dock receiving workflows.

### Core Problems Solved:
1. **Lost Compliance Records**: Replaces ad-hoc email attachments and scattered files with centralized, indexed document vaults.
2. **Expired Certifications**: Automates tracking for supplier GST certificates, vendor agreements, and quality inspection reports.
3. **Automated Lifecycle Transitions**: Synchronizes document verification with purchase order release and payment authorization.

---

## 2. Document Metadata Specification

Every physical or digital artifact uploaded to the platform is tracked with the following mandatory metadata attributes:

| Field Name | Data Type | Nullable | Description / Business Rule |
| :--- | :--- | :---: | :--- |
| `id` | `BIGINT UNSIGNED` | No | Auto-increment internal primary key. |
| `document_uuid` | `VARCHAR(36)` | No | Globally unique UUIDv4 identifier used in URLs and QR codes. |
| `document_number` | `VARCHAR(64)` | No | Business document number (e.g., `DOC-2611-00042`, `LR-VRL-108234`). |
| `document_name` | `VARCHAR(255)` | No | Human-readable document name (e.g., "Raymond Fabric Lab Test Report"). |
| `document_category` | `ENUM` | No | `po_contract`, `lorry_receipt`, `goods_receipt_note`, `vendor_kyc`, `tax_invoice`, `quality_report`. |
| `document_type` | `VARCHAR(32)` | No | MIME classification (`pdf`, `png`, `jpeg`, `xlsx`, `docx`). |
| `department_id` | `INT UNSIGNED` | Yes | Foreign key to `departments` (Men's, Women's, Kids, Home). |
| `po_id` | `INT UNSIGNED` | Yes | Foreign key to `purchase_orders` (linked order). |
| `supplier_id` | `INT UNSIGNED` | Yes | Foreign key to `suppliers` (issuing or related vendor). |
| `created_by` | `INT UNSIGNED` | No | Foreign key to `users` (uploader). |
| `assigned_user_id`| `INT UNSIGNED` | Yes | Foreign key to `users` (designated reviewer or verifier). |
| `version` | `INT UNSIGNED` | No | Current document version (starts at 1, increments on revision). |
| `approval_status` | `ENUM` | No | `draft`, `submitted`, `under_review`, `approved`, `rejected`, `pending`, `expired`, `missing`, `archived`. |
| `verification_status`| `ENUM` | No | `unverified`, `passed`, `failed_discrepancy`. |
| `rejection_reason`| `TEXT` | Yes | Mandatory explanation if `approval_status = 'rejected'`. |
| `expiry_date` | `DATE` | Yes | Date on which certification or validity lapses. |
| `file_path` | `VARCHAR(512)` | No | Secure relative path on disk (or S3-compatible bucket key). |
| `file_hash_sha256` | `VARCHAR(64)` | No | SHA-256 cryptographic checksum verifying document integrity. |
| `created_at` | `DATETIME` | No | Upload timestamp (Asia/Kolkata). |
| `updated_at` | `DATETIME` | No | Last modification timestamp. |

---

## 3. Automated Document Status Lifecycle Engine

Documents transition through an automated state machine tied directly to operational events:

```mermaid
stateDiagram-v2
    [*] --> Draft: Document Created / Uploaded
    Draft --> Submitted: User Submits for Verification
    Submitted --> UnderReview: Assigned Reviewer Opens Document
    UnderReview --> Approved: Verifier Approves Artifact
    UnderReview --> Rejected: Verifier Rejects (Mandatory Reason)
    Rejected --> Draft: Re-uploaded as New Version
    Approved --> Expired: System Daily Cron Detects Expiry Date Passed
    Draft --> Missing: Required Document Not Uploaded Within SLA
    Approved --> Archived: PO Closed & Retention Period Satisfied
    Expired --> [*]
    Archived --> [*]
```

### Automation Triggers & Rules

1. **Submission Trigger**: When an LR document is uploaded during truck dispatch, status is set to `SUBMITTED`.
2. **Review Auto-Assignment**: Documents attached to high-value purchase orders ($>$ ₹50,000) are automatically routed to the Purchase Manager's approval queue.
3. **Rejection Safeguard**: The system strictly blocks `REJECTED` transitions unless `rejection_reason` contains at least 10 characters.
4. **Automated Expiry Sweeper (Cron)**: A daily midnight cron evaluates `WHERE expiry_date < CURRENT_DATE() AND approval_status = 'approved'`. Any matching record transitions to `EXPIRED`, and an alert is broadcast to the department manager.
5. **Missing Document Alerts**: When a PO transitions to `ISSUED`, the system generates a `MISSING` document placeholder for `tax_invoice` and `lorry_receipt`. If not uploaded within 48 hours, an automated notification fires.

---

## 4. Database Schema Specification (MySQL / MariaDB)

```sql
CREATE TABLE IF NOT EXISTS `documents` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `document_uuid` VARCHAR(36) NOT NULL,
  `document_number` VARCHAR(64) NOT NULL,
  `document_name` VARCHAR(255) NOT NULL,
  `document_category` ENUM('po_contract','lorry_receipt','goods_receipt_note','vendor_kyc','tax_invoice','quality_report') NOT NULL,
  `document_type` VARCHAR(32) NOT NULL,
  `department_id` INT UNSIGNED NULL,
  `po_id` INT UNSIGNED NULL,
  `supplier_id` INT UNSIGNED NULL,
  `created_by` INT UNSIGNED NOT NULL,
  `assigned_user_id` INT UNSIGNED NULL,
  `version` INT UNSIGNED NOT NULL DEFAULT 1,
  `approval_status` ENUM('draft','submitted','under_review','approved','rejected','pending','expired','missing','archived') NOT NULL DEFAULT 'draft',
  `verification_status` ENUM('unverified','passed','failed_discrepancy') NOT NULL DEFAULT 'unverified',
  `rejection_reason` TEXT NULL,
  `expiry_date` DATE NULL,
  `file_path` VARCHAR(512) NOT NULL,
  `file_hash_sha256` VARCHAR(64) NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_doc_uuid` (`document_uuid`),
  UNIQUE KEY `uk_doc_number` (`document_number`),
  INDEX `idx_doc_po` (`po_id`),
  INDEX `idx_doc_status` (`approval_status`),
  INDEX `idx_doc_expiry` (`expiry_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `document_versions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `document_id` BIGINT UNSIGNED NOT NULL,
  `version_number` INT UNSIGNED NOT NULL,
  `file_path` VARCHAR(512) NOT NULL,
  `file_hash_sha256` VARCHAR(64) NOT NULL,
  `uploaded_by` INT UNSIGNED NOT NULL,
  `change_summary` VARCHAR(255) NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `idx_doc_version` (`document_id`, `version_number`),
  FOREIGN KEY (`document_id`) REFERENCES `documents` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

---

## 5. Audit Trail & Non-Repudiation

Every document upload, viewing, approval, revision, and status change generates an unmodifiable log in `audit_logs`:
- `entity_type`: `'document'`
- `action`: `'DOCUMENT_UPLOAD'`, `'DOCUMENT_APPROVED'`, `'DOCUMENT_REJECTED'`, `'DOCUMENT_EXPIRED'`
- `changes_json`: Contains previous status, new status, reviewer ID, IP address, and payload checksum.
