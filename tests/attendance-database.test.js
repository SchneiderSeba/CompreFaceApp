import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testPostgres = process.env.ATTENDANCE_TEST_DATABASE_URL;
const fixture = mkdtempSync(join(tmpdir(), 'faceapp-attendance-fixture-'));
const path = join(fixture, 'attendance.sqlite');
const kioskId = 'synthetic-terminal-a1';
const digest = '2'.repeat(64);
let provider, query, fixtureDb, expectedEmployee, actor;

before(async () => {
  // RUN_INTEGRATION_TESTS never enables this DB path; explicitly opt into a disposable PostgreSQL DB.
  if (testPostgres) process.env.DATABASE_URL = testPostgres;
  else delete process.env.DATABASE_URL;
  process.env.DATABASE_PATH = path;
  process.env.ADMIN_USERNAME = 'attendance-fixture-admin';
  process.env.ADMIN_PASSWORD = 'attendance-fixture-test-only';
  provider = await import('../database-provider.js');
  const admin = await provider.findAdminByUsername(process.env.ADMIN_USERNAME);
  actor = Number(admin.id);
  if (testPostgres) {
    const { default: pg } = await import('pg');
    fixtureDb = new pg.Pool({ connectionString: testPostgres });
    query = async (sql, args = []) => (await fixtureDb.query(sql, args)).rows;
  } else {
    fixtureDb = new DatabaseSync(path);
    query = async (sql, args = []) => fixtureDb.prepare(sql).all(...(args.length
      ? [Object.fromEntries(args.map((value, i) => ['$' + (i + 1), value]))] : []));
  }
  await query(`CREATE TABLE IF NOT EXISTS kiosk_terminals (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at TEXT NOT NULL,
    session_digest TEXT, session_expires_at TEXT, revoked_at TEXT, created_by INTEGER NOT NULL
  )`);
  await query(`INSERT INTO kiosk_terminals (id, label, created_at, session_digest, session_expires_at, created_by)
    VALUES ($1, 'Synthetic test terminal', $2, $3, $4, $5)`, [
    kioskId, new Date().toISOString(), digest, new Date(Date.now() + 60_000).toISOString(), actor
  ]);
  expectedEmployee = await provider.createEmployee({
    displayName: 'Ana Synthetic',
    employeeCode: 'SYN-A1',
    comprefaceSubject: 'subject-a1',
    comprefaceImageId: 'image-a1'
  });
});

after(async () => {
  await provider?.closeDatabase();
  if (testPostgres) await fixtureDb?.end();
  else fixtureDb?.close();
  rmSync(fixture, { recursive: true, force: true });
});

const evidence = (employee, idem) => ({
  employeeId: employee.id,
  subject: employee.comprefaceSubject,
  imageId: employee.comprefaceImageId,
  similarity: .97,
  detectionProbability: .99,
  idempotencyKey: idem,
  kioskId,
  sessionDigest: digest
});

test('same intent returns the same opaque event, another employee cannot reuse it', async () => {
  const request = evidence(expectedEmployee, 'synthetic-same-intent');
  const concurrent = await Promise.all([
    provider.recordVerifiedCheckIn(request),
    provider.recordVerifiedCheckIn(request)
  ]);
  assert.match(concurrent[0].eventRef, /^[a-f0-9-]{36}$/);
  assert.deepEqual(concurrent[1], concurrent[0]);
  const rival = await provider.createEmployee({
    displayName: 'Ben Synthetic', employeeCode: 'SYN-B2',
    comprefaceSubject: 'subject-b2', comprefaceImageId: 'image-b2'
  });
  assert.equal(await provider.recordVerifiedCheckIn(evidence(rival, request.idempotencyKey)), null);
  const rows = await query('SELECT COUNT(*) AS count FROM check_ins WHERE idempotency_key = $1', [request.idempotencyKey]);
  assert.equal(Number(rows[0].count), 1);
});

test('skips missing/mismatched bindings, disabled workers and revoked terminal; supports an audited manual entry', async () => {
  const request = evidence(expectedEmployee, 'synthetic-guarded-write');
  assert.equal(await provider.recordVerifiedCheckIn({ ...request, imageId: 'unlinked-image' }), null);
  await provider.setEmployeeActive({ id: expectedEmployee.id, active: false, actorUserId: actor });
  assert.equal(await provider.findAttendanceCandidate(request.subject), null);
  assert.equal(await provider.recordVerifiedCheckIn(request), null);
  assert.equal(await provider.createManualCheckIn({ employeeId: expectedEmployee.id, actorUserId: actor, reason: 'Captura no disponible' }), null);
  await provider.setEmployeeActive({ id: expectedEmployee.id, active: true, actorUserId: actor });
  // Request passed its initial authorization before this simulated administrator action.
  await query('UPDATE kiosk_terminals SET revoked_at = $1 WHERE id = $2', [new Date().toISOString(), kioskId]);
  assert.equal(await provider.recordVerifiedCheckIn(request), null);
  assert.equal((await query('SELECT COUNT(*) AS count FROM check_ins WHERE idempotency_key = $1', [request.idempotencyKey]))[0].count.toString(), '0');

  const manual = await provider.createManualCheckIn({ employeeId: expectedEmployee.id, actorUserId: actor, reason: 'Captura no disponible' });
  assert.equal(manual.employeeId, expectedEmployee.id);
  const [stored] = await query('SELECT method, manual_reason, similarity, detection_probability FROM check_ins WHERE id = $1', [manual.id]);
  assert.equal(stored.method, 'manual');
  assert.equal(stored.manual_reason, 'Captura no disponible');
  assert.equal(stored.similarity, null);
  assert.equal(stored.detection_probability, null);
  const [audit] = await query(`SELECT actor_user_id,details FROM audit_log
    WHERE action = 'employee.manual_check_in' AND entity_id = $1`, [expectedEmployee.id]);
  assert.equal(Number(audit.actor_user_id), actor);
  assert.equal(String((typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details).eventId), String(manual.id));
});


test('row lock waits for a concurrent deactivation and rechecks the predicate', { skip: !testPostgres }, async () => {
  const request = evidence(expectedEmployee, 'synthetic-guarded-race');
  // Model an administrator edit committing after the request starts but before it can read the employee.
  await query('UPDATE kiosk_terminals SET revoked_at = NULL WHERE id=$1', [kioskId]);
  const writer = await fixtureDb.connect();
  let pending;
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE empleados SET activo = FALSE, deactivated_at = CURRENT_TIMESTAMP WHERE id = $1', [expectedEmployee.id]);
    pending = provider.recordVerifiedCheckIn(request);
    await new Promise(resolve => setTimeout(resolve, 30));
    await writer.query('COMMIT');
    assert.equal(await pending, null);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

test('face operation rolls employee and audit back together and preserves the reservation', async () => {
  const operationKey = 'atomic-enrollment-audit-fixture';
  const journal = provider.faceOperationStore;
  const { op } = await journal.reserve({
    kind:'enroll', actor, key:operationKey, code:'ATOMIC-FIXTURE',displayName:'Synthetic Atomic Employee'
  });
  const imageId = 'synthetic-intent-atomic-id';
  if (testPostgres) {
    await query(`CREATE FUNCTION mock_audit_outage() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit outage'; END; $$`);
    await query(`CREATE TRIGGER mock_audit_outage BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION mock_audit_outage()`);
  } else {
    await query(`CREATE TRIGGER mock_audit_outage BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'synthetic audit outage'); END`);
  }
  try {
    await assert.rejects(async () => journal.commit(op.id,imageId),/synthetic audit outage/);
    assert.equal((await query("SELECT id FROM empleados WHERE legajo='ATOMIC-FIXTURE'")).length,0);
    assert.equal((await journal.get(op.id)).state,'uploading');
  } finally {
    await query(testPostgres ? 'DROP TRIGGER mock_audit_outage ON audit_log' : 'DROP TRIGGER mock_audit_outage');
    if (testPostgres) await query('DROP FUNCTION mock_audit_outage()');
  }
  const recovered = await journal.commit(op.id,imageId,actor);
  assert.equal(recovered.state,'complete');
  const existing = await provider.getEmployeeById(recovered.employee_id);
  assert.equal(existing.comprefaceImageId,imageId);
  assert.equal((await provider.listAuditLog({entityId:existing.id})).filter(row=>row.action==='employee.created').length,1);
});
