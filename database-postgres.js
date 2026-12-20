import 'dotenv/config';
import { assertAttendanceScores, attendanceRuleVersion, auditView } from './src/data-integrity.js';
import { createReportStore } from './src/report-store.js';
import { reportConfiguration } from './src/report-period.js';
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
    role: row.role,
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
    AND NOT EXISTS (SELECT 1 FROM attendance_voids v WHERE v.check_in_id=check_ins.id)
`;

async function createSchema(client) {
  await client.query(`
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

async function applySchemaMigrations(client) {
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
    ['schema_v8_report_order', async (client) => {
      await client.query('CREATE INDEX IF NOT EXISTS idx_check_ins_report_order ON check_ins(checked_in_at DESC,id DESC)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_check_ins_report_employee ON check_ins(empleado_id,checked_in_at DESC,id DESC)');
    }],
    ['schema_v7_face_operations', async (client) => {
      await client.query(faceOperationSchema);
    }],
    ['schema_v5_attendance_identity', async (client) => {
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS method TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS manual_reason TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS event_ref TEXT');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_event_ref ON check_ins(event_ref) WHERE event_ref IS NOT NULL');
    }],
    ['schema_v9_data_integrity', async (client) => {
      // A collision isn't proof that either credential is safe to remove.
      const duplicateNames = await client.query(`SELECT 1 FROM users WHERE username IS NOT NULL
        GROUP BY LOWER(username) HAVING COUNT(*)>1 LIMIT 1`);
      if (duplicateNames.rowCount) throw new Error('Migración detenida: hay usuarios con nombres equivalentes. Revisá las cuentas existentes.');
      await client.query("CREATE UNIQUE INDEX users_username_folded ON users (LOWER(username)) WHERE username IS NOT NULL");
      await client.query(`
        ALTER TABLE empleados ALTER COLUMN compreface_subject DROP NOT NULL;
        UPDATE empleados SET deactivated_at=NULL WHERE activo AND deactivated_at IS NOT NULL;
        UPDATE empleados SET deactivated_at=updated_at WHERE NOT activo AND deactivated_at IS NULL;
        ALTER TABLE empleados ADD CONSTRAINT employee_active_timestamp
          CHECK (activo = (deactivated_at IS NULL));
        ALTER TABLE empleados ADD CONSTRAINT employee_face_pair
          CHECK (compreface_image_id IS NULL OR NULLIF(compreface_subject,'') IS NOT NULL) NOT VALID;
        ALTER TABLE check_ins DROP CONSTRAINT check_ins_empleado_id_fkey;
        ALTER TABLE check_ins ADD CONSTRAINT check_ins_empleado_id_fkey FOREIGN KEY(empleado_id) REFERENCES empleados(id) ON DELETE RESTRICT;
        ALTER TABLE check_ins ADD COLUMN kiosk_id TEXT, ADD COLUMN rule_version TEXT;
        ALTER TABLE check_ins ADD CONSTRAINT check_ins_scores_range CHECK (
          (similarity IS NULL OR similarity BETWEEN 0 AND 1) AND
          (detection_probability IS NULL OR detection_probability BETWEEN 0 AND 1)) NOT VALID;
        CREATE TABLE attendance_voids (
          check_in_id BIGINT PRIMARY KEY REFERENCES check_ins(id) ON DELETE RESTRICT,
          actor_user_id BIGINT NOT NULL REFERENCES users(id),
          reason TEXT NOT NULL CHECK (LENGTH(reason) BETWEEN 1 AND 240),
          created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp())
        );
        CREATE INDEX idx_audit_log_entity_recent ON audit_log(entity_type,entity_id,created_at DESC,id DESC);
        DROP INDEX IF EXISTS idx_empleados_compreface_subject;
      `);
      // Old installations may only have the partial index. Drop only the named
      // migration index when an independent full UNIQUE constraint exists.
      for (const table of ['empleados','check_ins']) {
        const {rowCount} = await client.query(`SELECT 1 FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND c.conkey=ARRAY[a.attnum]
          WHERE c.conrelid=$1::regclass AND c.contype='u' AND a.attname='idempotency_key'`,[table]);
        if (rowCount) await client.query(`DROP INDEX IF EXISTS idx_${table}_idempotency_key`);
      }
      const {rows:[legacyUsers]} = await client.query(`
        SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM empleados e WHERE e.legajo=u.employee_code
            AND e.compreface_subject IS NOT DISTINCT FROM u.compreface_subject
            AND e.compreface_image_id IS NOT DISTINCT FROM u.compreface_image_id))::int AS matching
        FROM users u WHERE role='employee'
      `);
      return {legacyUsers:{matching:legacyUsers.matching,requiresReview:legacyUsers.total-legacyUsers.matching}};
    }]
  ];
  for (const [migrationKey, apply] of migrations) {
    const existing = await client.query('SELECT 1 FROM migration_history WHERE migration_key = $1 LIMIT 1', [migrationKey]);
    if (existing.rowCount) continue;
    const details = await apply(client);
    await client.query('INSERT INTO migration_history (migration_key, details) VALUES ($1, $2)', [migrationKey, JSON.stringify({version:migrationKey,...details})]);
  }
}

function sqliteTableExists(legacy, tableName) {
  return Boolean(legacy.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1
  `).get(tableName));
}

async function migrateLegacySqlite(client) {
  if (legacyDatabasePath === ':memory:' || !fs.existsSync(legacyDatabasePath)) return;
  const migrated = await client.query(
    "SELECT 1 FROM migration_history WHERE migration_key IN ('legacy_sqlite_v1','legacy_sqlite_v2')"
  );
  if (migrated.rowCount) return;

  await client.query('LOCK TABLE empleados,check_ins IN SHARE ROW EXCLUSIVE MODE');
  const legacy = new DatabaseSync(legacyDatabasePath, { readOnly: true });
  const counts = { employees: {inserted:0, skipped:0, ambiguous:0}, checkIns: {inserted:0, skipped:0, ambiguous:0} };
  try {
    legacy.exec('BEGIN');
    if (sqliteTableExists(legacy,'attendance_voids') && legacy.prepare('SELECT 1 FROM attendance_voids LIMIT 1').get()) {
      throw new Error('La fuente SQLite contiene ajustes de asistencia. Deben migrarse junto con la auditoría mediante un procedimiento validado.');
    }
    const employees = sqliteTableExists(legacy,'empleados') ? legacy.prepare('SELECT * FROM empleados ORDER BY id').all() : [];
    const marks = sqliteTableExists(legacy,'check_ins') ? legacy.prepare('SELECT * FROM check_ins ORDER BY id').all() : [];
    const employeeIdMap = new Map();
    const ambiguous = new Set();
    for (const employee of employees) {
      const {id, nombre_completo:name, legajo:code, compreface_subject:subject, compreface_image_id:image} = employee;
      if (!name || !code || (!subject && image)) { counts.employees.ambiguous++; ambiguous.add(id); continue; }
      const active = employee.activo !== 0;
      const {rows: matches} = await client.query(
        'SELECT id,legajo,compreface_subject,compreface_image_id,activo FROM empleados WHERE id=$1 OR legajo=$2 OR compreface_subject=$3',
        [id,code,subject]);
      if (matches.length) {
        const [match] = matches;
        if (matches.length === 1 && match.legajo === code && match.compreface_subject === subject && match.compreface_image_id === image && match.activo === active &&
            (subject != null || Number(match.id) === id)) {
          employeeIdMap.set(id,match.id);
          counts.employees.skipped++;
        } else { ambiguous.add(id); counts.employees.ambiguous++; }
        continue;
      }
      const updated = employee.updated_at || employee.created_at;
      await client.query(`INSERT INTO empleados(id,nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,activo,deactivated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,name,code,subject,image,employee.created_at,updated,active,
        active ? null : employee.deactivated_at || updated]);
      employeeIdMap.set(id,id);
      counts.employees.inserted++;
    }
    for (const mark of marks) {
      const employeeId = employeeIdMap.get(mark.empleado_id);
      if (!employeeId) { counts.checkIns[ambiguous.has(mark.empleado_id) ? 'ambiguous' : 'skipped']++; continue; }
      const {id,similarity,detection_probability:probability,checked_in_at:instant,
        method=null, manual_reason=null,event_ref=null,idempotency_key=null,kiosk_id=null,rule_version=null} = mark;
      if ([similarity,probability].some(value => value!=null && (!Number.isFinite(value) || value<0 || value>1))) {
        counts.checkIns.ambiguous++; continue;
      }
      const {rowCount} = await client.query(`INSERT INTO check_ins
        (id,empleado_id,similarity,detection_probability,checked_in_at,method,manual_reason,event_ref,idempotency_key,kiosk_id,rule_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [id,employeeId,similarity,probability,instant,method,manual_reason,event_ref,idempotency_key,kiosk_id,rule_version]);
      if (rowCount) counts.checkIns.inserted++;
      else {
        const exact = await client.query(`SELECT 1 FROM check_ins WHERE id=$1 AND empleado_id=$2 AND checked_in_at=$3
          AND similarity IS NOT DISTINCT FROM $4 AND detection_probability IS NOT DISTINCT FROM $5
          AND method IS NOT DISTINCT FROM $6 AND event_ref IS NOT DISTINCT FROM $7 AND idempotency_key IS NOT DISTINCT FROM $8
          AND manual_reason IS NOT DISTINCT FROM $9 AND kiosk_id IS NOT DISTINCT FROM $10 AND rule_version IS NOT DISTINCT FROM $11`,
          [id,employeeId,instant,similarity,probability,method,event_ref,idempotency_key,manual_reason,kiosk_id,rule_version]);
        counts.checkIns[exact.rowCount ? 'skipped' : 'ambiguous']++;
      }
    }

    for (const table of ['empleados','check_ins']) {
      if (!counts[table==='empleados' ? 'employees' : 'checkIns'].inserted) continue;
      await client.query(`SELECT setval(pg_get_serial_sequence('${table}','id'),
        GREATEST((SELECT last_value FROM ${table}_id_seq),(SELECT MAX(id) FROM ${table})))`);
    }
    await client.query('INSERT INTO migration_history(migration_key,details) VALUES ($1,$2)',
      ['legacy_sqlite_v2', JSON.stringify(counts)]);
    console.log('Migración SQLite → PostgreSQL:',JSON.stringify(counts));
  } finally { legacy.close(); }
}

async function seedAdmin(client) {
  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD;
  const displayName = process.env.ADMIN_DISPLAY_NAME?.trim() || 'Administrador';

  if (!username || !password) {
    await client.query('DELETE FROM sessions');
    adminConfiguration.issue = 'missing_credentials';
    console.warn('⚠️ Administración deshabilitada: configura ADMIN_USERNAME y ADMIN_PASSWORD.');
    return;
  }
  if (password.length < 12) {
    await client.query('DELETE FROM sessions');
    adminConfiguration.issue = 'weak_password';
    console.warn('⚠️ Administración deshabilitada: ADMIN_PASSWORD debe tener al menos 12 caracteres.');
    return;
  }

  const existing = await client.query("SELECT id,username,password_hash FROM users WHERE role = 'admin' ORDER BY id LIMIT 1 FOR UPDATE");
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
  adminConfiguration.configured = true;
  adminConfiguration.issue = null;
}

const startup = await database.connect();
try {
  await startup.query('BEGIN');
  await startup.query('SELECT pg_advisory_xact_lock(1178682181, 1802072180)');
  await createSchema(startup);
  await applySchemaMigrations(startup);
  await migrateLegacySqlite(startup);
  await seedAdmin(startup);
  await startup.query('COMMIT');
} catch (error) {
  await startup.query('ROLLBACK');
  throw error;
} finally { startup.release(); }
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

export async function createEmployeeWithIdempotency({ displayName, employeeCode, comprefaceSubject = null,
  comprefaceImageId = null, idempotencyKey, actorUserId = null }) {
  const id = await attendanceTransaction(async client => {
    const {rows:[created]} = await client.query(`
      INSERT INTO empleados (nombre_completo,legajo,compreface_subject,compreface_image_id,idempotency_key,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$6) ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id
    `,[displayName,employeeCode,comprefaceSubject,comprefaceImageId,idempotencyKey || null,actorUserId]);
    if (created) {
      await recordAudit({actorUserId,action:'employee.created',entityId:created.id},client);
      return created.id;
    }
    const {rows:[existing]} = await client.query('SELECT id FROM empleados WHERE idempotency_key=$1',[idempotencyKey]);
    return existing.id;
  });
  return getEmployeeById(id);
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

async function recordAudit({ actorUserId, action, entityId, details }, client = database) {
  await client.query('INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5)', [actorUserId || null, action, 'employee', entityId || null, JSON.stringify(details || {})]);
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
    AND NOT EXISTS (SELECT 1 FROM attendance_voids v WHERE v.check_in_id=check_ins.id)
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
  const found = await attendanceTransaction(async client => {
    const {rows:[current]} = await client.query('SELECT nombre_completo,legajo FROM empleados WHERE id=$1 FOR UPDATE',[id]);
    if (!current) return false;
    const fields = [current.nombre_completo !== displayName && 'nombre', current.legajo !== employeeCode && 'legajo'].filter(Boolean);
    if (!fields.length) return true;
    await client.query(`UPDATE empleados SET nombre_completo=$1,legajo=$2,updated_at=CURRENT_TIMESTAMP,updated_by=$4 WHERE id=$3`,
      [displayName,employeeCode,id,actorUserId]);
    await recordAudit({ actorUserId, action:'employee.updated',entityId:id,details:{fields} },client);
    return true;
  });
  return found ? getEmployeeById(id) : null;
}

export async function setEmployeeActive({ id, active, actorUserId = null }) {
  const found = await attendanceTransaction(async client => {
    const changed = await client.query(`UPDATE empleados SET activo=$1,deactivated_at=CASE WHEN $1 THEN NULL ELSE CURRENT_TIMESTAMP END,
      updated_at=CURRENT_TIMESTAMP,updated_by=$2 WHERE id=$3 AND activo<>$1 RETURNING id`,[active,actorUserId,id]);
    if (changed.rowCount) await recordAudit({actorUserId,action:active ? 'employee.reactivated' : 'employee.deactivated',entityId:id},client);
    return changed.rowCount || (await client.query('SELECT 1 FROM empleados WHERE id=$1',[id])).rowCount;
  });
  return found ? getEmployeeById(id) : null;
}

export async function listAuditLog({ entityId, page = 1, pageSize = 50 } = {}) {
  const params = entityId ? [entityId] : [];
  const where = entityId ? "WHERE a.entity_type='employee' AND a.entity_id=$1" : '';
  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 50));
  const offset = (Math.max(1, Number.parseInt(page, 10) || 1) - 1) * safeSize;
  const {rows} = await database.query(`SELECT a.*,u.display_name AS actor_name FROM audit_log a LEFT JOIN users u ON a.actor_user_id=u.id
    ${where} ORDER BY a.created_at DESC,a.id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`, [...params,safeSize,offset]);
  return rows.map(row=>auditView(row,serializedDate(row.created_at)));
}

export async function voidCheckIn({id, reason, actorUserId}) {
  return attendanceTransaction(async client => {
    const {rows:[mark]} = await client.query('SELECT id,empleado_id,checked_in_at,method FROM check_ins WHERE id=$1 FOR UPDATE',[id]);
    if (!mark) return null;
    const {rows:[saved]} = await client.query(`INSERT INTO attendance_voids(check_in_id,actor_user_id,reason)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING created_at`,[id,actorUserId,reason]);
    if (!saved) throw new AppError('ALREADY_VOIDED','La marcación ya tiene una anulación.',409);
    await recordAudit({ actorUserId,action:'employee.check_in_voided',entityId:mark.empleado_id,
      details:{eventId:id,checkedInAt:serializedDate(mark.checked_in_at),method:mark.method,reason} },client);
    return {id,status:'voided',voidedAt:serializedDate(saved.created_at)};
  });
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
  assertAttendanceScores(similarity,detectionProbability);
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
      INSERT INTO check_ins (empleado_id, similarity, detection_probability, idempotency_key, method, event_ref, kiosk_id, rule_version)
      VALUES ($1, $2, $3, $4, 'face', $5, $6, $7)
      ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `, [employeeId, similarity, detectionProbability, idempotencyKey, randomUUID(), kioskId, attendanceRuleVersion]);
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
  assertAttendanceScores(similarity,detectionProbability);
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

reportConfiguration(); // Fail fast rather than silently using UTC for a misconfigured site.
export const attendanceReports = createReportStore(async work => {
  const client = await database.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '20s'");
    const job=work();
    let step=job.next();
    while (!step.done) {
      let count=0;
      const sql=step.value.sql.replace(/\?/g,()=>'$'+(++count));
      step=job.next((await client.query(sql,step.value.args)).rows);
    }
    await client.query('COMMIT');
    return step.value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
},'postgres');

export async function checkDatabaseConnection() {
  await database.query('SELECT 1');
  return databaseDriver;
}

export async function closeDatabase() {
  await database.end();
}

export const kioskStore = await createKioskStore(database, true);
