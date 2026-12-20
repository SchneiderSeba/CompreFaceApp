import { assertAttendanceScores, attendanceRuleVersion, auditView } from './src/data-integrity.js';
import 'dotenv/config';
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

// A rebuild changes SQLite foreign keys and nullability without deleting data.
database.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
try {
  const columns = table => new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
  const addMissing = (table, desired) => {
    const present = columns(table);
    for (const [name,type] of desired) if (!present.has(name)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  addMissing('users',[['activo','INTEGER NOT NULL DEFAULT 1'],['deactivated_at','TEXT']]);
  addMissing('empleados',[['activo','INTEGER NOT NULL DEFAULT 1'],['created_by','INTEGER'],['updated_by','INTEGER'],
    ['deactivated_at','TEXT'],['idempotency_key','TEXT']]);
  addMissing('check_ins',['idempotency_key','method','manual_reason','event_ref','kiosk_id','rule_version'].map(name=>[name,'TEXT']));
  database.exec('CREATE TABLE IF NOT EXISTS migration_history(migration_key TEXT PRIMARY KEY, details TEXT NOT NULL)');
  const version = database.prepare('SELECT 1 FROM migration_history WHERE migration_key=?');
  const applied = database.prepare('INSERT INTO migration_history(migration_key,details) VALUES (?,?)');
  if (!version.get('schema_v9_data_integrity')) {
    const staff=['id','nombre_completo','legajo','compreface_subject','compreface_image_id','created_at','updated_at','activo',
      'created_by','updated_by','deactivated_at','idempotency_key'];
    const marks=['id','empleado_id','similarity','detection_probability','checked_in_at','idempotency_key',
      'method','manual_reason','event_ref','kiosk_id','rule_version'];
    for (const [table, expected] of [['empleados',staff],['check_ins',marks]]) {
      if ([...columns(table)].some(name=>!expected.includes(name))) throw new Error('SQLite: esquema heredado no reconocido; migración cancelada.');
    }
    const sequences = database.prepare("SELECT name,seq FROM sqlite_sequence WHERE name IN ('empleados','check_ins')").all();
    database.exec(`
      CREATE UNIQUE INDEX users_username_folded ON users(LOWER(username)) WHERE username IS NOT NULL;
      CREATE TABLE empleados_v9 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, nombre_completo TEXT NOT NULL, legajo TEXT NOT NULL UNIQUE,
        compreface_subject TEXT UNIQUE, compreface_image_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        activo INTEGER NOT NULL DEFAULT 1,created_by INTEGER,updated_by INTEGER,deactivated_at TEXT,
        idempotency_key TEXT UNIQUE,
        CHECK(activo IN (0,1) AND activo=(deactivated_at IS NULL))
      );
      INSERT INTO empleados_v9(${staff.join(',')})
        SELECT id,nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,
          CASE WHEN activo=0 THEN 0 ELSE 1 END,created_by,updated_by,
          CASE WHEN activo=0 THEN COALESCE(deactivated_at,updated_at) ELSE NULL END,idempotency_key FROM empleados;
      CREATE TABLE check_ins_v9 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, empleado_id INTEGER NOT NULL REFERENCES empleados(id) ON DELETE RESTRICT,
        similarity REAL,detection_probability REAL,checked_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        idempotency_key TEXT UNIQUE,method TEXT,manual_reason TEXT,event_ref TEXT UNIQUE,kiosk_id TEXT,rule_version TEXT
      );
      INSERT INTO check_ins_v9(${marks.join(',')}) SELECT ${marks.join(',')} FROM check_ins;
      DROP TABLE check_ins;
      DROP TABLE empleados;
      ALTER TABLE empleados_v9 RENAME TO empleados;
      ALTER TABLE check_ins_v9 RENAME TO check_ins;
      CREATE TABLE attendance_voids (
        check_in_id INTEGER PRIMARY KEY REFERENCES check_ins(id) ON DELETE RESTRICT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id),
        reason TEXT NOT NULL CHECK (LENGTH(reason) BETWEEN 1 AND 240),
        created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX idx_audit_log_entity_recent ON audit_log(entity_type,entity_id,created_at DESC,id DESC);
    `);
    for (const row of sequences) {
      const updated=database.prepare('UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name=?').run(row.seq,row.name);
      if (!updated.changes) database.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(row.name,row.seq);
    }
    // Historical scores are kept as evidence; validate new writes and score edits.
    for (const event of ['INSERT','UPDATE OF similarity,detection_probability']) database.exec(`
      CREATE TRIGGER check_in_score_${event.split(' ')[0].toLowerCase()} BEFORE ${event} ON check_ins
      WHEN (NEW.similarity IS NOT NULL AND NEW.similarity NOT BETWEEN 0 AND 1) OR
           (NEW.detection_probability IS NOT NULL AND NEW.detection_probability NOT BETWEEN 0 AND 1)
      BEGIN SELECT RAISE(ABORT,'invalid attendance score'); END;
    `);
    for (const event of ['INSERT','UPDATE OF compreface_subject,compreface_image_id']) database.exec(`
      CREATE TRIGGER employee_face_${event.split(' ')[0].toLowerCase()} BEFORE ${event} ON empleados
      WHEN NEW.compreface_image_id IS NOT NULL AND NULLIF(NEW.compreface_subject,'') IS NULL
      BEGIN SELECT RAISE(ABORT,'invalid facial reference'); END;
    `);
    applied.run('schema_v9_data_integrity','{}');
  }
  if (!version.get('legacy_users_v2')) {
    const counts={inserted:0,skipped:0,ambiguous:0};
    for (const row of database.prepare("SELECT * FROM users WHERE role='employee' ORDER BY id").all()) {
      if (!row.employee_code || (!row.compreface_subject && row.compreface_image_id)) { counts.ambiguous++; continue; }
      const matches=database.prepare('SELECT legajo,compreface_subject FROM empleados WHERE legajo=? OR compreface_subject=?')
        .all(row.employee_code,row.compreface_subject);
      if (matches.length) {
        counts[matches.length===1 && matches[0].legajo===row.employee_code &&
          matches[0].compreface_subject===row.compreface_subject ? 'skipped' : 'ambiguous']++;
        continue;
      }
      database.prepare(`INSERT INTO empleados(nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,activo,deactivated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(row.display_name,row.employee_code,row.compreface_subject,row.compreface_image_id,row.created_at,row.created_at,
        row.activo === 0 ? 0 : 1,row.activo === 0 ? row.deactivated_at || row.created_at : null);
      counts.inserted++;
    }
    applied.run('legacy_users_v2',JSON.stringify(counts));
  }
  if (database.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite: existen referencias huérfanas; migración cancelada.');
  database.exec('COMMIT');
} catch (error) {
  database.exec('ROLLBACK');
  throw error;
} finally { database.exec('PRAGMA foreign_keys=ON'); }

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
    role: row.role,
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
    AND NOT EXISTS (SELECT 1 FROM attendance_voids v WHERE v.check_in_id=check_ins.id)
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
    WHERE role = 'admin' AND LOWER(username) = LOWER(?)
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

export function createEmployee({ displayName, employeeCode, comprefaceSubject = null, comprefaceImageId = null, actorUserId = null }) {
  const id = attendanceTransaction(() => {
  const result = database.prepare(`
    INSERT INTO empleados (
      nombre_completo, legajo, compreface_subject, compreface_image_id, created_by,updated_by
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(displayName, employeeCode, comprefaceSubject, comprefaceImageId,actorUserId,actorUserId);
  recordAudit(actorUserId,'employee.created',result.lastInsertRowid,{});
  return result.lastInsertRowid;
  });
  return getEmployeeById(id);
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

const recordAudit = (actor,action,id,details) => database.prepare(
  "INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,details) VALUES (?,?,'employee',?,?)"
).run(actor,action,id,JSON.stringify(details));

export function setEmployeeActive({ id, active, actorUserId = null }) {
  const found = attendanceTransaction(() => {
    const value=active ? 1 : 0;
    const updated=database.prepare(`UPDATE empleados SET activo=?,deactivated_at=CASE WHEN ? THEN NULL ELSE CURRENT_TIMESTAMP END,
      updated_at=CURRENT_TIMESTAMP,updated_by=? WHERE id=? AND activo<>?`).run(value,value,actorUserId,id,value);
    if (updated.changes) recordAudit(actorUserId,active ? 'employee.reactivated' : 'employee.deactivated',id,{});
    return updated.changes || database.prepare('SELECT 1 FROM empleados WHERE id=?').get(id);
  });
  return found ? getEmployeeById(id) : null;
}

export function listAuditLog({ entityId, page=1,pageSize=50 } = {}) {
  const size=Math.min(100,Math.max(1,Number.parseInt(pageSize,10)||50));
  const offset=(Math.max(1,Number.parseInt(page,10)||1)-1)*size;
  const rows=database.prepare(`SELECT a.*,u.display_name AS actor_name FROM audit_log a LEFT JOIN users u ON a.actor_user_id=u.id
    ${entityId ? "WHERE a.entity_type='employee' AND a.entity_id=?" : ''} ORDER BY a.created_at DESC,a.id DESC LIMIT ? OFFSET ?`)
    .all(...(entityId ? [entityId] : []),size,offset);
  return rows.map(row=>auditView(row,row.created_at));
}

export function voidCheckIn({id,reason,actorUserId}) {
  return attendanceTransaction(() => {
    const mark=database.prepare('SELECT id,empleado_id,checked_in_at,method FROM check_ins WHERE id=?').get(id);
    if (!mark) return null;
    const saved=database.prepare(`INSERT INTO attendance_voids(check_in_id,actor_user_id,reason)
      VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING created_at`).get(id,actorUserId,reason);
    if (!saved) throw new AppError('ALREADY_VOIDED','La marcación ya tiene una anulación.',409);
    recordAudit(actorUserId,'employee.check_in_voided',mark.empleado_id,{eventId:id,checkedInAt:mark.checked_in_at,method:mark.method,reason});
    return {id,status:'voided',voidedAt:saved.created_at};
  });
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

export function updateEmployee({id,displayName,employeeCode,actorUserId=null}) {
  const found=attendanceTransaction(() => {
    const old=database.prepare('SELECT nombre_completo,legajo FROM empleados WHERE id=?').get(id);
    if (!old) return false;
    const fields=[old.nombre_completo!==displayName && 'nombre',old.legajo!==employeeCode && 'legajo'].filter(Boolean);
    if (fields.length) {
      database.prepare('UPDATE empleados SET nombre_completo=?,legajo=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .run(displayName,employeeCode,actorUserId,id);
      recordAudit(actorUserId,'employee.updated',id,{fields});
    }
    return true;
  });
  return found ? getEmployeeById(id) : null;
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
  assertAttendanceScores(similarity,detectionProbability);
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
      INSERT INTO check_ins (empleado_id, similarity, detection_probability, idempotency_key, method, event_ref,kiosk_id,rule_version)
      VALUES (?, ?, ?, ?, 'face', ?,?,?) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `).get(employeeId, similarity, detectionProbability, idempotencyKey, randomUUID(),kioskId,attendanceRuleVersion);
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
  assertAttendanceScores(similarity,detectionProbability);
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

reportConfiguration();
const reportFormatters = new Map();
const localParts = (ms, timeZone) => {
  if (!reportFormatters.has(timeZone)) {
    reportFormatters.set(timeZone,new Intl.DateTimeFormat('en-GB',{
      timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',
      minute:'2-digit',second:'2-digit',fractionalSecondDigits:3,hourCycle:'h23'
    }));
  }
  return Object.fromEntries(reportFormatters.get(timeZone).formatToParts(new Date(ms)).map(part=>[part.type,part.value]));
};
database.function('report_local_day',{ deterministic:true },(ms,zone)=>{
  const { year, month, day }=localParts(ms,zone);
  return `${year.padStart(4,'0')}-${month}-${day}`;
});
database.function('report_local_time',{ deterministic:true },(ms,zone)=>{
  const { hour, minute, second, fractionalSecond }=localParts(ms,zone);
  return `${hour}:${minute}:${second}${fractionalSecond==='000' ? '' : '.'+fractionalSecond}`;
});
const sqliteTime = 'CAST(ROUND((julianday(checked_in_at)-2440587.5)*86400000) AS INTEGER)';
database.exec(`CREATE INDEX IF NOT EXISTS idx_check_ins_report_order ON check_ins(${sqliteTime} DESC,id DESC);
  CREATE INDEX IF NOT EXISTS idx_check_ins_report_employee ON check_ins(empleado_id,${sqliteTime} DESC,id DESC)`);
export const attendanceReports = createReportStore(work => {
  database.exec('BEGIN');
  try {
    const job=work();
    let step=job.next();
    while (!step.done) step=job.next(database.prepare(step.value.sql).all(...step.value.args));
    database.exec('COMMIT');
    return step.value;
  } catch (error) { database.exec('ROLLBACK'); throw error; }
},'sqlite');

export function closeDatabase() {
  database.close();
}

export const kioskStore = await createKioskStore(database, false);
