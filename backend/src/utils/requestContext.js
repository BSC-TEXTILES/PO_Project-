// Per-request context (request id) available anywhere in the call chain —
// e.g. logAudit() stamps audit rows with it without every caller passing req.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

const als = new AsyncLocalStorage();
// A client-supplied id is kept only if it is short and plain; otherwise a new one.
const SAFE_ID = /^[A-Za-z0-9._:-]{8,64}$/;

export function requestContext(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const requestId = typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  als.run({ requestId }, next);
}

export const currentRequestId = () => als.getStore()?.requestId || null;
