import assert from 'node:assert/strict';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from '../src/session-time-policy.js';

const username = 'fixture-admin';
const password = 'Synthetic-password-for-local-tests-123';
const postgres = process.env.FACEAPP_SESSION_TEST_DATABASE_URL;
let db, auth, adminId;

before(async () => {
  process.env.DATABASE_PATH = ':memory:';
  if (postgres) process.env.DATABASE_URL = postgres;
  else delete process.env.DATABASE_URL;
  process.env.ADMIN_USERNAME = username;
  process.env.ADMIN_PASSWORD = password;
  db = await import('../database-provider.js');
  auth = await import('../auth.js');
  adminId = (await db.findAdminByUsername(username)).id;
});

after(async () => { if (db) await db.closeDatabase(); });

test('normal activity renews inactivity but never extends the original eight-hour limit', async (t) => {
  const started = Date.now() + 1000;
  let now = started;
  t.mock.method(Date, 'now', () => now);
  const original = await db.createSession(adminId);
  assert.equal(original.maxAgeSeconds, SESSION_ABSOLUTE_MS / 1000);
  assert.equal(Date.parse(original.expiresAt), started + SESSION_IDLE_MS);
  for (let offset = SESSION_IDLE_MS - 1000; offset < SESSION_ABSOLUTE_MS; offset += SESSION_IDLE_MS - 1000) {
    now = started + offset;
    assert.equal((await db.getUserBySession(original.token))?.id, Number(adminId));
  }
  now = started + SESSION_ABSOLUTE_MS - 1;
  assert.ok(await db.getUserBySession(original.token));
  now += 1;
  assert.equal(await db.refreshSession(original.token), null);
  assert.equal(await db.getUserBySession(original.token), null);
});

test('idle deadline cannot be renewed once expired', async (t) => {
  const started = Date.now() + 1000;
  let now = started;
  t.mock.method(Date, 'now', () => now);
  const { token } = await db.createSession(adminId);
  now += SESSION_IDLE_MS;
  assert.equal(await db.getUserBySession(token), null);
  assert.equal(await db.refreshSession(token), null);
});

test('only one concurrent refresh wins; logout with a predecessor still revokes the live successor', async () => {
  const original = await db.createSession(adminId);
  const competing = await Promise.all([db.refreshSession(original.token), db.refreshSession(original.token)]);
  const successful = competing.filter(Boolean);
  assert.equal(successful.length, 1);
  const { token: nextToken, user } = successful[0];
  assert.ok(user && !Object.hasOwn(user, 'password_hash'));
  assert.notEqual(original.token, nextToken);
  assert.equal(await db.getUserBySession(original.token), null);
  assert.equal(await db.refreshSession(original.token), null);
  assert.equal((await db.getUserBySession(nextToken))?.id, Number(adminId));
  const next = await db.refreshSession(nextToken);
  const otherSession = await db.createSession(adminId);
  await db.deleteSession(original.token);
  assert.equal(await db.getUserBySession(next.token), null);
  assert.ok(await db.getUserBySession(otherSession.token));
  await db.deleteSession(original.token); // Idempotent.
});

test('logout racing a refresh never leaves an authenticatable successor', async () => {
  const original = await db.createSession(adminId);
  const [next] = await Promise.all([db.refreshSession(original.token), db.deleteSession(original.token)]);
  assert.equal(await db.getUserBySession(original.token), null);
  if (next) assert.equal(await db.getUserBySession(next.token), null);
});

test('disabled administration rejects existing sessions and role-restricted calls', async () => {
  const { token } = await db.createSession(adminId);
  const restore = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  try {
    assert.equal(auth.isAdminEnabled(), false);
    assert.equal(await db.getUserBySession(token), null);
    assert.equal(await db.refreshSession(token), null);
    assert.equal(await db.createSession(adminId), null);
    let responseStatus = 0;
    await auth.requireAdmin({ headers: { cookie: auth.SESSION_COOKIE + '=' + token } }, {
      status(code) { responseStatus = code; return this; },
      json() { return this; }
    }, () => assert.fail('disabled administration must not authorize'));
    assert.equal(responseStatus, 401);
  } finally {
    process.env.ADMIN_PASSWORD = restore;
    await db.deleteSession(token);
  }
});

test('malformed unrelated cookies are ignored and ambiguous admin cookies are not authenticated', () => {
  const token = randomBytes(32).toString('base64url');
  assert.equal(auth.getSessionToken({ headers: { cookie: 'broken=%ZZ; ' + auth.SESSION_COOKIE + '=' + token } }), token);
  assert.equal(auth.getSessionToken({ headers: { cookie: auth.SESSION_COOKIE + '=%ZZ' } }), null);
  const duplicate = auth.SESSION_COOKIE + '=' + token;
  assert.equal(auth.getSessionToken({ headers: { cookie: duplicate + '; ' + duplicate } }), null);
});

test('legacy SQLite sessions are invalidated without removing the admin', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faceapp-session-test-'));
  const filename = path.join(root, 'legacy.sqlite');
  const sibling = new DatabaseSync(filename);
  const token = randomBytes(32).toString('base64url');
  const salt = randomBytes(16);
  try {
    sibling.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY, username TEXT UNIQUE, password_hash TEXT, display_name TEXT NOT NULL,
        employee_code TEXT, role TEXT NOT NULL, compreface_subject TEXT, compreface_image_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id),
        expires_at TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    sibling.prepare("INSERT INTO users (id, username, password_hash, display_name, role) VALUES (19, ?, ?, 'Fixture', 'admin')")
      .run(username, salt.toString('hex') + ':' + scryptSync(password, salt, 64).toString('hex'));
    sibling.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, 19, ?)")
      .run(createHash('sha256').update(token).digest('hex'), Date.now() + SESSION_ABSOLUTE_MS);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const db = await import('./database.js');
      if (db.getUserBySession(process.env.LEGACY_SESSION) !== null) process.exit(1);
      const admin = db.findAdminByUsername(process.env.ADMIN_USERNAME);
      if (Number(admin?.id) !== 19) process.exit(2);
      if (!db.createSession(admin.id)?.token) process.exit(3);
      db.closeDatabase();
    `], { env: { ...process.env, DATABASE_PATH: filename, LEGACY_SESSION: token }, cwd: new URL('..', import.meta.url) });
    assert.equal(child.status, 0, child.stderr.toString());
    assert.equal(sibling.prepare('SELECT COUNT(*) AS count FROM sessions WHERE absolute_expires_at IS NULL').get().count, 0);
  } finally {
    sibling.close();
    fs.rmSync(root, { force: true, recursive: true });
  }
});
