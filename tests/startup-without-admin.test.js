import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

let server;
let baseUrl;
let closeDatabase;
let databaseClosed = false;

before(async () => {
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.DATABASE_URL;
  process.env.ADMIN_USERNAME = '';
  process.env.ADMIN_PASSWORD = '';
  process.env.COMPRE_FACE_API_KEY = '';
  process.env.COMPREFACE_API_KEY_ENV = 'COMPRE_FACE_API_KEY';

  const databaseModule = await import('../database-provider.js');
  closeDatabase = databaseModule.closeDatabase;

  const { app } = await import('../index.js');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  if (!databaseClosed) await closeDatabase();
});

test('backend remains live without optional production credentials', async () => {
  const response = await fetch(`${baseUrl}/api/health/live`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).service, 'backend');
});

test('admin login is safely disabled when credentials are missing', async () => {
  const csrf = await fetch(`${baseUrl}/csrf-token`);
  const { csrfToken } = await csrf.json();
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:5173', 'x-csrf-token': csrfToken, cookie: csrf.headers.get('set-cookie').split(';')[0] },
    body: JSON.stringify({ username: 'admin', password: 'anything' })
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /no está configurado/i);
});

test('recognition reports missing configuration without crashing the process', async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.services.backend, 'ok');
  assert.equal(body.services.compreface, 'not_configured');
});

test('production refuses to start without configured PostgreSQL even with a SQLite path', async () => {
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',"await import('./database-provider.js')"],{
    env:{...process.env,NODE_ENV:'production',DATABASE_URL:'',DATABASE_PATH:':memory:'}
  }),error=>error.code===1 && /DATABASE_URL es obligatoria en producción/.test(error.stderr));
});

test('readiness rejects unconfigured admin and missing engine is only a recognition failure', async () => {
  const ready = await fetch(baseUrl + '/api/health/ready');
  assert.equal(ready.status, 503);
  assert.deepEqual((await ready.json()).services, { backend: 'ok', database: 'sqlite', admin: 'not_configured' });
  const recognition = await fetch(baseUrl + '/api/health/recognition');
  assert.equal(recognition.status, 503);
  assert.deepEqual((await recognition.json()).services, { compreface: 'not_configured' });
});

test('database failure is readiness 503 (not a generic 500) while process still responds', async () => {
  await closeDatabase();
  databaseClosed = true;
  const ready = await fetch(baseUrl + '/api/health/ready');
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).services.database, 'unavailable');
  const full = await fetch(baseUrl + '/api/health');
  assert.equal(full.status, 503);
  assert.equal((await full.json()).services.database, 'unavailable');
  assert.equal((await fetch(baseUrl + '/api/health/live')).status, 200);
});
