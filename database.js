import { readAuditPage } from './src/audit-pagination.js';
import { hashPassword, verifyPassword } from './src/admin-password.js';
import { migrateSqlite } from './src/sqlite-migrations.js';
import { assertAttendanceScores, attendanceRuleVersion, auditView } from './src/data-integrity.js';
import 'dotenv/config';
import { createReportStore, MAX_EXPORT_BYTES, exportTooLarge } from './src/report-store.js';
import { reportConfiguration } from './src/report-period.js';
import { createFaceOperationStore, faceOperationSchema, legacyReferenceSchema } from './src/face-operation-store.js';
import { AppError } from './src/http-errors.js';
import { createKioskStore } from './src/kiosk-store.js';
import {
  adminCredentialsConfigured, hashSessionToken, sessionToken, sessionView,
  SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, validSessionToken
} from './src/session-time-policy.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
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
migrateSqlite(database,configuredPath);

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

export const databaseDriver = 'sqlite';
export const adminConfiguration = {
  configured: false,
  issue: null
};

async function seedAdmin() {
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
      const passwordChanged = !await verifyPassword(password, existingAdmin.password_hash);
      database.prepare(`
        UPDATE users SET username = ?, display_name = ?, password_hash = ? WHERE id = ?
      `).run(
        username,
        displayName,
        passwordChanged ? await hashPassword(password) : existingAdmin.password_hash,
        existingAdmin.id
      );
      if (passwordChanged || existingAdmin.username !== username) {
        database.prepare('DELETE FROM sessions WHERE user_id = ?').run(existingAdmin.id);
      }
    } else {
      database.prepare(`
        INSERT INTO users (username, password_hash, display_name, role)
        VALUES (?, ?, ?, 'admin')
      `).run(username, await hashPassword(password), displayName);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  adminConfiguration.configured = true;
  adminConfiguration.issue = null;
}

await seedAdmin();

export function findAdminByUsername(username) {
  return database.prepare(`
    SELECT * FROM users
    WHERE role = 'admin' AND LOWER(username) = LOWER(?)
    LIMIT 1
  `).get(username);
}

export function createSession(userId, expectedHash=null) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured()) return null;
  const now = Date.now();
  database.prepare('DELETE FROM sessions WHERE CAST(expires_at AS INTEGER) <= ?').run(now);
  const token = sessionToken();
  const absoluteDeadline = now + SESSION_ABSOLUTE_MS;
  const idleDeadline = now + SESSION_IDLE_MS;
  const inserted = database.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, absolute_expires_at, session_id)
    SELECT ?, id, ?, ?, ? FROM users WHERE id = ? AND role = 'admin' AND (? IS NULL OR password_hash=?)
  `).run(hashSessionToken(token), idleDeadline, absoluteDeadline, sessionToken(), userId,expectedHash,expectedHash);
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

export function createEmployee(input) {
  return createEmployeeWithIdempotency(input);
}
export function createEmployeeWithIdempotency({displayName,employeeCode,comprefaceSubject=null,
  comprefaceImageId=null,actorUserId=null,idempotencyKey=null}) {
  const id = attendanceTransaction(() => {
    const created=database.prepare(`
      INSERT INTO empleados(nombre_completo,legajo,compreface_subject,compreface_image_id,created_by,updated_by,idempotency_key)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING RETURNING id
    `).get(displayName,employeeCode,comprefaceSubject,comprefaceImageId,actorUserId,actorUserId,idempotencyKey);
    if (!created) return database.prepare('SELECT id FROM empleados WHERE idempotency_key=?').get(idempotencyKey).id;
    recordAudit(actorUserId,'employee.created',created.id,{});
    return created.id;
  });
  return getEmployeeById(id);
}

export function checkDatabaseConnection() {
  database.prepare('SELECT 1').get();
  return databaseDriver;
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
  const rows = database.prepare(`WITH staff_page AS (
    SELECT * FROM empleados ${where} ORDER BY ${order},id LIMIT ? OFFSET ?
  ) ${employeeWithActivitySelect.replace('FROM empleados','FROM staff_page AS empleados')}
    GROUP BY empleados.id ORDER BY ${order},empleados.id`).all(...params,safeSize,(safePage-1)*safeSize);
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

export function listAuditLogPage(options) {
  return readAuditPage((sql, params) => database.prepare(sql).all(...(params.length
    ? [Object.fromEntries(params.map((value, i) => ['$' + (i + 1), value]))] : [])), options);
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
database.exec(legacyReferenceSchema);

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
    throw new AppError('INVALID_INPUT','Datos de marcación manual inválidos.',400);
  }
  const key = requestKey ? `manual-v1:${actorUserId}:${requestKey}` : null;
  return attendanceTransaction(() => {
    const findExisting = () => key ? database.prepare(
      "SELECT id, empleado_id, manual_reason, checked_in_at, event_ref FROM check_ins WHERE idempotency_key=? AND method='manual'"
    ).get(key) : null;
    const resultFor = row => {
      if (!row || row.empleado_id !== employeeId || row.manual_reason !== explanation) {
        throw new AppError('INCOMPATIBLE_REQUEST','La referencia corresponde a otro ingreso manual.',409);
      }
      return { id: row.id, eventRef: row.event_ref, employeeId: row.empleado_id, checkedInAt: attendanceDate(row.checked_in_at) };
    };
    const existing = findExisting();
    if (existing) return resultFor(existing);
    if (!database.prepare('SELECT id FROM empleados WHERE id = ? AND activo = 1').get(employeeId)) return null;
    const inserted = database.prepare(`
      INSERT INTO check_ins (empleado_id, method, manual_reason, idempotency_key, event_ref)
      VALUES (?, 'manual', ?, ?, ?) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `).get(employeeId, explanation, key, randomUUID());
    if (!inserted) return resultFor(findExisting());
    database.prepare(`
      INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
      VALUES (?, 'employee.manual_check_in', 'employee', ?, ?)
    `).run(actorUserId, employeeId, JSON.stringify({ eventId: inserted.id }));
    return resultFor({ ...inserted, manual_reason: explanation });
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
},'sqlite',async work=>{
  // WAL permits a separate read-only snapshot while requests keep using the
  // main connection. Never hold an async transaction on the shared connection.
  const memory=configuredPath===':memory:';
  const reader=memory?database:new DatabaseSync(configuredPath,{readOnly:true});
  const pages=[];let result,bufferedBytes=0;
  try {
    reader.exec('BEGIN');
    const job=work();let step=job.next();
    while(!step.done){
      if(step.value.writePage){
        if(memory){ // bounded in-memory test/dev database; commit before yielding I/O
          bufferedBytes+=Buffer.byteLength(JSON.stringify(step.value.rows));
          if(bufferedBytes>MAX_EXPORT_BYTES)throw exportTooLarge();
          pages.push(step.value);
        }else await step.value.writePage(step.value.rows);
        step=job.next();
      }else step=job.next(reader.prepare(step.value.sql).all(...step.value.args));
    }
    reader.exec('COMMIT');result=step.value;
  }catch(error){reader.exec('ROLLBACK');throw error;}
  finally{if(!memory)reader.close();}
  for(const page of pages)await page.writePage(page.rows);
  return result;
});

export function closeDatabase() {
  database.close();
}

export const kioskStore = await createKioskStore(database, false);
