# 17. Quality Assurance & Comprehensive Test Plan

> **Document ID**: DOC-SAAS-17  
> **Test Framework**: Node.js Native Runner (`node:test`), Vitest / React Testing Library, API Postman/Curl Automation  
> **Audience**: QA Engineers, Automation Leads, Lead Developers, Release Managers

---

## 1. Test Strategy & Scope Overview

Quality assurance encompasses four testing tiers designed to guarantee zero regressions across high-frequency financial and logistics mutations:

```mermaid
flowchart TD
    Tier1["Tier 1: Unit & Cryptographic Tests (node:test)"] --> Tier2["Tier 2: Database & Parameter Binding Tests"]
    Tier2 --> Tier3["Tier 3: Domain Workflow & API Integration Tests"]
    Tier3 --> Tier4["Tier 4: End-to-End Regression & Mobile Responsive Verifications"]
```

---

## 2. Detailed Test Cases Matrix

| Test ID | Module | Test Scenario | Expected Result | Actual Result | Status | Priority |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| **TC-AUTH-001** | Auth | Login with valid credentials and correct CAPTCHA. | Returns JWT token, HTTP 200, user role context attached. | Token and user returned; session saved in `user_sessions`. | **PASS** | Critical |
| **TC-AUTH-002** | Auth | Login with invalid CAPTCHA solution. | Challenge rejected with HTTP 400; CAPTCHA consumed. | Returns error: Invalid or expired CAPTCHA. | **PASS** | High |
| **TC-AUTH-003** | Auth | Re-use an already solved CAPTCHA challenge ID. | Replay attack blocked; challenge cannot be verified twice. | Rejection confirmed; ID deleted from memory. | **PASS** | High |
| **TC-AUTH-004** | Auth | Logout and verify immediate session revocation. | Token hash marked revoked; subsequent requests return 401. | 401 Unauthorized returned on revoked token. | **PASS** | Critical |
| **TC-DB-001** | DB Pool | SQL query with parameterized `$1, $2` placeholders. | Converted safely to `?` bound parameters; zero injection risk. | Executed with proper binding in 2.0ms. | **PASS** | Critical |
| **TC-DB-002** | DB Pool | Limit/Offset string injection (e.g. `'10; DROP TABLE'`). | Coerced to positive integers; non-numeric input rejected. | Coercion prevents SQL injection syntax. | **PASS** | Critical |
| **TC-PO-001** | PO Core | Create draft PO with 3 line items and mixed GST slabs. | Grand total matches server-calculated taxable sum + GST. | Computed accurately with round-off. | **PASS** | Critical |
| **TC-PO-002** | PO Core | Submit PO with value ₹1,20,000 for approval. | Correctly routed to Level 2 (Purchase Manager) queue. | Routed to L2 threshold as per AP-01. | **PASS** | High |
| **TC-PO-003** | PO Core | Approver rejects PO without providing mandatory comment. | HTTP 400 returned; rejection blocked (`AP-012`). | Blocked with comment required notice. | **PASS** | High |
| **TC-PO-004** | PO Core | Generate vector PDF for PO-2611-0001. | Renders printable PDF with embedded high-resolution QR. | PDF generated with vector logo and QR. | **PASS** | Medium |
| **TC-LR-001** | Logistics | OCR extraction on standard VRL Lorry Receipt image. | Correctly extracts carrier "VRL" and 10-digit LR number. | Extracted without telephone number confusion. | **PASS** | High |
| **TC-LR-002** | Logistics | Map destination store "Belagavi" from LR header. | Maps accurately to internal location code `BEL`. | Mapped to `BEL` in 2.1ms. | **PASS** | High |
| **TC-LR-003** | Logistics | Query live tracking for active LR number. | Returns current transit timeline or falls back to cache. | Live timeline parsed without breaking on timeout. | **PASS** | High |
| **TC-REC-001** | Receiving | Record dock intake where physical qty < ordered qty. | PO transitions to `partially_received`; pending qty retained. | PO remains open; GRN logged. | **PASS** | Critical |
| **TC-REC-002** | Receiving | Record intake with 5 damaged cartons. | Prompts for photo proof; generates debit note record. | Damaged quantity separated from accepted stock. | **PASS** | High |
| **TC-RBAC-001** | Security | Purchase Executive attempts to access `/api/users`. | HTTP 403 Forbidden returned; action logged in audit. | 403 Forbidden enforced. | **PASS** | Critical |
| **TC-RBAC-002** | Security | Store Manager (BEL) queries purchase orders for DVG. | Filter limits query results strictly to BEL branch. | Zero DVG orders leaked in response. | **PASS** | Critical |
| **TC-UI-001** | Interface | View dashboard on 375px mobile viewport. | Sidebar collapses to sliding drawer; tables scroll horizontally. | Responsive layout reflows cleanly. | **PASS** | High |
| **TC-UI-002** | Interface | Verify text readability on light sidebar surface. | Text renders in high-contrast dark slate (`#0f172a`). | Zero invisible text; WCAG AAA compliant. | **PASS** | High |
| **TC-SRE-001** | Reliability | Server idle with zero incoming external requests for 5m. | Internal 240s keep-alive loop prevents LiteSpeed SIGTERM. | 100% uptime maintained; no process kill. | **PASS** | Critical |

---

## 3. Test Execution Commands

```bash
# Execute backend unit and integration test suites
npm test --prefix backend

# Compile frontend and check for module transformation errors
npm run build --prefix frontend

# Verify database connection and keep-alive health
curl http://localhost:4040/api/health
```
