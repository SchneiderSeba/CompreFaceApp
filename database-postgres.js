import { readAuditPage } from './src/audit-pagination.js';
import { hashPassword, verifyPassword } from './src/admin-password.js';
import { migratePostgres } from './src/postgres-migrations.js';
import 'dotenv/config';
import { assertAttendanceScores, attendanceRuleVersion, auditView } from './src/data-integrity.js';
import { createReportStore } from './src/report-store.js';
import { reportConfiguration } from './src/report-period.js';
import { createFaceOperationStore } from './src/face-operation-store.js';
import { AppError } from './src/http-errors.js';
import { createKioskStore } from './src/kiosk-store.js';
import {
  adminCredentialsConfigured, hashSessionToken, sessionToken, sessionView,
  SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, validSessionToken
} from './src/session-time-policy.js';
import { createHash, randomUUID } from 'node:crypto';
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
      const passwordChanged = !await verifyPassword(password, admin.password_hash);
      await client.query(
        'UPDATE users SET username = $1, display_name = $2, password_hash = $3 WHERE id = $4',
        [username, displayName, passwordChanged ? await hashPassword(password) : admin.password_hash, admin.id]
      );
      if (passwordChanged || admin.username !== username) await client.query('DELETE FROM sessions WHERE user_id = $1', [admin.id]);
    } else {
      await client.query(`
        INSERT INTO users (username, password_hash, display_name, role)
        VALUES ($1, $2, $3, 'admin')
      `, [username, await hashPassword(password), displayName]);
    }
  adminConfiguration.configured = true;
  adminConfiguration.issue = null;
}

const startup = await database.connect();
try {
  await startup.query('BEGIN');
  await migratePostgres(startup,legacyDatabasePath);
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

export async function createSession(userId, expectedHash=null) {
  if (!adminConfiguration.configured || !adminCredentialsConfigured()) return null;
  const now = Date.now();
  const token = sessionToken();
  const absoluteDeadline = now + SESSION_ABSOLUTE_MS;
  const idleDeadline = now + SESSION_IDLE_MS;
  await database.query('DELETE FROM sessions WHERE expires_at <= $1', [now]);
  const inserted = await database.query(`
    INSERT INTO sessions (token_hash, user_id, expires_at, absolute_expires_at, session_id)
    SELECT $1, id, $2, $3, $4 FROM users WHERE id=$5 AND role='admin'
      AND ($6::text IS NULL OR password_hash=$6) FOR SHARE
  `, [hashSessionToken(token), idleDeadline, absoluteDeadline, sessionToken(), userId,expectedHash]);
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
  const rows = await database.query(`WITH staff_page AS (
    SELECT id FROM empleados ${where} ORDER BY ${order},id LIMIT $${params.length+1} OFFSET $${params.length+2}
  ) ${employeeWithActivitySelect.replace('FROM empleados','FROM empleados JOIN staff_page p ON p.id=empleados.id')}
    GROUP BY empleados.id ORDER BY ${order === 'created_at' ? 'empleados.created_at' : order},empleados.id`,[...params,safeSize,(safePage-1)*safeSize]);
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

export function listAuditLogPage(options) {
  return readAuditPage(async (sql, params) => (await database.query(sql, params)).rows, options, serializedDate);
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
    throw new AppError('INVALID_INPUT','Datos de marcación manual inválidos.',400);
  }
  const key = requestKey ? `manual-v1:${actorUserId}:${requestKey}` : null;
  return attendanceTransaction(async (client) => {
    // Lock even inactive employees so a retry racing the original insert or a
    // deactivation sees the committed event before checking eligibility.
    const { rows: [employee] } = await client.query('SELECT id, activo FROM empleados WHERE id = $1 FOR UPDATE', [employeeId]);
    const findExisting = async () => key ? (await client.query(
      "SELECT id, empleado_id, manual_reason, checked_in_at, event_ref FROM check_ins WHERE idempotency_key=$1 AND method='manual'",
      [key])).rows[0] : null;
    const resultFor = row => {
      if (!row || Number(row.empleado_id) !== employeeId || row.manual_reason !== explanation) {
        throw new AppError('INCOMPATIBLE_REQUEST','La referencia corresponde a otro ingreso manual.',409);
      }
      return { id: row.id, eventRef: row.event_ref, employeeId: Number(row.empleado_id), checkedInAt: serializedDate(row.checked_in_at) };
    };
    const existing = await findExisting();
    if (existing) return resultFor(existing);
    if (!employee?.activo) return null;
    const { rows: [inserted] } = await client.query(`
      INSERT INTO check_ins (empleado_id, method, manual_reason, idempotency_key, event_ref)
      VALUES ($1, 'manual', $2, $3, $4) ON CONFLICT DO NOTHING
      RETURNING id, empleado_id, checked_in_at, event_ref
    `, [employeeId, explanation, key, randomUUID()]);
    if (!inserted) return resultFor(await findExisting());
    await client.query(`
      INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
      VALUES ($1, 'employee.manual_check_in', 'employee', $2, $3)
    `, [actorUserId, employeeId, JSON.stringify({ eventId: inserted.id })]);
    return resultFor({ ...inserted, manual_reason: explanation });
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
      if(step.value.writePage){await step.value.writePage(step.value.rows);step=job.next();continue;}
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
  await database.query({ text: 'SELECT 1', query_timeout: 5_000 });
  return databaseDriver;
}

export async function closeDatabase() {
  await database.end();
}

export const kioskStore = await createKioskStore(database, true);
