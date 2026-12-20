import 'dotenv/config';
import { createFaceOperationStore, faceOperationSchema } from './src/face-operation-store.js';
import { AppError } from './src/http-errors.js';
import { createKioskStore } from './src/kiosk-store.js';
import {
  adminCredentialsConfigured, hashSessionToken, sessionToken, sessionView,
  SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, validSessionToken
} from './src/session-time-policy.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDataDirectory = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const legacyDatabasePath = process.env.DATABASE_PATH || path.join(defaultDataDirectory, 'faceapp.sqlite');
const connectionString = process.env.DATABASE_URL?.trim();

if (!connectionString) throw new Error('DATABASE_URL es requerida para usar PostgreSQL');

const database = new Pool({
  connectionString,
  max: Number.parseInt(process.env.DATABASE_POOL_MAX || '10', 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  options: '-c timezone=UTC'
});

export const databaseDriver = 'postgresql';
export const adminConfiguration = { configured: false, issue: null };

function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const [saltHex, hashHex] = storedHash.split(':');
  if (!/^[0-9a-f]{32}$/.test(saltHex || '') || !/^[0-9a-f]{128}$/.test(hashHex || '') || storedHash.split(':').length !== 2) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function serializedDate(value) {
  return value instanceof Date ? value.toISOString() : value;
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name,
    employeeCode: row.employee_code,
    role: row.role,
    comprefaceSubject: row.compreface_subject,
    comprefaceImageId: row.compreface_image_id || null,
    createdAt: serializedDate(row.created_at)
  };
}

function publicEmployee(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    displayName: row.nombre_completo,
    employeeCode: row.legajo,
    role: 'employee',
    active: row.activo !== false,
    comprefaceSubject: row.compreface_subject,
    comprefaceImageId: row.compreface_image_id || null,
    createdAt: serializedDate(row.created_at),
    updatedAt: serializedDate(row.updated_at),
    checkInCount: Number(row.check_in_count || 0),
    lastCheckInAt: row.last_check_in_at ? serializedDate(row.last_check_in_at) : null
  };
}

const employeeWithActivitySelect = `
  SELECT empleados.*, COUNT(check_ins.id) AS check_in_count,
    MAX(check_ins.checked_in_at) AS last_check_in_at
  FROM empleados
  LEFT JOIN check_ins ON check_ins.empleado_id = empleados.id
`;

async function createSchema() {
  await database.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT UNIQUE,
      password_hash TEXT,
      display_name TEXT NOT NULL,
      employee_code TEXT UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
      compreface_subject TEXT UNIQUE,
      compreface_image_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (
        (role = 'admin' AND username IS NOT NULL AND password_hash IS NOT NULL)
        OR (role = 'employee' AND password_hash IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS empleados (
      id BIGSERIAL PRIMARY KEY,
      nombre_completo TEXT NOT NULL,
      legajo TEXT NOT NULL UNIQUE,
      compreface_subject TEXT NOT NULL UNIQUE,
      compreface_image_id TEXT,
      idempotency_key TEXT UNIQUE,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      created_by BIGINT REFERENCES users(id),
      updated_by BIGINT REFERENCES users(id),
      deactivated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS check_ins (
      id BIGSERIAL PRIMARY KEY,
      empleado_id BIGINT NOT NULL REFERENCES empleados(id) ON DELETE CASCADE,
      similarity DOUBLE PRECISION,
      detection_probability DOUBLE PRECISION,
      idempotency_key TEXT UNIQUE,
      checked_in_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS migration_history (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      details JSONB
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id BIGINT REFERENCES users(id),
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id BIGINT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_check_ins_empleado_id ON check_ins(empleado_id);
    CREATE INDEX IF NOT EXISTS idx_check_ins_checked_in_at ON check_ins(checked_in_at);
  `);
}

async function applySchemaMigrations() {
  const migrations = [
    ['schema_v2_idempotency', async (client) => {
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS idempotency_key TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS idempotency_key TEXT');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_empleados_idempotency_key ON empleados(idempotency_key) WHERE idempotency_key IS NOT NULL');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_idempotency_key ON check_ins(idempotency_key) WHERE idempotency_key IS NOT NULL');
    }],
    ['schema_v3_subject_diagnostics', async (client) => {
      await client.query('CREATE INDEX IF NOT EXISTS idx_empleados_compreface_subject ON empleados(compreface_subject)');
    }],
    ['schema_v4_employee_lifecycle_audit', async (client) => {
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS activo BOOLEAN NOT NULL DEFAULT TRUE');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS created_by BIGINT REFERENCES users(id)');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS updated_by BIGINT REFERENCES users(id)');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ');
      await client.query('CREATE TABLE IF NOT EXISTS audit_log (id BIGSERIAL PRIMARY KEY, actor_user_id BIGINT REFERENCES users(id), action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id BIGINT, details JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at)');
    }],
    ['schema_v6_admin_session_deadlines', async (client) => {
      await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS absolute_expires_at BIGINT');
      await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_id TEXT');
      await client.query('DELETE FROM sessions WHERE absolute_expires_at IS NULL OR session_id IS NULL');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id)');
      await client.query(`
        CREATE TABLE IF NOT EXISTS retired_admin_tokens (
          token_hash TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS idx_retired_admin_tokens_session ON retired_admin_tokens(session_id)');
    }],
    ['schema_v7_face_operations', async (client) => {
      await client.query(faceOperationSchema);
    }],
    ['schema_v5_attendance_identity', async (client) => {
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS method TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS manual_reason TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS event_ref TEXT');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_event_ref ON check_ins(event_ref) WHERE event_ref IS NOT NULL');
    }]
  ];
  for (const [migrationKey, apply] of migrations) {
    const existing = await database.query('SELECT 1 FROM migration_history WHERE migration_key = $1 LIMIT 1', [migrationKey]);
    if (existing.rowCount) continue;
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await apply(client);
      await client.query('INSERT INTO migration_history (migration_key, details) VALUES ($1, $2)', [migrationKey, JSON.stringify({ version: migrationKey })]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function sqliteTableExists(legacy, tableName) {
  return Boolean(legacy.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1
  `).get(tableName));
}

async function migrateLegacySqlite() {
  if (legacyDatabasePath === ':memory:' || !fs.existsSync(legacyDatabasePath)) return;
  const migrationKey = 'legacy_sqlite_v1';
  const migrated = await database.query(
    'SELECT 1 FROM migration_history WHERE migration_key = $1 LIMIT 1',
    [migrationKey]
  );
  if (migrated.rowCount) return;

  const legacy = new DatabaseSync(legacyDatabasePath, { readOnly: true });
  const client = await database.connect();
  try {
    const employees = sqliteTableExists(legacy, 'empleados')
      ? legacy.prepare('SELECT * FROM empleados ORDER BY id').all()
      : [];
    const checkIns = sqliteTableExists(legacy, 'check_ins')
      ? legacy.prepare('SELECT * FROM check_ins ORDER BY id').all()
      : [];

    await client.query('BEGIN');
    const employeeIdMap = new Map();

    for (const employee of employees) {
      const inserted = await client.query(`
        INSERT INTO empleados (
          id, nombre_completo, legajo, compreface_subject, compreface_image_id, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT DO NOTHING
        RETURNING id
      `, [
        Number(employee.id), employee.nombre_completo, employee.legajo,
        employee.compreface_subject, employee.compreface_image_id,
        employee.created_at, employee.updated_at || employee.created_at
      ]);

      let postgresId = inserted.rows[0]?.id;
      if (!postgresId) {
        const existing = await client.query(
          'SELECT id FROM empleados WHERE legajo = $1 OR compreface_subject = $2 LIMIT 1',
          [employee.legajo, employee.compreface_subject]
        );
        postgresId = existing.rows[0]?.id;
      }
      if (postgresId) employeeIdMap.set(Number(employee.id), Number(postgresId));
    }

    for (const checkIn of checkIns) {
      const employeeId = employeeIdMap.get(Number(checkIn.empleado_id));
      if (!employeeId) continue;
      await client.query(`
        INSERT INTO check_ins (id, empleado_id, similarity, detection_probability, checked_in_at)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (id) DO NOTHING
      `, [
        Number(checkIn.id), employeeId, checkIn.similarity,
        checkIn.detection_probability, checkIn.checked_in_at
      ]);
    }

    for (const table of ['empleados', 'check_ins']) {
      await client.query(`
        SELECT setval(
          pg_get_serial_sequence('${table}', 'id'),
          COALESCE((SELECT MAX(id) FROM ${table}), 1),
          EXISTS(SELECT 1 FROM ${table})
        )
      `);
    }
    await client.query(
      'INSERT INTO migration_history (migration_key, details) VALUES ($1, $2)',
      [migrationKey, JSON.stringify({ employees: employees.length, checkIns: checkIns.length })]
    );
    await client.query('COMMIT');
    console.log(`✅ Migración SQLite → PostgreSQL: ${employees.length} empleados y ${checkIns.length} check-ins.`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    legacy.close();
  }
}

async function seedAdmin() {
  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD;
  const displayName = process.env.ADMIN_DISPLAY_NAME?.trim() || 'Administrador';

  if (!username || !password) {
    await database.query('DELETE FROM sessions');
    adminConfiguration.issue = 'missing_credentials';
    console.warn('⚠️ Administración deshabilitada: configura ADMIN_USERNAME y ADMIN_PASSWORD.');
    return;
  }
  if (password.length < 12) {
    await database.query('DELETE FROM sessions');
    adminConfiguration.issue = 'weak_password';
    console.warn('⚠️ Administración deshabilitada: ADMIN_PASSWORD debe tener al menos 12 caracteres.');
    return;
  }

  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1 FOR UPDATE");
    const admin = existing.rows[0];
    if (admin) {
      const passwordChanged = !verifyPassword(password, admin.password_hash);
      await client.query(
        'UPDATE users SET username = $1, display_name = $2, password_hash = $3 WHERE id = $4',
        [username, displayName, passwordChanged ? hashPassword(password) : admin.password_hash, admin.id]
      );
      if (passwordChanged || admin.username !== username) await client.query('DELETE FROM sessions WHERE user_id = $1', [admin.id]);
    } else {
      await client.query(`
        INSERT INTO users (username, password_hash, display_name, role)
        VALUES ($1, $2, $3, 'admin')
      `, [username, hashPassword(password), displayName]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  adminConfiguration.configured = true;
  adminConfiguration.issue = null;
}

await createSchema();
await applySchemaMigrations();
await migrateLegacySqlite();
await seedAdmin();
console.log('✅ Base de datos inicializada con PostgreSQL.');

export async function findAdminByUsername(username) {
  const result = await database.query(`
    SELECT * FROM users WHERE role = 'admin' AND LOWER(username) = LOWER($1) LIMIT 1
  `, [username]);
  return result.rows[0] || null;
}

export async function createSession(userId) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured()) return null;
  const now = Date.now();
  const token = sessionToken();
  const absoluteDeadline = now + SESSION_ABSOLUTE_MS;
  const idleDeadline = now + SESSION_IDLE_MS;
  await database.query('DELETE FROM sessions WHERE expires_at <= $1', [now]);
  const inserted = await database.query(`
    INSERT INTO sessions (token_hash, user_id, expires_at, absolute_expires_at, session_id)
    SELECT $1, id, $2, $3, $4 FROM users WHERE id = $5 AND role = 'admin'
  `, [hashSessionToken(token), idleDeadline, absoluteDeadline, sessionToken(), userId]);
  return inserted.rowCount ? sessionView(token, absoluteDeadline, idleDeadline, now) : null;
}

async function advanceSession(token, rotate) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured() || !validSessionToken(token)) return null;
  const now = Date.now();
  const replacement = rotate ? sessionToken() : token;
  // A single statement locks the session, checks policy, and replaces the token.
  // Concurrent attempts with the previous token cannot both refresh it.
  const result = await database.query(`
    WITH authorized AS (
      UPDATE sessions
      SET token_hash = $1, expires_at = LEAST(sessions.absolute_expires_at, GREATEST(sessions.expires_at, $2))
      FROM users
      WHERE sessions.token_hash = $3 AND sessions.expires_at > $4 AND sessions.absolute_expires_at > $4
        AND sessions.user_id = users.id AND users.role = 'admin'
      RETURNING users.*, sessions.expires_at, sessions.absolute_expires_at, sessions.session_id
    ), retired AS (
      INSERT INTO retired_admin_tokens (token_hash, session_id)
      SELECT $3, session_id FROM authorized WHERE $5::boolean
    )
    SELECT * FROM authorized
  `, [hashSessionToken(replacement), now + SESSION_IDLE_MS, hashSessionToken(token), now, rotate]);
  const row = result.rows[0];
  if (!row) return null;
  const user = publicUser(row);
  return rotate ? { ...sessionView(replacement, row.absolute_expires_at, row.expires_at, now), user } : user;
}

export async function getUserBySession(token) {
  return advanceSession(token, false);
}

export async function refreshSession(token) {
  return advanceSession(token, true);
}

export async function deleteSession(token) {
  if (!validSessionToken(token)) return;
  await database.query(`
    DELETE FROM sessions WHERE session_id IN (
      SELECT session_id FROM sessions WHERE token_hash = $1
      UNION SELECT session_id FROM retired_admin_tokens WHERE token_hash = $1
    )
  `, [hashSessionToken(token)]);
}

export async function createEmployee({ displayName, employeeCode, comprefaceSubject, comprefaceImageId }) {
  return createEmployeeWithIdempotency({ displayName, employeeCode, comprefaceSubject, comprefaceImageId });
}

export async function createEmployeeWithIdempotency({ displayName, employeeCode, comprefaceSubject, comprefaceImageId, idempotencyKey, actorUserId = null }) {
  if (idempotencyKey) {
    const existing = await database.query('SELECT id FROM empleados WHERE idempotency_key = $1 LIMIT 1', [idempotencyKey]);
    if (existing.rowCount) return getEmployeeById(existing.rows[0].id);
  }
  const result = await database.query(`
    INSERT INTO empleados (nombre_completo, legajo, compreface_subject, compreface_image_id, idempotency_key, created_by, updated_by)
    VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id
  `, [displayName, employeeCode, comprefaceSubject, comprefaceImageId, idempotencyKey || null, actorUserId]);
  await recordAudit({ actorUserId, action: 'employee.created', entityId: result.rows[0].id, details: { employeeCode } });
  return getEmployeeById(result.rows[0].id);
}

export async function listEmployees() {
  const result = await database.query(`
    ${employeeWithActivitySelect}
    GROUP BY empleados.id ORDER BY LOWER(empleados.nombre_completo)
  `);
  return result.rows.map(publicEmployee);
}

export async function listEmployeesPage({ search = '', active, sort = 'name', page = 1, pageSize = 20 } = {}) {
  const params = [];
  const clauses = [];
  if (search) { params.push(`%${search}%`); clauses.push(`(LOWER(nombre_completo) LIKE LOWER($${params.length}) OR LOWER(legajo) LIKE LOWER($${params.length}))`); }
  if (active === true || active === false) { params.push(active); clauses.push(`activo = $${params.length}`); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = sort === 'code' ? 'LOWER(legajo)' : sort === 'created' ? 'created_at' : 'LOWER(nombre_completo)';
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 20));
  const total = await database.query(`SELECT COUNT(*)::int AS total FROM empleados ${where}`, params);
  const rows = await database.query(`${employeeWithActivitySelect} ${where} GROUP BY empleados.id ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, safeSize, (safePage - 1) * safeSize]);
  return { page: safePage, pageSize: safeSize, total: total.rows[0].total, employees: rows.rows.map(publicEmployee) };
}

async function recordAudit({ actorUserId, action, entityId, details }) {
  await database.query('INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5)', [actorUserId || null, action, 'employee', entityId || null, JSON.stringify(details || {})]);
}

export async function getEmployeeBySubject(subject) {
  const result = await database.query(`
    ${employeeWithActivitySelect}
    WHERE empleados.compreface_subject = $1
    GROUP BY empleados.id LIMIT 1
  `, [subject]);
  return publicEmployee(result.rows[0]);
}

export async function getFaceDiagnostics() {
  const result = await database.query(`
    SELECT empleados.*, COUNT(check_ins.id) AS check_in_count,
      MAX(check_ins.checked_in_at) AS last_check_in_at
    FROM empleados LEFT JOIN check_ins ON check_ins.empleado_id = empleados.id
    GROUP BY empleados.id ORDER BY LOWER(empleados.nombre_completo)
  `);
  return result.rows.map((row) => ({
    employee: publicEmployee(row),
    imageId: row.compreface_image_id,
    subject: row.compreface_subject,
    synchronization: row.compreface_subject && row.compreface_image_id ? 'registered' : 'pending'
  }));
}

export async function getEmployeeById(id) {
  const result = await database.query(`
    ${employeeWithActivitySelect}
    WHERE empleados.id = $1
    GROUP BY empleados.id LIMIT 1
  `, [id]);
  return publicEmployee(result.rows[0]);
}

export async function updateEmployee({ id, displayName, employeeCode, actorUserId = null }) {
  const result = await database.query(`
    UPDATE empleados SET nombre_completo = $1, legajo = $2, updated_at = CURRENT_TIMESTAMP, updated_by = $4
    WHERE id = $3 RETURNING id
  `, [displayName, employeeCode, id, actorUserId]);
  if (result.rowCount) await recordAudit({ actorUserId, action: 'employee.updated', entityId: id, details: { employeeCode } });
  return result.rowCount ? getEmployeeById(id) : null;
}

export async function setEmployeeActive({ id, active, actorUserId = null }) {
  const result = await database.query(`UPDATE empleados SET activo = $1, deactivated_at = CASE WHEN $1 THEN NULL ELSE CURRENT_TIMESTAMP END, updated_at = CURRENT_TIMESTAMP, updated_by = $2 WHERE id = $3 RETURNING id`, [active, actorUserId, id]);
  if (result.rowCount) await recordAudit({ actorUserId, action: active ? 'employee.reactivated' : 'employee.deactivated', entityId: id });
  return result.rowCount ? getEmployeeById(id) : null;
}

export async function listAuditLog({ entityId, page = 1, pageSize = 50 } = {}) {
  const params = [];
  const where = entityId ? 'WHERE entity_type = \'employee\' AND entity_id = $1' : '';
  if (entityId) params.push(entityId);
  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 50));
  const offset = (Math.max(1, Number.parseInt(page, 10) || 1) - 1) * safeSize;
  const result = await database.query(`SELECT id, action, entity_type, entity_id, details, created_at FROM audit_log ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, safeSize, offset]);
  return result.rows.map((row) => ({ id: Number(row.id), action: row.action, entityType: row.entity_type, entityId: row.entity_id ? Number(row.entity_id) : null, details: row.details, createdAt: serializedDate(row.created_at) }));
}

// Return only the minimum fields needed to verify the current provider link.
export async function findAttendanceCandidate(subject) {
  const { rows } = await database.query(`
    SELECT id, compreface_image_id FROM empleados
    WHERE compreface_subject = $1 AND activo IS TRUE AND NULLIF(compreface_image_id,'') IS NOT NULL
  `, [subject]);
  return rows[0] ? { employeeId: rows[0].id, imageId: rows[0].compreface_image_id } : null;
}

function attendanceRow(row, employee) {
  if (!row || String(row.empleado_id) !== String(employee.id)) return null;
  return { eventRef: row.event_ref, displayName: employee.nombre_completo, checkedInAt: serializedDate(row.checked_in_at) };
}

async function attendanceTransaction(work) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout TO '3000ms'");
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export const faceOperationStore = createFaceOperationStore((work, lock = true) => attendanceTransaction(async (client) => {
  if (lock) await client.query('SELECT pg_advisory_xact_lock(1835971110)');
  const job = work();
  let step = job.next();
  while (!step.done) {
    let count = 0;
    const sql = step.value.sql.replace(/\?/g, () => '$' + (++count));
    step = job.next((await client.query(sql, step.value.args)).rows);
  }
  return step.value;
}));

export async function recordVerifiedCheckIn({ employeeId, subject, imageId, similarity, detectionProbability,
  idempotencyKey, kioskId, sessionDigest, signal }) {
  return attendanceTransaction(async (client) => {
    // All attendance paths lock the employee; deactivation/replacement UPDATEs take the same row lock.
    const { rows: employees } = await client.query(`
      SELECT id, nombre_completo FROM empleados WHERE id = $1 AND activo IS TRUE
        AND compreface_subject = $2 AND compreface_image_id = $3 FOR UPDATE
    `, [employeeId, subject, imageId]);
    if (!employees[0]) return null;

    // Enforced after any employee lock wait. Keeps the same authority until the event commits.
    const { rowCount: terminal } = await client.query(`
      SELECT id FROM kiosk_terminals WHERE id = $1 AND revoked_at IS NULL
        AND session_digest = $2 AND session_expires_at::timestamptz > clock_timestamp() FOR UPDATE
    `, [kioskId, sessionDigest]);
    if (!terminal || signal?.aborted) return null;
    const { rows: inserted } = await client.query(`
      INSERT INTO check_ins (empleado_id, similarity, detection_probability, idempotency_key, method, event_ref)
      VALUES ($1, $2, $3, $4, 'face', $5)
      ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `, [employeeId, similarity, detectionProbability, idempotencyKey, randomUUID()]);
    if (inserted[0]) return attendanceRow(inserted[0], employees[0]);
    const { rows: existing } = await client.query(`
      SELECT id, empleado_id, checked_in_at, event_ref FROM check_ins WHERE idempotency_key = $1 AND method = 'face'
    `, [idempotencyKey]);
    return attendanceRow(existing[0], employees[0]);
  });
}

export async function createManualCheckIn({ employeeId, reason, actorUserId, requestKey }) {
  const explanation = typeof reason === 'string' ? reason.trim() : '';
  if (!explanation || explanation.length > 240 || !Number.isSafeInteger(actorUserId) || actorUserId < 1) {
    throw Object.assign(new Error('invalid_manual_attendance'), { statusCode: 400 });
  }
  const key = requestKey ? `manual-v1:${actorUserId}:${requestKey}` : null;
  return attendanceTransaction(async (client) => {
    const { rowCount } = await client.query('SELECT id FROM empleados WHERE id = $1 AND activo IS TRUE FOR UPDATE', [employeeId]);
    if (!rowCount) return null;
    const { rows: [inserted] } = await client.query(`
      INSERT INTO check_ins (empleado_id, method, manual_reason, idempotency_key, event_ref)
      VALUES ($1, 'manual', $2, $3, $4) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `, [employeeId, explanation, key, randomUUID()]);
    const row = inserted ?? (await client.query(
      "SELECT id, empleado_id, manual_reason, checked_in_at, event_ref FROM check_ins WHERE idempotency_key=$1 AND method='manual'",
      [key])).rows[0];
    if (!inserted && (!row || Number(row.empleado_id) !== employeeId || row.manual_reason !== explanation)) {
      throw new AppError('INCOMPATIBLE_REQUEST','La referencia corresponde a otro ingreso manual.',409);
    }
    if (inserted) await client.query(`
      INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
      VALUES ($1, 'employee.manual_check_in', 'employee', $2, $3)
    `, [actorUserId, employeeId, JSON.stringify({ eventId: row.id })]);
    return { id: row.id, eventRef: row.event_ref, employeeId: Number(row.empleado_id), checkedInAt: serializedDate(row.checked_in_at) };
  });
}

export async function createCheckIn({ employeeId, similarity, detectionProbability, idempotencyKey }) {
  if (idempotencyKey) {
    const existing = await database.query('SELECT id, empleado_id, similarity, detection_probability, checked_in_at FROM check_ins WHERE idempotency_key = $1 LIMIT 1', [idempotencyKey]);
    if (existing.rowCount) {
      const row = existing.rows[0];
      return { id: Number(row.id), employeeId: Number(row.empleado_id), similarity: row.similarity, detectionProbability: row.detection_probability, checkedInAt: serializedDate(row.checked_in_at) };
    }
  }
  const result = await database.query(`
    INSERT INTO check_ins (empleado_id, similarity, detection_probability, idempotency_key)
    VALUES ($1, $2, $3, $4)
    RETURNING id, empleado_id, similarity, detection_probability, checked_in_at
  `, [employeeId, similarity ?? null, detectionProbability ?? null, idempotencyKey || null]);
  const row = result.rows[0];
  return {
    id: Number(row.id),
    employeeId: Number(row.empleado_id),
    similarity: row.similarity,
    detectionProbability: row.detection_probability,
    checkedInAt: serializedDate(row.checked_in_at)
  };
}

export async function getDashboardStats() {
  const [totalsResult, dailyResult, activityResult, recentResult] = await Promise.all([
    database.query(`
      SELECT
        (SELECT COUNT(*) FROM empleados) AS employees,
        (SELECT COUNT(*) FROM check_ins) AS check_ins,
        (SELECT COUNT(*) FROM check_ins WHERE (checked_in_at AT TIME ZONE 'UTC')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date) AS today_check_ins,
        (SELECT COUNT(DISTINCT empleado_id) FROM check_ins WHERE (checked_in_at AT TIME ZONE 'UTC')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date) AS today_employees
    `),
    database.query(`
      SELECT (checked_in_at AT TIME ZONE 'UTC')::date::text AS day, COUNT(*) AS count
      FROM check_ins
      WHERE (checked_in_at AT TIME ZONE 'UTC')::date >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - 6
      GROUP BY day ORDER BY day
    `),
    database.query(`
      SELECT empleados.id, empleados.nombre_completo AS display_name,
        empleados.legajo AS employee_code, COUNT(check_ins.id) AS count,
        MAX(check_ins.checked_in_at) AS last_check_in_at
      FROM empleados LEFT JOIN check_ins ON check_ins.empleado_id = empleados.id
      GROUP BY empleados.id ORDER BY count DESC, LOWER(empleados.nombre_completo)
    `),
    database.query(`
      SELECT check_ins.id, check_ins.checked_in_at, check_ins.similarity,
        empleados.id AS employee_id, empleados.nombre_completo AS display_name,
        empleados.legajo AS employee_code
      FROM check_ins JOIN empleados ON empleados.id = check_ins.empleado_id
      ORDER BY check_ins.checked_in_at DESC, check_ins.id DESC LIMIT 10
    `)
  ]);

  const totals = totalsResult.rows[0];
  const dailyByDate = new Map(dailyResult.rows.map((row) => [row.day, Number(row.count)]));
  const dailyCheckIns = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - (6 - index));
    const day = date.toISOString().slice(0, 10);
    return { day, count: dailyByDate.get(day) || 0 };
  });

  return {
    totals: {
      employees: Number(totals.employees),
      checkIns: Number(totals.check_ins),
      todayCheckIns: Number(totals.today_check_ins),
      todayEmployees: Number(totals.today_employees)
    },
    dailyCheckIns,
    employeeActivity: activityResult.rows.map((row) => ({
      employeeId: Number(row.id), displayName: row.display_name,
      employeeCode: row.employee_code, count: Number(row.count),
      lastCheckInAt: row.last_check_in_at ? serializedDate(row.last_check_in_at) : null
    })),
    recentCheckIns: recentResult.rows.map((row) => ({
      id: Number(row.id), checkedInAt: serializedDate(row.checked_in_at),
      similarity: row.similarity, employeeId: Number(row.employee_id),
      displayName: row.display_name, employeeCode: row.employee_code
    }))
  };
}

function reportWindow({ from, to }) {
  const params = [];
  const clauses = [];
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { params.push(from); clauses.push(`(checked_in_at AT TIME ZONE 'UTC')::date >= $${params.length}`); }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { params.push(to); clauses.push(`(checked_in_at AT TIME ZONE 'UTC')::date <= $${params.length}`); }
  return { params, where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '' };
}

export async function listCheckIns({ from, to, employeeId, page = 1, pageSize = 20 } = {}) {
  const window = reportWindow({ from, to });
  const clauses = window.where ? [window.where.replace(/^WHERE /, '')] : [];
  if (Number.isInteger(employeeId) && employeeId > 0) { window.params.push(employeeId); clauses.push(`check_ins.empleado_id = $${window.params.length}`); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 20));
  const count = await database.query(`SELECT COUNT(*)::int AS total FROM check_ins ${where}`, window.params);
  const offset = (safePage - 1) * safeSize;
  const data = await database.query(`
    SELECT check_ins.id, check_ins.checked_in_at, check_ins.similarity, check_ins.detection_probability, check_ins.method,
      empleados.id AS employee_id, empleados.nombre_completo AS display_name, empleados.legajo AS employee_code
    FROM check_ins JOIN empleados ON empleados.id = check_ins.empleado_id
    ${where} ORDER BY check_ins.checked_in_at DESC, check_ins.id DESC
    LIMIT $${window.params.length + 1} OFFSET $${window.params.length + 2}
  `, [...window.params, safeSize, offset]);
  return {
    page: safePage, pageSize: safeSize, total: count.rows[0].total,
    items: data.rows.map((row) => ({ id: Number(row.id), checkedInAt: serializedDate(row.checked_in_at), similarity: row.similarity, detectionProbability: row.detection_probability, method: row.method || null, employeeId: Number(row.employee_id), displayName: row.display_name, employeeCode: row.employee_code }))
  };
}

export async function getDashboardReport(filters = {}) {
  const base = await getDashboardStats();
  const window = reportWindow(filters);
  const employeeClause = Number.isInteger(filters.employeeId) && filters.employeeId > 0 ? ` AND check_ins.empleado_id = $${window.params.length + 1}` : '';
  const params = Number.isInteger(filters.employeeId) && filters.employeeId > 0 ? [...window.params, filters.employeeId] : window.params;
  const period = ['day', 'week', 'month', 'range'].includes(filters.period) ? filters.period : 'week';
  const periodClause = period === 'month' ? " AND (checked_in_at AT TIME ZONE 'UTC')::date >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - 29" : period === 'day' ? " AND (checked_in_at AT TIME ZONE 'UTC')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date" : period === 'range' ? '' : " AND (checked_in_at AT TIME ZONE 'UTC')::date >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - 6";
  const metrics = await database.query(`
    SELECT COUNT(*)::int AS check_ins,
      COUNT(DISTINCT empleado_id)::int AS active_employees,
      COUNT(*) FILTER (WHERE (checked_in_at AT TIME ZONE 'UTC')::time > $${params.length + 1}::time)::int AS late_check_ins,
      COUNT(DISTINCT empleado_id) FILTER (WHERE id IN (SELECT MIN(first.id) FROM check_ins first GROUP BY first.empleado_id))::int AS first_entries
    FROM check_ins ${window.where}${employeeClause}
  `, [...params, process.env.WORKDAY_START || '09:00']);
  const totalEmployees = await database.query('SELECT COUNT(*)::int AS total FROM empleados');
  const chart = await database.query(`SELECT (checked_in_at AT TIME ZONE 'UTC')::date::text AS day, COUNT(*)::int AS count FROM check_ins WHERE 1=1 ${periodClause}${window.where ? ` AND ${window.where.replace(/^WHERE /, '')}` : ''}${employeeClause} GROUP BY day ORDER BY day`, params);
  const active = Number(metrics.rows[0].active_employees || 0);
  return { ...base, report: { firstEntries: Number(metrics.rows[0].first_entries || 0), lateCheckIns: Number(metrics.rows[0].late_check_ins || 0), activeEmployees: active, absences: Math.max(0, Number(totalEmployees.rows[0].total) - active), checkIns: Number(metrics.rows[0].check_ins || 0), period: { from: filters.from || null, to: filters.to || null, type: period }, chart: chart.rows.map((row) => ({ day: row.day, count: Number(row.count) })) } };
}

export async function checkDatabaseConnection() {
  await database.query('SELECT 1');
  return databaseDriver;
}

export async function closeDatabase() {
  await database.end();
}

export const kioskStore = await createKioskStore(database, true);
