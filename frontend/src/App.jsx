import React, { useEffect, useState, Suspense, lazy } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './auth.jsx';
import Sidebar from './components/Sidebar.jsx';
import Topbar from './components/Topbar.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { PageSkeleton, DashboardSkeleton } from './components/Skeletons.jsx';

// Public direct imports (instant auth & legal landing)
import Landing from './pages/Landing.jsx';
import Login from './pages/Login.jsx';
import SignUpPage from './pages/SignUp.jsx';
import CookieConsent from './components/CookieConsent.jsx';
import { PrivacyPolicy, Terms, Security } from './pages/Legal.jsx';
import NotFound from './pages/NotFound.jsx';
import ProfileModal from './components/ProfileModal.jsx';

// Optimized Lazy-Loaded Application Modules (Code Splitting)
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const POList = lazy(() => import('./pages/POList.jsx'));
const POCreate = lazy(() => import('./pages/POCreate.jsx'));
const PODetails = lazy(() => import('./pages/PODetails.jsx'));
const Approvals = lazy(() => import('./pages/Approvals.jsx'));
const Receipts = lazy(() => import('./pages/Receipts.jsx'));
const Masters = lazy(() => import('./pages/Masters.jsx'));
const Catalogue = lazy(() => import('./pages/Catalogue.jsx'));
const CollectionView = lazy(() => import('./pages/CollectionView.jsx'));
const Calendar = lazy(() => import('./pages/Calendar.jsx'));
const Users = lazy(() => import('./pages/Users.jsx'));
const Reports = lazy(() => import('./pages/Reports.jsx'));
const BrandWiseDashboard = lazy(() => import('./pages/BrandWiseDashboard.jsx'));
const BrandWiseDetail = lazy(() => import('./pages/BrandWiseDetail.jsx'));
const AuditLogs = lazy(() => import('./pages/AuditLogs.jsx'));
const Products = lazy(() => import('./pages/Products.jsx'));
const ProductDetail = lazy(() => import('./pages/ProductDetail.jsx'));
const ProductForm = lazy(() => import('./pages/ProductForm.jsx'));
const ProductTypes = lazy(() => import('./pages/ProductTypes.jsx'));
const Brands = lazy(() => import('./pages/Brands.jsx'));
const Categories = lazy(() => import('./pages/Categories.jsx'));
const Colors = lazy(() => import('./pages/Colors.jsx'));
const Sizes = lazy(() => import('./pages/Sizes.jsx'));
const Attributes = lazy(() => import('./pages/Attributes.jsx'));
const ExportData = lazy(() => import('./pages/ExportData.jsx'));
const Videos = lazy(() => import('./pages/Videos.jsx'));
const VideoDetail = lazy(() => import('./pages/VideoDetail.jsx'));
const Settings = lazy(() => import('./pages/Settings.jsx'));
const Roles = lazy(() => import('./pages/Roles.jsx'));
const UserAccess = lazy(() => import('./pages/UserAccess.jsx'));
const Manufacturers = lazy(() => import('./pages/Manufacturers.jsx'));
const Locations = lazy(() => import('./pages/Locations.jsx'));
const Pricing = lazy(() => import('./pages/Pricing.jsx'));
const Collections = lazy(() => import('./pages/Collections.jsx'));
const Dealers = lazy(() => import('./pages/Dealers.jsx'));
const CompanySettings = lazy(() => import('./pages/CompanySettings.jsx'));
const Attachments = lazy(() => import('./pages/Attachments.jsx'));
const Checkout = lazy(() => import('./pages/Checkout.jsx'));
const ImportData = lazy(() => import('./pages/ImportData.jsx'));
const ProfilePage = lazy(() => import('./pages/ProfilePage.jsx'));

// Sourcing workflow, finance and inventory
const Requisitions = lazy(() => import('./pages/Requisitions.jsx'));
const RequisitionForm = lazy(() => import('./pages/RequisitionForm.jsx'));
const RequisitionDetail = lazy(() => import('./pages/RequisitionDetail.jsx'));
const Invoices = lazy(() => import('./pages/Invoices.jsx'));
const WorkflowStage = lazy(() => import('./pages/WorkflowStage.jsx'));
const Inventory = lazy(() => import('./pages/Inventory.jsx'));
const VendorAccounts = lazy(() => import('./pages/VendorAccounts.jsx'));
// Vendor portal: a separate app with its own sign-in (never the staff session)
const VendorApp = lazy(() => import('./vendor/VendorApp.jsx'));

// LR Tracking & Logistics Management
const LogisticsLayout = lazy(() => import('./pages/Logistics/LogisticsLayout.jsx'));
const LogisticsDashboard = lazy(() => import('./pages/Logistics/LogisticsDashboard.jsx'));
const TrackingList = lazy(() => import('./pages/Logistics/TrackingList.jsx'));
const TrackingForm = lazy(() => import('./pages/Logistics/TrackingForm.jsx'));
const TrackingDetail = lazy(() => import('./pages/Logistics/TrackingDetail.jsx'));
const GoodsReceive = lazy(() => import('./pages/Logistics/GoodsReceive.jsx'));
const LocationWise = lazy(() => import('./pages/Logistics/LocationWise.jsx'));
const Transporters = lazy(() => import('./pages/Logistics/Transporters.jsx'));
const TrackingHistory = lazy(() => import('./pages/Logistics/TrackingHistory.jsx'));
const LogisticsReports = lazy(() => import('./pages/Logistics/LogisticsReports.jsx'));
const LogisticsSettings = lazy(() => import('./pages/Logistics/LogisticsSettings.jsx'));
const LRUpload = lazy(() => import('./pages/LRTracking/LRUpload.jsx'));

// Old LR Tracking URLs (bookmarks, PO page links) keep working.
function LegacyLrRedirect({ to }) {
  const { search } = useLocation();
  return <Navigate to={`${to}${search}`} replace />;
}

function RequireAuth({ children, permission, superAdmin }) {
  const { user, hasPermission, loading, isSignedIn } = useAuth();

  if (loading) {
    return <PageSkeleton title="Authenticating…" />;
  }
  if (!isSignedIn) return <Navigate to="/login" replace />;
  if (superAdmin && !user?.isSuperAdmin) {
    return (
      <div className="page" style={{ padding: '24px' }}>
        <div className="alert error">Only the Administrator can manage roles and permissions.</div>
      </div>
    );
  }
  if (permission && !hasPermission(permission)) {
    return (
      <div className="page" style={{ padding: '24px' }}>
        <div className="alert error">You do not have permission to view this screen ({permission}).</div>
      </div>
    );
  }
  return children;
}

export default function App() {
  const { user, loading, isSignedIn } = useAuth();
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('poms_sidebar') === '1');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // Profile onboarding prompt: shown once per browser session, and the user can
  // close it or say "later" so it never blocks a working page. The dismissal is
  // UI state only (one flag, cleared when the browser session ends).
  const [profilePromptDismissed, setProfilePromptDismissed] = useState(
    () => sessionStorage.getItem('poms_profile_prompt_dismissed') === '1',
  );
  const dismissProfilePrompt = () => {
    try { sessionStorage.setItem('poms_profile_prompt_dismissed', '1'); } catch { /* storage blocked */ }
    setProfilePromptDismissed(true);
  };

  useEffect(() => {
    setMobileMenuOpen(false);
    document.getElementById('main-content')?.scrollTo?.({ top: 0, left: 0 });
  }, [location.pathname]);

  useEffect(() => {
    localStorage.setItem('poms_sidebar', collapsed ? '1' : '0');
  }, [collapsed]);

  // The vendor portal does not depend on staff sign-in at all.
  if (location.pathname === '/vendor' || location.pathname.startsWith('/vendor/')) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<PageSkeleton title="Opening the vendor portal…" />}>
          <VendorApp />
        </Suspense>
      </ErrorBoundary>
    );
  }

  // While auth is initialising, display responsive skeleton
  if (loading) {
    return (
      <div className="shell">
        <div className="main" style={{ padding: '40px' }}>
          <DashboardSkeleton />
        </div>
      </div>
    );
  }

  // Public routes: landing page, login and legal pages
  if (!isSignedIn) {
    return (
      <>
        <Routes>
          <Route path="/landing" element={<Landing />} />
          <Route path="/login" element={<Login />} />
          <Route path="/signup" element={<SignUpPage />} />
          <Route path="/privacy" element={<PrivacyPolicy />} />
          <Route path="/terms" element={<Terms />} />
          <Route path="/security" element={<Security />} />
          <Route path="*" element={<Navigate to="/landing" replace />} />
        </Routes>
        <CookieConsent />
      </>
    );
  }

  if (location.pathname === '/login' || location.pathname === '/landing') {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    <div className={`shell ${collapsed ? 'collapsed' : ''}`}>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <Sidebar
        collapsed={collapsed}
        onToggle={() => setCollapsed((c) => !c)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />
      <div className="main" inert={mobileMenuOpen ? '' : undefined}>
        <Topbar collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} onOpenMobile={() => setMobileMenuOpen(true)} />
        <main className="content" id="main-content" tabIndex={-1}>
          {/* Mandatory profile completion for admin-created accounts */}
          {user && !user.profileUpdatedAt && !profilePromptDismissed && (
            <ProfileModal onComplete={dismissProfilePrompt} />
          )}
          <ErrorBoundary key={location.pathname}>
            <Suspense fallback={<PageSkeleton />}>
              <Routes>
                <Route path="/" element={<Navigate to="/dashboard" replace />} />
                <Route path="/dashboard" element={<RequireAuth permission="dashboard.view"><Dashboard /></RequireAuth>} />
                <Route path="/purchase-orders" element={<RequireAuth permission="po.view"><POList /></RequireAuth>} />
                <Route path="/purchase-orders/new" element={<RequireAuth permission="po.create"><POCreate /></RequireAuth>} />
                <Route path="/purchase-orders/:id" element={<RequireAuth permission="po.view"><PODetails /></RequireAuth>} />
                <Route path="/requisitions" element={<RequireAuth permission="requisitions.view"><Requisitions /></RequireAuth>} />
                <Route path="/requisitions/new" element={<RequireAuth permission="requisitions.create"><RequisitionForm key="new" /></RequireAuth>} />
                <Route path="/requisitions/:id" element={<RequireAuth permission="requisitions.view"><RequisitionDetail /></RequireAuth>} />
                <Route path="/requisitions/:id/edit" element={<RequireAuth permission="requisitions.create"><RequisitionForm key="edit" /></RequireAuth>} />
                <Route path="/invoices" element={<RequireAuth permission="invoices.view"><Invoices /></RequireAuth>} />
                <Route path="/workflow/:stage" element={<RequireAuth><WorkflowStage /></RequireAuth>} />
                <Route path="/inventory" element={<RequireAuth permission="inventory.view"><Inventory /></RequireAuth>} />
                <Route path="/vendor-accounts" element={<RequireAuth permission="vendors.manage"><VendorAccounts /></RequireAuth>} />

                {/* LR Tracking & Logistics — lr.view; actions are checked again by the API */}
                <Route path="/lr-tracking" element={<RequireAuth permission="lr.view"><LogisticsLayout /></RequireAuth>}>
                  <Route index element={<LogisticsDashboard />} />
                  <Route path="all" element={<TrackingList key="all" pageKey="all" />} />
                  <Route path="new" element={<TrackingForm key="new" />} />
                  <Route path="locations" element={<LocationWise />} />
                  <Route path="in-transit" element={<TrackingList key="in-transit" pageKey="in-transit" />} />
                  <Route path="pending-dispatch" element={<TrackingList key="pending-dispatch" pageKey="pending-dispatch" />} />
                  <Route path="out-for-delivery" element={<TrackingList key="out-for-delivery" pageKey="out-for-delivery" />} />
                  <Route path="delivered" element={<TrackingList key="delivered" pageKey="delivered" />} />
                  <Route path="delayed" element={<TrackingList key="delayed" pageKey="delayed" />} />
                  <Route path="goods-received" element={<TrackingList key="goods-received" pageKey="goods-received" />} />
                  <Route path="transporters" element={<Transporters />} />
                  <Route path="history" element={<TrackingHistory />} />
                  <Route path="reports" element={<LogisticsReports />} />
                  <Route path="settings" element={<LogisticsSettings />} />
                  <Route path="t/:id" element={<TrackingDetail />} />
                  <Route path="t/:id/edit" element={<TrackingForm />} />
                  <Route path="t/:id/receive" element={<GoodsReceive />} />
                  <Route path="scan" element={<LRUpload />} />
                  <Route path="upload" element={<LegacyLrRedirect to="/lr-tracking/scan" />} />
                  <Route path="track" element={<LegacyLrRedirect to="/lr-tracking/all" />} />
                  <Route path="receiving" element={<LegacyLrRedirect to="/lr-tracking/goods-received" />} />
                </Route>

                <Route path="/calendar" element={<RequireAuth permission="calendar.view"><Calendar /></RequireAuth>} />
                <Route path="/approvals" element={<RequireAuth permission="approvals.view"><Approvals /></RequireAuth>} />
                <Route path="/receipts" element={<RequireAuth permission="receipt.view"><Receipts /></RequireAuth>} />
                <Route path="/masters" element={<RequireAuth permission="masters.view"><Masters /></RequireAuth>} />
                <Route path="/suppliers" element={<RequireAuth permission="masters.view"><Masters key="suppliers" initialTab="Suppliers" /></RequireAuth>} />
                <Route path="/catalogue" element={<RequireAuth permission="catalogue.view"><Catalogue /></RequireAuth>} />
                <Route path="/collection/:deptKey" element={<RequireAuth permission="catalogue.view"><CollectionView /></RequireAuth>} />
                <Route path="/chat" element={<Navigate to="/dashboard" replace />} />
                <Route path="/users" element={<RequireAuth permission="users.manage"><Users /></RequireAuth>} />
                <Route path="/reports" element={<RequireAuth permission="reports.view"><Reports /></RequireAuth>} />
                <Route path="/brand-wise" element={<RequireAuth permission="reports.view"><BrandWiseDashboard /></RequireAuth>} />
                <Route path="/brand-wise/:brandId" element={<RequireAuth permission="reports.view"><BrandWiseDetail /></RequireAuth>} />
                <Route path="/audit-logs" element={<RequireAuth permission="audit.view"><AuditLogs /></RequireAuth>} />
                <Route path="/collections" element={<RequireAuth permission="collections.view"><Collections /></RequireAuth>} />
                <Route path="/dealers" element={<RequireAuth permission="dealers.view"><Dealers /></RequireAuth>} />
                <Route path="/company" element={<RequireAuth permission="company.view"><CompanySettings /></RequireAuth>} />
                <Route path="/attachments" element={<RequireAuth permission="attachments.view"><Attachments /></RequireAuth>} />
                <Route path="/checkout" element={<RequireAuth permission="po.view"><Checkout /></RequireAuth>} />
                <Route path="/products" element={<RequireAuth permission="products.view"><Products /></RequireAuth>} />
                <Route path="/products/new" element={<RequireAuth permission="products.create"><ProductForm /></RequireAuth>} />
                <Route path="/products/:id" element={<RequireAuth permission="products.view"><ProductDetail /></RequireAuth>} />
                <Route path="/products/:id/edit" element={<RequireAuth permission="products.edit"><ProductForm /></RequireAuth>} />
                <Route path="/product-types" element={<RequireAuth permission="product_types.view"><ProductTypes /></RequireAuth>} />
                <Route path="/brands" element={<RequireAuth permission="brands.view"><Brands /></RequireAuth>} />
                <Route path="/categories" element={<RequireAuth permission="categories.view"><Categories /></RequireAuth>} />
                <Route path="/colors" element={<RequireAuth permission="colors.view"><Colors /></RequireAuth>} />
                <Route path="/sizes" element={<RequireAuth permission="sizes.view"><Sizes /></RequireAuth>} />
                <Route path="/attributes" element={<RequireAuth permission="masters.view"><Attributes /></RequireAuth>} />
                <Route path="/export-data" element={<RequireAuth permission="reports.export"><ExportData /></RequireAuth>} />
                <Route path="/import-data" element={<RequireAuth permission="import.manage"><ImportData /></RequireAuth>} />
                <Route path="/videos" element={<RequireAuth permission="videos.view"><Videos /></RequireAuth>} />
                <Route path="/videos/:id" element={<RequireAuth permission="videos.view"><VideoDetail /></RequireAuth>} />
                <Route path="/settings" element={<RequireAuth permission="settings.manage"><Settings /></RequireAuth>} />
                <Route path="/roles" element={<RequireAuth permission="users.manage" superAdmin><Roles /></RequireAuth>} />
                <Route path="/users/:id/access" element={<RequireAuth permission="users.manage"><UserAccess /></RequireAuth>} />
                <Route path="/privacy" element={<PrivacyPolicy />} />
                <Route path="/terms" element={<Terms />} />
                <Route path="/security" element={<Security />} />
                <Route path="/manufacturers" element={<RequireAuth permission="manufacturers.view"><Manufacturers /></RequireAuth>} />
                <Route path="/locations" element={<RequireAuth permission="locations.view"><Locations /></RequireAuth>} />
                <Route path="/pricing" element={<RequireAuth permission="pricing.view"><Pricing /></RequireAuth>} />
                <Route path="/profile" element={<RequireAuth><ProfilePage /></RequireAuth>} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
