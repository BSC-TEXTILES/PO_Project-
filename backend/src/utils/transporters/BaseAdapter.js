// ============================================================================
// Base Transporter Adapter
//
// A transporter is tracked automatically only when an API is configured for it
// (Logistics → Transporters: integration type "REST API" + endpoint). Without
// one, trackShipment() reports apiAvailable: false and returns NO status or
// events — callers keep the shipment in manual-update mode. Nothing here ever
// fabricates tracking data.
//
// Generic REST contract (configurable per transporter):
//   endpoint  e.g. https://api.example.com/track?lr={lr_number}
//             placeholders {lr_number} and {tracking_number}; without any
//             placeholder ?lr=<number> is appended.
//   auth      none | api_key (X-API-Key) | oauth (Bearer) | basic ("user:pass")
//   mapping   optional JSON paths: { status, location, expectedDelivery, events,
//             eventTime, eventStatus, eventLocation, eventRemarks, eventId }
// ============================================================================
import { normalizeStatus as normalizeWorkflowStatus } from '../logistics.js';

const DEFAULT_MAP = {
  status: ['status', 'current_status', 'currentStatus', 'data.status', 'shipment.status'],
  location: ['current_location', 'currentLocation', 'location', 'data.current_location', 'shipment.location'],
  expectedDelivery: ['expected_delivery', 'expected_delivery_date', 'expectedDeliveryDate', 'edd', 'data.edd'],
  events: ['events', 'data.events', 'scans', 'tracking', 'history', 'shipment.events'],
  eventTime: ['time', 'event_time', 'eventTime', 'timestamp', 'date', 'datetime'],
  eventStatus: ['status', 'activity', 'event', 'description'],
  eventLocation: ['location', 'city', 'place', 'hub'],
  eventRemarks: ['remarks', 'description', 'details', 'message'],
  eventId: ['id', 'event_id', 'eventId', 'scan_id'],
};

function pick(obj, paths) {
  for (const p of [].concat(paths || [])) {
    const v = String(p).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function toIsoDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export class BaseTransporterAdapter {
  constructor(config = {}) {
    this.code = config.code || 'other';
    this.name = config.name || 'General Transporter';
    this.apiEndpoint = config.api_endpoint || null;
    this.apiKey = config.api_key || null;
    this.authType = config.auth_type || 'none';
    this.integrationType = config.integration_type || null;
    this.trackingUrlTemplate = config.tracking_url_template || '';
    let mapping = config.response_mapping || {};
    if (typeof mapping === 'string') { try { mapping = JSON.parse(mapping); } catch { mapping = {}; } }
    this.mapping = { ...DEFAULT_MAP, ...(mapping || {}) };
    this.timeoutMs = config.timeout_ms || 10_000;
  }

  /** True when this transporter can be polled automatically. */
  isApiConfigured() {
    if (!this.apiEndpoint || !/^https?:\/\//i.test(this.apiEndpoint)) return false;
    // Legacy rows (before 011) have no integration_type: an endpoint alone counts.
    return this.integrationType === null || this.integrationType === 'rest_api';
  }

  getTrackingUrl(lrNumber) {
    if (this.trackingUrlTemplate && lrNumber) {
      return this.trackingUrlTemplate.replace('{lr_number}', encodeURIComponent(lrNumber));
    }
    return '';
  }

  buildRequest(lrNumber, trackingNumber) {
    let url = this.apiEndpoint;
    if (/\{(lr_number|tracking_number)\}/.test(url)) {
      url = url.replace('{lr_number}', encodeURIComponent(lrNumber || ''))
        .replace('{tracking_number}', encodeURIComponent(trackingNumber || lrNumber || ''));
    } else {
      url += `${url.includes('?') ? '&' : '?'}lr=${encodeURIComponent(lrNumber || trackingNumber || '')}`;
    }
    const headers = { Accept: 'application/json' };
    if (this.apiKey) {
      if (this.authType === 'api_key') headers['X-API-Key'] = this.apiKey;
      else if (this.authType === 'basic') headers.Authorization = `Basic ${Buffer.from(this.apiKey).toString('base64')}`;
      else if (this.authType === 'oauth' || this.authType === 'none') headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return { url, headers };
  }

  /** Map a transporter JSON payload into the normalized tracking shape. */
  parseResponse(data) {
    const m = this.mapping;
    const rawStatus = pick(data, m.status);
    const rawEvents = pick(data, m.events);
    const events = Array.isArray(rawEvents) ? rawEvents.map((ev) => {
      const label = pick(ev, m.eventStatus);
      const time = pick(ev, m.eventTime);
      const parsed = time ? new Date(time) : null;
      return {
        externalId: String(pick(ev, m.eventId) ?? `${time || ''}|${label || ''}|${pick(ev, m.eventLocation) || ''}`).slice(0, 190),
        eventTime: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
        status: this.normalizeStatus(label),
        statusLabel: label ? String(label) : null,
        location: pick(ev, m.eventLocation) ? String(pick(ev, m.eventLocation)) : '',
        remarks: pick(ev, m.eventRemarks) ? String(pick(ev, m.eventRemarks)) : '',
      };
    }).filter((e) => e.status || e.statusLabel) : [];
    events.sort((a, b) => String(a.eventTime || '').localeCompare(String(b.eventTime || '')));
    return {
      currentStatus: this.normalizeStatus(rawStatus) || events.at(-1)?.status || null,
      rawStatus: rawStatus ?? null,
      currentLocation: pick(data, m.location) ? String(pick(data, m.location)) : (events.at(-1)?.location || null),
      expectedDeliveryDate: toIsoDate(pick(data, m.expectedDelivery)),
      events,
    };
  }

  async fetchJson(lrNumber, trackingNumber) {
    const { url, headers } = this.buildRequest(lrNumber, trackingNumber);
    const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`${this.name} API responded HTTP ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error(`${this.name} API returned non-JSON data`); }
  }

  /**
   * apiAvailable=false → no API configured: nothing fetched, nothing changed.
   * apiAvailable=true  → live data from the transporter (throws on failure).
   */
  async trackShipment(lrNumber, existingRecord = {}) {
    const base = {
      lrNumber,
      transporterCode: this.code,
      transporterName: this.name,
      trackingUrl: this.getTrackingUrl(lrNumber),
    };
    if (!this.isApiConfigured()) {
      return {
        ...base,
        apiAvailable: false,
        currentStatus: existingRecord.current_status || null,
        currentLocation: existingRecord.current_location || null,
        expectedDeliveryDate: existingRecord.expected_delivery_date || null,
        events: [],
        syncStatus: 'verified_link',
        syncError: null,
      };
    }
    const data = await this.fetchJson(lrNumber, existingRecord.tracking_number);
    return { ...base, apiAvailable: true, ...this.parseResponse(data), syncStatus: 'success', syncError: null };
  }

  normalizeStatus(transporterStatus = '') {
    return normalizeWorkflowStatus(transporterStatus);
  }
}
