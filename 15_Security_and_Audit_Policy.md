# 15. Security & Audit Policy Specification

> **Document ID**: DOC-SAAS-15  
> **Security Framework**: Defense-in-Depth, Zero-Trust Architecture, OWASP ASVS Level 2  
> **Audience**: Chief Information Security Officer (CISO), DevSecOps, Compliance Auditors

---

## 1. Zero-Trust Security Architecture

The BSC Exclusive POMS platform operates under the foundational premise that every request—whether originating from an internal office LAN, store mobile terminal, or external carrier webhook—must be rigorously authenticated, authorized, validated, and logged before touching business logic.

```mermaid
flowchart LR
    Edge[1. Edge Security: TLS 1.3, DDoS Shield] --> Rate[2. Adaptive Rate Limiter: 60/min Auth, 300/min API]
    Rate --> Sanitize[3. Input Sanitization: Magic Bytes, Parameter Binding]
    Sanitize --> Auth[4. Identity & Session Guard: JWT + Revocation Check]
    Auth --> RBAC[5. Authorization: Permissions + Location Scope]
    RBAC --> Logic[6. Business Execution: Transactions, ACID Isolation]
    Logic --> Audit[7. Immutable Audit Trail: SHA-256 State Hashing]
```

---

## 2. Cryptographic Security Standards

### 2.1 Password Hashing & Secret Management
- **Algorithm**: `bcrypt` with work factor (salt rounds) of 10.
- **Complexity Mandate**: Minimum 8 characters; at least one uppercase letter, one digit, and one symbol.
- **Zero Secrets in Source Control**: All JWT signing keys, session secrets, and database credentials are strictly injected via `.env` files and validated at boot time via `backend/src/config.js`.

### 2.2 Stateless-Stateful JWT Hybrid Session Security
- **Algorithm**: `HS256` signed using a 256-bit cryptographically random secret string.
- **Token Lifespan**: Maximum 12 hours.
- **Instant Revocation**: When a user logs out (`POST /api/auth/logout`) or an administrator freezes an account, the token hash is marked revoked in `user_sessions`. Subsequent incoming requests are instantly rejected (401 Unauthorized) even if the JWT timestamp has not elapsed.

---

## 3. Threat Mitigation Matrix (OWASP Top 10)

| Vulnerability Threat | Mitigation Technique & Technical Implementation |
| :--- | :--- |
| **SQL Injection (A03)** | 100% parameter binding in `backend/src/db.js`. Zero string concatenation into raw SQL queries. |
| **Cross-Site Scripting (XSS)** | React's automatic JSX output escaping + strict HTTP `Content-Security-Policy`. |
| **Cross-Site Request Forgery (CSRF)**| API relies on Bearer tokens stored in browser local state, rendering traditional browser CSRF attacks ineffective. |
| **Broken Object Level Auth (BOLA / IDOR)**| Backend controllers check whether the requested record matches the authenticated user's store location scope. |
| **Unrestricted File Upload** | File size capped at 10 MB. Magic-byte verification checks actual binary content against claimed MIME type. Files renamed to UUIDs. |
| **Denial of Service (DoS)** | Adaptive sliding-window rate limiters block abusive IPs. Internal 240s keep-alive loop stabilizes server. |

---

## 4. Immutable Audit Trail Specification

Every significant state alteration (creation, modification, deletion, approval, rejection, goods intake) generates an immutable record in `audit_logs`:

```json
{
  "id": 98234,
  "user_id": 14,
  "user_name": "Suresh Patil (Store Manager - DVG)",
  "action": "PO_APPROVAL_L1",
  "entity_type": "purchase_order",
  "entity_id": "101",
  "changes_json": {
    "before": { "status": "submitted", "level": 1 },
    "after": { "status": "approved", "level": 2 }
  },
  "ip_address": "49.37.12.84",
  "payload_hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "created_at": "2026-11-29T10:14:22+05:30"
}
```

### Audit Invariants:
1. **Append-Only Table**: `audit_logs` has no `UPDATE` or `DELETE` grants for standard database users.
2. **Payload Hashing**: SHA-256 hash guarantees that historical log entries cannot be retroactively modified without detection.
3. **Regulatory Retention**: Logs are archived and retained for 7 years to satisfy Indian corporate audit compliance.
