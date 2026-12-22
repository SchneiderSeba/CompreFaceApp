import assert from 'node:assert/strict';
import { test } from 'node:test';

const enabled = process.env.RUN_INTEGRATION_TESTS === 'true';
function integrationTarget(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('INTEGRATION_BACKEND_URL explícita requerida.'); }
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('INTEGRATION_BACKEND_URL debe ser el origen local del backend de ensayo.');
  return url.origin;
}
const backendUrl = enabled ? integrationTarget(process.env.INTEGRATION_BACKEND_URL) : null;

test('staging integration: backend, PostgreSQL and CompreFace are healthy', { skip: !enabled }, async () => {
  const response = await fetch(`${backendUrl}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.services.backend, 'ok');
  assert.equal(body.services.database, 'postgresql');
  assert.equal(body.services.compreface, 'ok');
});

test('staging integration: liveness endpoint responds without authentication', { skip: !enabled }, async () => {
  const response = await fetch(`${backendUrl}/api/health/live`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'ok');
});
