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
    if (url.pathname.endsWith('/faces')) return res.end(JSON.stringify({
      faces: [{ subject: faceSubject, image_id: 'synthetic-link' }], page_number: 0, total_pages: 1, total_elements: 1
    }));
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
  const result = await fetch(`${baseUrl}/admin/checkins/manual`, { method: 'POST', headers: write(adminCookie),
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
