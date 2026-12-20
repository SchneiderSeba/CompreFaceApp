import { chooseAttendanceCandidate } from './src/attendance-rule.js';
import { AppError } from './src/http-errors.js';
import { createHash } from 'node:crypto';
import { adaptRecognition, recognitionConfiguration, recognizFace, verifyFaceLink } from './faceRecognice.js';
import { findAttendanceCandidate, recordVerifiedCheckIn } from './database-provider.js';

const retry = Object.freeze({ status: 'retry', code: 'recognition_uncertain' });
const opaqueKey = /^[A-Za-z0-9_-]{16,128}$/;
const hexDigest = /^[a-f0-9]{64}$/;

export async function decideAttendance({ image, kioskId, sessionDigest, idempotencyKey, signal, timings }, {
  recognize = recognizFace, lookup = findAttendanceCandidate,
  verify = verifyFaceLink, record = recordVerifiedCheckIn,
  config = recognitionConfiguration
} = {}) {
  if (typeof kioskId !== 'string' || !opaqueKey.test(kioskId)
      || typeof sessionDigest !== 'string' || !hexDigest.test(sessionDigest)) {
    throw new AppError('KIOSK_REQUIRED','Terminal no autorizada.',401);
  }
  if (typeof idempotencyKey !== 'string' || !opaqueKey.test(idempotencyKey)) {
    throw new AppError('INVALID_CAPTURE_REFERENCE','Referencia de captura inválida.',400);
  }
  const deadline = AbortSignal.timeout(config.timeoutMs);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const timed = async (stage,work) => {
    const start=performance.now();
    try {return await work();} finally {if (timings) timings[stage]=performance.now()-start;}
  };
  const candidate=chooseAttendanceCandidate(adaptRecognition(await timed('recognition',()=>recognize(image,bounded))),config);
  if (!candidate) return retry;
  const link=await timed('lookup',()=>lookup(candidate.subject));
  if (!link || !(await timed('link',()=>verify({subject:candidate.subject,imageId:link.imageId},bounded)))) return retry;
  if (bounded.aborted) {
    throw new AppError('RECOGNITION_UNAVAILABLE','Motor no disponible.',503);
  }
  // Namespace for terminal-scoped keys. The DB never replays legacy rows or another employee.
  const key = 'capture-v1:' + createHash('sha256').update(JSON.stringify([kioskId, idempotencyKey])).digest('hex');
  const result = await timed('persist',()=>record({ ...link, ...candidate, idempotencyKey: key, kioskId, sessionDigest, signal: bounded }));
  if (!result) return retry;
  return {
    status: 'accepted',
    firstName: result.displayName.trim().split(/\s+/u)[0] || undefined,
    occurredAt: result.checkedInAt,
    eventRef: result.eventRef
  };
}
