import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkedTarget, parseDatabaseUrl } from '../scripts/database-recovery.mjs';

const source = 'postgresql://synthetic:fake-pass@source.invalid:5432/faceapp';
const target = 'postgresql://synthetic:fake-pass@127.0.0.1:5432/faceapp_restore_test?sslmode=disable';
const base = { BACKUP_SOURCE_DATABASE_URL: source, RESTORE_TARGET_DATABASE_URL: target,
  RESTORE_CONFIRM_DATABASE: 'faceapp_restore_test' };

test('destination whitelist and explicit confirmation', () => {
  assert.equal(checkedTarget(base).database, 'faceapp_restore_test');
  for (const change of [
    { RESTORE_CONFIRM_DATABASE: '' },
    { BACKUP_SOURCE_DATABASE_URL: target.replace('127.0.0.1', 'origin.invalid') },
    { RESTORE_TARGET_DATABASE_URL: target.replace('127.0.0.1', 'remote.invalid') },
    { RESTORE_TARGET_DATABASE_URL: target.replace('faceapp_restore_test', 'faceapp') },
    { RESTORE_TARGET_DATABASE_URL: target + '&hostaddr=198.51.100.1' },
    { RESTORE_TARGET_DATABASE_URL: target + '&sslmode=require' },
    { RESTORE_TARGET_DATABASE_URL: target.replace('127.0.0.1', 'localhost') },
  ]) assert.throws(() => checkedTarget({ ...base, ...change }));
  assert.throws(() => parseDatabaseUrl('not-a-url-fake-pass', 'SOURCE'), error => !error.message.includes('fake-pass'));
});

const childEnv = (env = {}) => {
  const result = { ...process.env, ...env };
  delete result.NODE_TEST_CONTEXT;
  return result;
};
const run = (args, env = {}) =>
  spawnSync(process.execPath, args, { env: childEnv(env), encoding: 'utf8' });

test('recovery CLI uses a private dump, rejects unsafe targets, never cleans, and restores in one transaction', { skip: process.platform === 'win32' }, (t) => {
  // Fake executables receive no real credentials and never reach a database.
  const path = mkdtempSync(join(tmpdir(), 'faceapp-recovery-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, 'test.dump'), log = join(path, 'log');
  for (const name of ['pg_dump', 'psql', 'pg_restore']) {
    writeFileSync(join(path, name), `#!/bin/sh
printf '%s|%s|%s|%s\\n' "${name}" "$PGDATABASE" "${'${*}'}" "${'${PGHOSTADDR-unset}'}" >> "$FAKE_LOG"
if [ "${name}" = pg_dump ]; then printf 'synthetic-dump'; fi
if [ "${name}" = psql ]; then printf '%s\\n' "$FAKE_PROBE"; fi
exit 0
`, { mode: 0o700 });
  }
  const env = { ...base, PATH: path + ':' + process.env.PATH, FAKE_LOG: log,
    FAKE_PROBE: 'faceapp_restore_test|empty', PGHOSTADDR: '198.51.100.1' };
  const cli = (action, changes = {}) => run(['scripts/database-recovery.mjs', action, file], { ...env, ...changes });
  assert.equal(cli('restore').status, 1);
  assert.equal(existsSync(log), false);
  assert.equal(cli('backup').status, 0);
  assert.equal(readFileSync(file, 'utf8'), 'synthetic-dump');
  assert.equal(cli('backup').status, 1);
  assert.equal(cli('restore', { RESTORE_CONFIRM_DATABASE: '' }).status, 1);
  assert.equal(cli('restore', { FAKE_PROBE: 'faceapp_restore_test|nonempty' }).status, 1);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /pg_restore\|/);
  assert.equal(cli('restore').status, 0);
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, /pg_restore\|faceapp_restore_test\|.*--single-transaction.*--no-owner.*--no-acl/);
  assert.doesNotMatch(calls, /--clean|fake-pass|198\.51\.100\.1/);
  assert.match(calls, /\|unset/);
});

test('smoke test never falls back to live, and rejects remote target', () => {
  for (const value of ['', 'https://comprefaceapp-production-a8a0.up.railway.app']) {
    const result = run(['--test', 'tests/integration.production.test.js'],
      { RUN_INTEGRATION_TESTS: 'true', INTEGRATION_BACKEND_URL: value });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /INTEGRATION_BACKEND_URL/);
  }
  assert.equal(run(['--test', 'tests/integration.production.test.js'],
    { RUN_INTEGRATION_TESTS: 'false', INTEGRATION_BACKEND_URL: '' }).status, 0);
});

test('smoke test hits only the explicitly configured synthetic backend', async (t) => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const visited = [];
  const server = createServer((req, res) => {
    visited.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', services: { backend: 'ok', database: 'postgresql', compreface: 'ok' } }));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => server.close());
  const status = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', 'tests/integration.production.test.js'], {
      env: childEnv({ RUN_INTEGRATION_TESTS: 'true', INTEGRATION_BACKEND_URL: 'http://127.0.0.1:' + server.address().port }),
      stdio: 'ignore'
    });
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(status, 0);
  assert.deepEqual(visited.sort(), ['/api/health', '/api/health/live']);
});
