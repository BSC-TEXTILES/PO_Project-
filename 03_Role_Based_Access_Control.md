# 03. Complete Role-Based Access Control (RBAC) Specification

> **Document ID**: DOC-SAAS-03  
> **Security Model**: Multi-Tenant, Least-Privilege Role & Permission Governance  
> **Database Mapping**: `roles`, `permissions`, `role_permissions`, `user_roles`, `user_permissions`, `user_divisions`, `user_sections`  
> **Audience**: Security Architects, Backend Engineers, Compliance Officers

---

## 1. Governance Principles & Role Hierarchy

The application strictly implements **Least-Privilege Role-Based Access Control (RBAC)** combined with **Multi-Location / Multi-Division Scoping**. Users are restricted to the exact modules, store branches, and administrative workflows required for their business function.

```mermaid
graph TD
    SuperAdmin["Super Admin (Unrestricted System-Wide)"] --> Admin["Administrator (Organization & Master Config)"]
    Admin --> Mgr["General Manager"]
    Mgr --> DeptMgr["Department Manager"]
    Mgr --> PurchMgr["Purchase Manager"]
    Mgr --> InvMgr["Inventory Manager"]
    Mgr --> AcctMgr["Accounts Manager"]
    Mgr --> HRM["HR Manager"]
    PurchMgr --> PurchExec["Purchase Executive"]
    DeptMgr --> DivSuper["Division Supervisor"]
    InvMgr --> StoreMgr["Store Manager"]
    StoreMgr --> ReceivingUser["Receiving Dock Staff"]
    StoreMgr --> StaffEmp["General Staff / Employee"]
```

---

## 2. Standard System Roles Definition

| Role Identifier | Role Title | Primary Functional Mandate |
| :--- | :--- | :--- |
| `super_admin` | **Super Admin** | Unrestricted global access, database maintenance, user provisioning, role permission grants. |
| `admin` | **Administrator** | Master data management, store branch setup, global business configuration, division setup. |
| `manager` | **General Manager** | Cross-department operations monitoring, L3 high-value PO approval authorization ($>$ ₹2,00,000). |
| `department_manager` | **Department Manager** | Manages specific product departments (Men's, Women's, Kids, Home), reviews departmental requisitions. |
| `purchase_manager` | **Purchase Manager** | Supplier contracts, vendor negotiations, pricing catalog sign-off, L2 approval threshold ($\le$ ₹2,00,000). |
| `inventory_manager`| **Inventory Manager** | Multi-warehouse stock oversight, shortage/damage write-off reviews, inter-store transfer authorization. |
| `accounts_manager` | **Accounts Manager** | Invoice matching, 3-way reconciliation (PO vs GRN vs Vendor Invoice), payment status recording. |
| `hr_manager` | **HR Manager** | Employee profile verification, store staffing allocation, department user assignments. |
| `purchase_executive`| **Purchase Executive** | Day-to-day draft PO creation, product catalog browsing, supplier coordination. |
| `division_supervisor`| **Division Supervisor**| Scoped supervisor restricted to specific division operations (e.g. Men's Collection in Davanagere). |
| `store_manager` | **Store Manager** | Store retail outlet leadership (Belagavi, Davanagere, Shivamogga), L1 PO approvals ($\le$ ₹50,000). |
| `receiving_user` | **Receiving Dock Staff**| Physical Lorry Receipt (LR) document intake, carton counting, barcode scanning, GRN submission. |
| `employee` | **Staff / Employee** | Read-only inventory and catalog lookup; basic requisition drafting. |
| `auditor` | **Auditor** | Read-only immutable access to PO records, revision histories, and the cryptographic audit trail. |

---

## 3. Comprehensive Role vs Module Permission Matrix

Legend:  
- **C** = Create  
- **V** = View / Read  
- **E** = Edit / Update  
- **D** = Delete  
- **A** = Approve / Reject  
- **X** = Export (Excel, PDF, CSV)  
- **L** = Location Scoped (Restricted to assigned branch: BEL, DVG, SHI)

| Module / Area | Super Admin | Administrator | Purchase Manager | Purchase Executive | Approver (L1-L3) | Store Manager | Receiving Staff | Inventory Manager | Accounts Manager | Auditor |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Authentication & Profile** | C, V, E, D | C, V, E | V, E | V, E | V, E | V, E | V, E | V, E | V, E | V |
| **User & Role Management** | C, V, E, D | C, V, E | — | — | — | — | — | — | — | V |
| **Purchase Orders (Draft/Create)**| C, V, E, D | C, V, E, D | C, V, E | C, V, E (L) | V (L) | C, V, E (L) | V (L) | V (L) | V | V, X |
| **PO Approvals (AP-01)** | A, V | A, V | A (L2) | — | A (L1-L3) | A (L1) | — | — | — | V |
| **Document Management (DMS)** | C, V, E, D, A | C, V, E, A | C, V, E, A | C, V | V, A | C, V, A (L) | C, V (L) | C, V, A | V, A | V, X |
| **LR Logistics & Tracking** | C, V, E, D | C, V, E | V, E | V | V | V, E (L) | C, V, E (L) | V, E | V | V, X |
| **Goods Receiving & GRN** | C, V, E, D | C, V, E | V, A | — | V | C, V, A (L) | C, V, E (L) | C, V, E, A | V, A | V, X |
| **Inventory & Transactions** | C, V, E, D | C, V, E | V | — | — | V (L) | V (L) | C, V, E, A | V | V, X |
| **Master Data (Catalog)** | C, V, E, D | C, V, E, D | C, V, E | V | V | V | V | V | V | V |
| **Pricing & Cost Margins** | C, V, E, D | C, V, E | C, V, E | — | V | — | — | — | V | V |
| **QR Code Management** | C, V, E, D | C, V, E | C, V | V | V | V, E (L) | V, E (L) | V, E | V | V |
| **Reports & Brand Analytics** | V, X | V, X | V, X | — | V, X | V, X (L) | — | V, X | V, X | V, X |
| **Audit Trail Logs** | V, X | V, X | — | — | — | — | — | — | — | V, X |
| **System Settings** | C, V, E, D | C, V, E | — | — | — | — | — | — | — | — |

---

## 4. Multi-Dimension Scoping Controls

Beyond flat permissions, every access evaluation checks three environmental dimensions:
1. **Location Scoping (`location_code`)**: Users assigned to Belagavi (`BEL`) can only view and process orders and shipments destined for `BEL`. Users with `is_super_admin = TRUE` or corporate managers can toggle `All Locations`.
2. **Division / Department Scoping (`department_id`)**: Division Supervisors (e.g. Men's Collection) are automatically restricted from viewing women's or kids' purchase requisitions and supplier contracts.
3. **Monetary Approval Limits (`approval_rules`)**:
   - Level 1 (`L1`): Up to ₹50,000 (Store Manager).
   - Level 2 (`L2`): ₹50,001 to ₹2,00,000 (Purchase Manager).
   - Level 3 (`L3`): Greater than ₹2,00,000 (General Manager / Director).

---

## 5. Technical Implementation in Backend & Frontend

### 5.1 Backend RBAC Middleware (`backend/src/middleware/auth.js`)
```javascript
export function requirePermission(permissionCode) {
  return (req, res, next) => {
    if (req.user.isSuperAdmin) return next();
    if (!req.user.permissions || !req.user.permissions.includes(permissionCode)) {
      return res.status(403).json({
        ok: false,
        error: `Forbidden: Missing required permission [${permissionCode}]`
      });
    }
    next();
  };
}
```

### 5.2 Frontend Dynamic Navigation Pruning (`frontend/src/components/Sidebar.jsx`)
```javascript
function canSee(item, user) {
  if (item.alwaysVisible) return true;
  if (item.permission && !user.isSuperAdmin && !user.permissions?.includes(item.permission)) return false;
  if (item.superAdminOnly && !user.isSuperAdmin) return false;
  if (item.hiddenRoles && !user.isSuperAdmin && user.roles?.some((r) => item.hiddenRoles.includes(r))) return false;
  return true;
}
```
