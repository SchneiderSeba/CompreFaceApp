import { createHash } from 'node:crypto';
import { recognitionConfiguration, recognizFace, verifyFaceLink } from './faceRecognice.js';
import { findAttendanceCandidate, recordVerifiedCheckIn } from './database-provider.js';

const retry = Object.freeze({ status: 'retry', code: 'recognition_uncertain' });
const score = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const opaqueKey = /^[A-Za-z0-9_-]{16,128}$/;
const hexDigest = /^[a-f0-9]{64}$/;

export function chooseAttendanceCandidate(response, config = recognitionConfiguration) {
  if (!Array.isArray(response?.result) || response.result.length !== 1) return null;
  const [face] = response.result;
  const detectionProbability = face?.box?.probability;
  if (!score(detectionProbability) || detectionProbability < config.detectionThreshold) return null;
  const candidates = face.subjects;
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 2) return null;
  // Malformed or repeated candidate entries cannot establish an unambiguous identity.
  if (!candidates.every((candidate) => (
    typeof candidate?.subject === 'string' && candidate.subject.trim().length > 0
    && candidate.subject.length <= 512 && score(candidate.similarity)
  ))) return null;
  const [best, second] = [...candidates].sort((a, b) => b.similarity - a.similarity);
  if (best.similarity < config.similarityThreshold) return null;
  if (second && (second.subject === best.subject || best.similarity - second.similarity < config.ambiguityMargin)) return null;
  return { subject: best.subject, similarity: best.similarity, detectionProbability };
}

export async function decideAttendance({ image, kioskId, sessionDigest, idempotencyKey, signal }, {
  recognize = recognizFace, lookup = findAttendanceCandidate,
  verify = verifyFaceLink, record = recordVerifiedCheckIn,
  config = recognitionConfiguration
} = {}) {
  if (typeof kioskId !== 'string' || !opaqueKey.test(kioskId)
      || typeof sessionDigest !== 'string' || !hexDigest.test(sessionDigest)) {
    throw Object.assign(new Error('terminal_unauthorized'), { statusCode: 401 });
  }
  if (typeof idempotencyKey !== 'string' || !opaqueKey.test(idempotencyKey)) {
    throw Object.assign(new Error('invalid_capture_reference'), { statusCode: 400 });
  }
  const deadline = AbortSignal.timeout(config.timeoutMs);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const candidate = chooseAttendanceCandidate(await recognize(image, bounded), config);
  if (!candidate) return retry;
  const link = await lookup(candidate.subject);
  if (!link || !(await verify({ subject: candidate.subject, imageId: link.imageId }, bounded))) return retry;
  if (bounded.aborted) {
    throw Object.assign(new Error('recognition_unavailable'), { statusCode: 503 });
  }
  // Namespace for terminal-scoped keys. The DB never replays legacy rows or another employee.
  const key = 'capture-v1:' + createHash('sha256').update(JSON.stringify([kioskId, idempotencyKey])).digest('hex');
  const result = await record({ ...link, ...candidate, idempotencyKey: key, kioskId, sessionDigest, signal: bounded });
  if (!result) return retry;
  return {
    status: 'accepted',
    firstName: result.displayName.trim().split(/\s+/u)[0] || undefined,
    occurredAt: result.checkedInAt,
    eventRef: result.eventRef
  };
}
