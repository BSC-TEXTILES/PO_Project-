# 04. SaaS User Dashboard Specification

> **Document ID**: DOC-SAAS-04  
> **Component Target**: `frontend/src/pages/Dashboard.jsx`, `frontend/src/pages/BrandWiseDashboard.jsx`  
> **API Endpoints**: `GET /api/reports/dashboard`, `GET /api/tracking/live`  
> **Audience**: UI/UX Designers, Frontend Developers, Data Engineers

---

## 1. Dashboard Overview & Design Philosophy

The BSC Exclusive POMS dashboard delivers an executive-level, actionable cockpit tailored dynamically to the logged-in user's role and location scope.

### Core Architecture Rules:
1. **Zero Hardcoded Statistics**: Every counter, KPI, and table metric is fetched from actual SQL database aggregations.
2. **Sub-100ms Query Latency**: All dashboard counts run against indexed columns (`purchase_orders.status`, `created_at`, `location_id`).
3. **Responsive Visual Surfaces**: Clean card surfaces without AI-generated visual clutter, heavy gradients, or unnecessary animations.

---

## 2. Layout Wireframe & Component Hierarchy

```mermaid
graph TD
    TopBar["Topbar: Date/Time | Search | Location Selector (All / BEL / DVG / SHI) | Profile"]
    TopBar --> Header["Dashboard Header: Operations Dashboard & Quick Action Bar"]
    Header --> DateFilter["DateRangeBar Preset Filters: All Time | Today | Yesterday | This Week | This Month | Custom"]
    DateFilter --> KPIBar["Primary KPI Counter Cards (4 Metrics)"]
    KPIBar --> StoreCards["Store Branch Performance Cards (Belagavi, Davanagere, Shivamogga)"]
    StoreCards --> SplitSection["Operational Split Grid (2 Columns)"]
    SplitSection --> ApprovalsQueue["Left: Pending Approvals & Action Center"]
    SplitSection --> LRAlerts["Right: LR Tracking & Delivery Shipment Overview"]
    SplitSection --> RecentPOs["Bottom Full-Width: Recent Purchase Orders Register"]
```

---

## 3. Dynamic Widget Specifications

### 3.1 Primary KPI Metric Cards
Each card displays an instantaneous live total scoped by the selected date range and branch:

| Metric Card Label | SQL Query Source | Target User Action |
| :--- | :--- | :--- |
| **Total Purchase Orders** | `SELECT COUNT(*), SUM(grand_total) FROM purchase_orders WHERE ...` | Click navigates to `/purchase-orders`. |
| **Received & Closed** | `SELECT COUNT(*) FROM purchase_orders WHERE status = 'closed' AND ...` | Displays fulfillment completion percentage. |
| **Issued / In Transit** | `SELECT COUNT(*) FROM purchase_orders WHERE status IN ('issued', 'in_transit') AND ...` | Click navigates to `/lr-tracking`. |
| **Pending Approval** | `SELECT COUNT(*) FROM purchase_orders WHERE status = 'submitted' AND ...` | Highlights count in amber; links directly to approval queue. |

### 3.2 Store Branch Performance Breakdown
Three interactive store cards reflecting the tri-city retail hubs of BSC Textiles:
1. **Belagavi (`BEL`)**: Order volume count + Total purchase expenditure value.
2. **Davanagere (`DVG`)**: Order volume count + Total purchase expenditure value.
3. **Shivamogga (`SHI`)**: Order volume count + Total purchase expenditure value.

Clicking any store branch card instantly scopes the global session location to that branch.

### 3.3 Role-Specific Dashboard Modes

```mermaid
flowchart LR
    UserRole{Logged-In Role} -->|super_admin / manager| ExecDash[Executive View: Financial totals, cross-branch margins, full approval queue]
    UserRole -->|purchase_executive| ExecView[Procurement View: Draft orders, pending supplier confirmations, quick catalog search]
    UserRole -->|receiving_user| DockView[Logistics View: Expected trucks today, in-transit LRs, dock receiving queue]
    UserRole -->|approver| ApprovalView[Approver View: Urgent POs awaiting sign-off, SLA countdown]
```

---

## 4. Live Updates & Data Fetching Lifecycle

1. **Mount Handshake**: On component mount, the dashboard fires a batched request:
   - `GET /api/reports/dashboard?range=month&location=All%20Locations`
   - `GET /api/tracking/live`
2. **Date Range Switching**: When a user selects a preset button (e.g. `This Week`), the React state updates `dateRange`, cancels any in-flight Axios requests, and displays a localized shimmer skeleton without tearing down the layout.
3. **WebSocket Invalidation**: When a PO is approved or an LR status changes, the backend emits a WebSocket event `DASHBOARD_STALE`, triggering a background refetch.
