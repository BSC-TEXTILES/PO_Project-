# 18. Bug and Issue Register (Historical, Resolved & Monitored)

> **Document ID**: DOC-SAAS-18  
> **Classification**: Quality Assurance & Production Defect Catalog  
> **Audience**: Software Engineers, DevOps, Support Leads, QA Teams

---

## 1. Defect Severity Classification Standards

- **P0 - Blocker**: Complete service outage, data corruption, process termination, or critical security loophole.
- **P1 - Critical**: Core business feature impaired without immediate workaround (e.g., PO cannot be approved, migration fails).
- **P2 - Major**: Feature partially impaired or visual rendering failure affecting daily usability.
- **P3 - Minor**: Non-critical cosmetic glitch, suboptimal latency, or minor layout inconsistency.

---

## 2. Complete Defects & Resolutions Log

| Issue ID | Priority | Module | Failure Description | Root Cause Analysis | Remediation Applied | Current Status |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: |
| **BUG-001** | **P0** | Database Migrations | Auto-migration `001_schema.sql` failed with MariaDB Error 1901: `Function or expression 'ifnull(parent_category_id,'')' cannot be used in the GENERATED ALWAYS AS clause`. | MariaDB 11.8 strictly disallows function calls (`IFNULL`, `COALESCE`) inside virtual generated column expressions. | Replaced artificial `_uk` generated columns with standard composite unique constraints (`parent_category_id`, `name`) in migration `008_remove_uk_columns.sql`. | **RESOLVED & VERIFIED** |
| **BUG-002** | **P0** | Process Lifecycle | LiteSpeed kills Node.js backend every 300 seconds (`lsnode: no request in 300 seconds, exit. SIGTERM received`). | LiteSpeed Web Server enforces an idle worker timeout if zero external HTTP requests are registered within 5 minutes. | Implemented an automated 240s internal HTTP keep-alive ping loop in `backend/src/server.js` targeting `/api/health`. | **RESOLVED & VERIFIED** |
| **BUG-003** | **P1** | UI / Contrast | Sidebar brand text, hamburger button, and navigation links rendered as invisible white text on white sidebar in light mode. | CSS rules in `styles.css` had hardcoded `color: #fff !important` and `rgba(255, 255, 255, 0.88)` on elements inside `.sidebar`. | Refactored CSS tokens in `styles.css` and `workspace.css` to enforce high-contrast slate (`#0f172a`, `#334155`) on light surfaces and crisp white on navy sidebars. | **RESOLVED & VERIFIED** |
| **BUG-004** | **P1** | Logistics Dashboard | SQL syntax error on `GET /api/lr/dashboard`: `You have an error in your SQL syntax near 'delayed'`. | `DELAYED` is a reserved SQL keyword in MariaDB/MySQL; using `AS delayed` without backticks broke the query parser. | Renamed SQL column alias from `AS delayed` to `AS delayed_count` in `backend/src/routes/lrTracking.js`. | **RESOLVED & VERIFIED** |
| **BUG-005** | **P1** | Express Module Loader | `SyntaxError: The requested module '../utils/httpError.js' does not provide an export named 'notFound'`. | `httpError.js` named the export `notFoundError`, but downstream route controllers imported it as `notFound`. | Added explicit export alias `export const notFound = notFoundError;` in `backend/src/utils/httpError.js`. | **RESOLVED & VERIFIED** |
| **BUG-006** | **P2** | Collation Mismatch | Table joins between `lr_audit_logs` and `users` raised `ER_CANT_AGGREGATE_2COLLATIONS`. | Some older tables were created with `utf8mb4_0900_ai_ci` while newer tables used `utf8mb4_unicode_ci`. | Executed migration `007_collation_fix.sql` converting all 60 database tables to universal `utf8mb4_unicode_ci`. | **RESOLVED & VERIFIED** |
| **BUG-007** | **P2** | Docker / Seed Script | Seeding script failed during admin account creation: `Cannot read properties of undefined (reading 'email')`. | Query lookup returned an empty array when checking existing users before database tables were initialized. | Added optional chaining and existence guards with `INSERT IGNORE` fallback in `autoMigrate.js`. | **RESOLVED & VERIFIED** |
| **BUG-008** | **P2** | CSV Import Engine | CSV importer crashed when product row contained an unknown brand name. | Importer lacked graceful foreign key lookup fallback, raising uncaught foreign key constraint errors. | Wrapped row parsing in lookup cache; invalid foreign keys are caught and recorded in the batch error report without aborting the job. | **RESOLVED & VERIFIED** |
| **BUG-009** | **P3** | Topbar Date Display | Running clock ticker rendered in UTC instead of local Indian Standard Time. | Date formatter defaulted to browser locale or server UTC environment. | Enforced timezone normalization to `Asia/Kolkata` (`+05:30`) across all date formatters and server queries. | **RESOLVED & VERIFIED** |
| **BUG-010** | **P3** | Mobile Table Scroll | Wide line-item tables caused viewport horizontal overflow on mobile screens $\le 480\text{px}$. | Table wrappers lacked explicit horizontal overflow scrolling rules. | Wrapped all data tables in `.table-responsive` with `-webkit-overflow-scrolling: touch` in `workspace.css`. | **RESOLVED & VERIFIED** |

---

## 3. Preventive Architectural Guidelines for Future Coding Agents

1. **Verify Before and After**: Always execute `npm test --prefix backend` before and after modifying backend files.
2. **Never Drop Production Tables**: Destructive `DROP TABLE` statements in migrations are strictly forbidden.
3. **Check MariaDB Reserved Keywords**: Never alias SQL columns using keywords like `delayed`, `order`, `key`, `group`, or `select` without backticks.
4. **Preserve Parity Between Dist Folders**: When recompiling the frontend, always sync `frontend/dist/*` to `backend/dist/`, `dist/`, and `public/`.
