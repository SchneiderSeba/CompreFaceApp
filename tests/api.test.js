import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';

let server;
let baseUrl;
let adminCookie;
let closeDatabase;
let createCheckIn;
let engine;
let csrfCookie;
let csrfToken;
let fixture;
const origin = 'http://localhost:5173';
const customOrigin = 'https://facerecognize.schneidersebastian.com';
const json = { 'content-type': 'application/json' };
const write = (cookie, extras = {}) => ({ ...json, origin, 'X-CSRF-Token': csrfToken,
  cookie: [cookie, csrfCookie].filter(Boolean).join('; '), ...extras });
const faceSubject = 'employee_TESTFACE';
const remoteFixture = { result: [{ box: { probability: 0.99 },
  subjects: [{ subject: faceSubject, similarity: 0.98 }, { subject: 'NOISE', similarity: 0.73 }] }] };

const remoteFaces = new Map();
let uploadCalls = 0;
let uploadResponseLost = false;
let deleteUnavailable = false;
before(async () => {
  process.env.DATABASE_PATH = ':memory:';
  if (process.env.CF_TEST_API_DATABASE_URL) process.env.DATABASE_URL = process.env.CF_TEST_API_DATABASE_URL;
  else delete process.env.DATABASE_URL;
  process.env.ADMIN_USERNAME = 'admin-test';
  process.env.ADMIN_PASSWORD = 'a-strong-test-password';
  process.env.ADMIN_DISPLAY_NAME = 'Admin Test';
  process.env.COMPRE_FACE_API_KEY = 'test-key';
  process.env.COMPREFACE_API_KEY_ENV = 'COMPRE_FACE_API_KEY';
  process.env.CLIENT_ORIGIN = [origin, customOrigin].join(',');
  engine = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/recognize')) return res.end(JSON.stringify(remoteFixture));
    const subject = url.searchParams.get('subject');
    if (url.pathname.endsWith('/faces') && req.method === 'POST') {
      uploadCalls++;
      const image_id = randomUUID();
      remoteFaces.set(subject, image_id);
      if (uploadResponseLost) {
        uploadResponseLost = false;
        res.statusCode = 503;
        return res.end('{}');
      }
      return setTimeout(() => res.end(JSON.stringify({ subject, image_id })), 30);
    }
    const deletedImage = url.pathname.match(/\/faces\/([^/]+)$/)?.[1];
    if (req.method === 'DELETE' && deletedImage) {
      if (deleteUnavailable) { res.statusCode = 503; return res.end('{}'); }
      const entry = [...remoteFaces.entries()].find(([, imageId]) => imageId === deletedImage);
      if (entry) {
        remoteFaces.delete(entry[0]);
        return res.end('{}');
      }
      res.statusCode = 404;
      return res.end('{}');
    }
    if (url.pathname.endsWith('/faces')) {
      const imageId = remoteFaces.get(subject) || (subject === faceSubject ? 'synthetic-link' : null);
      return res.end(JSON.stringify({ faces: imageId ? [{ subject, image_id: imageId }] : [],
        page_number: 0, total_pages: imageId ? 1 : 0, total_elements: imageId ? 1 : 0 }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve));
  process.env.COMPREFACE_URL = 'http://127.0.0.1';
  process.env.COMPREFACE_PORT = String(engine.address().port);
  fixture = 'data:image/jpeg;base64,' + (await sharp({
    create: { width: 40, height: 40, channels: 3, background: '#446699' }
  }).jpeg().toBuffer()).toString('base64');

  const databaseModule = await import('../database-provider.js');
  closeDatabase = databaseModule.closeDatabase;
  createCheckIn = databaseModule.createCheckIn;
  const seededEmployee = await databaseModule.createEmployee({
    displayName: 'Empleado Test',
    employeeCode: 'EMP-TEST',
    comprefaceSubject: 'employee_EMP-TEST',
    comprefaceImageId: 'test-image'
  });
  const seededCheckIn = await createCheckIn({
    employeeId: seededEmployee.id,
    similarity: 0.96,
    detectionProbability: 0.99
  });
  assert.equal(seededCheckIn.employeeId, seededEmployee.id);
  assert.equal(seededCheckIn.similarity, 0.96);
  assert.ok(seededCheckIn.checkedInAt);

  const { app } = await import('../index.js');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const csrf = await fetch(`${baseUrl}/csrf-token`, { headers: { origin } });
  csrfCookie = csrf.headers.get('set-cookie').split(';')[0];
  ({ csrfToken } = await csrf.json());
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: write(),
    body: JSON.stringify({ username: 'admin-test', password: 'a-strong-test-password' })
  });
  assert.equal(loginResponse.status, 200);
  adminCookie = loginResponse.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  await new Promise(resolve => engine.close(resolve));
  await closeDatabase();
});

test('rejects invalid admin credentials', async () => {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: write(),
    body: JSON.stringify({ username: 'admin-test', password: 'incorrect-password' })
  });
  assert.equal(response.status, 401);
});

test('employees cannot log in', async () => {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: write(),
    body: JSON.stringify({ username: 'EMP-TEST', password: 'anything-at-all' })
  });
  assert.equal(response.status, 401);
});

test('protects employee administration from anonymous requests', async () => {
  const response = await fetch(`${baseUrl}/api/employees`);
  assert.equal(response.status, 401);
});

test('allows an admin to list employees', async () => {
  const response = await fetch(`${baseUrl}/api/employees`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.employees.length, 1);
  assert.equal(body.employees[0].employeeCode, 'EMP-TEST');
  assert.equal(body.employees[0].displayName, 'Empleado Test');
  assert.equal(body.employees[0].role, 'employee');
  assert.equal(body.employees[0].checkInCount, 1);
  assert.ok(body.employees[0].lastCheckInAt);
});

test('supports employee search, soft deactivation and audit history', async () => {
  const filtered = await fetch(`${baseUrl}/api/employees?search=Empleado&page=1&pageSize=10`, { headers: { cookie: adminCookie } });
  assert.equal(filtered.status, 200);
  assert.equal((await filtered.json()).employees.length, 1);

  const deactivated = await fetch(`${baseUrl}/api/employees/1/status`, {
    method: 'PATCH', headers: write(adminCookie), body: JSON.stringify({ active: false })
  });
  assert.equal(deactivated.status, 200);
  assert.equal((await deactivated.json()).employee.active, false);

  const audit = await fetch(`${baseUrl}/api/admin/audit-log?employeeId=1`, { headers: { cookie: adminCookie } });
  assert.equal(audit.status, 200);
  assert.equal((await audit.json()).audit[0].action, 'employee.deactivated');
});

test('allows admins to inspect and reassign facial subjects', async () => {
  const diagnosticsResponse = await fetch(`${baseUrl}/api/admin/face-diagnostics`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(diagnosticsResponse.status, 200);
  const diagnostics = await diagnosticsResponse.json();
  assert.equal(diagnostics.diagnostics[0].subject, 'employee_EMP-TEST');

  const response = await fetch(`${baseUrl}/api/admin/face-diagnostics/1`, {
    method: 'PATCH',
    headers: write(adminCookie),
    body: JSON.stringify({ subject: 'Sebastian' })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).employee.comprefaceSubject, 'Sebastian');
});

test('refreshes an active admin session', async () => {
  const response = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST', headers: write(adminCookie)
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.role, 'admin');
  const former = adminCookie;
  adminCookie = response.headers.get('set-cookie').split(';')[0];
  assert.notEqual(adminCookie, former);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: former } })).status, 401);
});

test('protects dashboard statistics from anonymous requests', async () => {
  const response = await fetch(`${baseUrl}/api/admin/dashboard`);
  assert.equal(response.status, 401);
});

test('returns employee and check-in statistics to admins', async () => {
  const response = await fetch(`${baseUrl}/api/admin/dashboard`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.totals.employees, 1);
  assert.equal(body.totals.checkIns, 1);
  assert.equal(body.employeeActivity[0].employeeCode, 'EMP-TEST');
  assert.equal(body.recentCheckIns[0].similarity, 0.96);
  assert.equal(body.dailyCheckIns.length, 7);
});

test('returns filtered and paginated check-in reports', async () => {
  const response = await fetch(`${baseUrl}/api/admin/check-ins?page=1&pageSize=1&employeeId=1`, {
    headers: { cookie: adminCookie }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.total, 1);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].employeeCode, 'EMP-TEST');
});

test('exports a CSV report for administrators', async () => {
  const response = await fetch(`${baseUrl}/api/admin/reports/daily.csv`, { headers: { cookie: adminCookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/csv/);
  assert.match(await response.text(), /empleado/);
});

test('protects employee editing from anonymous requests', async () => {
  const response = await fetch(`${baseUrl}/api/employees/1`, {
    method: 'PATCH',
    headers: write(),
    body: JSON.stringify({ displayName: 'Updated', employeeCode: 'EMP-UPDATED' })
  });
  assert.equal(response.status, 401);
});

test('allows admins to edit employee data', async () => {
  const response = await fetch(`${baseUrl}/api/employees/1`, {
    method: 'PATCH',
    headers: write(adminCookie),
    body: JSON.stringify({ displayName: 'Empleado Actualizado', employeeCode: 'EMP-UPDATED' })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.employee.displayName, 'Empleado Actualizado');
  assert.equal(body.employee.employeeCode, 'EMP-UPDATED');
  assert.equal(body.employee.checkInCount, 1);
});

test('validates employee edits', async () => {
  const response = await fetch(`${baseUrl}/api/employees/1`, {
    method: 'PATCH',
    headers: write(adminCookie),
    body: JSON.stringify({ displayName: '', employeeCode: '!' })
  });
  assert.equal(response.status, 400);
});

test('capture rejects anonymous requests', async () => {
  const response = await fetch(`${baseUrl}/capture`, {
    method: 'POST',
    headers: write(),
    body: JSON.stringify({ name: 'Test' })
  });
  assert.equal(response.status, 401);
});

test('capture validates required fields for admins', async () => {
  const response = await fetch(`${baseUrl}/capture`, {
    method: 'POST',
    headers: write(adminCookie),
    body: JSON.stringify({ name: 'Test' })
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'No image provided' });
});

test('authenticates a terminal before parsing capture data', async () => {
  const response = await fetch(`${baseUrl}/recognize-face`, {
    method: 'POST', headers: write(), body: '{}'
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'KIOSK_REQUIRED');
});

test('rejects admin writes unless the origin and CSRF cookie/header agree', async () => {
  for (const headers of [{ cookie: adminCookie, origin, ...json }, write(adminCookie, { origin: 'https://invalid.example' })]) {
    const response = await fetch(`${baseUrl}/admin/kiosks`, {
      method: 'POST', headers, body: JSON.stringify({ label: 'Synthetic tablet' })
    });
    assert.equal(response.status, 403);
  }
});

test('pairing is single-use, capture decisions are private, and revocation blocks the terminal', async () => {
  const backend = await import('../database-provider.js');
  const who = await backend.createEmployee({ displayName: 'Prueba Integración', employeeCode: 'TEST-FACE',
    comprefaceSubject: faceSubject, comprefaceImageId: 'synthetic-link' });
  const result = await fetch(`${baseUrl}/admin/kiosks`, {
    method: 'POST', headers: write(adminCookie), body: JSON.stringify({ label: 'Tablet de prueba' })
  });
  assert.equal(result.status, 201);
  const terminal = await result.json();
  const pair = () => fetch(`${baseUrl}/kiosk/pair`, { method: 'POST', headers: write(),
    body: JSON.stringify({ code: terminal.pairingCode }) });
  const paired = await pair();
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  assert.equal((await pair()).status, 400);
  const capture = (image = fixture, key = randomUUID()) => fetch(`${baseUrl}/recognize-face`, {
    method: 'POST', headers: write(cookie, { 'Idempotency-Key': key }), body: JSON.stringify({ image })
  });
  assert.equal((await capture('no es una imagen')).status, 400);
  const oversized = await capture(' '.repeat(2_900_000));
  assert.equal(oversized.status, 413);
  const captureKey = randomUUID();
  const accepted = await capture(fixture, captureKey);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  const decision = await accepted.json();
  assert.deepEqual(Object.keys(decision).sort(), ['eventRef', 'firstName', 'occurredAt', 'status']);
  assert.equal(decision.firstName, 'Prueba');
  assert.match(decision.eventRef, /^[a-f0-9-]{36}$/);
  assert.deepEqual(await (await capture(fixture, captureKey)).json(), decision);
  assert.equal((await backend.listCheckIns({ employeeId: who.id })).total, 1);
  await backend.setEmployeeActive({ id: who.id, active: false });
  assert.equal((await capture()).status, 422);
  assert.equal((await backend.listCheckIns({ employeeId: who.id })).total, 1);
  const listed = await fetch(`${baseUrl}/admin/kiosks`, { headers: { cookie: adminCookie } });
  assert.equal(JSON.stringify(await listed.json()).includes(terminal.pairingCode), false);
  assert.equal((await fetch(`${baseUrl}/admin/kiosks/${terminal.id}`, { method: 'DELETE', headers: write(adminCookie) })).status, 204);
  assert.equal((await capture()).status, 401);
});

test('records an active employee manually without images or similarity', async () => {
  const backend = await import('../database-provider.js');
  const who = await backend.createEmployee({ displayName: 'Prueba Manual', employeeCode: 'TEST-MANUAL',
    comprefaceSubject: 'pending_TEST_MANUAL', comprefaceImageId: null });
  const result = await fetch(`${baseUrl}/admin/checkins/manual`, { method: 'POST', headers: write(adminCookie, { 'Idempotency-Key': 'manual-checkin-fixture-01' }),
    body: JSON.stringify({ employeeId: who.id, reason: 'Identidad verificada por el supervisor' }) });
  assert.equal(result.status, 201);
  assert.equal((await result.json()).status, 'recorded');
  const checkin = (await backend.listCheckIns({ employeeId: who.id })).items[0];
  assert.equal(checkin.similarity, null);
  assert.equal(checkin.method, 'manual');
});

test('allows preflight requests from the production custom domain', async () => {
  const origin = 'https://facerecognize.schneidersebastian.com';
  const response = await fetch(`${baseUrl}/recognize`, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type'
    }
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
});

const writeOp = (url, method, key, payload) => fetch(baseUrl + url, {
  method, headers: write(adminCookie, { 'Idempotency-Key': key }),
  ...(payload ? { body: JSON.stringify(payload) } : {})
});
const readOperations = async () => (await (await fetch(baseUrl + '/api/admin/face-diagnostics', {
  headers: { cookie: adminCookie }
})).json()).operations;

test('enrollment serializes concurrent requests, replays once and rejects incompatible intent', async () => {
  const request = { name: 'Piloto Uno', employeeCode: 'PILOT-01', image: fixture };
  const key = 'operation-enrollment-replay-1';
  const before = uploadCalls;
  assert.equal((await writeOp('/capture','POST','short',request)).status,400);
  const responses = await Promise.all([writeOp('/capture','POST',key,request),writeOp('/capture','POST',key,request)]);
  assert.ok(responses.some(res => res.status === 201));
  assert.ok(responses.every(res => [201,409].includes(res.status)));
  const first = await responses.find(res => res.status === 201).json();
  const replay = await writeOp('/capture','POST',key,request);
  assert.equal(replay.status,201);
  assert.equal((await replay.json()).image_id,first.image_id);
  assert.equal(uploadCalls,before + 1);
  assert.equal((await writeOp('/capture','POST',key,{...request,employeeCode:'PILOT-MISMATCH'})).status,409);
  const store = await import('../database-provider.js');
  const audit = await store.listAuditLog({entityId:first.employee.id});
  assert.equal(audit.filter(event => event.action === 'employee.created').length,1);
});

test('lost upload response recovered without resubmitting the photo; cleanup does not delete the new face', async () => {
  const initial = uploadCalls;
  const request = { name: 'Piloto Dos', employeeCode:'PILOT-02', image:fixture };
  uploadResponseLost = true;
  const first = await writeOp('/capture','POST','operation-upload-lost-00002',request);
  assert.equal(first.status,409);
  assert.equal(uploadCalls, initial + 1);
  const [pending] = await readOperations();
  assert.equal(pending.status,'uncertain');
  const recovered = await fetch(baseUrl + '/api/admin/face-operations/' + pending.id + '/retry',{
    method:'POST', headers: write(adminCookie)
  });
  assert.equal((await recovered.json()).operation.status,'complete');
  const replay = await (await writeOp('/capture','POST','operation-upload-lost-00002',request)).json();
  const old = replay.employee;
  assert.equal(uploadCalls,initial + 1);

  deleteUnavailable = true;
  const replacement = await writeOp(`/api/employees/${old.id}/face`,'POST','operation-replace-cleanup-02',{image:fixture});
  assert.equal(replacement.status,200);
  const { employee: current, cleanupPending } = await replacement.json();
  assert.equal(cleanupPending,true);
  assert.notEqual(current.comprefaceSubject,old.comprefaceSubject);
  assert.equal(remoteFaces.get(old.comprefaceSubject),old.comprefaceImageId);
  assert.equal(remoteFaces.get(current.comprefaceSubject),current.comprefaceImageId);
  const [cleanup] = await readOperations();
  assert.equal(cleanup.status,'cleanup_pending');
  const retryUrl = baseUrl + '/api/admin/face-operations/' + cleanup.id + '/retry';
  let retry = await fetch(retryUrl,{method:'POST',headers:write(adminCookie)});
  assert.equal((await retry.json()).operation.errorCode,'REMOTE_CLEANUP_PENDING');
  deleteUnavailable = false;
  remoteFaces.delete(old.comprefaceSubject); // The earlier deletion completed remotely but was not confirmed.
  retry = await fetch(retryUrl,{method:'POST',headers:write(adminCookie)});
  assert.equal((await retry.json()).operation.status,'complete');
  assert.equal(remoteFaces.get(current.comprefaceSubject),current.comprefaceImageId);
  assert.equal((await readOperations()).length,0);

  const getVerification = () => fetch(baseUrl + `/api/admin/face-diagnostics/${old.id}/verification`, {
    headers:{cookie:adminCookie}
  }).then(res=>res.json());
  assert.equal((await getVerification()).synchronization,'verified');
  remoteFaces.set(current.comprefaceSubject,'wrong-image');
  assert.equal((await getVerification()).synchronization,'desynchronized');
  remoteFaces.set(current.comprefaceSubject,current.comprefaceImageId);
  const blank = await writeOp(`/api/admin/face-diagnostics/${old.id}`,'PATCH','optional-for-reassignment',{subject:'new-pending-test'});
  assert.equal((await blank.json()).employee.comprefaceImageId,null);
  assert.equal((await getVerification()).synchronization,'pending');
  const store = await import('../database-provider.js');
  assert.ok((await store.listAuditLog({entityId:old.id})).some(event => event.action === 'employee.face_reassigned'));
});

test('manual attendance replays only the same administrator, employee and reason', async () => {
  const provider = await import('../database-provider.js');
  const who = await provider.createEmployee({ displayName:'Otra Prueba Manual',employeeCode:'PILOT-03',
    comprefaceSubject:'manual-pilot-03',comprefaceImageId:null });
  const key = 'another-manual-checkin-03';
  const body = {employeeId:who.id,reason:'Registro supervisado'};
  const [a,b] = await Promise.all([writeOp('/admin/checkins/manual','POST',key,body),writeOp('/admin/checkins/manual','POST',key,body)]);
  assert.equal(a.status,201);
  assert.equal(b.status,201);
  assert.deepEqual(await a.json(),await b.json());
  assert.equal((await writeOp('/admin/checkins/manual','POST',key,{...body,reason:'Otro motivo'})).status,409);
  assert.equal((await provider.listCheckIns({employeeId:who.id})).total,1);
  assert.equal((await provider.listAuditLog({entityId:who.id})).filter(item=>item.action==='employee.manual_check_in').length,1);
});

test('abandoning an uncertain empty subject never links a late remote example', async () => {
  const provider = await import('../database-provider.js');
  const actor = Number((await provider.findAdminByUsername('admin-test')).id);
  const { op } = await provider.faceOperationStore.reserve({kind:'enroll',actor,key:'abandoned-enrollment-004',
    code:'ABANDON-04',displayName:'Synthetic test four'});
  await provider.faceOperationStore.markUpload(op.id,'uncertain','REMOTE_RESULT_UNKNOWN');
  const send = (action) => fetch(baseUrl + '/api/admin/face-operations/' + op.id + '/' + action, {
    method:'POST', headers:write(adminCookie)
  });
  assert.equal((await send('abandon')).status,409);
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    assert.equal((await (await send('abandon')).json()).operation.status,'orphan_watch');
  } finally { Date.now = realNow; }
  const next = await writeOp('/capture','POST','new-enrollment-after-abandon',{image:fixture,name:'Synthetic test four',employeeCode:'ABANDON-04'});
  assert.equal(next.status,201);
  const live = (await next.json()).employee;
  remoteFaces.set(op.subject,'late-synthetic-reference');
  // A late reference from the abandoned subject is cleaned, not assigned to the employee.
  assert.equal((await (await send('retry')).json()).operation.status,'failed');
  assert.equal(remoteFaces.get(op.subject),undefined);
  assert.equal((await provider.getEmployeeById(live.id)).comprefaceImageId,live.comprefaceImageId);
});
