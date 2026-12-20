import assert from 'node:assert/strict';
import { after, test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
delete process.env.DATABASE_URL;
const { decideAttendance } = await import('../attendanceDecision.js');
const { chooseAttendanceCandidate } = await import('../src/attendance-rule.js');
const { adaptRecognition } = await import('../faceRecognice.js');
const { closeDatabase } = await import('../database-provider.js');
after(closeDatabase);

const config = { detectionThreshold: .8, similarityThreshold: .9, ambiguityMargin: .08, timeoutMs: 2000 };
const high = { subject: 'synthetic-best', similarity: .97 };
const weak = { subject: 'synthetic-second', similarity: .87 };
const candidate = (subjects, probability = .95) => ({ box: { probability }, subjects });
const frame = (...result) => ({ result });
const evidence = { image: {}, kioskId: 'terminal-example-abcd', sessionDigest: 'a'.repeat(64), idempotencyKey: 'capture-example-abcd' };

test('requires one face at sufficient confidence and ranks distinct, finite candidates', () => {
  assert.deepEqual(chooseAttendanceCandidate([{detectionProbability:.95,candidates:[weak,high]}], config), {
    subject: high.subject, similarity: high.similarity, detectionProbability: .95
  });
  const uncertain = [
    frame(), frame(candidate([high]), candidate([weak])), frame(candidate([high], .79)),
    frame(candidate([weak])), frame(candidate([high, { ...weak, similarity: .91 }])),
    frame(candidate([high, { ...weak, subject: high.subject }])),
    frame(candidate([high, { ...weak, similarity: Number.NaN }])),
    frame(candidate([{ ...high, similarity: '0.97' }])),
    frame(candidate([{ ...high, similarity: Infinity }])),
    frame(candidate([high], null))
  ];
  for (const result of uncertain) assert.equal(chooseAttendanceCandidate(adaptRecognition(result), config), null);
});

test('rejects an unmapped top candidate without using the runner-up; never writes', async () => {
  let checks = 0;
  const result = await decideAttendance(evidence, {
    config,
    recognize: async () => frame(candidate([weak, high])),
    lookup: async (name) => {
      checks++;
      assert.equal(name, high.subject);
      return null;
    },
    verify: async () => assert.fail('Unexpected provider verification'),
    record: async () => assert.fail('Unexpected attendance write')
  });
  assert.equal(checks, 1);
  assert.deepEqual(result, { status: 'retry', code: 'recognition_uncertain' });
});

test('requires the exact link and returns only a minimal committed decision', async () => {
  const makeDeps = (verified) => ({
    config,
    recognize: async () => frame(candidate([high])),
    lookup: async () => ({ employeeId: 321, imageId: 'synthetic-image' }),
    verify: async (value) => {
      assert.deepEqual(value, { subject: high.subject, imageId: 'synthetic-image' });
      return verified;
    },
    record: async (value) => {
      assert.equal(verified, true);
      assert.equal(value.employeeId, 321);
      assert.equal(value.kioskId, evidence.kioskId);
      assert.equal(value.sessionDigest, evidence.sessionDigest);
      assert.match(value.idempotencyKey, /^capture-v1:[0-9a-f]{64}$/);
      return { eventRef: 'opaque-ref-from-db', checkedInAt: '2026-01-01T10:00:00Z', displayName: '  Ana Ejemplo' };
    }
  });
  assert.equal((await decideAttendance(evidence, makeDeps(false))).status, 'retry');
  assert.deepEqual(await decideAttendance(evidence, makeDeps(true)), {
    status: 'accepted', firstName: 'Ana', occurredAt: '2026-01-01T10:00:00Z', eventRef: 'opaque-ref-from-db'
  });
});
