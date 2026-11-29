# 07. Inventory and Delivery Management Specification

> **Document ID**: DOC-SAAS-07  
> **Module Target**: Logistics Tracking, Warehouse Dock Intake, Stock Ledger Reconciliation  
> **Target Schema**: `lr_tracking`, `lr_extracted_details`, `goods_receipt_notes`, `receipts`, `receipt_items`, `inventory_transactions`  
> **Audience**: Supply Chain Managers, Warehouse Supervisors, Logistics Leads

---

## 1. End-to-End Procurement-to-Inventory Lifecycle

```mermaid
flowchart TD
    PR[1. Purchase Requisition] --> PA[2. Department Approval]
    PA --> PO[3. Purchase Order Issued]
    PO --> SC[4. Supplier Order Confirmation]
    SC --> DP[5. Supplier Dispatch & LR Generation]
    DP --> IT[6. In Transit via Carrier e.g. VRL Logistics]
    IT --> AR[7. Truck Arrival at Store Receiving Dock]
    AR --> GR[8. Goods Receiving & Carton Count]
    GR --> QI[9. Quality Inspection & Shortage Tally]
    QI --> IU[10. Inventory Ledger Update Stock Increment]
    IU --> IV[11. 3-Way Invoice Matching PO vs GRN vs Bill]
    IV --> PY[12. Accounts Payment Clearance]
    PY --> CL[13. Final Purchase Order Closure]
```

---

## 2. Automatic Delivery Status State Machine

The system guarantees real-world integrity by deriving delivery statuses **only from verifiable events** (carrier API webhooks, document OCR timestamps, or warehouse dock scans). It never synthesizes simulated delivery checkpoints.

```mermaid
stateDiagram-v2
    [*] --> OrderCreated: User saves PO
    OrderCreated --> OrderConfirmed: Supplier acknowledges PO
    OrderConfirmed --> Processing: Factory production / packing initiated
    Processing --> Dispatched: Carrier picks up consignment & issues LR
    Dispatched --> InTransit: Carrier scans package into transit hub
    InTransit --> DeliveryDelayed: Carrier reports exception or ETA exceeds SLA
    DeliveryDelayed --> InTransit: Carrier resumes transit
    InTransit --> Delivered: Truck arrives at dock and clerk confirms intake
    Delivered --> PartiallyDelivered: Quantity delivered < Quantity ordered
    PartiallyDelivered --> Delivered: Remaining balance delivered
    InTransit --> DeliveryFailed: Consignment lost, seized, or vehicle broken down
    DeliveryFailed --> Returned: Consignment returned to vendor origin
    OrderCreated --> Cancelled: Cancelled before dispatch
    OrderConfirmed --> Cancelled: Cancelled before dispatch
```

### Deterministic Event Determination Matrix

| Delivery Status | Determining Trigger / Verification Source | Can Be Automated? | Requires Manual Confirmation? |
| :--- | :--- | :---: | :---: |
| **Order Created** | Database `purchase_orders` insert. | **Yes (100% Automated)** | No |
| **Order Confirmed** | Supplier clicks secure link or manager logs confirmation. | Semi-Automated | Yes (Supplier / Manager) |
| **Processing** | Supplier submits dispatch readiness notification. | No | Yes (Supplier) |
| **Dispatched** | LR Document uploaded and verified via OCR. | **Yes (Automated via OCR)**| Yes (Upload proof) |
| **In Transit** | Carrier gateway API/scraper returns transit checkpoints. | **Yes (100% Automated)** | No |
| **Delivery Delayed** | Carrier sync returns `Exception` or `ETA > Promised Date`. | **Yes (100% Automated)** | No |
| **Delivered** | Dock user submits LR Goods Intake scan. | Semi-Automated | Yes (Physical dock check) |
| **Partially Delivered** | GRN received quantity is less than PO ordered quantity. | **Yes (Calculated)** | Yes (Line counts) |
| **Delivery Failed** | Carrier API flags damage in transit or non-delivery. | **Yes (Carrier API)** | No |
| **Returned** | RTO (Return to Origin) tracking event logged. | **Yes (Carrier API)** | No |

---

## 3. Multi-Dimension Quantity Reconciliation

To prevent inventory shrinkage and financial discrepancies, the system tracks 7 distinct quantity dimensions for every line item:

```mermaid
flowchart LR
    Ordered[Ordered Quantity] --> Dispatched[Dispatched Quantity]
    Dispatched --> Received[Physical Received Quantity]
    Received --> Inspection{Dock Inspection}
    Inspection --> Accepted[Accepted Stock]
    Inspection --> Rejected[Rejected Stock]
    Inspection --> Damaged[Damaged Stock]
    
    Accepted --> Available[Available Inventory Ledger]
    Damaged --> DebitNote[Vendor Debit Note]
    Rejected --> ReturnToVendor[RTV Process]
    
    Ordered -.->|Minus Received| Pending[Pending Balance Quantity]
```

### Quantity Invariant Formula:
$$\text{Ordered Qty} = \text{Received Qty} + \text{Pending Qty}$$
$$\text{Received Qty} = \text{Accepted Qty} + \text{Damaged Qty} + \text{Rejected Qty}$$

---

## 4. Dock Receiving & Goods Receipt Note (GRN) Generation

1. **Dock Intake Screen (`LRGoodsReceiving.jsx`)**: The dock worker scans or inputs the LR Number. The application pulls all associated purchase order lines.
2. **Barcode / Carton Counting**: Items are checked off carton-by-carton.
3. **Discrepancy Logging**:
   - If `Damaged Qty > 0`, the worker must attach photographic proof.
   - If `Received Qty < Ordered Qty`, the PO transitions to `PARTIALLY_RECEIVED`, keeping the remaining balance open for future shipments.
4. **GRN Issuance**: Generates a tamper-proof Goods Receipt Note record (`goods_receipt_notes`) with sequential number `GRN-YYMM-XXXX`.
5. **Inventory Ledger Posting**: Automatically creates positive stock records in `inventory_transactions` linked to the destination store warehouse (`location_id`).
