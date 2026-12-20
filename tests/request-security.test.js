import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { boundedCounters, allowedClientOrigins } from '../src/request-security.js';
import { createKioskStore } from '../src/kiosk-store.js';
import { validateImage } from '../src/image-policy.js';
import { DatabaseSync } from 'node:sqlite';

test('strict picture limits and re-encoding discard image metadata', async () => {
  const picture = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#004466' } })
    .withMetadata({ orientation: 3 }).png().toBuffer();
  const normalized = await validateImage('data:image/png;base64,' + picture.toString('base64'));
  const info = await sharp(normalized.buffer).metadata();
  assert.equal(info.format, 'jpeg');
  assert.equal(info.exif, undefined);
  await assert.rejects(() => validateImage('data:image/jpeg;base64,' + picture.toString('base64')), { code: 'INVALID_IMAGE' });
  await assert.rejects(() => validateImage('data:image/png;base64,' + picture.subarray(0, 40).toString('base64')), { code: 'INVALID_IMAGE' });
  const tooWide = await sharp({ create: { width: 2049, height: 8, channels: 3, background: '#000' } }).jpeg().toBuffer();
  await assert.rejects(() => validateImage('data:image/jpeg;base64,' + tooWide.toString('base64')), { code: 'INVALID_IMAGE' });
});

test('quota doubles as bounded expiring state and only exact configured origins are trusted', () => {
  let clock = 0;
  const quota = boundedCounters({ limit: 1, windowMs: 2000, capacity: 1, now: () => clock });
  assert.equal(quota.take('first'), 0);
  assert.equal(quota.take('first'), 2);
  assert.equal(quota.take('second'), 2);
  clock += 2_000;
  assert.equal(quota.take('second'), 0);
  assert.deepEqual([...allowedClientOrigins('*,https://valid.example,https://invalid.example/path')], ['https://valid.example']);
});

test('kiosk storage keeps non-recoverable digests, limits time and revokes across stores', async () => {
  let time = Date.UTC(2026, 11, 20);
  const db = new DatabaseSync(':memory:');
  const store = await createKioskStore(db, false, () => time);
  const other = await createKioskStore(db, false, () => time);
  const expired = await store.create('Expirada', 1);
  time += 601_000;
  assert.equal(await store.pair(expired.pairingCode), null);
  const created = await store.create('Nueva', 1);
  const pair = await store.pair(created.pairingCode);
  assert.ok(pair.token);
  assert.ok(await other.get(pair.token));
  const row = db.prepare('SELECT * FROM kiosk_terminals WHERE id=?').get(created.id);
  assert.notEqual(row.session_digest, pair.token);
  assert.equal(row.pairing_digest, null);
  assert.equal(await other.revoke(created.id), true);
  assert.equal(await store.get(pair.token), null);
  db.close();
});
