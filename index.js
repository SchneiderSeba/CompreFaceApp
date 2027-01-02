import { validAdjustmentReason } from './src/data-integrity.js';
import { createMyAdminTelemetry } from './src/myadmin-telemetry.js';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  checkRecognitionService,
  recognitionConfiguration,
  verifyFaceLink
} from './faceRecognice.js';
import { cleanTempFolder } from './cleanTempImg.js';
import {
  checkDatabaseConnection,
  createEmployeeWithIdempotency,
  createSession,
  deleteSession,
  findAdminByUsername,
  getDashboardStats,
  getDashboardReport,
  getEmployeeById,
  getFaceDiagnostics,
  faceOperationStore,
  refreshSession,
  getUserBySession,
  listEmployees,
  listEmployeesPage,
  listCheckIns,
  listAuditLog, listAuditLogPage,
  voidCheckIn,
  setEmployeeActive,
  updateEmployee,
  databaseDriver, kioskStore, createManualCheckIn
} from './database-provider.js';
import { getSessionToken, isAdminEnabled, requireAdmin, SESSION_COOKIE } from './auth.js';
import { AppError, ERROR_CODES, sendError } from './src/http-errors.js';
import { isUniqueViolation, parseEmployeeFilters, parseEmployeeInput, parseFaceLink, parsePositiveId } from './src/validators.js';
import { abandonFaceOperation, applyFaceOperation, listFaceOperations, listLegacyReferences, reviewLegacyReference, requestKey as requireOperationKey, retryFaceOperation, verifyEmployeeFace } from './src/face-operations.js';
import { decideAttendance } from './attendanceDecision.js';
import { MAX_IMAGE_JSON_BYTES, validateImage } from './src/image-policy.js';
import { importEmployeeCsv, MAX_EMPLOYEE_CSV_JSON_BYTES } from './src/employee-csv.js';
import { sendReportCsv } from './src/report-export.js';
import { createLoginPolicy, verifyAdminCredential } from './src/login-policy.js';
import { reportConfiguration } from './src/report-period.js';
import { SESSION_MAX_MS, validKioskId } from './src/kiosk-store.js';
import {
  allowedClientOrigins, boundedCounters, concurrencyGate, enforceQuota, getCookie, guardWrites,
  issueCsrfToken, logRequestFailure, requestContext, setProtectedCookie
} from './src/request-security.js';

dotenv.config();

const app = express();
const telemetry = createMyAdminTelemetry();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDistPath = path.resolve(__dirname, 'FrontEnd', 'faceApp', 'dist');
const shouldServeClient = process.env.SERVE_CLIENT === 'true' || fs.existsSync(clientDistPath);
const allowedOrigins = allowedClientOrigins(process.env.CLIENT_ORIGIN);
const scriptSources = ["'self'"];

const connectSources = [
  "'self'",
  ...(process.env.COMPREFACE_PUBLIC_URL ? [process.env.COMPREFACE_PUBLIC_URL] : [])
];

const cspDirectives = {
  "default-src": ["'self'"],
  "script-src": scriptSources,
  "connect-src": connectSources,
  "img-src": ["'self'", 'data:', 'blob:']
};

const trustedHops = Number(process.env.TRUST_PROXY_HOPS ?? '0');
if (Number.isInteger(trustedHops) && trustedHops >= 1 && trustedHops <= 3) app.set('trust proxy', trustedHops);
app.disable('x-powered-by');
// Dedicated read-only bearer endpoint is not a user/session route and is not measured itself.
// Disabled or invalid configuration returns 404 before SPA or cookie/CSRF handling.
app.all('/internal/telemetry', telemetry.handler);
app.use(telemetry.middleware);
app.use(requestContext);
app.use(helmet({ contentSecurityPolicy: { directives: cspDirectives } }));
app.use(cors({
  credentials: true,
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, Boolean(origin));
    callback(new AppError('INVALID_ORIGIN', 'Origen no autorizado', 403));
  }
}));
app.use(guardWrites(allowedOrigins));

const KIOSK_COOKIE = isProduction ? '__Host-faceapp_kiosk' : 'faceapp_kiosk';
const smallJson = express.json({ limit: 8192, inflate: false });
const pictureJson = express.json({ limit: MAX_IMAGE_JSON_BYTES, inflate: false });
const importJson = express.json({ limit: MAX_EMPLOYEE_CSV_JSON_BYTES, inflate: false });
function jsonOnly(req, _res, next) {
  if (!req.is('application/json')) return next(new AppError('JSON_REQUIRED', 'Se requiere application/json', 415));
  next();
}
const imageSlots = concurrencyGate(3);
let importRunning=false;
const loginPolicy = createLoginPolicy();
const pairingAttempts = boundedCounters({ limit: 12, windowMs: 10 * 60_000 });
const ipCaptures = boundedCounters({ limit: 120, windowMs: 60_000 });
const kioskCaptures = boundedCounters({ limit: 25, windowMs: 60_000 });
const requestKey = req => req.ip || 'unknown';
const quota = (counter, key) => (req, res, next) => enforceQuota(counter, key(req), res, next);
const kioskToken = req => getCookie(req, KIOSK_COOKIE);

app.get('/csrf-token', issueCsrfToken);

async function requireKiosk(req, _res, next) {
  const terminal = await kioskStore.get(kioskToken(req));
  if (!terminal) return next(new AppError('KIOSK_REQUIRED', 'La terminal no está vinculada, venció o fue revocada.', 401));
  req.kiosk = terminal;
  next();
}

app.get('/kiosk/session', requireKiosk, (_req, res) => res.json({ active: true }));
app.post('/kiosk/pair', quota(pairingAttempts, requestKey), jsonOnly, smallJson, async (req, res) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim().toLowerCase() : null;
  const paired = await kioskStore.pair(code);
  if (!paired) return res.status(400).json({ code: 'PAIRING_INVALID', error: 'Código inválido, usado o vencido.' });
  // Re-pairing deliberately replaces the cookie; a supervisor can revoke old devices in the panel.
  setProtectedCookie(res, KIOSK_COOKIE, paired.token, SESSION_MAX_MS / 1000);
  res.json({ active: true });
});
app.delete('/kiosk/session', async (req, res) => {
  await kioskStore.unpair(kioskToken(req));
  setProtectedCookie(res, KIOSK_COOKIE, '', 0);
  res.status(204).end();
});

app.get('/admin/kiosks', requireAdmin, async (_req, res) => res.json(await kioskStore.list()));
app.post('/admin/kiosks', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  if (!label || label.length > 80 || /[\p{C}]/u.test(label)) {
    return res.status(400).json({ code: 'INVALID_LABEL', error: 'Ingresá un nombre de terminal de hasta 80 caracteres.' });
  }
  res.status(201).json(await kioskStore.create(label, req.user.id));
});
app.post('/admin/kiosks/:id/reissue', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  if (!validKioskId.test(req.params.id)) {
    return res.status(404).json({ code: 'KIOSK_NOT_FOUND', error: 'Terminal no encontrada.' });
  }
  const pairing = await kioskStore.reissue(req.params.id);
  if (!pairing) return res.status(409).json({
    code: 'KIOSK_REISSUE_UNAVAILABLE', error: 'La terminal no existe, tiene una sesión activa o fue revocada.'
  });
  res.status(201).json(pairing);
});
app.delete('/admin/kiosks/:id', requireAdmin, async (req, res) => {
  if (!validKioskId.test(req.params.id) || !await kioskStore.revoke(req.params.id)) {
    return res.status(404).json({ code: 'KIOSK_NOT_FOUND', error: 'Terminal no encontrada.' });
  }
  res.status(204).end();
});
app.post(['/admin/checkins/manual', '/admin/checkins/manual/recoverable'], requireAdmin, jsonOnly, smallJson, async (req, res) => {
  // A stale tab must not replay its pending intent under a different account.
  // The new client uses a versioned route and never falls back to older behavior.
  if (req.path.endsWith('/recoverable') && req.body?.actorId !== req.user.id) {
    return res.status(409).json({ code: 'MANUAL_ACTOR_CHANGED', error: 'La sesión ya no corresponde al administrador del ingreso.' });
  }
  const employeeId = parsePositiveId(String(req.body?.employeeId ?? ''), 'El empleado');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!validAdjustmentReason(reason)) {
    return res.status(400).json({ code: 'INVALID_REASON', error: 'Ingresá un motivo de hasta 240 caracteres.' });
  }
  const result = await createManualCheckIn({ employeeId, reason, actorUserId: req.user.id, requestKey: requireOperationKey(req.get('Idempotency-Key')) });
  if (!result) return res.status(409).json({ code: 'EMPLOYEE_UNAVAILABLE', error: 'No se puede registrar a un empleado que no está activo.' });
  res.status(201).json({ status: 'recorded', occurredAt: result.checkedInAt, eventRef: result.eventRef });
});

app.post('/api/auth/login', jsonOnly, smallJson, async (req, res) => {
  if (!isAdminEnabled()) {
    return res.status(503).json({ error: 'El acceso administrativo no está configurado' });
  }
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  // Malformed inputs have no account-dependent path. Bound password bytes before scrypt.
  if (!username || username.length > 120 || password.length > 512) {
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  }
  const slot = loginPolicy.begin(requestKey(req),username);
  if (slot.retryAfter) {
    res.set('Retry-After',String(slot.retryAfter));
    throw new AppError('RATE_LIMIT','Demasiadas solicitudes. Intentá nuevamente en unos minutos.',429);
  }
  try {
    const admin = await findAdminByUsername(username);
    if (!(await verifyAdminCredential(password,admin))) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    }
    loginPolicy.success(requestKey(req),username);
    const session = await createSession(admin.id,admin.password_hash);
    if (!session) return res.status(503).json({ error: 'El acceso administrativo no está disponible.' });
    setProtectedCookie(res, SESSION_COOKIE, session.token, session.maxAgeSeconds);
    res.json({ user: { id: admin.id, username: admin.username, displayName: admin.display_name, role: admin.role } });
  } finally { slot.release(); }
});

app.get('/api/auth/me', async (req, res) => {
  const user = isAdminEnabled() ? await getUserBySession(getSessionToken(req)) : null;
  if (!user) return res.status(401).json({ error: 'No autenticado' });
  res.json({ user });
});

app.post('/api/auth/logout', async (req, res) => {
  await deleteSession(getSessionToken(req));
  setProtectedCookie(res, SESSION_COOKIE, '', 0);
  res.status(204).end();
});

app.post('/api/auth/refresh', async (req, res) => {
  const session = isAdminEnabled() ? await refreshSession(getSessionToken(req)) : null;
  if (!session) return res.status(401).json({ error: 'No autenticado' });
  setProtectedCookie(res, SESSION_COOKIE, session.token, session.maxAgeSeconds);
  res.json({ user: session.user });
});

// Public, non-personal configuration also used by the kiosk confirmation.
app.get('/api/operational-time-zone', (_req, res) => {
  const { timeZone } = reportConfiguration();
  res.set('Cache-Control','no-store').json({ timeZone });
});

app.get('/api/employees', requireAdmin, async (req, res) => {
  if (['search','active','sort','page','pageSize'].some(key=>key in req.query)) {
    return res.set('Cache-Control','private, no-store').json(await listEmployeesPage(parseEmployeeFilters(req.query)));
  }
  res.set('Cache-Control','private, no-store').json({ employees: await listEmployees() });
});
app.get('/api/employees/:id', requireAdmin, async (req,res) => {
  const id=parsePositiveId(req.params.id,'El empleado');
  const employee=await getEmployeeById(id);
  if (!employee) throw new AppError('NOT_FOUND','Empleado no encontrado.',404);
  res.set('Cache-Control','private, no-store').json({employee});
});

app.get('/api/admin/audit-log', requireAdmin, async (req, res) => {
  const entityId = req.query.employeeId === undefined ? undefined : parsePositiveId(req.query.employeeId,'El empleado');
  // Keep the explicit page parameter available for existing API clients; the
  // employee-history UI uses the stable cursor traversal exclusively.
  if (req.query.page === undefined) {
    const result = await listAuditLogPage({entityId,cursor:req.query.cursor});
    return res.set('Cache-Control','private, no-store').json({...result,...(req.query.cursor===undefined ? {page:1} : {})});
  }
  if (req.query.cursor !== undefined) throw new AppError('INVALID_CURSOR','No se puede combinar página y cursor.',400);
  const page = parsePositiveId(req.query.page,'La página');
  if (page > 10000) throw new AppError('INVALID_PAGE','La página está fuera del rango permitido.',400);
  const audit = await listAuditLog({entityId,page});
  res.set('Cache-Control','private, no-store').json({audit,page,pageSize:50});
});

app.post('/api/admin/employees/import', requireAdmin, jsonOnly, importJson, async (req, res) => {
  if (importRunning) throw new AppError('IMPORT_BUSY','Ya hay una importación en curso.',429);
  importRunning=true;
  try {
    const result = await importEmployeeCsv(req.body?.dataBase64, {
      createEmployee: createEmployeeWithIdempotency, actorUserId: req.user.id,
      onInternalError: () => logRequestFailure(req, 'EMPLOYEE_IMPORT_FAILED')
    });
    res.status(201).json(result);
  } finally {importRunning=false;}
});

app.get('/api/admin/dashboard', requireAdmin, async (_req, res) => {
  res.json(await getDashboardStats());
});

app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  res.set('Cache-Control','private, no-store').json(await getDashboardReport(req.query));
});

app.get('/api/admin/check-ins', requireAdmin, async (req, res) => {
  res.set('Cache-Control','private, no-store').json(await listCheckIns(req.query));
});

app.post('/api/admin/check-ins/:id/void', requireAdmin, jsonOnly, smallJson, async (req,res) => {
  const id = parsePositiveId(req.params.id,'La marcación');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!validAdjustmentReason(reason)) throw new AppError('INVALID_REASON','Ingresá un motivo de hasta 240 caracteres.',400);
  const result = await voidCheckIn({id,reason,actorUserId:req.user.id});
  if (!result) throw new AppError('NOT_FOUND','Marcación no encontrada.',404);
  res.set('Cache-Control','private, no-store').status(201).json(result);
});

app.get('/api/admin/reports/daily.csv', requireAdmin, async (req, res) => {
  await sendReportCsv(res,req.query);
});

app.patch('/api/employees/:id', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const id=parsePositiveId(req.params.id,'El empleado');
  const input=parseEmployeeInput(req.body);
  try {
    const employee=await updateEmployee({id,...input,actorUserId:req.user.id});
    if (!employee) throw new AppError('NOT_FOUND','Empleado no encontrado.',404);
    res.json({employee});
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError('DUPLICATE','Ya existe un empleado con ese legajo.',409);
    throw error;
  }
});

app.patch('/api/employees/:id/status', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  if (typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'active debe ser booleano' });
  const employee = await setEmployeeActive({ id, active: req.body.active, actorUserId: req.user.id });
  if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
  res.json({ employee });
});

async function faceWrite(req, res, kind) {
  const release = req.holdCaptureSlot?.();
  try {
    const id = kind === 'enroll' ? null : parsePositiveId(req.params.id, 'El empleado');
    const {image} = req.body ?? {};
    const data = kind === 'enroll' ? parseEmployeeInput(req.body) : {};
    const result = await applyFaceOperation({ kind, actor: req.user.id, key: requireOperationKey(req.get('Idempotency-Key')),
      employeeId: id, displayName: data.displayName, code: data.employeeCode, image });
    if (kind === 'enroll') {
      return res.status(201).json({ ...result, success: true, name: result.employee.displayName,
        employeeCode: result.employee.employeeCode });
    }
    res.json(result);
  } catch (error) {
    if (!(error instanceof AppError) || error.status >= 500) logRequestFailure(req, 'FACE_OPERATION_FAILED');
    sendError(res, error);
  } finally { release?.(); }
}

app.post('/api/employees/:id/face', requireAdmin, imageSlots, jsonOnly, pictureJson,
  (req, res) => faceWrite(req, res, 'replace'));
app.delete('/api/employees/:id/face', requireAdmin, (req, res) => faceWrite(req, res, 'remove'));

app.get('/api/admin/face-diagnostics', requireAdmin, async (req, res) => {
  const page = req.query.page === undefined ? null : parseEmployeeFilters(req.query);
  const [data,operations] = await Promise.all([
    page ? listEmployeesPage(page) : getFaceDiagnostics(), listFaceOperations()
  ]);
  if (page) {
    const {employees,...metadata}=data;
    const diagnostics=employees.map(employee=>({employee,subject:employee.comprefaceSubject,
      imageId:employee.comprefaceImageId,synchronization:employee.comprefaceImageId ? 'registered' : 'pending'}));
    return res.set('Cache-Control','private, no-store').json({...metadata,diagnostics,operations});
  }
  res.set('Cache-Control','private, no-store').json({diagnostics:data,operations});
});
app.get('/api/admin/legacy-face-references', requireAdmin, async (req,res)=>{
  const {page,pageSize}=parseEmployeeFilters(req.query);
  res.set('Cache-Control','private, no-store').json(await listLegacyReferences(page,pageSize));
});
app.post('/api/admin/legacy-face-references/:id/review', requireAdmin, async(req,res)=>{
  if(!/^[a-f0-9-]{36}$/.test(req.params.id))throw new AppError('INVALID_INPUT','Referencia inválida.',400);
  res.set('Cache-Control','private, no-store').json({reference:await reviewLegacyReference(req.params.id,req.user.id)});
});
app.get('/api/admin/face-diagnostics/:id/verification', requireAdmin, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  res.json({ synchronization: await verifyEmployeeFace(id) });
});
app.post('/api/admin/face-operations/:id/retry', requireAdmin, async (req, res) => {
  if (!/^[a-f0-9-]{36}$/.test(req.params.id)) throw new AppError('INVALID_INPUT','Operación inválida.',400);
  res.json({ operation: await retryFaceOperation(req.params.id, req.user.id) });
});

app.post('/api/admin/face-operations/:id/abandon', requireAdmin, async (req, res) => {
  if (!/^[a-f0-9-]{36}$/.test(req.params.id)) throw new AppError('INVALID_INPUT','Operación inválida.',400);
  res.json({ operation: await abandonFaceOperation(req.params.id, req.user.id) });
});

app.patch('/api/admin/face-diagnostics/:id', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  const {subject,imageId}=parseFaceLink(req.body);
  try {
    if (imageId && !(await verifyFaceLink({ subject, imageId }))) {
      throw new AppError('UNVERIFIED_LINK', 'El motor no verificó ese vínculo.', 422);
    }
    await faceOperationStore.reassign({ id, subject, imageId, actor: req.user.id });
    res.json({ employee: await getEmployeeById(id), synchronization: imageId ? 'verified' : 'pending' });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError('DUPLICATE','Ese sujeto ya está vinculado a otro empleado.',409);
    }
    if (error.code === 'recognition_unavailable') throw new AppError('PROVIDER_UNAVAILABLE','No se pudo consultar al motor.',503);
    throw error;
  }
});

app.post(['/capture', '/api/employees'], requireAdmin, imageSlots, jsonOnly, pictureJson,
  (req, res) => faceWrite(req, res, 'enroll'));

app.post(['/recognize', '/recognize-face'], quota(ipCaptures, requestKey), requireKiosk,
  quota(kioskCaptures, req => req.kiosk.id), imageSlots, jsonOnly, pictureJson, async (req, res) => {
    const release = req.holdCaptureSlot();
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), 12_000);
    const disconnect = () => { if (!res.writableEnded) abort.abort(); };
    res.once('close', disconnect);
    let timings;
    let recognitionOutcome;
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey ?? '')) {
        throw new AppError('INVALID_CAPTURE_REFERENCE', 'Referencia de captura inválida.', 400);
      }
      const decoding=performance.now();
      const image=await validateImage(req.body?.image);
      timings={image:performance.now()-decoding};
      const decision=await decideAttendance({
        image,kioskId:req.kiosk.id,sessionDigest:req.kiosk.sessionDigest,
        idempotencyKey,signal:abort.signal,timings
      });
      recognitionOutcome=decision.status==='accepted';
      if (!res.destroyed) {
        res.set('Server-Timing',Object.entries(timings).map(([stage,ms])=>stage+';dur='+ms.toFixed(1)).join(', '));
        res.status(decision.status==='accepted' ? 200 : 422).json(decision);
      }
    } catch (error) {
      if (recognitionOutcome===undefined) recognitionOutcome=false;
      const status = error instanceof AppError ? error.status : 503;
      const code = status < 500 && error instanceof AppError ? error.code : 'RECOGNITION_UNAVAILABLE';
      if (status >= 500) logRequestFailure(req, code);
      if (!res.destroyed) res.status(status).json({ status: 'retry', code });
    } finally {
      telemetry.recognitionAttempt(recognitionOutcome, timings?.recognition);
      clearTimeout(deadline);
      res.off('close', disconnect);
      release();
    }
  });

// Keep process liveness, core readiness and the external facial engine independent.
// A transient CompreFace outage must not prevent supervisors from using manual attendance.
async function databaseHealth(req) {
  try {
    await checkDatabaseConnection();
    telemetry.dependency('db','up');
    return databaseDriver;
  } catch {
    telemetry.dependency('db','down');
    logRequestFailure(req, 'DATABASE_HEALTH_FAILED');
    return 'unavailable';
  }
}

async function recognitionHealth(req) {
  try {
    await checkRecognitionService();
    telemetry.dependency('recognition','up');
    return 'ok';
  } catch {
    telemetry.dependency('recognition', recognitionConfiguration.configured?'down':'unknown');
    logRequestFailure(req, 'RECOGNITION_HEALTH_FAILED');
    return recognitionConfiguration.configured ? 'unavailable' : 'not_configured';
  }
}

function adminHealth() {
  return isAdminEnabled() ? 'ok' : 'not_configured';
}

app.get('/api/health', async (req, res) => {
  const [compreface, database] = await Promise.all([recognitionHealth(req), databaseHealth(req)]);
  const admin = adminHealth();
  const healthy = compreface === 'ok' && database !== 'unavailable' && admin === 'ok';
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    services: { backend: 'ok', database, compreface, admin },
    timestamp: new Date().toISOString()
  });
});

app.get('/api/health/live', (_req, res) => {
  res.json({ status: 'ok', service: 'backend', timestamp: new Date().toISOString() });
});

app.get('/api/health/ready', async (req, res) => {
  const database = await databaseHealth(req);
  const admin = adminHealth();
  const ready = database !== 'unavailable' && admin === 'ok';
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'degraded',
    services: { backend: 'ok', database, admin },
    timestamp: new Date().toISOString()
  });
});

app.get('/api/health/recognition', async (req, res) => {
  const compreface = await recognitionHealth(req);
  res.status(compreface === 'ok' ? 200 : 503).json({
    status: compreface === 'ok' ? 'ok' : 'degraded',
    services: { compreface },
    timestamp: new Date().toISOString()
  });
});

if (shouldServeClient) {
  app.use(express.static(clientDistPath));
  app.get('/{*splat}', (req, res, next) => {
    const isApiRoute = /^\/(api|internal|capture|recognize|recognize-face|csrf-token|kiosk|admin\/kiosks|admin\/checkins)(\/|$)/.test(req.path);
    if (isApiRoute) {
      return next();
    }
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (res.destroyed) return;
  if (error instanceof AppError) {
    if (error.status >= 500) logRequestFailure(req, error.code);
    return sendError(res, error);
  }
  const known = {
    'entity.too.large': [413, 'PAYLOAD_TOO_LARGE', 'El archivo supera el límite permitido.'],
    'entity.parse.failed': [400, 'INVALID_JSON', 'El cuerpo JSON no es válido.'],
    'encoding.unsupported': [415, 'UNSUPPORTED_ENCODING', 'No se aceptan cuerpos comprimidos.']
  }[error?.type];
  if (known) return res.status(known[0]).json({ code: known[1], error: known[2] });
  logRequestFailure(req, 'INTERNAL_ERROR');
  res.status(500).json({ code: 'INTERNAL_ERROR', error: 'No se pudo completar la operación.' });
});

export { app };

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  // Ejecutar la limpieza de la carpeta TempImage al iniciar el servidor
  cleanTempFolder();

  const server = app.listen(PORT, () => { console.log('FaceApp API iniciada'); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
}
