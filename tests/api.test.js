import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseCsv } from 'csv-parse/sync';

const dir = mkdtempSync(join(tmpdir(),'report-api-fixture-'));
const apiSqlite = join(dir,'fixture.sqlite');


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
let engineUnavailable = false;
let engineHealthCalls = 0;
let engineRequestCalls = 0;
const telemetryFixtureToken='synthetic-myadmin-test-'+'x'.repeat(32);
const readTelemetry=async()=>{const r=await fetch(baseUrl+'/internal/telemetry',{headers:{Authorization:'Bearer '+telemetryFixtureToken}});assert.equal(r.status,200);return r.json();};
before(async () => {
  process.env.DATABASE_PATH = apiSqlite;
  process.env.MYADMIN_TELEMETRY_READ_TOKEN=telemetryFixtureToken;
  process.env.MYADMIN_TELEMETRY_WINDOW_SECONDS='60';
  if (process.env.CF_TEST_API_DATABASE_URL) process.env.DATABASE_URL = process.env.CF_TEST_API_DATABASE_URL;
  else delete process.env.DATABASE_URL;
  process.env.ADMIN_USERNAME = 'admin-test';
  process.env.ADMIN_PASSWORD = 'a-strong-test-password';
  process.env.ADMIN_DISPLAY_NAME = 'Admin Test';
  process.env.REPORT_TIME_ZONE = 'Europe/Dublin';
  process.env.WORKDAY_START = '09:00';
  process.env.COMPRE_FACE_API_KEY = 'test-key';
  process.env.COMPREFACE_API_KEY_ENV = 'COMPRE_FACE_API_KEY';
  process.env.CLIENT_ORIGIN = [origin, customOrigin].join(',');
  engine = createServer((req, res) => {
    engineRequestCalls++;
    const url = new URL(req.url, 'http://localhost');
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/faces') && req.method === 'GET') engineHealthCalls++;
    if (engineUnavailable) { res.statusCode = 503; return res.end('{}'); }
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
  rmSync(dir,{recursive:true,force:true});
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

test('inventories displaced legacy facial metadata, reviews without deleting and audits shared legacy links', async () => {
  const path=baseUrl+'/api/admin/legacy-face-references?page=1&pageSize=20';
  assert.equal((await fetch(path)).status,401);
  const list=await fetch(path,{headers:{cookie:adminCookie}});
  assert.equal(list.status,200);
  assert.match(list.headers.get('cache-control'),/no-store/);
  const row=(await list.json()).references.find(item=>item.subject==='employee_EMP-TEST');
  assert.equal(row.imageId,'test-image');
  assert.equal(row.status,'pending');
  assert.equal(row.employeeId,1);
  const review=async()=>{
    const response=await fetch(baseUrl+'/api/admin/legacy-face-references/'+row.id+'/review',{method:'POST',headers:write(adminCookie)});
    assert.equal(response.status,200);
    return (await response.json()).reference;
  };
  remoteFaces.set(row.subject,row.imageId);
  let legacyDb;
  const pgURL=process.env.CF_TEST_API_DATABASE_URL;
  const change=async(sql,params)=>{
    let n=0;
    return pgURL ? legacyDb.query(sql.replace(/\?/g,()=>'$'+(++n)),params) : legacyDb.prepare(sql).run(...params);
  };
  try {
    assert.equal((await review()).status,'present');
    assert.equal(remoteFaces.get(row.subject),row.imageId);
    legacyDb=pgURL?new (await import('pg')).default.Pool({connectionString:pgURL}):new DatabaseSync(apiSqlite);
    await change('INSERT INTO users(display_name,employee_code,role,compreface_subject,compreface_image_id) VALUES (?,?,?,?,?)',
      ['Legacy synthetic','REVIEW-LEGACY','employee',row.subject,row.imageId]);
    assert.equal((await review()).status,'linked');
    assert.equal(remoteFaces.get(row.subject),row.imageId);
    await change('DELETE FROM users WHERE employee_code=?',['REVIEW-LEGACY']);
    remoteFaces.delete(row.subject); // Only the synthetic engine fixture changes here.
    assert.equal((await review()).status,'subject_empty');
    const audit=await (await fetch(baseUrl+'/api/admin/audit-log?employeeId=1',{headers:{cookie:adminCookie}})).json();
    const event=audit.audit.find(item=>item.action==='employee.legacy_face_reviewed');
    assert.equal(event.details.reviewId,row.id);
    assert.equal(event.details.outcome,'subject_empty');
    assert.equal(event.details.subject,undefined);
    assert.equal(event.details.imageId,undefined);
  }finally{
    remoteFaces.delete(row.subject);
    if(legacyDb){await change('DELETE FROM users WHERE employee_code=?',['REVIEW-LEGACY']);pgURL?await legacyDb.end():legacyDb.close();}
  }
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
  assert.equal((await response.json()).code,'INVALID_INPUT');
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

test('admin kiosk status and replacement are authenticated, and never replace an active or revoked session', async () => {
  const created = await fetch(`${baseUrl}/admin/kiosks`, {
    method: 'POST', headers: write(adminCookie), body: JSON.stringify({ label: 'Synthetic replacement' })
  });
  assert.equal(created.status, 201);
  const terminal = await created.json();
  const url = `${baseUrl}/admin/kiosks/${terminal.id}/reissue`;
  const list = async () => {
    const response = await fetch(`${baseUrl}/admin/kiosks`, { headers: { cookie: adminCookie } });
    assert.equal(response.status, 200);
    return (await response.json()).find(kiosk => kiosk.id === terminal.id);
  };
  const pending = await list();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.pairingExpiresAt, terminal.expiresAt);
  assert.equal((await fetch(url, { method: 'POST', headers: write(), body: '{}' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...json, cookie: adminCookie, origin }, body: '{}' })).status, 403);
  const reissue = () => fetch(url, { method: 'POST', headers: write(adminCookie), body: '{}' });
  const result = await reissue();
  assert.equal(result.status, 201);
  const replacement = await result.json();
  assert.equal(replacement.id, terminal.id);
  const pair = code => fetch(`${baseUrl}/kiosk/pair`, { method: 'POST', headers: write(), body: JSON.stringify({ code }) });
  assert.equal((await pair(terminal.pairingCode)).status, 400);
  const paired = await pair(replacement.pairingCode);
  assert.equal(paired.status, 200);
  const bound = await list();
  assert.equal(bound.status, 'bound');
  assert.ok(bound.sessionExpiresAt);
  assert.equal(Object.keys(bound).some(key => /digest|code|token/i.test(key)), false);
  assert.equal((await reissue()).status, 409);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${baseUrl}/kiosk/session`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/admin/kiosks/${terminal.id}`, { method: 'DELETE', headers: write(adminCookie) })).status, 204);
  assert.equal((await list()).status, 'revoked');
  assert.equal((await reissue()).status, 409);
  assert.equal((await fetch(`${baseUrl}/kiosk/session`, { headers: { cookie } })).status, 401);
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
  const telemetryBefore=await readTelemetry();
  assert.equal((await capture('no es una imagen')).status, 400);
  const oversized = await capture(' '.repeat(2_900_000));
  assert.equal(oversized.status, 413);
  const captureKey = randomUUID();
  const accepted = await capture(fixture, captureKey);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.match(accepted.headers.get('server-timing'),/^image;dur=[\d.]+, recognition;dur=[\d.]+, lookup;dur=[\d.]+, link;dur=[\d.]+, persist;dur=[\d.]+$/);
  const decision = await accepted.json();
  assert.deepEqual(Object.keys(decision).sort(), ['eventRef', 'firstName', 'occurredAt', 'status']);
  assert.equal(decision.firstName, 'Prueba');
  assert.match(decision.eventRef, /^[a-f0-9-]{36}$/);
  assert.deepEqual(await (await capture(fixture, captureKey)).json(), decision);
  assert.equal((await backend.listCheckIns({ employeeId: who.id })).total, 1);
  await backend.setEmployeeActive({ id: who.id, active: false });
  assert.equal((await capture()).status, 422);
  const callsBeforeTelemetry=engineRequestCalls;
  const telemetryAfter=await readTelemetry();
  assert.equal(engineRequestCalls,callsBeforeTelemetry,'poll must not invoke the biometric provider');
  assert.equal(telemetryAfter.metrics.recognition_successes-telemetryBefore.metrics.recognition_successes,2,'each accepted attempt, including idempotent retry, not unique check-ins');
  assert.equal(telemetryAfter.metrics.recognition_failures-telemetryBefore.metrics.recognition_failures,1,'provider-attempt retry only, not invalid pictures');
  assert.ok(telemetryAfter.metrics.recognition_latency_ms>=1);
  for(const marker of ['Prueba Integración','TEST-FACE',faceSubject,'synthetic-link',decision.eventRef,terminal.pairingCode,captureKey]) assert(!JSON.stringify(telemetryAfter).includes(marker));
  assert.equal((await backend.listCheckIns({ employeeId: who.id })).total, 1);
  const listed = await fetch(`${baseUrl}/admin/kiosks`, { headers: { cookie: adminCookie } });
  assert.equal(JSON.stringify(await listed.json()).includes(terminal.pairingCode), false);
  assert.equal((await fetch(`${baseUrl}/admin/kiosks/${terminal.id}`, { method: 'DELETE', headers: write(adminCookie) })).status, 204);
  assert.equal((await capture()).status, 401);
});

test('readiness excludes engine, full and engine health signal 503 independently; manual attendance survives', async () => {
  const check = async path => {
    const response = await fetch(baseUrl + path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return [response.status, await response.json()];
  };
  const full = await check('/api/health');
  assert.equal(full[0], 200);
  assert.equal(full[1].services.admin, 'ok');
  assert.equal(full[1].services.compreface, 'ok');
  const before = engineHealthCalls;
  engineUnavailable = true;
  try {
    assert.equal((await check('/api/health/live'))[0], 200);
    const ready = await check('/api/health/ready');
    assert.equal(ready[0], 200);
    assert.deepEqual(Object.keys(ready[1].services).sort(), ['admin', 'backend', 'database']);
    assert.equal(engineHealthCalls, before);
    const recognition = await check('/api/health/recognition');
    assert.equal(recognition[0], 503);
    assert.deepEqual(recognition[1].services, { compreface: 'unavailable' });
    const degraded = await check('/api/health');
    assert.equal(degraded[0], 503);
    assert.equal(degraded[1].services.admin, 'ok');
    assert.equal(degraded[1].services.compreface, 'unavailable');
    const requestsBefore=engineRequestCalls;
    const observed=await readTelemetry();
    assert.equal(engineRequestCalls,requestsBefore);
    assert.equal(observed.dependencies.db,'up');assert.equal(observed.dependencies.recognition,'down');
    const backend = await import('../database-provider.js');
    const who = await backend.createEmployee({ displayName: 'Prueba Motor Caído', employeeCode: 'TEST-ENGINE-OFF',
      comprefaceSubject: 'pending_TEST_ENGINE_OFF', comprefaceImageId: null });
    const result = await fetch(baseUrl + '/admin/checkins/manual', { method: 'POST',
      headers: write(adminCookie, { 'Idempotency-Key': 'engine-health-manual-001' }),
      body: JSON.stringify({ employeeId: who.id, reason: 'Identidad supervisada sin motor' }) });
    assert.equal(result.status, 201);
    assert.equal((await backend.listCheckIns({ employeeId: who.id })).items[0].method, 'manual');
  } finally { engineUnavailable = false; }
  assert.equal((await check('/api/health/recognition'))[0], 200);
  assert.equal((await readTelemetry()).dependencies.recognition,'up');
});

test('missing admin configuration yields 503 despite healthy database and engine', async () => {
  const old = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = '';
  try {
    const ready = await fetch(baseUrl + '/api/health/ready');
    assert.equal(ready.status, 503);
    assert.equal((await ready.json()).services.admin, 'not_configured');
    const full = await fetch(baseUrl + '/api/health');
    assert.equal(full.status, 503);
    assert.equal((await full.json()).services.compreface, 'ok');
    assert.equal((await fetch(baseUrl + '/api/health/live')).status, 200);
  } finally { process.env.ADMIN_PASSWORD = old; }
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

test('manual attendance replays only the same administrator, employee and reason, including after deactivation', async () => {
  const provider = await import('../database-provider.js');
  const who = await provider.createEmployee({ displayName:'Otra Prueba Manual',employeeCode:'PILOT-03',
    comprefaceSubject:'manual-pilot-03',comprefaceImageId:null });
  const actor = Number((await provider.findAdminByUsername('admin-test')).id);
  const route = '/admin/checkins/manual/recoverable';
  const key = 'another-manual-checkin-03';
  const body = {employeeId:who.id,reason:'Registro supervisado',actorId:actor};
  assert.equal((await writeOp(route,'POST',key,{...body,actorId:actor+1})).status,409);
  assert.equal((await provider.listCheckIns({employeeId:who.id})).total,0);
  const [a,b] = await Promise.all([writeOp(route,'POST',key,body),writeOp(route,'POST',key,body)]);
  assert.equal(a.status,201);
  assert.equal(b.status,201);
  const original = await a.json();
  assert.deepEqual(await b.json(),original);
  assert.equal((await writeOp(route,'POST',key,{...body,reason:'Otro motivo'})).status,409);
  await provider.setEmployeeActive({id:who.id,active:false,actorUserId:actor});
  const retry = await writeOp(route,'POST',key,body);
  assert.equal(retry.status,201);
  assert.deepEqual(await retry.json(),original);
  assert.equal((await writeOp(route,'POST',key,{...body,reason:'Otro motivo'})).status,409);
  const inactive = await writeOp(route,'POST','other-manual-checkin-unavailable',body);
  assert.equal(inactive.status,409);
  assert.equal((await inactive.json()).code,'EMPLOYEE_UNAVAILABLE');
  assert.equal((await fetch(baseUrl+route,{method:'POST',headers:write('',{'Idempotency-Key':key}),body:JSON.stringify(body)})).status,401);
  assert.equal((await provider.listCheckIns({employeeId:who.id})).total,1);
  assert.equal((await provider.listAuditLog({entityId:who.id})).filter(item=>item.action==='employee.manual_check_in').length,1);
  await provider.setEmployeeActive({id:who.id,active:true,actorUserId:actor});
  const distinct = await writeOp(route,'POST','distinct-manual-checkin-03',body);
  assert.equal(distinct.status,201);
  assert.notEqual((await distinct.json()).eventRef,original.eventRef);
  assert.equal((await provider.listCheckIns({employeeId:who.id})).total,2);
  assert.equal((await provider.listAuditLog({entityId:who.id})).filter(item=>item.action==='employee.manual_check_in').length,2);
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

test('operational timezone is the configured report zone, non-personal, uncacheable and UTC by default', async () => {
  const response = await fetch(baseUrl+'/api/operational-time-zone');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{timeZone:'Europe/Dublin'});
  assert.equal(response.headers.get('cache-control'),'no-store');
  const existing = process.env.REPORT_TIME_ZONE;
  try {
    delete process.env.REPORT_TIME_ZONE;
    const fallback = await fetch(baseUrl+'/api/operational-time-zone');
    assert.equal(fallback.status,200);
    assert.deepEqual(await fallback.json(),{timeZone:'UTC'});
  } finally { process.env.REPORT_TIME_ZONE = existing; }
});

test('report summary, list, chart and full CSV agree across Dublin midnight, DST and page ties',async()=>{
  const provider=await import('../database-provider.js');
  const staff = await Promise.all(['REPORT-A','REPORT-B','REPORT-C','REPORT-D'].map(employeeCode=>
    provider.createEmployee({displayName:employeeCode,employeeCode,comprefaceSubject:'local_'+employeeCode,comprefaceImageId:null})));
  const [a,b,c,d]=staff;
  await provider.setEmployeeActive({id:d.id,active:false});
  const pgURL=process.env.CF_TEST_API_DATABASE_URL;
  const db=pgURL
    ? new (await import('pg')).default.Pool({connectionString:pgURL})
    : new DatabaseSync(apiSqlite);
  const change=async(sql,params)=>{
    let n=0;
    return pgURL ? db.query(sql.replace(/\?/g,()=>'$'+(++n)),params) : db.prepare(sql).run(...params);
  };
  const employeeSince=async(item,instant)=>change('UPDATE empleados SET created_at=? WHERE id=?',[instant,item.id]);
  const insert=async(item,instant,method='face')=>change(
    'INSERT INTO check_ins(empleado_id,checked_in_at,method) VALUES (?,?,?)',[item.id,instant,method]);
  try {
    await employeeSince(a,'2025-01-01T00:00:00.000Z');
    await employeeSince(b,'2025-01-01T00:00:00.000Z');
    await employeeSince(c,'2026-03-30T12:00:00.000Z'); // created after the observed period
    await employeeSince(d,'2025-01-01T00:00:00.000Z'); // inactive
    await insert(a,'2026-03-28T23:59:59.000Z'); // previous local day
    await insert(a,'2026-03-29T00:00:00.000Z','manual'); // start is included
    await insert(a,'2026-03-29T08:55:00.000Z');
    for(let i=0;i<513;i++) await insert(a,'2026-03-29T12:00:00.000Z'); // ID tie across export pages
    await insert(a,'2026-03-29T23:00:00.000Z'); // exactly next midnight is excluded
    await insert(d,'2026-03-29T11:00:00.000Z'); // historical marks remain visible for inactive people

    const get=path=>fetch(baseUrl+path,{headers:{cookie:adminCookie}});
    const dates='period=range&from=2026-03-29&to=2026-03-29';
    const response=await get('/api/admin/reports?'+dates);
    assert.equal(response.status,200);
    const { report,checkIns,employeeActivity }=await response.json();
    assert.equal(report.period.timeZone,'Europe/Dublin');
    assert.equal(report.period.endExclusive,'2026-03-29T23:00:00.000Z');
    assert.equal(report.checkIns,516);
    assert.equal(report.firstEntries,2);
    assert.equal(report.lateCheckIns,1);
    assert.equal(report.withCheckIn,2);
    assert.equal(report.withoutCheckIn,1);
    assert.equal(report.eligibleEmployees,2);
    assert.deepEqual(report.chart,[{day:'2026-03-29',count:516}]);
    assert.equal(checkIns.total,516);
    assert.ok(employeeActivity.some(item=>item.employeeId===d.id));
    const filtered=await (await get('/api/admin/reports?'+dates+'&employeeId='+a.id)).json();
    assert.equal(filtered.report.checkIns,515);
    assert.equal(filtered.report.lateCheckIns,0);
    assert.equal(filtered.report.withoutCheckIn,0);
    const noMarks=await (await get('/api/admin/reports?'+dates+'&employeeId='+b.id)).json();
    assert.equal(noMarks.report.checkIns,0);
    assert.equal(noMarks.report.withoutCheckIn,1);
    assert.deepEqual(noMarks.report.chart,[{day:'2026-03-29',count:0}]);
    const one=await (await get('/api/admin/check-ins?'+dates+'&employeeId='+a.id+'&page=2&pageSize=5')).json();
    assert.equal(one.total,515);
    assert.equal(one.items.length,5);
    const relative=await (await get('/api/admin/reports?period=week&employeeId='+a.id)).json();
    assert.equal(relative.report.chart.length,7);
    assert.equal(relative.report.checkIns,0);

    const csv=await get('/api/admin/reports/daily.csv?'+dates+'&page=3&employeeId='+a.id);
    assert.equal(csv.status,200);
    assert.equal(csv.headers.get('x-report-row-count'),'515');
    const data=parseCsv(await csv.text(),{columns:true});
    assert.equal(data.length,515);
    assert.equal(new Set(data.map(row=>row.id)).size,515);
    assert.ok(Number(data[0].id)>Number(data[249].id));
    assert.equal(data[0].fecha_sede,'2026-03-29 13:00:00');
    assert.equal(data.at(-1).metodo,'manual');
    assert.ok(data.every(row=>row.zona_horaria==='Europe/Dublin' && row.legajo==='REPORT-A'));
    const empty=await get('/api/admin/reports/daily.csv?'+dates+'&employeeId='+b.id);
    assert.equal(empty.headers.get('x-report-row-count'),'0');
    assert.deepEqual(parseCsv(await empty.text(),{columns:true}),[]);

    const pinned = dates+'&employeeId='+a.id+'&asOf='+encodeURIComponent('2026-03-29T13:00:00.000Z');
    const beforeCut=(await (await get('/api/admin/reports?'+pinned)).json()).report;
    await insert(a,'2026-03-29T13:00:00.000Z'); // strict upper bound, not part of the frozen filter
    const pinnedList=await (await get('/api/admin/check-ins?'+pinned)).json();
    const pinnedExport=await get('/api/admin/reports/daily.csv?'+pinned);
    assert.equal(beforeCut.checkIns,515);
    assert.equal(pinnedList.total,515);
    assert.equal(pinnedExport.headers.get('x-report-row-count'),'515');
    assert.equal(parseCsv(await pinnedExport.text(),{columns:true}).length,515);

    // Check an exact wall-clock threshold, over a DST fold, and across the end-of-day boundary.
    await insert(b,'2026-10-25T09:00:00.000Z');
    await insert(b,'2026-10-25T13:00:00.000Z');
    await insert(b,'2026-10-25T00:30:01.000Z');
    await insert(b,'2026-10-25T01:30:01.000Z');
    await insert(b,'2026-10-26T00:00:00.000Z');
    await insert(a,'2026-10-25T09:00:00.000Z');
    await insert(a,'2026-10-25T13:00:00.000Z');
    const winter='from=2026-10-25&to=2026-10-25';
    const fold=await (await get('/api/admin/reports?'+winter)).json();
    assert.equal(fold.report.checkIns,6);
    assert.equal(fold.report.firstEntries,2);
    assert.equal(fold.report.lateCheckIns,0);
    assert.equal((await get('/api/admin/reports?period=range&from=2026-02-30&to=2026-03-01')).status,400);
    assert.equal((await get('/api/admin/check-ins?employeeId=1abc')).status,400);
    assert.equal((await get('/api/admin/reports/daily.csv?from=2026-03-31&to=2026-03-01')).status,400);
  } finally { if(pgURL) await db.end(); else db.close(); }
});

test('keeps an erroneous mark, excludes it after its correction cutoff and attributes the adjustment to the admin', async () => {
  const store = await import('../database-provider.js');
  const person=await store.createEmployee({employeeCode:'ADJ-01',displayName:'Empleado corrección'});
  assert.equal(person.comprefaceSubject,null);
  await assert.rejects(async()=>store.createCheckIn({employeeId:person.id,similarity:1.01,detectionProbability:0.9}),{code:'INVALID_ATTENDANCE_SCORE'});
  const mark=await store.createCheckIn({employeeId:person.id,similarity:0,detectionProbability:1});
  const filter='period=week&employeeId='+person.id;
  // SQLite fixture timestamps have millisecond resolution and older marks may be second-resolution.
  await new Promise(resolve=>setTimeout(resolve,12));
  const read=async(route,params=filter)=>fetch(baseUrl+'/api/admin/'+route+'?'+params,{headers:{cookie:adminCookie}});
  const before=await (await read('reports')).json();
  assert.equal(before.report.checkIns,1);
  assert.equal(before.checkIns.items[0].id,mark.id);
  const target=baseUrl+'/api/admin/check-ins/'+mark.id+'/void';
  const adjust=(reason,headers=write(adminCookie))=>fetch(target,{method:'POST',headers,body:JSON.stringify({reason})});
  assert.equal((await adjust('Duplicada',write(''))).status,401);
  assert.equal((await adjust('Duplicada',{...write(adminCookie),'X-CSRF-Token':'invalid'})).status,403);
  assert.equal((await adjust('  ')).status,400);
  await new Promise(resolve=>setTimeout(resolve,12));
  const results=await Promise.all([adjust('Duplicada en el turno'),adjust('Duplicada en el turno')]);
  assert.deepEqual(results.map(response=>response.status).sort(),[201,409]);
  const recorded=await results.find(response=>response.status===201).json();
  assert.equal(recorded.id,mark.id);
  const frozen=filter+'&asOf='+encodeURIComponent(before.report.period.asOf);
  assert.equal((await (await read('reports',frozen)).json()).report.checkIns,1);
  assert.equal((await (await read('reports')).json()).report.checkIns,0);
  assert.equal((await (await read('check-ins')).json()).total,0);
  assert.equal((await read('reports/daily.csv')).headers.get('X-Report-Row-Count'),'0');
  assert.equal((await read('reports/daily.csv',frozen)).headers.get('X-Report-Row-Count'),'1');
  assert.equal((await store.getEmployeeById(person.id)).checkInCount,0);
  const url=baseUrl+'/api/admin/audit-log?employeeId='+person.id;
  assert.equal((await fetch(url)).status,401);
  const response=await fetch(url,{headers:{cookie:adminCookie}});
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  const {audit}=await response.json();
  const adjustments=audit.filter(entry=>entry.action==='employee.check_in_voided');
  assert.equal(adjustments.length,1);
  assert.equal(adjustments[0].actor.displayName,'Admin Test');
  assert.equal(adjustments[0].details.eventId,mark.id);
  assert.equal(adjustments[0].details.reason,'Duplicada en el turno');
  assert.ok(adjustments[0].details.checkedInAt);
});

test('validates full employee IDs, page filters and normalized edit inputs', async () => {
  const store=await import('../database-provider.js');
  const member=await store.createEmployee({employeeCode:'INPUT-VALIDATION',displayName:'Employee Inputs'});
  const request = (route,body) => fetch(baseUrl+route,{method:'PATCH',headers:write(adminCookie),body:JSON.stringify(body)});
  const edit={displayName:'  Normalizado  ',employeeCode:'  input-lower  '};
  for (const suffix of ['1.5','1bad','01',member.id+'x']) {
    const response=await request('/api/employees/'+suffix,edit);
    assert.equal(response.status,400);
    assert.equal((await response.json()).code,'INVALID_INPUT');
  }
  assert.equal((await request('/api/employees/'+member.id,{displayName:'',employeeCode:'XX'})).status,400);
  const updated=await (await request('/api/employees/'+member.id,edit)).json();
  assert.equal(updated.employee.displayName,'Normalizado');
  assert.equal(updated.employee.employeeCode,'INPUT-LOWER');
  assert.equal((await fetch(baseUrl+'/api/employees/'+member.id)).status,401);
  const auth={headers:{cookie:adminCookie}};
  const found=await (await fetch(baseUrl+'/api/employees/'+member.id,auth)).json();
  assert.equal(found.employee.employeeCode,'INPUT-LOWER');
  for(const query of ['page=1bad','active=any','page=0','pageSize=101','sort=invalid','search=1&search=2']) {
    assert.equal((await fetch(baseUrl+'/api/employees?'+query,auth)).status,400);
  }
  const page=await (await fetch(baseUrl+'/api/employees?search=INPUT-LOWER&sort=created&page=1&pageSize=1',auth)).json();
  assert.equal(page.total,1);
  assert.equal(page.employees[0].id,member.id);
  const diagnostic=await (await fetch(baseUrl+'/api/admin/face-diagnostics?page=1&pageSize=1',auth)).json();
  assert.equal(diagnostic.diagnostics.length,1);
  assert.ok(diagnostic.total>=1);
});

test('CSV snapshot yields between pages and rejects an over-budget report before HTTP 200',async()=>{
  const provider=await import('../database-provider.js');
  const {MAX_EXPORT_ROWS}=await import('../src/report-store.js');
  const staff=await provider.createEmployee({displayName:'CSV Fixture',employeeCode:'CSV-BUDGET',comprefaceSubject:'local_CSV_BUDGET',comprefaceImageId:null});
  const pgURL=process.env.CF_TEST_API_DATABASE_URL;
  const db=pgURL?new (await import('pg')).default.Pool({connectionString:pgURL}):new DatabaseSync(apiSqlite);
  const cut='2026-04-04T12:00:00.000Z';
  const bulk=async n=>pgURL
    ? db.query('INSERT INTO check_ins(empleado_id,checked_in_at,method) SELECT $1,$2,\'manual\' FROM generate_series(1,$3::int)',[staff.id,cut,n])
    : db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO check_ins(empleado_id,checked_in_at,method) SELECT ?,?,'manual' FROM n").run(n,staff.id,cut);
  try{
    await bulk(1000);
    let release,first;
    const reached=new Promise(resolve=>{first=resolve;});
    const pause=new Promise(resolve=>{release=resolve;});
    let pageCount=0,rows=0;
    const report=provider.exportCheckIns({period:'range',from:'2026-04-04',to:'2026-04-04',employeeId:staff.id},async page=>{
      rows+=page.length;pageCount++;
      if(pageCount===1){first();await pause;}
    });
    try{
      await reached;
      // A new attendance write and ordinary HTTP request complete while export
      // is paused at a page boundary. That write must not appear in the snapshot.
      await bulk(1);
      const health=await fetch(baseUrl+'/api/auth/me',{headers:{cookie:adminCookie}});
      assert.equal(health.status,200);
    }finally{release();}
    assert.equal((await report).total,1000);assert.equal(rows,1000);assert.equal(pageCount,4);
    await bulk(MAX_EXPORT_ROWS-1000);
    const response=await fetch(baseUrl+'/api/admin/reports/daily.csv?period=range&from=2026-04-04&to=2026-04-04&employeeId='+staff.id,{headers:{cookie:adminCookie}});
    assert.equal(response.status,413);assert.equal((await response.json()).code,'REPORT_EXPORT_TOO_LARGE');
  }finally{if(pgURL)await db.end();else db.close();}
});

test('audit cursor preserves the ordered history across more than 50 concurrent inserts', async () => {
  const provider = await import('../database-provider.js');
  const person = await provider.createEmployee({employeeCode:'AUDIT-CURSOR',displayName:'Synthetic audit cursor'});
  const other = await provider.createEmployee({employeeCode:'AUDIT-OTHER',displayName:'Synthetic separate employee'});
  const pgURL = process.env.CF_TEST_API_DATABASE_URL;
  const db = pgURL ? new (await import('pg')).default.Pool({connectionString:pgURL}) : new DatabaseSync(apiSqlite);
  const query = async (sql, params) => pgURL ? (await db.query(sql, params)).rows
    : db.prepare(sql).all(Object.fromEntries(params.map((value,i)=>['$'+(i+1),value])));
  const insert = async (n, date) => {
    for(let i=0;i<n;i++) await query(
      "INSERT INTO audit_log(action,entity_type,entity_id,details,created_at) VALUES ('employee.updated','employee',$1,'{}',$2) RETURNING id",
      [person.id,date]);
  };
  const expected = async () => (await query("SELECT id FROM audit_log WHERE entity_type='employee' AND entity_id=$1 ORDER BY created_at DESC,id DESC",[person.id])).map(row=>Number(row.id));
  const read = async (cursor, employeeId=person.id) => {
    const params = new URLSearchParams({employeeId:String(employeeId)});
    if(cursor!==undefined) params.set('cursor',cursor);
    return fetch(baseUrl+'/api/admin/audit-log?'+params,{headers:{cookie:adminCookie}});
  };
  try {
    // All timestamps are tied within one millisecond, with a microsecond
    // distinction in PostgreSQL. There are exactly 100 initial events.
    await insert(49,'2026-01-01T10:00:00.000002Z');
    await insert(50,'2026-01-01T10:00:00.000001Z');
    const original = await expected();
    assert.equal(original.length,100);
    const firstResponse = await read();
    assert.equal(firstResponse.status,200);
    assert.equal(firstResponse.headers.get('cache-control'),'private, no-store');
    const first = await firstResponse.json();
    assert.equal(first.audit.length,50);
    assert.deepEqual(first.audit.map(row=>row.id), original.slice(0,50));
    assert.equal(typeof first.nextCursor,'string');

    // Competing writes both ahead of and behind the current tuple; the ID
    // fence keeps them out of the ongoing traversal, not just its first page.
    await insert(55,'2030-01-01T10:00:00.000Z');
    await insert(5,'2025-01-01T10:00:00.000Z');
    const secondResponse = await read(first.nextCursor);
    assert.equal(secondResponse.status,200);
    const second = await secondResponse.json();
    assert.deepEqual(second.audit.map(row=>row.id),original.slice(50));
    assert.equal(second.audit.length,50);
    assert.equal(second.nextCursor,null);
    assert.equal(new Set([...first.audit,...second.audit].map(row=>row.id)).size,100);

    const previous = await (await read(first.currentCursor)).json();
    assert.deepEqual(previous.audit.map(row=>row.id),first.audit.map(row=>row.id));
    const refreshed = await (await read()).json();
    assert.deepEqual(refreshed.audit.map(row=>row.id),(await expected()).slice(0,50));
    assert.notEqual(refreshed.currentCursor,first.currentCursor);
    for(const invalid of ['','not-a-cursor','v1.1.999999999999999999999.0']){
      assert.equal((await read(invalid)).status,400);
    }
    assert.equal((await read(first.nextCursor,other.id)).status,400);
    const url = baseUrl+'/api/admin/audit-log?employeeId='+person.id+'&page=1&cursor='+encodeURIComponent(first.currentCursor);
    assert.equal((await fetch(url,{headers:{cookie:adminCookie}})).status,400);
    assert.equal((await fetch(baseUrl+'/api/admin/audit-log?cursor='+encodeURIComponent(first.currentCursor))).status,401);
    const legacy = await fetch(baseUrl+'/api/admin/audit-log?employeeId='+person.id+'&page=2',{headers:{cookie:adminCookie}});
    assert.equal(legacy.status,200);
    assert.equal((await legacy.json()).page,2);
  } finally { if(pgURL) await db.end(); else db.close(); }
});

// Session authorization remains separate from the collector's scoped token.
test('MyAdmin endpoint rejects admin session and query credentials',async()=>{
  assert.equal((await fetch(baseUrl+'/internal/telemetry',{headers:{cookie:adminCookie}})).status,401);
  assert.equal((await fetch(baseUrl+'/internal/telemetry?token='+telemetryFixtureToken)).status,404);
  assert.equal((await fetch(baseUrl+'/internal/telemetry',{method:'POST',headers:{Authorization:'Bearer '+telemetryFixtureToken}})).status,404);
});
