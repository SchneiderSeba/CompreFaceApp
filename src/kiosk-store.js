import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const SESSION_MAX_MS = 31 * 24 * 60 * 60 * 1000;
const PAIRING_MAX_MS = 10 * 60 * 1000;
const validToken = /^[a-z0-9_-]{43}$/i;
export const validKioskId = /^[a-f0-9-]{36}$/;
const pairingCode = /^[a-f0-9]{24}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

// Parameter binding is the same API on both engines. No user-supplied SQL identifiers.
export async function createKioskStore(database, postgres, now = Date.now) {
  const query = async (sql, ...args) => postgres
    ? (await database.query(sql, args)).rows
    : database.prepare(sql).all(...(args.length ? [Object.fromEntries(args.map((value, i) => ['$' + (i + 1), value]))] : []));
  const createTable = `
    CREATE TABLE IF NOT EXISTS kiosk_terminals (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at TEXT NOT NULL,
      revoked_at TEXT, last_used_at TEXT, pairing_digest TEXT UNIQUE,
      pairing_expires_at TEXT, session_digest TEXT UNIQUE,
      session_expires_at TEXT, created_by INTEGER NOT NULL
    )`;
  if (postgres) {
    // All instances acquire the same transaction lock before the initial CREATE TABLE.
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(1178682181, 1802072179)');
      await client.query(createTable);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } else database.exec(createTable);

  const iso = timestamp => new Date(timestamp).toISOString();
  const serialize = (row, time) => {
    const status = row.revoked_at ? 'revoked'
      : row.has_session && Date.parse(row.session_expires_at) > time ? 'bound'
      : row.has_pairing && Date.parse(row.pairing_expires_at) > time ? 'pending'
      : 'expired';
    return {
      id: row.id, label: row.label, createdAt: row.created_at, revokedAt: row.revoked_at,
      lastUsedAt: row.last_used_at, status,
      pairingExpiresAt: row.pairing_expires_at, sessionExpiresAt: row.session_expires_at
    };
  };

  return {
    async create(label, actorUserId) {
      const id = randomUUID();
      const code = randomBytes(12).toString('hex');
      const time = now();
      const expiresAt = iso(time + PAIRING_MAX_MS);
      await query(`INSERT INTO kiosk_terminals (id,label,created_at,pairing_digest,pairing_expires_at,created_by)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, id, label, iso(time), digest(code), expiresAt, actorUserId);
      return { id, label, pairingCode: code, expiresAt };
    },
    async list() {
      const rows = await query(`SELECT id,label,created_at,revoked_at,last_used_at,pairing_expires_at,session_expires_at,
        pairing_digest IS NOT NULL AS has_pairing, session_digest IS NOT NULL AS has_session
        FROM kiosk_terminals ORDER BY created_at DESC,id DESC`);
      const time = now();
      return rows.map(row => serialize(row, time));
    },
    async reissue(id) {
      const code = randomBytes(12).toString('hex');
      const time = now();
      const expiresAt = iso(time + PAIRING_MAX_MS);
      // The row lock/atomic UPDATE ensures a concurrent pairing cannot be replaced.
      // Revoked terminals are permanent; only non-active terminals may issue a new code.
      const [row] = await query(`UPDATE kiosk_terminals SET pairing_digest=$1,pairing_expires_at=$2,
        session_digest=NULL,session_expires_at=NULL
        WHERE id=$3 AND revoked_at IS NULL
          AND (session_digest IS NULL OR session_expires_at IS NULL OR session_expires_at<=$4)
        RETURNING id,label`, digest(code), expiresAt, id, iso(time));
      if (row) return { id: row.id, label: row.label, pairingCode: code, expiresAt };
      return null;
    },
    async pair(code) {
      if (typeof code !== 'string' || !pairingCode.test(code)) return null;
      const token = randomBytes(32).toString('base64url');
      const time = now();
      const [row] = await query(`UPDATE kiosk_terminals SET pairing_digest=NULL, pairing_expires_at=NULL,
        session_digest=$1, session_expires_at=$2, last_used_at=$3
        WHERE pairing_digest=$4 AND pairing_expires_at>$3 AND revoked_at IS NULL
        RETURNING id`, digest(token), iso(time + SESSION_MAX_MS), iso(time), digest(code));
      return row ? { token } : null;
    },
    async get(token) {
      if (typeof token !== 'string' || !validToken.test(token)) return null;
      const sessionDigest = digest(token);
      const time = now();
      const [row] = await query(`SELECT id,last_used_at FROM kiosk_terminals
        WHERE session_digest=$1 AND session_expires_at>$2 AND revoked_at IS NULL`,
        sessionDigest, iso(time));
      if (!row) return null;
      if (!row.last_used_at || Date.parse(row.last_used_at) < time - 60_000) {
        await query(`UPDATE kiosk_terminals SET last_used_at=$1 WHERE id=$2 AND session_digest=$3
          AND revoked_at IS NULL RETURNING id`, iso(time), row.id, sessionDigest);
      }
      return { id: row.id, sessionDigest };
    },
    async revoke(id) {
      const [row] = await query(`UPDATE kiosk_terminals SET revoked_at=COALESCE(revoked_at,$1),
        session_digest=NULL, session_expires_at=NULL,pairing_digest=NULL,pairing_expires_at=NULL
        WHERE id=$2 RETURNING id`, iso(now()), id);
      return Boolean(row);
    },
    async unpair(token) {
      if (typeof token !== 'string' || !validToken.test(token)) return;
      await query(`UPDATE kiosk_terminals SET revoked_at=COALESCE(revoked_at,$1),
        session_digest=NULL,session_expires_at=NULL
        WHERE session_digest=$2 RETURNING id`, iso(now()), digest(token));
    }
  };
}
