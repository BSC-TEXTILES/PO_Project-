// Single source of truth for demo mode: the login page shows seeded demo
// accounts ONLY when this is true. Non-production defaults to true; set
// DEMO_MODE=false (or NODE_ENV=production without DEMO_MODE=true) on real systems.
export function isDemoMode() {
  if (process.env.DEMO_MODE) return process.env.DEMO_MODE.toLowerCase() !== 'false';
  return process.env.NODE_ENV !== 'production';
}

// One demo login per role, matching backend/scripts/seed.js. Every account is
// an ordinary user: the server enforces its role's permissions (RBAC) exactly
// as for real users. Never add a production account here.
export const DEMO_ACCOUNTS = [
  { role: 'super_admin', label: 'Super Admin', email: 'admin@bsc.local', password: 'Admin@123', fullName: 'Rajeshwar V. Rao', divisions: ['DVG', 'SMG', 'BLG'] },
  { role: 'domain_admin', label: 'Domain Admin', email: 'dvg.admin@bsc.local', password: 'Admin@123', fullName: 'Davanagere Domain Admin', divisions: ['DVG'] },
  { role: 'purchase_manager', label: 'Purchase Manager', email: 'pm.dvg@bsc.local', password: 'PM@12345', fullName: 'Davanagere Purchase Manager', divisions: ['DVG'] },
  { role: 'purchase_executive', label: 'Purchase Executive', email: 'buyer.dvg@bsc.local', password: 'PE@12345', fullName: 'Davanagere Purchase Executive', divisions: ['DVG'] },
  { role: 'approver', label: 'Approver', email: 'approver.dvg@bsc.local', password: 'AP@12345', fullName: 'Davanagere Approver', divisions: ['DVG'] },
  { role: 'receiving_user', label: 'Receiving User', email: 'receiver.dvg@bsc.local', password: 'RC@12345', fullName: 'Davanagere Receiving User', divisions: ['DVG'] },
  { role: 'division_supervisor', label: 'Division Supervisor', email: 'men.supervisor@bsc.local', password: 'DS@12345', fullName: "Men's Section Division Supervisor", divisions: ['DVG'],
    sections: ['MEN-SHIRTS', 'MEN-TROUSERS', 'MEN-TSHIRTS', 'MEN-ETHNIC', 'MEN-INNERWEAR', 'FOOTWEAR-M'] },
  { role: 'product_team', label: 'Product Team', email: 'product.team@bsc.local', password: 'PT@12345', fullName: 'Catalogue Product Team', divisions: ['DVG', 'SMG', 'BLG'] },
  { role: 'operations_team', label: 'Operations Team', email: 'ops.dvg@bsc.local', password: 'OP@12345', fullName: 'Davanagere Operations Team', divisions: ['DVG'] },
  { role: 'finance', label: 'Finance / Accounts', email: 'finance@bsc.local', password: 'FN@12345', fullName: 'Finance and Accounts', divisions: ['DVG', 'SMG', 'BLG'] },
  { role: 'store_manager', label: 'Store Manager', email: 'store.dvg@bsc.local', password: 'SM@12345', fullName: 'Davanagere Store Manager', divisions: ['DVG'] },
  { role: 'auditor', label: 'Auditor', email: 'auditor@bsc.local', password: 'AU@12345', fullName: 'Enterprise Auditor', divisions: ['DVG', 'SMG', 'BLG'] },
  { role: 'viewer', label: 'Viewer', email: 'viewer@bsc.local', password: 'VW@12345', fullName: 'Enterprise Viewer', divisions: ['DVG', 'SMG', 'BLG'] },
];

// Demo vendor portal logins (one per seeded supplier). Vendors are not internal
// users: they sign in at /vendor and only see their own enquiries and orders.
export const DEMO_VENDOR_ACCOUNTS = [
  { supplierCode: 'SUP-001', email: 'vendor1@demo.local', password: 'Vendor@123', fullName: 'R. Meenakshi Sundaram' },
  { supplierCode: 'SUP-002', email: 'vendor2@demo.local', password: 'Vendor@123', fullName: 'A. Kuruvilla' },
  { supplierCode: 'SUP-003', email: 'vendor3@demo.local', password: 'Vendor@123', fullName: 'F. Rahman' },
];

export function publicDemoVendorAccounts() {
  if (!isDemoMode()) return [];
  return DEMO_VENDOR_ACCOUNTS.map(({ email, password, supplierCode }) => ({ email, password, supplierCode }));
}

// What the public login page receives: role, label and credentials only.
export function publicDemoAccounts() {
  if (!isDemoMode()) return [];
  return DEMO_ACCOUNTS.map(({ role, label, email, password }) => ({ role, label, email, password }));
}
