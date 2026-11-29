# 12. Complete REST API Specification & Endpoint Catalog

> **Document ID**: DOC-SAAS-12  
> **Base Production URL**: `https://po.bsctextiles.in/api`  
> **Authentication Standard**: HTTP Header `Authorization: Bearer <JWT_TOKEN>`  
> **Response Envelope**: `{ "ok": true, "data": ... }` or `{ "ok": false, "error": "..." }`  
> **Audience**: Frontend Developers, Mobile Developers, API Integration Partners

---

## 1. Global Standards & Error Codes

| HTTP Status | Machine Error Code | Meaning / Resolution |
| :--- | :--- | :--- |
| **200 OK** | `SUCCESS` | Request succeeded; returned payload in `data`. |
| **201 Created** | `RESOURCE_CREATED` | New entity created; returned record with ID/UUID. |
| **400 Bad Request**| `VALIDATION_FAILED` | Missing or malformed parameters; see `error` message. |
| **401 Unauthorized**| `AUTH_REQUIRED` | Missing, expired, or revoked Bearer token. |
| **403 Forbidden** | `PERMISSION_DENIED` | Token valid but user lacks required role/permission. |
| **404 Not Found** | `NOT_FOUND` | Target entity does not exist or outside tenant scope. |
| **429 Too Many Req**| `RATE_LIMITED` | Exceeded rate threshold (Default: 300 req/min). |
| **500 Server Error**| `INTERNAL_ERROR` | Unhandled database or backend exception. |

---

## 2. Authentication & Session APIs

### 2.1 Generate Anti-Bot CAPTCHA
- **Endpoint**: `GET /api/auth/captcha`
- **Auth Required**: No (Public)
- **Performance Target**: $< 15\text{ ms}$
- **Response `200 OK`**:
  ```json
  {
    "ok": true,
    "data": {
      "id": "c1f7a0b2-3c84-4e2a-9f5a-73d8b1234567",
      "svg": "<svg xmlns='http://www.w3.org/2000/svg' width='140' height='48'>...</svg>"
    }
  }
  ```

### 2.2 User Login & Token Exchange
- **Endpoint**: `POST /api/auth/login`
- **Auth Required**: No (Public)
- **Rate Limit**: 60 requests / minute per IP
- **Performance Target**: $< 120\text{ ms}$ (Bcrypt cost 10)
- **Request Body**:
  ```json
  {
    "email": "user@bsctextiles.in",
    "password": "StrongPassword@123",
    "captcha_id": "c1f7a0b2-3c84-4e2a-9f5a-73d8b1234567",
    "captcha_solution": "H7X9K"
  }
  ```
- **Response `200 OK`**:
  ```json
  {
    "ok": true,
    "token": "eyJhbGciOiJIUzI1NiIsIn...",
    "user": {
      "id": 1,
      "email": "user@bsctextiles.in",
      "fullName": "Rajeshwar V. Rao",
      "isSuperAdmin": true,
      "roles": ["super_admin"],
      "permissions": ["dashboard.view", "po.view", "po.create", "..."]
    }
  }
  ```

---

## 3. Purchase Orders & Approvals APIs

### 3.1 List Purchase Orders (Filtered & Paginated)
- **Endpoint**: `GET /api/purchase-orders`
- **Auth**: Bearer Token (`po.view`)
- **Query Parameters**:
  - `status`: `draft`, `submitted`, `approved`, `issued`, `in_transit`, `closed`
  - `location`: Store branch code (`BEL`, `DVG`, `SHI`)
  - `start_date`, `end_date`: ISO-8601 creation range
  - `limit`: Integer (default 20, max 100)
  - `offset`: Integer (default 0)
- **Response `200 OK`**:
  ```json
  {
    "ok": true,
    "data": [
      {
        "id": 101,
        "po_number": "PO-2611-0001",
        "supplier_name": "Raymond Fabrics Ltd",
        "location_code": "BEL",
        "status": "approved",
        "grand_total": 145000.00,
        "created_at": "2026-11-26T10:30:00Z"
      }
    ],
    "pagination": { "total": 1, "limit": 20, "offset": 0 }
  }
  ```

### 3.2 Create Purchase Order
- **Endpoint**: `POST /api/purchase-orders`
- **Auth**: Bearer Token (`po.create`)
- **Database Ops**: Wrapped in `db.transaction()` (Header, Lines, Sequence, Audit)
- **Request Body**:
  ```json
  {
    "supplier_id": 12,
    "location_id": 2,
    "delivery_date": "2026-12-15",
    "payment_terms": "Net 30",
    "items": [
      { "product_id": 45, "quantity": 100, "unit_price": 450.00, "tax_rate": 5.0 }
    ]
  }
  ```
- **Response `201 Created`**:
  ```json
  { "ok": true, "data": { "id": 102, "po_number": "PO-2611-0002", "status": "draft" } }
  ```

### 3.3 Execute Approval Action (AP-01 & AP-012)
- **Endpoint**: `POST /api/purchase-orders/:id/approval-action`
- **Auth**: Bearer Token (`approvals.view`)
- **Request Body**:
  ```json
  { "action": "approved", "comments": "Price within authorized budget." }
  ```
- **Allowed Actions**: `approved`, `rejected`, `send_back`, `hold`. (Comments mandatory for `rejected` and `send_back`).

---

## 4. Logistics, Lorry Receipt (LR) & Dock Receiving APIs

### 4.1 Ingest LR Document via Multipart Upload
- **Endpoint**: `POST /api/lr/upload`
- **Auth**: Bearer Token (`lr.upload`)
- **Form Data**:
  - `file`: PDF or Image (JPEG/PNG) $\le 10\text{ MB}$
  - `po_id`: Associated PO ID (optional)
  - `location_code`: Receiving store (`BEL`, `DVG`, `SHI`)
- **Response `201 Created`**:
  ```json
  {
    "ok": true,
    "data": {
      "lr_id": 88,
      "lr_number": "1098234712",
      "transporter": "VRL Logistics",
      "status": "IN_TRANSIT"
    }
  }
  ```

### 4.2 Submit Goods Receipt Note (GRN)
- **Endpoint**: `POST /api/lr/receiving`
- **Auth**: Bearer Token (`receipt.create`)
- **Request Body**:
  ```json
  {
    "po_id": 101,
    "lr_number": "1098234712",
    "items": [
      { "product_id": 45, "accepted_qty": 98, "damaged_qty": 2, "remarks": "2 boxes torn" }
    ]
  }
  ```
- **Response `201 Created`**:
  ```json
  { "ok": true, "data": { "grn_number": "GRN-2611-0001", "po_status": "partially_received" } }
  ```

---

## 5. Document Management System (DMS) APIs

### 5.1 Upload Document with Metadata
- **Endpoint**: `POST /api/documents`
- **Auth**: Bearer Token (`documents.create`)
- **Form Data**: `file`, `document_name`, `document_category`, `po_id`, `expiry_date`
- **Response `201 Created`**:
  ```json
  { "ok": true, "data": { "document_uuid": "f81d4fae-7dec-11d0-a765-00a0c91e6bf6", "version": 1, "approval_status": "submitted" } }
  ```

### 5.2 Review / Approve Document
- **Endpoint**: `PATCH /api/documents/:uuid/status`
- **Auth**: Bearer Token (`documents.approve`)
- **Request Body**:
  ```json
  { "status": "approved", "rejection_reason": null }
  ```

---

## 6. QR Code Resolution & Mobile Check-In APIs

### 6.1 Resolve Scanned QR Code
- **Endpoint**: `POST /api/qr/resolve`
- **Auth**: Bearer Token
- **Request Body**:
  ```json
  { "qr_data": "{\"type\":\"PO\",\"po\":\"PO-2611-0001\"}" }
  ```
- **Response `200 OK`**:
  ```json
  {
    "ok": true,
    "data": {
      "entity_type": "purchase_order",
      "entity_id": 101,
      "po_number": "PO-2611-0001",
      "redirect_url": "/purchase-orders/101",
      "actions": ["VIEW", "RECEIVE_GOODS"]
    }
  }
  ```

---

## 7. Reports & Analytics Export APIs

### 7.1 Export Dashboard / PO Data
- **Endpoint**: `GET /api/reports/export`
- **Auth**: Bearer Token (`reports.export`)
- **Query Params**:
  - `format`: `xlsx` (Excel), `pdf` (Vector PDF), `csv`
  - `type`: `po_summary`, `brand_wise`, `lr_shipments`
  - `location`: Store branch filter
- **Response `200 OK`**: Binary document stream with `Content-Disposition: attachment; filename="PO_Summary_20261129.xlsx"`.
