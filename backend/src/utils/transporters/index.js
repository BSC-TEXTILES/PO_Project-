// ============================================================================
// Transporter registry. Every transporter uses the configurable REST adapter;
// the known ones only add their public tracking-portal URL.
// ============================================================================
import { VRLAdapter } from './VRLAdapter.js';
import { BaseTransporterAdapter } from './BaseAdapter.js';

const KNOWN = {
  tci: { name: 'TCI Express', tracking_url_template: 'https://www.tciexpress.in/tracking.aspx?docket={lr_number}' },
  safexpress: { name: 'Safexpress', tracking_url_template: 'https://www.safexpress.com/track?waybill={lr_number}' },
  delhivery: { name: 'Delhivery Surface', tracking_url_template: 'https://www.delhivery.com/track/package/{lr_number}' },
  rivigo: { name: 'Rivigo Prime', tracking_url_template: 'https://www.rivigo.com/track/{lr_number}' },
};

export function getTransporterAdapter(transporterCode = 'other', config = {}) {
  const code = String(transporterCode || 'other').toLowerCase().trim();
  const clean = Object.fromEntries(Object.entries(config || {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  if (code === 'vrl') return new VRLAdapter(clean);
  if (KNOWN[code]) return new BaseTransporterAdapter({ ...KNOWN[code], ...clean, code });
  // Custom transporters configured in the UI keep their own code; unknown → 'other'.
  return new BaseTransporterAdapter({
    name: 'Other Transporter',
    ...clean,
    code: clean.code && clean.code === code ? code : 'other',
  });
}
