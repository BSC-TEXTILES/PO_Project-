# 09. Central QR Code Management Specification

> **Document ID**: DOC-SAAS-09  
> **Target Subsystem**: Barcode & 2D QR Code Generation, Scanning, and Authentication Engine  
> **Engine Stack**: Node.js `qrcode` library, HTML5 Canvas, SVG vector rendering, mobile camera scanner  
> **Audience**: Backend Engineers, Mobile Web Developers, Warehouse Automation Teams

---

## 1. System Vision & Architecture

The Central QR Code Engine provides physical-to-digital continuity across the textile retail ecosystem, converting physical carton boxes, paper documents, and fabric rolls into instantaneously scannable digital assets.

```mermaid
graph TD
    QRServer["Central QR Engine (backend/src/utils/qrCode.js)"] --> POQR["1. Purchase Order QR (PO-YYMM-XXXX)"]
    QRServer --> SupQR["2. Supplier Master QR (SUP-XXXX)"]
    QRServer --> DocQR["3. Document & LR QR (DOC-UUID)"]
    QRServer --> InvQR["4. Inventory Bin & Carton QR (BIN-XXX)"]
    QRServer --> ProdQR["5. Product & SKU QR (SKU-XXXX)"]
    QRServer --> GRNQR["6. Goods Receipt QR (GRN-YYMM-XXXX)"]

    POQR & SupQR & DocQR & InvQR & ProdQR & GRNQR --> MobileScanner["Authorized Mobile Scanner (Camera / Handheld 2D Gun)"]
    MobileScanner --> Gatekeeper["QR Gateway & Permission Resolver (/api/qr/resolve)"]
    Gatekeeper --> Action["Instant Contextual Workflow (Inspect, Receive, Audit)"]
```

---

## 2. Standard QR Entity Specifications

| QR Entity Type | Business Purpose | Embedded Data Structure | Physical Placement | Scan Destination URL |
| :--- | :--- | :--- | :--- | :--- |
| **Purchase Order QR** | Quick PO status check & receiving intake. | JSON: `type: "PO"`, `po_number: "PO-..."` | Top-right of printed PDF order & carton manifest. | `https://po.bsctextiles.in/purchase-orders/:po_number` |
| **Supplier Master QR** | Vendor identification & historical compliance check. | JSON: `type: "SUP"`, `supplier_code: "SUP-..."` | Vendor pass & permanent contracts. | `https://po.bsctextiles.in/dealers/:id` |
| **Document / LR QR** | Verifying paper Lorry Receipts at security gates. | JSON: `type: "DOC"`, `uuid: "..."`, `checksum: "..."` | Corner of uploaded and verified transit papers. | `https://po.bsctextiles.in/lr-tracking/:id` |
| **Inventory Carton QR** | Multi-piece carton roll intake & warehouse binning. | JSON: `type: "CARTON"`, `bin: "A2-R4"`, `lot: "..."` | Outer surface of master textile cartons. | `https://po.bsctextiles.in/products/:id` |
| **Product / SKU QR** | In-store price check & color/size lookup. | JSON: `type: "PROD"`, `sku: "SKU-..."` | Garment swing tags & fabric bolts. | `https://po.bsctextiles.in/products/:id` |
| **Goods Receipt QR (GRN)**| Dock sign-off & invoice matching. | JSON: `type: "GRN"`, `grn_number: "GRN-..."` | Physical Goods Received Note slip. | `https://po.bsctextiles.in/receipts/:id` |

---

## 3. QR Generation, Rendering & Regeneration Engine

### 3.1 Dual-Format Rendering Engine
1. **Vector SVG (`generatePOQR`)**: Lightweight, lossless vector XML string embedded directly into HTML documents and dashboard interfaces. Zero disk storage required.
2. **High-Resolution PNG (`generatePOQRPNG`)**: 300 DPI binary buffer formatted specifically for 4-inch thermal label printers (Zebra, TSC) and vector PDF inclusion.

### 3.2 Error Correction Level & Sizing
- **Error Correction**: `Level M` (15% redundancy) or `Level Q` (25% redundancy) ensuring scannability even if physical textile slips suffer creasing, dust, or partial oil stains at warehouse docks.
- **Quiet Zone (Margin)**: Strict minimum 4-module quiet zone padding.

### 3.3 Regeneration Safeguards
- All QR codes are deterministically derived from immutable business entity keys (`po_number`, `sku`, `document_uuid`).
- Modifying non-key attributes (e.g., updating delivery notes or line-item quantities) **never changes the QR visual structure**, guaranteeing that printed tags remain valid across revisions.

---

## 4. Mobile Camera Scanner & Permission Guard

```mermaid
sequenceDiagram
    autonumber
    actor Clerk as Warehouse Clerk
    participant App as Mobile Web App (PWA)
    participant API as QR Resolver (/api/qr/resolve)
    participant Auth as Auth & RBAC Guard
    participant DB as MariaDB

    Clerk->>App: Open Camera Scanner
    App->>App: Scan 2D QR Code Matrix
    App->>API: POST /api/qr/resolve { payload, token }
    API->>Auth: Validate Clerk Token & Location Scope
    alt Invalid Signature / Malicious URL
        API-->>App: 400 Bad Request (Invalid QR Code)
    else Clerk Unauthorized for Entity Branch
        API-->>App: 403 Forbidden (Entity belongs to another store)
    else Authorized
        API->>DB: Fetch Entity Summary & Permitted Actions
        API-->>App: 200 OK { entity_type: "PO", redirect_url: "...", actions: ["RECEIVE_GOODS"] }
        App->>App: Automatically open contextual Action Sheet
    end
```

---

## 5. Security & Expiry Rules

1. **Anti-Tampering Signature**: Sensitive QR codes (such as payment receipts or security-gate exit passes) append an HMAC-SHA256 signature token:
   `https://po.bsctextiles.in/gate-pass/:id?sig=e3b0c44298fc1c14...`
2. **Temporary Dock Intake Tokens**: For third-party truck drivers, dynamic gate passes expire 24 hours after truck arrival, blocking unauthorized re-use.
3. **Audit Tracking**: Every QR scan resolution is recorded in `audit_logs` with the scanning user ID, GPS location coordinates (if allowed by mobile device), and timestamp.
