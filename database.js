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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDataDirectory = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const configuredPath = process.env.DATABASE_PATH || path.join(defaultDataDirectory, 'faceapp.sqlite');

if (configuredPath !== ':memory:') {
  fs.mkdirSync(path.dirname(path.resolve(configuredPath)), { recursive: true });
}

const database = new DatabaseSync(configuredPath);
database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
if (configuredPath !== ':memory:') {
  database.exec('PRAGMA journal_mode = WAL');
}

database.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password_hash TEXT,
    display_name TEXT NOT NULL,
    employee_code TEXT UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
    compreface_subject TEXT UNIQUE,
    compreface_image_id TEXT,
    activo INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER,
    updated_by INTEGER,
    deactivated_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (
      (role = 'admin' AND username IS NOT NULL AND password_hash IS NOT NULL)
      OR
      (role = 'employee' AND password_hash IS NULL)
    )
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS empleados (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre_completo TEXT NOT NULL,
    legajo TEXT NOT NULL UNIQUE,
    compreface_subject TEXT NOT NULL UNIQUE,
    compreface_image_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS check_ins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    empleado_id INTEGER NOT NULL REFERENCES empleados(id) ON DELETE CASCADE,
    similarity REAL,
    detection_probability REAL,
    checked_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_check_ins_empleado_id ON check_ins(empleado_id);
  CREATE INDEX IF NOT EXISTS idx_check_ins_checked_in_at ON check_ins(checked_in_at);
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id INTEGER,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id INTEGER,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// The previous schema had no evidence of an absolute issuance deadline.
database.exec('BEGIN IMMEDIATE');
try {
  const sessionColumns = database.prepare('PRAGMA table_info(sessions)').all();
  if (!sessionColumns.some(({ name }) => name === 'absolute_expires_at')) {
    database.exec('ALTER TABLE sessions ADD COLUMN absolute_expires_at INTEGER');
    database.exec('DELETE FROM sessions');
  }
  if (!sessionColumns.some(({ name }) => name === 'session_id')) {
    database.exec('ALTER TABLE sessions ADD COLUMN session_id TEXT');
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
    CREATE TABLE IF NOT EXISTS retired_admin_tokens (
      token_hash TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_retired_admin_tokens_session ON retired_admin_tokens(session_id);
  `);
  database.exec('COMMIT');
} catch (error) {
  database.exec('ROLLBACK');
  throw error;
}

const employeeColumns = new Set(database.prepare('PRAGMA table_info(empleados)').all().map((column) => column.name));
for (const column of [
  ['activo', 'INTEGER NOT NULL DEFAULT 1'],
  ['created_by', 'INTEGER'],
  ['updated_by', 'INTEGER'],
  ['deactivated_at', 'TEXT']
]) {
  if (!employeeColumns.has(column[0])) database.exec(`ALTER TABLE empleados ADD COLUMN ${column[0]} ${column[1]}`);
}

const attendanceColumns = new Set(database.prepare('PRAGMA table_info(check_ins)').all().map(({ name }) => name));
for (const name of ['idempotency_key', 'method', 'manual_reason', 'event_ref']) {
  if (!attendanceColumns.has(name)) database.exec(`ALTER TABLE check_ins ADD COLUMN ${name} TEXT`);
}
database.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_idempotency_key ON check_ins(idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_event_ref ON check_ins(event_ref) WHERE event_ref IS NOT NULL;
`);

// Move employees created by older versions into their dedicated table.
database.exec(`
  INSERT OR IGNORE INTO empleados (
    nombre_completo, legajo, compreface_subject, compreface_image_id, created_at
  )
  SELECT display_name, employee_code, compreface_subject, compreface_image_id, created_at
  FROM users
  WHERE role = 'employee'
    AND employee_code IS NOT NULL
    AND compreface_subject IS NOT NULL;
`);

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

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    employeeCode: row.employee_code,
    role: row.role,
    comprefaceSubject: row.compreface_subject,
    comprefaceImageId: row.compreface_image_id || null,
    createdAt: row.created_at
  };
}

function publicEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayName: row.nombre_completo,
    employeeCode: row.legajo,
    role: 'employee',
    active: row.activo !== 0,
    comprefaceSubject: row.compreface_subject,
    comprefaceImageId: row.compreface_image_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    checkInCount: Number(row.check_in_count || 0),
    lastCheckInAt: row.last_check_in_at || null
  };
}

const employeeWithActivitySelect = `
  SELECT
    empleados.*,
    COUNT(check_ins.id) AS check_in_count,
    MAX(check_ins.checked_in_at) AS last_check_in_at
  FROM empleados
  LEFT JOIN check_ins ON check_ins.empleado_id = empleados.id
`;

export const adminConfiguration = {
  configured: false,
  issue: null
};

function seedAdmin() {
  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD;
  const displayName = process.env.ADMIN_DISPLAY_NAME?.trim() || 'Administrador';

  if (!username || !password) {
    database.exec('DELETE FROM sessions');
    adminConfiguration.issue = 'missing_credentials';
    console.warn('⚠️ Administración deshabilitada: configura ADMIN_USERNAME y ADMIN_PASSWORD en el entorno.');
    return;
  }

  if (password.length < 12) {
    database.exec('DELETE FROM sessions');
    adminConfiguration.issue = 'weak_password';
    console.warn('⚠️ Administración deshabilitada: ADMIN_PASSWORD debe tener al menos 12 caracteres.');
    return;
  }

  database.exec('BEGIN IMMEDIATE');
  try {
    const existingAdmin = database.prepare("SELECT * FROM users WHERE role = 'admin' LIMIT 1").get();
    if (existingAdmin) {
      const passwordChanged = !verifyPassword(password, existingAdmin.password_hash);
      database.prepare(`
        UPDATE users SET username = ?, display_name = ?, password_hash = ? WHERE id = ?
      `).run(
        username,
        displayName,
        passwordChanged ? hashPassword(password) : existingAdmin.password_hash,
        existingAdmin.id
      );
      if (passwordChanged || existingAdmin.username !== username) {
        database.prepare('DELETE FROM sessions WHERE user_id = ?').run(existingAdmin.id);
      }
    } else {
      database.prepare(`
        INSERT INTO users (username, password_hash, display_name, role)
        VALUES (?, ?, ?, 'admin')
      `).run(username, hashPassword(password), displayName);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  adminConfiguration.configured = true;
  adminConfiguration.issue = null;
}

seedAdmin();

export function findAdminByUsername(username) {
  return database.prepare(`
    SELECT * FROM users
    WHERE role = 'admin' AND username = ? COLLATE NOCASE
    LIMIT 1
  `).get(username);
}

export function createSession(userId) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured()) return null;
  const now = Date.now();
  database.prepare('DELETE FROM sessions WHERE CAST(expires_at AS INTEGER) <= ?').run(now);
  const token = sessionToken();
  const absoluteDeadline = now + SESSION_ABSOLUTE_MS;
  const idleDeadline = now + SESSION_IDLE_MS;
  const inserted = database.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, absolute_expires_at, session_id)
    SELECT ?, id, ?, ?, ? FROM users WHERE id = ? AND role = 'admin'
  `).run(hashSessionToken(token), idleDeadline, absoluteDeadline, sessionToken(), userId);
  return inserted.changes ? sessionView(token, absoluteDeadline, idleDeadline, now) : null;
}

function advanceSession(token, rotate) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured() || !validSessionToken(token)) return null;
  const replacement = rotate ? sessionToken() : token;
  const previousHash = hashSessionToken(token);
  if (rotate) database.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    const updated = database.prepare(`
      UPDATE sessions
      SET token_hash = ?, expires_at = MIN(absolute_expires_at, MAX(CAST(expires_at AS INTEGER), ?))
      WHERE token_hash = ? AND CAST(expires_at AS INTEGER) > ? AND absolute_expires_at > ?
        AND EXISTS (SELECT 1 FROM users WHERE users.id = user_id AND role = 'admin')
      RETURNING user_id, expires_at, absolute_expires_at, session_id
    `).get(hashSessionToken(replacement), now + SESSION_IDLE_MS, previousHash, now, now);
    const user = updated
      ? publicUser(database.prepare("SELECT * FROM users WHERE id = ? AND role = 'admin'").get(updated.user_id))
      : null;
    if (rotate) {
      // A predecessor may revoke its lineage, but can no longer authenticate.
      if (user) database.prepare('INSERT INTO retired_admin_tokens (token_hash, session_id) VALUES (?, ?)')
        .run(previousHash, updated.session_id);
      database.exec('COMMIT');
    }
    if (!user) return null;
    return rotate ? { ...sessionView(replacement, updated.absolute_expires_at, updated.expires_at, now), user } : user;
  } catch (error) {
    if (rotate) database.exec('ROLLBACK');
    throw error;
  }
}

export function getUserBySession(token) {
  return advanceSession(token, false);
}

export function refreshSession(token) {
  return advanceSession(token, true);
}

export function deleteSession(token) {
  if (!validSessionToken(token)) return;
  const digest = hashSessionToken(token);
  database.prepare(`
    DELETE FROM sessions WHERE session_id IN (
      SELECT session_id FROM sessions WHERE token_hash = ?
      UNION SELECT session_id FROM retired_admin_tokens WHERE token_hash = ?
    )
  `).run(digest, digest);
}

export function createEmployee({ displayName, employeeCode, comprefaceSubject, comprefaceImageId }) {
  const result = database.prepare(`
    INSERT INTO empleados (
      nombre_completo, legajo, compreface_subject, compreface_image_id
    ) VALUES (?, ?, ?, ?)
  `).run(displayName, employeeCode, comprefaceSubject, comprefaceImageId);
  return getEmployeeById(result.lastInsertRowid);
}

export function listEmployees() {
  return database.prepare(`
    ${employeeWithActivitySelect}
    GROUP BY empleados.id
    ORDER BY empleados.nombre_completo COLLATE NOCASE
  `).all().map(publicEmployee);
}

export function listEmployeesPage({ search = '', active, sort = 'name', page = 1, pageSize = 20 } = {}) {
  const clauses = [];
  const params = [];
  if (search) { clauses.push('(LOWER(nombre_completo) LIKE LOWER(?) OR LOWER(legajo) LIKE LOWER(?))'); params.push(`%${search}%`, `%${search}%`); }
  if (active === true || active === false) { clauses.push('activo = ?'); params.push(active ? 1 : 0); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = database.prepare(`SELECT COUNT(*) AS total FROM empleados ${where}`).get(...params).total;
  const order = sort === 'code' ? 'legajo COLLATE NOCASE' : sort === 'created' ? 'created_at' : 'nombre_completo COLLATE NOCASE';
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1); const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 20));
  const rows = database.prepare(`${employeeWithActivitySelect} ${where} GROUP BY empleados.id ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, safeSize, (safePage - 1) * safeSize);
  return { page: safePage, pageSize: safeSize, total: Number(total), employees: rows.map(publicEmployee) };
}

export function setEmployeeActive({ id, active }) {
  const result = database.prepare('UPDATE empleados SET activo = ?, deactivated_at = CASE WHEN ? THEN NULL ELSE CURRENT_TIMESTAMP END, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(active ? 1 : 0, active ? 1 : 0, id);
  if (result.changes) database.prepare('INSERT INTO audit_log (action, entity_type, entity_id, details) VALUES (?, ?, ?, ?)').run(active ? 'employee.reactivated' : 'employee.deactivated', 'employee', id, '{}');
  return result.changes ? getEmployeeById(id) : null;
}

export function listAuditLog({ entityId } = {}) {
  const rows = database.prepare(entityId ? "SELECT * FROM audit_log WHERE entity_type = 'employee' AND entity_id = ? ORDER BY created_at DESC" : 'SELECT * FROM audit_log ORDER BY created_at DESC').all(...(entityId ? [entityId] : []));
  return rows.map((row) => ({ id: row.id, action: row.action, entityType: row.entity_type, entityId: row.entity_id, details: JSON.parse(row.details || '{}'), createdAt: row.created_at }));
}

export function getEmployeeBySubject(subject) {
  return publicEmployee(database.prepare(`
    ${employeeWithActivitySelect}
    WHERE empleados.compreface_subject = ?
    GROUP BY empleados.id
    LIMIT 1
  `).get(subject));
}

export function getFaceDiagnostics() {
  return listEmployees().map((employee) => ({
    employee,
    subject: employee.comprefaceSubject,
    imageId: employee.comprefaceImageId,
    synchronization: employee.comprefaceSubject && employee.comprefaceImageId ? 'registered' : 'pending'
  }));
}

export function getEmployeeById(id) {
  return publicEmployee(database.prepare(`
    ${employeeWithActivitySelect}
    WHERE empleados.id = ?
    GROUP BY empleados.id
    LIMIT 1
  `).get(id));
}

export function updateEmployee({ id, displayName, employeeCode }) {
  const result = database.prepare(`
    UPDATE empleados
    SET nombre_completo = ?, legajo = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(displayName, employeeCode, id);
  return result.changes ? getEmployeeById(id) : null;
}

export function findAttendanceCandidate(subject) {
  const row = database.prepare(`
    SELECT id, compreface_image_id FROM empleados
    WHERE compreface_subject = ? AND activo = 1 AND NULLIF(compreface_image_id,'') IS NOT NULL
  `).get(subject);
  return row ? { employeeId: row.id, imageId: row.compreface_image_id } : null;
}

function attendanceTransaction(work) {
  // Obtain the write lock before reading policy state, including in another process.
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

database.exec(faceOperationSchema);

export const faceOperationStore = createFaceOperationStore((work) => attendanceTransaction(() => {
  const job = work();
  let step = job.next();
  while (!step.done) {
    step = job.next(database.prepare(step.value.sql).all(...step.value.args));
  }
  return step.value;
}));

const attendanceDate = (value) => new Date(value.replace(' ', 'T') + 'Z').toISOString();

export function recordVerifiedCheckIn({ employeeId, subject, imageId, similarity, detectionProbability,
  idempotencyKey, kioskId, sessionDigest, signal }) {
  return attendanceTransaction(() => {
    const employee = database.prepare(`
      SELECT id, nombre_completo FROM empleados WHERE id = ? AND activo = 1
        AND compreface_subject = ? AND compreface_image_id = ?
    `).get(employeeId, subject, imageId);
    if (!employee) return null;
    const terminal = database.prepare(`
      SELECT id FROM kiosk_terminals WHERE id = ? AND revoked_at IS NULL
        AND session_digest = ? AND julianday(session_expires_at) > julianday('now')
    `).get(kioskId, sessionDigest);
    if (!terminal || signal?.aborted) return null;
    const inserted = database.prepare(`
      INSERT INTO check_ins (empleado_id, similarity, detection_probability, idempotency_key, method, event_ref)
      VALUES (?, ?, ?, ?, 'face', ?) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `).get(employeeId, similarity, detectionProbability, idempotencyKey, randomUUID());
    const row = inserted || database.prepare(`
      SELECT id, empleado_id, checked_in_at, event_ref FROM check_ins WHERE idempotency_key = ? AND method = 'face'
    `).get(idempotencyKey);
    if (!row || row.empleado_id !== employee.id) return null;
    return { eventRef: row.event_ref, displayName: employee.nombre_completo, checkedInAt: attendanceDate(row.checked_in_at) };
  });
}

export function createManualCheckIn({ employeeId, reason, actorUserId, requestKey }) {
  const explanation = typeof reason === 'string' ? reason.trim() : '';
  if (!explanation || explanation.length > 240 || !Number.isSafeInteger(actorUserId) || actorUserId < 1) {
    throw Object.assign(new Error('invalid_manual_attendance'), { statusCode: 400 });
  }
  const key = requestKey ? `manual-v1:${actorUserId}:${requestKey}` : null;
  return attendanceTransaction(() => {
    if (!database.prepare('SELECT id FROM empleados WHERE id = ? AND activo = 1').get(employeeId)) return null;
    const inserted = database.prepare(`
      INSERT INTO check_ins (empleado_id, method, manual_reason, idempotency_key, event_ref)
      VALUES (?, 'manual', ?, ?, ?) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `).get(employeeId, explanation, key, randomUUID());
    const row = inserted ?? database.prepare(
      "SELECT id, empleado_id, manual_reason, checked_in_at, event_ref FROM check_ins WHERE idempotency_key=? AND method='manual'"
    ).get(key);
    if (!inserted && (!row || row.empleado_id !== employeeId || row.manual_reason !== explanation)) {
      throw new AppError('INCOMPATIBLE_REQUEST','La referencia corresponde a otro ingreso manual.',409);
    }
    if (inserted) database.prepare(`
      INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
      VALUES (?, 'employee.manual_check_in', 'employee', ?, ?)
    `).run(actorUserId, employeeId, JSON.stringify({ eventId: row.id }));
    return { id: row.id, eventRef: row.event_ref, employeeId: row.empleado_id, checkedInAt: attendanceDate(row.checked_in_at) };
  });
}

export function createCheckIn({ employeeId, similarity, detectionProbability }) {
  const result = database.prepare(`
    INSERT INTO check_ins (empleado_id, similarity, detection_probability)
    VALUES (?, ?, ?)
  `).run(employeeId, similarity ?? null, detectionProbability ?? null);

  const row = database.prepare(`
    SELECT id, empleado_id, similarity, detection_probability, checked_in_at
    FROM check_ins WHERE id = ?
  `).get(result.lastInsertRowid);

  return {
    id: row.id,
    employeeId: row.empleado_id,
    similarity: row.similarity,
    detectionProbability: row.detection_probability,
    checkedInAt: row.checked_in_at
  };
}

export function getDashboardStats() {
  const totals = database.prepare(`
    SELECT
      (SELECT COUNT(*) FROM empleados) AS employees,
      (SELECT COUNT(*) FROM check_ins) AS check_ins,
      (SELECT COUNT(*) FROM check_ins WHERE date(checked_in_at) = date('now')) AS today_check_ins,
      (SELECT COUNT(DISTINCT empleado_id) FROM check_ins WHERE date(checked_in_at) = date('now')) AS today_employees
  `).get();

  const dailyRows = database.prepare(`
    SELECT date(checked_in_at) AS day, COUNT(*) AS count
    FROM check_ins
    WHERE date(checked_in_at) >= date('now', '-6 days')
    GROUP BY date(checked_in_at)
    ORDER BY day
  `).all();
  const dailyByDate = new Map(dailyRows.map((row) => [row.day, Number(row.count)]));
  const dailyCheckIns = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - (6 - index));
    const day = date.toISOString().slice(0, 10);
    return { day, count: dailyByDate.get(day) || 0 };
  });

  const employeeActivity = database.prepare(`
    SELECT
      empleados.id,
      empleados.nombre_completo AS display_name,
      empleados.legajo AS employee_code,
      COUNT(check_ins.id) AS count,
      MAX(check_ins.checked_in_at) AS last_check_in_at
    FROM empleados
    LEFT JOIN check_ins ON check_ins.empleado_id = empleados.id
    GROUP BY empleados.id
    ORDER BY count DESC, empleados.nombre_completo COLLATE NOCASE
  `).all().map((row) => ({
    employeeId: row.id,
    displayName: row.display_name,
    employeeCode: row.employee_code,
    count: Number(row.count),
    lastCheckInAt: row.last_check_in_at || null
  }));

  const recentCheckIns = database.prepare(`
    SELECT
      check_ins.id,
      check_ins.checked_in_at,
      check_ins.similarity,
      empleados.id AS employee_id,
      empleados.nombre_completo AS display_name,
      empleados.legajo AS employee_code
    FROM check_ins
    JOIN empleados ON empleados.id = check_ins.empleado_id
    ORDER BY check_ins.checked_in_at DESC, check_ins.id DESC
    LIMIT 10
  `).all().map((row) => ({
    id: row.id,
    checkedInAt: row.checked_in_at,
    similarity: row.similarity,
    employeeId: row.employee_id,
    displayName: row.display_name,
    employeeCode: row.employee_code
  }));

  return {
    totals: {
      employees: Number(totals.employees),
      checkIns: Number(totals.check_ins),
      todayCheckIns: Number(totals.today_check_ins),
      todayEmployees: Number(totals.today_employees)
    },
    dailyCheckIns,
    employeeActivity,
    recentCheckIns
  };
}

export function listCheckIns({ from, to, employeeId, page = 1, pageSize = 20 } = {}) {
  const conditions = [];
  const params = [];
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { conditions.push('date(check_ins.checked_in_at) >= date(?)'); params.push(from); }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { conditions.push('date(check_ins.checked_in_at) <= date(?)'); params.push(to); }
  if (Number.isInteger(employeeId) && employeeId > 0) { conditions.push('check_ins.empleado_id = ?'); params.push(employeeId); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = database.prepare(`SELECT COUNT(*) AS total FROM check_ins ${where}`).get(...params).total;
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 20));
  const rows = database.prepare(`SELECT check_ins.id, check_ins.checked_in_at, check_ins.similarity, check_ins.detection_probability, check_ins.method, empleados.id AS employee_id, empleados.nombre_completo AS display_name, empleados.legajo AS employee_code FROM check_ins JOIN empleados ON empleados.id = check_ins.empleado_id ${where} ORDER BY check_ins.checked_in_at DESC, check_ins.id DESC LIMIT ? OFFSET ?`).all(...params, safeSize, (safePage - 1) * safeSize);
  return { page: safePage, pageSize: safeSize, total: Number(total), items: rows.map((row) => ({ id: row.id, checkedInAt: row.checked_in_at, similarity: row.similarity, detectionProbability: row.detection_probability, method: row.method || null, employeeId: row.employee_id, displayName: row.display_name, employeeCode: row.employee_code })) };
}

export function getDashboardReport(filters = {}) {
  const base = getDashboardStats();
  const checkIns = listCheckIns({ ...filters, page: 1, pageSize: 100 });
  const activeEmployees = new Set(checkIns.items.map((item) => item.employeeId)).size;
  const lateCheckIns = checkIns.items.filter((item) => new Date(item.checkedInAt).getUTCHours() >= 9).length;
  return { ...base, report: { firstEntries: activeEmployees, lateCheckIns, activeEmployees, absences: Math.max(0, base.totals.employees - activeEmployees), checkIns: checkIns.total, period: { from: filters.from || null, to: filters.to || null, type: filters.period || 'week' }, chart: base.dailyCheckIns } };
}

export function closeDatabase() {
  database.close();
}

export const kioskStore = await createKioskStore(database, false);
