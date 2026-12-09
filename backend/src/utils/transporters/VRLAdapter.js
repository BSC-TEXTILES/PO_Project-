// ============================================================================
// VRL Logistics adapter — public tracking portal link by default; live API
// tracking once an endpoint is configured in Logistics → Transporters.
// ============================================================================
import { BaseTransporterAdapter } from './BaseAdapter.js';

export class VRLAdapter extends BaseTransporterAdapter {
  constructor(config = {}) {
    super({
      ...config,
      code: 'vrl',
      name: config.name || 'VRL Logistics Ltd',
      tracking_url_template: config.tracking_url_template || 'https://www.vrlgroup.in/track_consignment.aspx?lr={lr_number}',
    });
  }

  isValidLrNumber(lrNumber) {
    if (!lrNumber) return false;
    const clean = String(lrNumber).trim();
    return /^[0-9]{8,11}$/.test(clean) || /^[A-Z0-9-]{6,16}$/i.test(clean);
  }
}
