import { performance } from 'node:perf_hooks';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError } from './http-errors.js';

export const production = process.env.NODE_ENV === 'production';
const COOKIE_SAME_SITE = production && process.env.COOKIE_CROSS_SITE === 'true' ? 'none' : 'lax';
const CSRF_COOKIE = production ? '__Host-faceapp_csrf' : 'faceapp_csrf';
const TOKEN_FORMAT = /^[a-f0-9]{64}$/;
export function getCookie(req, name) {
  const values = (req.headers.cookie || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  return values.length === 1 ? values[0].slice(name.length + 1) : null;
}

export function setProtectedCookie(res, name, value, maxAgeSeconds) {
  res.cookie(name, value, {
    httpOnly: true, secure: production, sameSite: COOKIE_SAME_SITE, path: '/',
    maxAge: 1000 * maxAgeSeconds
  });
}

export function allowedClientOrigins(raw) {
  const local = ['http://localhost:3000', 'http://localhost:5173', 'http://127.0.0.1:3000', 'http://127.0.0.1:5173'];
  return new Set((raw === undefined ? (production ? [] : local) : raw.split(',').map(o => o.trim()))
    .filter(origin => {
      try {
        const url = new URL(origin);
        return (url.protocol === 'https:' || (!production && url.protocol === 'http:')) && url.origin === origin;
      } catch { return false; }
    }));
}

export function issueCsrfToken(req, res) {
  const existing = getCookie(req, CSRF_COOKIE);
  const csrfToken = existing && TOKEN_FORMAT.test(existing) ? existing : randomBytes(32).toString('hex');
  setProtectedCookie(res, CSRF_COOKIE, csrfToken, 12 * 60 * 60);
  res.json({ csrfToken });
}

export function guardWrites(allowedOrigins) {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('Origin');
    if (!origin || !allowedOrigins.has(origin)) return next(new AppError('INVALID_ORIGIN', 'Origen no autorizado', 403));
    const cookie = getCookie(req, CSRF_COOKIE);
    const token = req.get('X-CSRF-Token');
    if (!TOKEN_FORMAT.test(cookie || '') || !TOKEN_FORMAT.test(token || '') ||
        !timingSafeEqual(Buffer.from(cookie), Buffer.from(token))) {
      return next(new AppError('INVALID_CSRF', 'No se pudo validar la solicitud. Recargá e intentá de nuevo.', 403));
    }
    next();
  };
}

export function requestContext(req, res, next) {
  req.requestId = randomUUID();
  req.startedAt = performance.now();
  res.set('X-Request-Id', req.requestId);
  if (!['GET', 'HEAD'].includes(req.method) || /^(\/api|\/admin|\/kiosk|\/recognize|\/capture|\/csrf-token)(\/|$|-)/.test(req.path)) {
    res.set('Cache-Control', 'no-store');
  }
  next();
}
export function logRequestFailure(req, errorCode) {
  // Never log provider text, the request body/URL, an IP, an identity or credentials.
  console.warn(JSON.stringify({
    code: errorCode, requestId: req.requestId, durationMs: Math.round(performance.now() - req.startedAt)
  }));
}

export function boundedCounters({ limit, windowMs, capacity = 4096, now = Date.now }) {
  const entries = new Map();
  let nextSweep = 0;
  function sweep(time) {
    if (time < nextSweep) return;
    for (const [key, count] of entries) if (count.until <= time) entries.delete(key);
    nextSweep = time + Math.min(windowMs, 30_000);
  }
  return {
    take(key) {
      const t = now();
      sweep(t);
      let count = entries.get(key);
      if (!count || count.until <= t) {
        if (!count && entries.size >= capacity) return Math.ceil(windowMs / 1000);
        count = { used: 0, until: t + windowMs };
        entries.set(key, count);
      }
      if (count.used >= limit) return Math.ceil((count.until - t) / 1000);
      count.used += 1;
      return 0;
    },
    clear(key) { entries.delete(key); }
  };
}
export function enforceQuota(counter, key, res, next) {
  const seconds = counter.take(key);
  if (!seconds) return next();
  res.set('Retry-After', String(seconds));
  next(new AppError('RATE_LIMIT', 'Demasiadas solicitudes. Intentá nuevamente en unos minutos.', 429));
}

export function concurrencyGate(limit, code = 'CAPTURE_BUSY') {
  let active = 0;
  return (req, res, next) => {
    if (active >= limit) return next(new AppError(code, 'Hay varias capturas en proceso. Intentá nuevamente.', 503));
    active++;
    let released = false;
    const release = () => {
      if (!released) { released = true; active--; }
    };
    req.holdCaptureSlot = () => {
      res.off('finish', release);
      res.off('close', release);
      return release;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  };
}
