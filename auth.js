import { adminConfiguration, getUserBySession } from './database-provider.js';
import { adminCredentialsConfigured, validSessionToken } from './src/session-time-policy.js';

export const SESSION_COOKIE = process.env.NODE_ENV === 'production' ? '__Host-faceapp_session' : 'faceapp_session';

export function parseCookies(header = '') {
  const values = Object.create(null);
  const seen = new Set();
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    if (!key) continue;
    if (seen.has(key)) {
      delete values[key];
      continue;
    }
    seen.add(key);
    try {
      values[key] = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      // Ignore malformed cookie values without discarding unrelated cookies.
    }
  }
  return values;
}

export function getSessionToken(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return validSessionToken(token) ? token : null;
}

export function isAdminEnabled() {
  return adminConfiguration.configured && adminCredentialsConfigured();
}

export async function requireAdmin(req, res, next) {
  try {
    if (!isAdminEnabled()) return res.status(401).json({ error: 'Administración deshabilitada' });
    const user = await getUserBySession(getSessionToken(req));
    if (!user) return res.status(401).json({ error: 'Debes iniciar sesión' });
    if (user.role !== 'admin') return res.status(403).json({ error: 'Se requieren permisos de administrador' });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}
