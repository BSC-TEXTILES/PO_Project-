// Live data-change fan-out.
//
// After any successful mutating /api request (POST/PUT/PATCH/DELETE answered
// with < 400), publish { entity, action } on changeBus; ws/chat.js pushes it to
// every authenticated /ws/notify socket. The response is only sent once the
// route handler's transaction has committed, so a client that refetches on this
// event always reads the new data (database first, then broadcast).
//
// The event carries no record data — only which kind of entity changed. Each
// client refetches through its own permission-checked API calls, so nothing a
// user may not see is ever pushed to them.
import { EventEmitter } from 'node:events';

export const changeBus = new EventEmitter();
changeBus.setMaxListeners(50);

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Endpoints that change nothing other users care about (or have their own channel).
const IGNORED = new Set(['auth', 'tracking', 'notifications', 'chat', 'search', 'health', 'dashboard', 'client-errors', 'csp-report']);

const ALIASES = {
  'purchase-orders': 'purchase_orders',
  lr: 'lr_tracking',
  logistics: 'lr_tracking',
  'product-types': 'product_types',
  colours: 'colors',
  uploads: 'attachments',
  files: 'attachments',
  'audit-logs': 'audit_logs',
};

/** Entity name for an /api URL, or null when the request should not broadcast. */
export function changeEntity(url = '') {
  const path = String(url).split('?')[0];
  const m = path.match(/^\/api\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/);
  if (!m) return null;
  const [, first, , third] = m;
  if (IGNORED.has(first)) return null;
  // Vendor portal writes (quotations, acknowledgements, dispatches) refresh the sourcing screens.
  if (first === 'vendor-portal') return ['auth', 'notifications'].includes(m[2]) ? null : 'requisitions';
  // /api/products/:id/images → products
  if (first === 'products' || third === 'images') return 'products';
  if (first === 'users' && third === 'photo') return 'users';
  return ALIASES[first] || first.replace(/-/g, '_');
}

export function liveChangeMiddleware(req, res, next) {
  if (!MUTATING.has(req.method)) return next();
  const entity = changeEntity(req.originalUrl || req.url);
  if (!entity) return next();
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    changeBus.emit('change', { entity, action: req.method.toLowerCase(), at: new Date().toISOString() });
  });
  next();
}
