# 19. Phased Implementation Roadmap & Engineering Plan

> **Document ID**: DOC-SAAS-19  
> **Target Subsystem**: End-to-End Enterprise SaaS Hardening, Feature Completion & Production Scale  
> **Horizon**: 13 Detailed Execution Phases  
> **Audience**: Project Managers, Engineering Leads, Product Owners, SREs

---

## 1. Executive Roadmap Timeline & Dependencies

```mermaid
gantt
    title BSC Exclusive POMS Implementation Roadmap
    dateFormat  YYYY-MM-DD
    section Foundation
    Phase 1: Project Analysis           :done, 2026-11-20, 2026-11-22
    Phase 2: Architecture & DB Validation :done, 2026-11-22, 2026-11-24
    Phase 3: Auth & RBAC Governance     :done, 2026-11-24, 2026-11-26
    section Core Workflows
    Phase 4: Dashboard & User Mgmt      :done, 2026-11-26, 2026-11-28
    Phase 5: Document Management (DMS)  :active, 2026-11-28, 2026-12-05
    Phase 6: Purchase Order Engine      :2026-12-05, 2026-12-12
    Phase 7: Inventory & Delivery       :2026-12-12, 2026-12-19
    section Advanced Integrations
    Phase 8: QR Code Central Engine     :2026-12-19, 2026-12-24
    Phase 9: WhatsApp Integration       :2026-12-24, 2026-12-30
    Phase 10: Live Updates & WebSockets :2026-12-30, 2027-01-06
    section Hardening & Scale
    Phase 11: Performance Optimization  :2027-01-06, 2027-01-13
    Phase 12: Security & Regression QA  :2027-01-13, 2027-01-20
    Phase 13: Production Deployment Sign-Off :2027-01-20, 2027-01-27
```

---

## 2. Phase-by-Phase Technical Specifications

### Phase 1: Existing Project Analysis
- **Goal**: Full source code audit, feature state classification (Verified, Broken, Partial, Missing).
- **Dependencies**: Access to repository, database schemas, and documentation.
- **Expected Outcome**: Deliverable `01_Complete_Project_Analysis.md` cataloging all 23 backend routes and 40 frontend components.
- **Risks**: Undetected legacy code assumptions.
- **Acceptance Criteria**: 100% of endpoints, pages, and tables inventoried with zero missing items.

### Phase 2: Architecture and Database Validation
- **Goal**: Fix collation inconsistencies (`utf8mb4_unicode_ci`), eliminate non-compliant MariaDB virtual generated columns, and verify connection pooling.
- **Dependencies**: Phase 1 completion, local/staging MariaDB instance.
- **Expected Outcome**: All 62 database tables verified; migrations execute cleanly via `autoMigrate.js`.
- **Risks**: Legacy foreign key constraints blocking schema updates.
- **Acceptance Criteria**: `SHOW TABLE STATUS` confirms uniform collation; auto-migrations succeed on fresh DB instance.

### Phase 3: Authentication and Role Permissions (RBAC)
- **Goal**: Harden JWT session revocation (`user_sessions`), enforce unambiguous anti-bot CAPTCHA, and lock down route permissions.
- **Dependencies**: Phase 2 verified database.
- **Expected Outcome**: Least-privilege role matrix enforcing location and division scoping across all API endpoints.
- **Risks**: Over-restrictive permissions locking out store clerks.
- **Acceptance Criteria**: Test suite TC-AUTH-001 through TC-RBAC-002 pass 100%.

### Phase 4: Dashboard and User Management
- **Goal**: Real-time KPI aggregation, store branch cards (BEL, DVG, SHI), and DateRangeBar presets.
- **Dependencies**: Verified PO status records and branch location master.
- **Expected Outcome**: Fully dynamic, role-tailored operations dashboard with sub-100ms SQL response.
- **Risks**: Slow aggregations under heavy multi-year record counts.
- **Acceptance Criteria**: Zero hardcoded stats; clicking location cards filters dashboard metrics dynamically.

### Phase 5: Document Management System (DMS)
- **Goal**: Implement `documents` and `document_versions` tables with automatic status tracking (Draft, Submitted, Under Review, Approved, Rejected, Expired).
- **Dependencies**: Encrypted file upload directory (`/uploads`).
- **Expected Outcome**: Centralized document repository with versioning, SHA-256 integrity hashing, and automated expiration cron alerts.
- **Risks**: Large PDF uploads causing server memory spikes.
- **Acceptance Criteria**: Streaming file uploads capped at 10 MB; mandatory rejection reason enforced on document rejection.

### Phase 6: Purchase Order Management
- **Goal**: Automated sequential numbering (`PO-YYMM-XXXX`), tiered approval thresholds (L1/L2/L3), vector PDF generation, and Excel exports.
- **Dependencies**: Supplier master, product master, and tax rate tables.
- **Expected Outcome**: End-to-end audited PO creation, approval, issuance, revision, and closure workflow.
- **Risks**: Rounding discrepancies across multi-tax line items.
- **Acceptance Criteria**: Calculated totals match Indian GST standards to exact paise; PDF vector generation includes embedded PO QR code.

### Phase 7: Inventory and Delivery Management
- **Goal**: Multi-carrier LR tracking (VRL, TCI), OCR ingestion, dock intake verification, shortage/damage tracking, and GRN generation.
- **Dependencies**: Purchase order records and store receiving dock interface.
- **Expected Outcome**: Complete 7-dimension quantity reconciliation (`Ordered = Accepted + Damaged + Rejected + Pending`).
- **Risks**: Unreadable paper Lorry Receipt photo uploads.
- **Acceptance Criteria**: OCR extracts 10-digit LR number without telephone confusion; GRN generation automatically updates warehouse stock balances.

### Phase 8: QR Code Central Integration
- **Goal**: Deploy central QR engine supporting Purchase Orders, Suppliers, Documents, Inventory Cartons, Products, and GRNs.
- **Dependencies**: Phase 6 & Phase 7 entity numbers.
- **Expected Outcome**: High-density 2D QR codes rendered in SVG and 300 DPI PNG; mobile camera scanner resolving actions within 200ms.
- **Risks**: Physical barcode scanner compatibility with screen-displayed QRs.
- **Acceptance Criteria**: QR visual matrix persists across PO revisions; unauthenticated scans redirect securely to login.

### Phase 9: WhatsApp Integration Feasibility & Planning
- **Goal**: Implement decoupled notification queue and evaluate approved third-party BSPs (Twilio/Gupshup) to achieve zero Meta Developer API overhead.
- **Dependencies**: Phase 6 approval events.
- **Expected Outcome**: Automated WhatsApp dispatch for PO alerts, delivery arrivals, and payment reminders with fallback to click-to-chat links.
- **Risks**: High vendor BSP per-message costs.
- **Acceptance Criteria**: Zero direct Meta App credentials required; template messages conform to WhatsApp Business policy.

### Phase 10: Live Updates and Automation
- **Goal**: WebSocket hub (`wsHub.js`) delivering live dashboard metric invalidations, approval queue notifications, and delivery arrival alerts.
- **Dependencies**: Server-side WebSocket listener in `server.js`.
- **Expected Outcome**: Sub-second UI updates without manual browser refresh; strict database-first commit guarantee.
- **Risks**: High memory consumption with thousands of concurrent idle socket connections.
- **Acceptance Criteria**: Sockets automatically re-subscribe with exponential backoff on disconnect; zero speculative client updates.

### Phase 11: Performance Optimization & 1M Users Readiness
- **Goal**: Implement server-side pagination, composite B-tree indexing, static asset caching, and in-memory session hash caching.
- **Dependencies**: Phase 1 through 10 feature baseline.
- **Expected Outcome**: Sub-50ms response times for lightweight read queries; sub-150ms P95 API latency under load.
- **Risks**: Over-indexing slowing down transactional write throughput.
- **Acceptance Criteria**: Load testing confirms 2,500 concurrent virtual users sustained with zero HTTP 5xx errors.

### Phase 12: Security Hardening & Regression QA
- **Goal**: Conduct OWASP ASVS audit, verify rate-limiting against brute force, ensure zero credential leaks, and execute automated regression test suites.
- **Dependencies**: All feature code complete.
- **Expected Outcome**: 100% pass rate across unit, integration, and security test suites; clean git status.
- **Risks**: Late-breaking edge-case bugs discovered during security fuzzing.
- **Acceptance Criteria**: `npm test --prefix backend` passes with 100%; zero high or critical vulnerability findings.

### Phase 13: Production Deployment Readiness & Sign-Off
- **Goal**: Deploy production release on Hostinger Cloud Linux; verify LiteSpeed `lsnode` 240s keep-alive loop, SSL termination, and automated daily backup dumps.
- **Dependencies**: Phase 12 sign-off.
- **Expected Outcome**: Verified production deployment at `https://po.bsctextiles.in` with 99.95% target availability.
- **Risks**: Production environment configuration drift.
- **Acceptance Criteria**: Health endpoint returns HTTP 200 with sub-10ms latency; zero idle SIGTERM process terminations over 48 hours.
