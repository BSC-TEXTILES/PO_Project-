# 06. Complete Purchase Order (PO) Management Specification

> **Document ID**: DOC-SAAS-06  
> **Module Target**: `frontend/src/pages/POCreate.jsx`, `PODetails.jsx`, `POList.jsx`  
> **Backend Routes**: `backend/src/routes/purchaseOrders.js`, `backend/src/utils/qrCode.js`, `backend/src/utils/poExport.js`  
> **Target Schema**: `purchase_orders`, `purchase_order_items`, `approval_instances`, `approval_actions`, `po_status_history`

---

## 1. Purchase Order Lifecycle & State Machine

```mermaid
stateDiagram-v2
    [*] --> Draft: User creates new draft order
    Draft --> Submitted: User submits for approval (AP-01)
    Draft --> Cancelled: Creator discards draft
    Submitted --> Approved: Approval chain satisfied (L1/L2/L3)
    Submitted --> Rejected: Approver rejects with mandatory reason
    Submitted --> SendBack: Approver requests price/spec revision
    SendBack --> Draft: Revised by creator
    Approved --> Issued: Transmitted to Supplier with QR PDF
    Issued --> InTransit: Carrier LR Document uploaded / goods dispatched
    InTransit --> PartiallyReceived: Partial carton intake at store dock
    PartiallyReceived --> Closed: All remaining line items received & signed off
    InTransit --> Closed: Complete delivery verified & GRN generated
    Rejected --> [*]
    Cancelled --> [*]
    Closed --> [*]
```

---

## 2. Core Functional Specifications

### 2.1 PO Creation & Automatic Numbering
- **Numbering Sequence Engine**: Sequential business numbers formatted as `PO-YYMM-XXXX` (e.g. `PO-2611-0001`). Generated via atomic row increments on `number_sequences` table within an active transaction to guarantee zero gaps.
- **Header Attributes**:
  - `supplier_id`: Supplier selected from approved vendor master.
  - `location_id`: Delivery store branch (`BEL` - Belagavi, `DVG` - Davanagere, `SHI` - Shivamogga).
  - `delivery_date`: Expected dock arrival date.
  - `payment_terms`: Credit terms (e.g., `Net 30`, `Advance 20% + Net 45`, `Immediate COD`).
  - `notes`: Instructions for transport, packing, and billing.

### 2.2 Line-Item Pricing & GST Slab Calculation Engine
Every PO item row is computed on the backend server to prevent client-side price tampering:
- $\text{Taxable Value} = \text{Quantity} \times \text{Unit Price} \times (1 - \frac{\text{Discount \%}}{100})$
- $\text{GST Amount} = \text{Taxable Value} \times \frac{\text{GST \%}}{100}$ (Allowed slabs: 0%, 5%, 12%, 18%, 28%)
- $\text{Line Total} = \text{Taxable Value} + \text{GST Amount}$
- $\text{Grand Total} = \sum(\text{Line Totals}) + \text{Round Off Adjustment}$

### 2.3 Tiered Approval Workflow (AP-01 & AP-012)
1. **L1 Threshold ($\le$ ₹50,000)**: Routed to Store Manager / Department Manager.
2. **L2 Threshold (₹50,001 to ₹2,00,000)**: Requires L1 approval followed by Purchase Manager sign-off.
3. **L3 Threshold ($>$ ₹2,00,000)**: Requires L1 + L2 followed by General Manager / Director sign-off.
4. **Mandatory Comment Rule (`AP-012`)**: Rejection (`rejected`) or revision request (`send_back`) strictly requires a minimum 10-character explanatory comment logged in `approval_actions`.

---

## 3. Automatic Purchase Order QR Code System

Every purchase order generated automatically receives a cryptographically compact, high-density 2D QR Code.

```mermaid
flowchart TD
    CreatePO[PO Created & Saved in DB] --> GenQR[backend/src/utils/qrCode.js executes generatePOQR]
    GenQR --> Payload[Construct Compact URL: https://po.bsctextiles.in/purchase-orders/PO-2611-0001]
    Payload --> SVGRender[Render QR Code SVG Data URL]
    SVGRender --> SaveDB[UPDATE purchase_orders SET qr_code = svg]
    SaveDB --> PDFEmbed[Embed Vector QR in Generated PDF & Printable Tags]
    
    ScanAction[Dock Clerk Scans Physical QR with Phone/Scanner] --> AuthScan[Verify Clerk Bearer Token]
    AuthScan --> LoadView[Render Instant PO Scan View]
```

### 3.1 QR Code Payload Structure
To maintain maximum optical scan reliability even on low-cost thermal barcode scanners:
```json
{
  "type": "PO",
  "po": "PO-2611-0001",
  "url": "https://po.bsctextiles.in/purchase-orders/PO-2611-0001",
  "v": 1
}
```

### 3.2 Secure QR-Based Scan View Specification
When an authorized user scans the QR code, the mobile-optimized interface displays:
1. **Header Details**: PO Number, Vendor Company Name, Issue Date, Delivery Store Branch.
2. **Quantity Progress Bar**: Ordered Quantity vs Received Quantity vs Shortage Quantity.
3. **Status Pill**: Current PO status (`ISSUED`, `IN_TRANSIT`, `PARTIALLY_RECEIVED`, `CLOSED`).
4. **Payment & Approval Status**: L1/L2/L3 approval history and payment clearance state.
5. **Direct Quick Actions**: Single-tap "Receive Goods" button navigating straight to dock intake.

### 3.3 Security & Persistence Across Edits
- Editing line items or notes **never invalidates or alters the QR code identifier**, because the QR payload binds to the immutable `po_number`.
- Unauthenticated public scans redirect to the login gateway. Upon login, the user is forwarded directly to the requested PO summary, preventing unauthorized price leakage.
