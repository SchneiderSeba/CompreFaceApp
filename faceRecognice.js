import {AppError} from './src/http-errors.js';
import { compreFaceBaseUrl } from './clientCompreFace.js';
import 'dotenv/config';

const apiKeyVariable = process.env.COMPREFACE_API_KEY_ENV || 'COMPRE_FACE_API_KEY';
const apiKey = process.env[apiKeyVariable];

function threshold(name, defaultValue, min = 0, max = 1) {
  const value = Number(process.env[name] || defaultValue);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid recognition setting: ${name}`);
  }
  return value;
}

const detectionThreshold = threshold('COMPREFACE_DETECTION_THRESHOLD', 0.8, 0.1);
const similarityThreshold = threshold('COMPREFACE_SIMILARITY_THRESHOLD', 0.9, 0.5);
const ambiguityMargin = threshold('COMPREFACE_AMBIGUITY_MARGIN', 0.08, 0.01, 0.5);
const timeoutMs = Math.trunc(threshold('COMPREFACE_TIMEOUT_MS', 8000, 1000, 30000));

export const recognitionConfiguration = {
  configured: Boolean(apiKey && compreFaceBaseUrl),
  apiKeyVariable,
  detectionThreshold,
  similarityThreshold,
  ambiguityMargin,
  timeoutMs
};

function serviceError(code,status) {
  return new AppError(code,code,status,{expose:false});
}

async function parseResponse(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 128 * 1024) throw serviceError('recognition_unavailable', 502);
      chunks.push(value);
    }
    return length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
  } catch {
    // Don't retain the payload or even JSON parsing errors containing content.
    await reader.cancel().catch(() => {});
    throw serviceError('recognition_unavailable', 502);
  } finally {
    reader.releaseLock();
  }
}

async function requestCompreFace(endpoint, { method = 'GET', image, params, signal } = {}) {
  if (!recognitionConfiguration.configured) throw serviceError('recognition_unavailable', 503);
  const url = new URL(endpoint, `${compreFaceBaseUrl}/`);
  for (const [name, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  }

  let body;
  if (image) {
    body = new FormData();
    body.append('file', new Blob([image.buffer], { type: image.mimeType }), `capture.${image.extension}`);
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'x-api-key': apiKey },
      body,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw serviceError('recognition_unavailable', 503);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // Do not retain, log or return the upstream error body.
    throw Object.assign(serviceError('recognition_unavailable', 502), { upstreamStatus: response.status });
  }
  return parseResponse(response);
}

export async function checkRecognitionService() {
  // Health needs only an authenticated status, not the content of the subject list.
  await requestCompreFace('/api/v1/recognition/faces', { params: { page: 0, size: 1 } });
}

export async function addCapturedFace(image, name) {
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  if (!normalizedName) throw new AppError('INVALID_INPUT','El nombre es obligatorio.',400);

  try {
    const response = await requestCompreFace('/api/v1/recognition/faces', {
      method: 'POST',
      image,
      params: { subject: normalizedName, det_prob_threshold: detectionThreshold }
    });
    if (response?.subject !== normalizedName || typeof response?.image_id !== 'string' || !response.image_id) {
      throw serviceError('recognition_unavailable', 502);
    }
    return { success: true, name: normalizedName, image_id: response.image_id, subject: response.subject };
  } catch (error) {
    if (error.upstreamStatus === 400) {
      throw new AppError('FACE_REJECTED','No se detectó un rostro con suficiente claridad.',422);
    }
    throw error;
  }
}

export async function deleteCapturedFace(imageId) {
  if (!imageId) return;
  try {
    await requestCompreFace(`/api/v1/recognition/faces/${encodeURIComponent(imageId)}`, { method: 'DELETE' });
  } catch (error) {
    // A previous attempt may have completed even if its response was lost.
    if (error.upstreamStatus !== 404) throw error;
  }
}

export function adaptRecognition(response) {
  if (!Array.isArray(response?.result) || response.result.length !== 1) return [];
  return response.result.map(face => ({
    detectionProbability:face?.box?.probability,
    candidates:face?.subjects
  }));
}

export async function recognizFace(image, signal) {
  try {
    return await requestCompreFace('/api/v1/recognition/recognize', {
      method: 'POST',
      image,
      signal,
      params: {
        limit: 2,
        prediction_count: 2,
        // Detect possible bystanders below the attendance confidence requirement.
        det_prob_threshold: Math.min(0.5, detectionThreshold)
      }
    });
  } catch (error) {
    if (error.upstreamStatus === 400) return { result: [] };
    throw error;
  }
}

// Verify metadata only. Never fetch the enrollment image or expose this result publicly.
export async function verifyFaceLink({ subject, imageId }, signal) {
  try {
    const response = await requestCompreFace('/api/v1/recognition/faces', {
      params: { subject, page: 0, size: 2 }, signal
    });
    // The local model approves one image. CompreFace matches a subject against all
    // of its examples, so unexpected additional examples leave the subject unverified.
    return response?.page_number === 0 && response.total_pages === 1 && response.total_elements === 1
      && Array.isArray(response.faces) && response.faces.length === 1
      && response.faces[0]?.subject === subject && response.faces[0].image_id === imageId;
  } catch (error) {
    if (error.upstreamStatus === 404) return false;
    throw error;
  }
}

// Compare only metadata in the unique subject allocated before the upload.
export async function inspectFaceSubject(subject, signal) {
  const response = await requestCompreFace('/api/v1/recognition/faces', {
    params: { subject, page: 0, size: 2 }, signal
  });
  const { faces, total_elements: total, total_pages: pages, page_number: page } = response ?? {};
  if (page !== 0 || !Array.isArray(faces)) throw serviceError('recognition_unavailable', 502);
  if (total === 0 && (pages === 0 || pages === 1) && faces.length === 0) return { state: 'empty' };
  if (total === 1 && pages === 1 && faces.length === 1 && faces[0].subject === subject
      && /^[A-Za-z0-9_-]{1,128}$/.test(faces[0].image_id ?? '')) {
    return { state: 'found', imageId: faces[0].image_id };
  }
  return { state: 'ambiguous' };
}
