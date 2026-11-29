# 13. Live Updates and Automation Specification

> **Document ID**: DOC-SAAS-13  
> **Protocols**: WebSocket (`ws://` / `wss://`), Server-Sent Events (SSE) Fallback, Database Change Invalidation  
> **Backend Service**: `backend/src/server.js`, `backend/src/services/wsHub.js`  
> **Audience**: Real-Time Systems Engineers, Frontend Engineers, SRE

---

## 1. Real-Time Architecture & Integrity Principle

The real-time subsystem operates under a strict **Database-First Confirmation Rule**:
> **Invariant**: No event, metric change, or status update is ever pushed over WebSockets or displayed to client interfaces until the originating database transaction has committed (`COMMIT`). Synthetic or speculative client-side state mutation without server confirmation is strictly disallowed.

```mermaid
sequenceDiagram
    autonumber
    actor Approver as Purchasing Authority
    participant API as Express API
    participant DB as MariaDB 11.8 (ACID Transaction)
    participant WSHub as WebSocket Event Hub
    actor User as Store Manager / Creator

    Approver->>API: POST /api/purchase-orders/:id/approval-action
    API->>DB: START TRANSACTION; UPDATE purchase_orders SET status='approved' ...
    DB-->>API: COMMIT Successful
    API->>WSHub: Publish Event ('PO_STATUS_CHANGED', payload)
    WSHub->>User: WSS Broadcast ('PO_STATUS_CHANGED', { po_id: 101, status: 'approved' })
    User->>User: UI Updates Status Pill & Plays Audio Alert
    API-->>Approver: 200 OK { ok: true }
```

---

## 2. Live Update Modules Breakdown

### 2.1 Live Dashboard Statistics & KPI Invalidation
- **Problem**: Polling dashboard KPIs every 5 seconds saturates database connection pools.
- **Solution**: Centralized event-driven invalidation. When any PO, receipt, or shipment mutates state, the backend broadcasts:
  ```json
  {
    "type": "METRICS_INVALIDATE",
    "scope": "location:BEL",
    "timestamp": 1795712800000
  }
  ```
- **Client Behavior**: Connected dashboards in Belagavi immediately trigger an efficient background query (`GET /api/reports/dashboard`) without tearing down existing page state.

### 2.2 Live Purchase Order Status & Approvals Queue
- **Triggers**:
  - `PO_SUBMITTED`: Instantly adds the PO to the relevant Approver's queue without manual page refresh.
  - `PO_APPROVED` / `PO_REJECTED`: Updates status chips on all open `POList.jsx` and `PODetails.jsx` views.
  - `PO_REVISION_REQUESTED`: Notifies creator with approval comment.

### 2.3 Live Document Management (DMS) Lifecycle
- **Triggers**:
  - `DOCUMENT_VERIFIED`: Auto-clears pending document flags.
  - `DOCUMENT_EXPIRED`: Triggers warning banner across active sessions.

### 2.4 Live Multi-Carrier Delivery Tracking
- **Automated Sync Worker**: `backend/src/services/lrSyncWorker.js` runs every 20 minutes:
  1. Queries active consignments (`WHERE current_status IN ('IN_TRANSIT', 'DISPATCHED')`).
  2. Queries carrier gateways (VRL, TCI).
  3. Updates `lr_tracking` and writes `shipment_sync_logs`.
  4. If status changes to `DELIVERED`, pushes an instant alert to the store receiving dock.

---

## 3. WebSocket Channel & Room Segmentation

Clients authenticate their WebSocket connections by transmitting their JWT token upon connection. The server assigns sockets to secure rooms:

| Channel / Room | Target Audience | Events Broadcast |
| :--- | :--- | :--- |
| `global:admin` | Super Admins & General Managers | System health alerts, global PO totals. |
| `location:BEL` | Users scoped to Belagavi store | Shipments arriving at Belagavi, store POs. |
| `location:DVG` | Users scoped to Davanagere store | Shipments arriving at Davanagere, store POs. |
| `location:SHI` | Users scoped to Shivamogga store | Shipments arriving at Shivamogga, store POs. |
| `user:<user_id>` | Specific individual user | Personal approval actions, direct chat messages. |

---

## 4. Reconnection & Fallback Strategy

1. **Exponential Backoff**: If a WebSocket connection drops (e.g., mobile network transition), the client retries at 1s, 2s, 4s, 8s, up to 30s max jittered interval.
2. **Heartbeat / Keep-Alive**: The client sends a `ping` frame every 30 seconds; the server responds with `pong`. Connections without ping for 70 seconds are pruned.
3. **HTTP Polling Fallback**: If WebSocket ports are blocked by strict corporate firewalls, the client automatically degrades to a 60-second HTTP polling loop.
