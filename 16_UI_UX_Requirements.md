# 16. UI/UX Requirements & Design System Preservation Guidelines

> **Document ID**: DOC-SAAS-16  
> **Mandate**: Preserve existing enterprise layout; polish accessibility, contrast, and responsiveness without disruptive redesigns  
> **CSS Tokens**: `frontend/src/styles.css`, `frontend/src/workspace.css`  
> **Audience**: UI/UX Designers, Frontend Developers, Accessibility Engineers

---

## 1. Golden Rules of Interface Preservation

1. **Preserve Established Layout & Branding**: The existing Donezo/Enterprise design language, layout geometry, header positioning, and BSC Exclusive logo branding must be strictly respected. Do not redesign pages from scratch.
2. **Zero Visual Noise**: Avoid unnecessary animations, decorative neon gradients, floating cards, artificial 3D shadows, or AI-generated dashboard clutter. The interface must look like genuine, clean commercial business software.
3. **No Redundant Controls**: Every button must perform a unique, non-duplicated operational action. Never add multiple identical buttons or redundant submenus.
4. **High Contrast Mandate**: Meet WCAG AAA standards. Dark text (`#0f172a`, `#334155`) on light surfaces (`#ffffff`, `#f8fafc`); crisp white/ice blue on deep navy sidebars (`#142b47`). Never place white text on white backgrounds or dark text on dark surfaces.

---

## 2. Design Tokens & Visual Hierarchy

```css
:root {
  /* Core Brand & Accent */
  --brand: #17385b;
  --accent: #1d4ed8;
  --accent-hover: #1e40af;
  --accent-light: #eff6ff;

  /* Surfaces & Ink */
  --bg: #f8fafc;
  --panel: #ffffff;
  --ink: #0f172a;
  --muted: #64748b;
  --line: #e2e8f0;

  /* Functional Status Indicators */
  --ok: #15803d;
  --warning: #d97706;
  --danger: #dc2626;
  --info: #0284c7;

  /* Geometry */
  --radius: 10px;
  --radius-sm: 6px;
  --shadow-sm: 0 1px 2px 0 rgba(0, 0, 0, 0.05);
  --shadow-md: 0 4px 12px 0 rgba(0, 0, 0, 0.08);
}
```

---

## 3. Responsive States & Breakpoint Behavior

```mermaid
flowchart TD
    Viewport{Screen Width} -->|>= 1200px Desktop| FullNav[Full 260px Sidebar + Multi-Column Data Grids]
    Viewport -->|901px to 1199px Tablet| CompactNav[Collapsible 72px Rail or Responsive Grid Reflow]
    Viewport -->|<= 900px Mobile| DrawerNav[Hidden Sidebar + Off-Canvas Sliding Drawer + Hamburger]
    DrawerNav --> SingleColumn[Single-Column Forms + Horizontally Scrolling Data Tables]
```

### Mobile Optimization Specifications:
- **Off-Canvas Drawer**: On screens $\le 900\text{px}$, the sidebar transforms into an off-canvas drawer (`transform: translateX(-100%)`). Tapping the topbar hamburger slides the menu smoothly into view with a backdrop overlay (`z-index: 998`).
- **Touch Targets**: All interactive buttons, icon buttons, and navigation links maintain a minimum tap target of $44 \times 44\text{px}$.
- **Horizontal Scroll Containers**: Data tables are wrapped in `.table-responsive` with `-webkit-overflow-scrolling: touch` to ensure wide tabular data remains readable without breaking page width.

---

## 4. Operational State Handling

### 4.1 Loading States (Shimmer Skeletons)
Instead of jarring spinning indicators that trigger layout shifts, data-heavy views (PO lists, dashboard counters, and detail tables) display animated shimmer skeleton rows reflecting the exact layout of the target data.

### 4.2 Empty States
When a query returns zero results, the table renders a clear, non-punitive empty card:
- Helpful explanatory message (e.g., *"No purchase orders awaiting your approval. Queue is clear."*).
- Single, primary call-to-action button (e.g., `+ Create New PO`).

### 4.3 Confirmation Dialogs
Destructive operations (PO cancellation, document rejection, supplier deactivation) enforce a native, high-visibility modal confirmation requiring explicit user confirmation before network submission.
