import { createHash, randomBytes } from 'node:crypto';

export const SESSION_IDLE_MS = 30 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;

export function sessionToken() {
  return randomBytes(32).toString('base64url');
}

export function validSessionToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function adminCredentialsConfigured() {
  return Boolean(process.env.ADMIN_USERNAME?.trim() && process.env.ADMIN_PASSWORD?.length >= 12);
}

export function sessionView(token, absoluteDeadline, idleDeadline, now) {
  return {
    token,
    expiresAt: new Date(Number(idleDeadline)).toISOString(),
    // HTTP cookie lifetime must not extend past the fixed deadline. The server
    // enforces inactivity independently even if the cookie is still present.
    maxAgeSeconds: Math.floor((Number(absoluteDeadline) - now) / 1000)
  };
}
