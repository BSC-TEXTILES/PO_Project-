// Shared helpers for the LR Tracking & Logistics pages.
import { createContext, useContext } from 'react';

export const LOCATION_KEY = 'poms_lr_location';

export const LOCATION_META = {
  BEL: { name: 'Belagavi', tone: '#1d4ed8' },
  DAV: { name: 'Davanagere', tone: '#047857' },
  SHI: { name: 'Shivamogga', tone: '#b45309' },
  ALL: { name: 'All Locations', tone: '#334155' },
};

// Workflow (mirrors backend utils/logistics.js — server is the authority).
export const STATUS = {
  lr_created: { label: 'LR Created', tone: 'slate', step: 1 },
  awaiting_dispatch: { label: 'Awaiting Dispatch', tone: 'slate', step: 2 },
  dispatched: { label: 'Dispatched', tone: 'blue', step: 3 },
  picked_up: { label: 'Picked Up', tone: 'blue', step: 4 },
  in_transit: { label: 'In Transit', tone: 'blue', step: 5 },
  at_transit_hub: { label: 'Arrived at Transit Hub', tone: 'blue', step: 6 },
  reached_destination_city: { label: 'Reached Destination City', tone: 'indigo', step: 7 },
  out_for_delivery: { label: 'Out for Delivery', tone: 'indigo', step: 8 },
  delivered: { label: 'Delivered', tone: 'teal', step: 9 },
  goods_received: { label: 'Goods Received', tone: 'green', step: 10 },
  partially_received: { label: 'Partially Received', tone: 'amber', step: 10 },
  completed: { label: 'Completed', tone: 'green', step: 12 },
  delayed: { label: 'Delayed', tone: 'red', exception: true },
  delivery_failed: { label: 'Delivery Attempt Failed', tone: 'red', exception: true },
  held_at_location: { label: 'Held at Location', tone: 'amber', exception: true },
  returned_to_supplier: { label: 'Returned to Supplier', tone: 'red', exception: true },
  cancelled: { label: 'Cancelled', tone: 'slate', exception: true },
  // legacy
  booked: { label: 'LR Created', tone: 'slate', step: 1 },
  at_hub: { label: 'Arrived at Transit Hub', tone: 'blue', step: 6 },
  exception: { label: 'Held at Location', tone: 'amber', exception: true },
};
export const statusLabel = (s) => STATUS[s]?.label || String(s || '').replace(/_/g, ' ');

// Main line shown in the visual timeline.
export const TIMELINE_STEPS = [
  'lr_created', 'dispatched', 'picked_up', 'in_transit', 'reached_destination_city', 'out_for_delivery', 'delivered', 'goods_received',
];
export const TERMINAL = ['completed', 'returned_to_supplier', 'cancelled'];
// Statuses a user may pick by hand (receipt statuses come from Goods Received).
export const MANUAL_STATUSES = [
  'awaiting_dispatch', 'dispatched', 'picked_up', 'in_transit', 'at_transit_hub', 'reached_destination_city',
  'out_for_delivery', 'delivered', 'delayed', 'delivery_failed', 'held_at_location', 'returned_to_supplier', 'cancelled', 'completed',
];

export const TRANSPORT_MODES = [
  ['road', 'Road'], ['rail', 'Rail'], ['air', 'Air'], ['sea', 'Sea'], ['courier', 'Courier'], ['hand_delivery', 'Hand delivery'],
];
export const DOC_TYPES = [
  ['lr', 'LR document'], ['transport_receipt', 'Transport receipt'], ['invoice', 'Invoice'], ['eway_bill', 'E-way bill'],
  ['delivery_receipt', 'Delivery receipt'], ['receiving_photo', 'Receiving photo'], ['other', 'Other attachment'],
];
export const docTypeLabel = (t) => DOC_TYPES.find(([k]) => k === t)?.[1] || t;
export const ACCEPT_DOCS = '.pdf,.jpg,.jpeg,.png,.webp,.heic,.doc,.docx,.xls,.xlsx,.csv,.txt';

// Sidebar list pages → status group on the server.
export const LIST_PAGES = {
  all: { title: 'All LR Tracking', group: null, hint: 'Every shipment for the selected location' },
  'pending-dispatch': { title: 'Pending Dispatch', group: 'pending_dispatch', hint: 'LR created, not yet dispatched' },
  'in-transit': { title: 'In Transit', group: 'in_transit', hint: 'Dispatched and moving towards the store' },
  'out-for-delivery': { title: 'Out for Delivery', group: 'out_for_delivery', hint: 'With the delivery vehicle today' },
  delivered: { title: 'Delivered', group: 'delivered_all', hint: 'Delivered by the transporter (with goods-receipt state)' },
  delayed: { title: 'Delayed Shipments', group: 'delayed', hint: 'Marked delayed, or past the expected delivery date' },
  'goods-received': { title: 'Goods Received', group: 'goods_received', hint: 'Received at the store (fully or partially)' },
};

export const fmtDate = (d) => (d ? new Date(String(d).length === 10 ? `${d}T00:00:00` : d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export const fmtDateTime = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const fmtMoney = (n) => (n === null || n === undefined || n === '' ? '—' : `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const fmtNum = (n) => Number(n || 0).toLocaleString('en-IN');
export const errMsg = (e, fallback = 'Something went wrong') => e?.response?.data?.error?.message || e?.response?.data?.message || e?.message || fallback;

// Location context provided by LogisticsLayout.
export const LogisticsContext = createContext(null);
export const useLogistics = () => useContext(LogisticsContext);
