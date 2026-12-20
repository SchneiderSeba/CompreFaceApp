import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  addCapturedFace,
  checkRecognitionService,
  deleteCapturedFace,
  recognitionConfiguration,
  verifyFaceLink
} from './faceRecognice.js';
import { cleanTempFolder } from './cleanTempImg.js';
import {
  adminConfiguration,
  checkDatabaseConnection,
  createEmployeeWithIdempotency,
  createSession,
  deleteSession,
  findAdminByUsername,
  getDashboardStats,
  getDashboardReport,
  getEmployeeById,
  getFaceDiagnostics,
  reassignEmployeeSubject,
  refreshSession,
  getUserBySession,
  listEmployees,
  listEmployeesPage,
  listCheckIns,
  listAuditLog,
  setEmployeeActive,
  updateEmployeeFace,
  updateEmployee,
  verifyPassword,
  databaseDriver, kioskStore, createManualCheckIn
} from './database-provider.js';
import { getSessionToken, isAdminEnabled, requireAdmin, SESSION_COOKIE } from './auth.js';
import { AppError, ERROR_CODES, sendError } from './src/http-errors.js';
import { parseEmployeeInput, parsePositiveId, parseSubjectInput } from './src/validators.js';
import { decideAttendance } from './attendanceDecision.js';
import { MAX_IMAGE_JSON_BYTES, validateImage } from './src/image-policy.js';
import { importEmployeeCsv, formatCheckinsCsv, MAX_EMPLOYEE_CSV_JSON_BYTES } from './src/employee-csv.js';
import { SESSION_MAX_MS, validKioskId } from './src/kiosk-store.js';
import {
  allowedClientOrigins, boundedCounters, concurrencyGate, enforceQuota, getCookie, guardWrites,
  issueCsrfToken, logRequestFailure, requestContext, setProtectedCookie
} from './src/request-security.js';

dotenv.config();

const app = express();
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
const loginAttempts = boundedCounters({ limit: 5, windowMs: 15 * 60_000 });
const pairingAttempts = boundedCounters({ limit: 12, windowMs: 10 * 60_000 });
const ipCaptures = boundedCounters({ limit: 120, windowMs: 60_000 });
const kioskCaptures = boundedCounters({ limit: 25, windowMs: 60_000 });
const requestKey = req => req.ip || 'unknown';
const quota = (counter, key) => (req, res, next) => enforceQuota(counter, key(req), res, next);
const kioskToken = req => getCookie(req, KIOSK_COOKIE);

app.get('/csrf-token', issueCsrfToken);

async function requireKiosk(req, _res, next) {
  const terminal = await kioskStore.get(kioskToken(req));
  if (!terminal) return next(new AppError('KIOSK_REQUIRED', 'La terminal no está vinculada o fue revocada.', 401));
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
app.delete('/admin/kiosks/:id', requireAdmin, async (req, res) => {
  if (!validKioskId.test(req.params.id) || !await kioskStore.revoke(req.params.id)) {
    return res.status(404).json({ code: 'KIOSK_NOT_FOUND', error: 'Terminal no encontrada.' });
  }
  res.status(204).end();
});
app.post('/admin/checkins/manual', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const employeeId = parsePositiveId(String(req.body?.employeeId ?? ''), 'El empleado');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 240 || /[\p{C}]/u.test(reason)) {
    return res.status(400).json({ code: 'INVALID_REASON', error: 'Ingresá un motivo de hasta 240 caracteres.' });
  }
  const result = await createManualCheckIn({ employeeId, reason, actorUserId: req.user.id });
  if (!result) return res.status(409).json({ code: 'EMPLOYEE_UNAVAILABLE', error: 'No se puede registrar a un empleado que no está activo.' });
  res.status(201).json({ status: 'recorded', occurredAt: result.checkedInAt, eventRef: String(result.id) });
});

app.post('/api/auth/login', quota(loginAttempts, requestKey), jsonOnly, smallJson, async (req, res) => {
  if (!isAdminEnabled()) {
    return res.status(503).json({ error: 'El acceso administrativo no está configurado' });
  }
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const admin = username && username.length <= 120 && password.length <= 512
    ? await findAdminByUsername(username) : null;
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  }
  loginAttempts.clear(requestKey(req));
  const session = await createSession(admin.id);
  if (!session) return res.status(503).json({ error: 'El acceso administrativo no está disponible.' });
  setProtectedCookie(res, SESSION_COOKIE, session.token, session.maxAgeSeconds);
  res.json({ user: { id: admin.id, username: admin.username, displayName: admin.display_name, role: admin.role } });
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

app.get('/api/employees', requireAdmin, async (req, res) => {
  const { search = '', active, sort = 'name', page, pageSize } = req.query;
  if (search || active !== undefined || page || pageSize || sort !== 'name') {
    return res.json(await listEmployeesPage({ search, active: active === undefined ? undefined : active === 'true', sort, page, pageSize }));
  }
  res.json({ employees: await listEmployees() });
});

app.get('/api/admin/audit-log', requireAdmin, async (req, res) => {
  res.json({ audit: await listAuditLog({ entityId: req.query.employeeId ? Number.parseInt(req.query.employeeId, 10) : undefined }) });
});

app.post('/api/admin/employees/import', requireAdmin, jsonOnly, importJson, async (req, res) => {
  const result = await importEmployeeCsv(req.body?.dataBase64, {
    createEmployee: createEmployeeWithIdempotency, actorUserId: req.user.id,
    onInternalError: () => logRequestFailure(req, 'EMPLOYEE_IMPORT_FAILED')
  });
  res.status(201).json(result);
});

app.get('/api/admin/dashboard', requireAdmin, async (_req, res) => {
  res.json(await getDashboardStats());
});

function reportFilters(query = {}) {
  const employeeId = Number.parseInt(query.employeeId, 10);
  return {
    from: typeof query.from === 'string' ? query.from : undefined,
    to: typeof query.to === 'string' ? query.to : undefined,
    employeeId: Number.isInteger(employeeId) && employeeId > 0 ? employeeId : undefined,
    page: query.page,
    pageSize: query.pageSize,
    period: ['day', 'week', 'month', 'range'].includes(query.period) ? query.period : 'week'
  };
}

app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  res.json(await getDashboardReport(reportFilters(req.query)));
});

app.get('/api/admin/check-ins', requireAdmin, async (req, res) => {
  res.json(await listCheckIns(reportFilters(req.query)));
});

app.get('/api/admin/reports/daily.csv', requireAdmin, async (req, res) => {
  const report = await listCheckIns({ ...reportFilters(req.query), page: 1, pageSize: 100 });
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="check-ins.csv"')
    .send(formatCheckinsCsv(report.items));
});

app.patch('/api/employees/:id', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  try {
    const id = parsePositiveId(req.params.id, 'El empleado');
    const body = req.body ?? {};
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const employeeCode = typeof body.employeeCode === 'string'
      ? body.employeeCode.trim().toUpperCase()
      : '';

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'El empleado no es válido' });
    }
    if (!displayName || displayName.length > 120) {
      return res.status(400).json({ error: 'El nombre debe tener entre 1 y 120 caracteres' });
    }
    if (!/^[A-Z0-9_-]{2,32}$/.test(employeeCode)) {
      return res.status(400).json({ error: 'El legajo debe tener entre 2 y 32 letras, números, guiones o guiones bajos' });
    }

    const employee = await updateEmployee({ id, displayName, employeeCode, actorUserId: req.user.id });
    if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
    res.json({ employee });
  } catch (error) {
    const duplicate = error.code === '23505' || error.message?.includes('UNIQUE constraint failed');
    if (!duplicate) logRequestFailure(req, 'EMPLOYEE_UPDATE_FAILED');
    res.status(duplicate ? 409 : 500).json({
      error: duplicate ? 'Ya existe un empleado con ese legajo' : 'No se pudo actualizar el empleado'
    });
  }
});

app.patch('/api/employees/:id/status', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  if (typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'active debe ser booleano' });
  const employee = await setEmployeeActive({ id, active: req.body.active, actorUserId: req.user.id });
  if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
  res.json({ employee });
});

app.post('/api/employees/:id/face', requireAdmin, imageSlots, jsonOnly, pictureJson, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  const employee = await getEmployeeById(id);
  if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
  if (typeof req.body?.image !== 'string' || !req.body.image) return res.status(400).json({ error: 'No image provided' });
  let faceResult;
  let committed = false;
  const release = req.holdCaptureSlot();
  try {
    faceResult = await addCapturedFace(await validateImage(req.body.image), employee.comprefaceSubject);
    const updated = await updateEmployeeFace({ id, comprefaceSubject: employee.comprefaceSubject, comprefaceImageId: faceResult.image_id, actorUserId: req.user.id });
    committed = true;
    if (employee.comprefaceImageId && employee.comprefaceImageId !== faceResult.image_id) {
      await deleteCapturedFace(employee.comprefaceImageId).catch(() => logRequestFailure(req, 'OLD_FACE_DELETION_PENDING'));
    }
    res.json({ employee: updated });
  } catch (error) {
    if (!committed && faceResult?.image_id) await deleteCapturedFace(faceResult.image_id)
      .catch(() => logRequestFailure(req, 'FACE_CLEANUP_FAILED'));
    if (!(error instanceof AppError) || error.status >= 500) logRequestFailure(req, 'EMPLOYEE_FACE_UPDATE_FAILED');
    sendError(res, error);
  } finally { release(); }
});

app.delete('/api/employees/:id/face', requireAdmin, async (req, res) => {
  const id = parsePositiveId(req.params.id, 'El empleado');
  const employee = await getEmployeeById(id);
  if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
  if (employee.comprefaceImageId) await deleteCapturedFace(employee.comprefaceImageId);
  const updated = await updateEmployeeFace({ id, comprefaceSubject: employee.comprefaceSubject, comprefaceImageId: null, actorUserId: req.user.id });
  res.json({ employee: updated });
});

app.get('/api/admin/face-diagnostics', requireAdmin, async (_req, res) => {
  res.json({ diagnostics: await getFaceDiagnostics() });
});

app.patch('/api/admin/face-diagnostics/:id', requireAdmin, jsonOnly, smallJson, async (req, res) => {
  const employeeId = parsePositiveId(req.params.id, 'El empleado');
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const imageId = typeof req.body?.imageId === 'string' ? req.body.imageId.trim() : null;
  try { parseSubjectInput(subject); } catch (error) { return sendError(res, error); }
  if (!Number.isInteger(employeeId) || employeeId <= 0 || !/^[^\s]{1,120}$/.test(subject)) {
    return res.status(400).json({ error: 'El sujeto de CompreFace no es válido' });
  }
  try {
    if (imageId && (!/^[a-zA-Z0-9_-]{1,128}$/.test(imageId) || !(await verifyFaceLink({ subject, imageId })))) {
      return res.status(422).json({ code: 'UNVERIFIED_LINK', error: 'El motor no verificó ese vínculo.' });
    }
    const employee = await reassignEmployeeSubject({ employeeId, comprefaceSubject: subject, comprefaceImageId: imageId });
    if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });
    res.json({ employee });
  } catch (error) {
    const duplicate = error.code === '23505' || error.message?.includes('UNIQUE constraint failed');
    if (!duplicate) logRequestFailure(req, 'FACE_RELINK_FAILED');
    res.status(duplicate ? 409 : (error.code === 'recognition_unavailable' ? 503 : 500)).json({
      error: duplicate ? 'Ese sujeto ya está vinculado a otro empleado' : 'No se pudo reasignar el sujeto'
    });
  }
});

async function createEmployeeHandler(req, res) {
  const release = req.holdCaptureSlot();
  try {
    const { image, name, employeeCode } = req.body ?? {};
    
    if (!image) {
      return res.status(400).json({ error: 'No image provided' });
    }

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const normalizedCode = typeof employeeCode === 'string' ? employeeCode.trim().toUpperCase() : '';
    // Shared boundary validator keeps capture input rules consistent with admin edits.
    parseEmployeeInput({ name, employeeCode: normalizedCode });
    if (!/^[A-Z0-9_-]{2,32}$/.test(normalizedCode)) {
      return res.status(400).json({ error: 'El legajo debe tener entre 2 y 32 letras, números, guiones o guiones bajos' });
    }

    const displayName = name.trim();
    const comprefaceSubject = `employee_${normalizedCode}`;
    let faceResult;

    try {
      faceResult = await addCapturedFace(await validateImage(image), comprefaceSubject);
      const employee = await createEmployeeWithIdempotency({
        displayName,
        employeeCode: normalizedCode,
        comprefaceSubject,
        comprefaceImageId: faceResult.image_id,
        idempotencyKey: req.get('Idempotency-Key')?.trim() || null,
        actorUserId: req.user.id
      });

      res.status(201).json({
        success: true,
        name: employee.displayName,
        employeeCode: employee.employeeCode,
        image_id: faceResult.image_id,
        subject: comprefaceSubject,
        employee
      });
    } catch (error) {
      if (faceResult?.image_id) {
        try {
          await deleteCapturedFace(faceResult.image_id);
        } catch (cleanupError) {
          logRequestFailure(req, 'FACE_CLEANUP_FAILED');
        }
      }
      throw error;
    }
  } catch (error) {
    const duplicate = error.code === '23505' || error.message?.includes('UNIQUE constraint failed');
    if (duplicate) return res.status(409).json({ code: 'DUPLICATE', error: 'Ya existe un empleado con ese legajo' });
    if (!(error instanceof AppError) || error.status >= 500) logRequestFailure(req, 'EMPLOYEE_CREATE_FAILED');
    return sendError(res, error);
  } finally { release(); }
}

app.post(['/capture', '/api/employees'], requireAdmin, imageSlots, jsonOnly, pictureJson, createEmployeeHandler);

app.post(['/recognize', '/recognize-face'], quota(ipCaptures, requestKey), requireKiosk,
  quota(kioskCaptures, req => req.kiosk.id), imageSlots, jsonOnly, pictureJson, async (req, res) => {
    const release = req.holdCaptureSlot();
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), 12_000);
    const disconnect = () => { if (!res.writableEnded) abort.abort(); };
    res.once('close', disconnect);
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey ?? '')) {
        throw new AppError('INVALID_CAPTURE_REFERENCE', 'Referencia de captura inválida.', 400);
      }
      const image = await validateImage(req.body?.image);
      const decision = await decideAttendance({
        image, kioskId: req.kiosk.id, sessionDigest: req.kiosk.sessionDigest,
        idempotencyKey, signal: abort.signal
      });
      if (!res.destroyed) res.status(decision.status === 'accepted' ? 200 : 422).json(decision);
    } catch (error) {
      const status = error instanceof AppError ? error.status : 503;
      const code = status < 500 && error instanceof AppError ? error.code : 'RECOGNITION_UNAVAILABLE';
      if (status >= 500) logRequestFailure(req, code);
      if (!res.destroyed) res.status(status).json({ status: 'retry', code });
    } finally {
      clearTimeout(deadline);
      res.off('close', disconnect);
      release();
    }
  });

app.get('/api/health', async (req, res) => {
  const [recognitionResult, databaseResult] = await Promise.allSettled([
    checkRecognitionService(),
    checkDatabaseConnection()
  ]);
  const recognitionOk = recognitionResult.status === 'fulfilled';
  const databaseOk = databaseResult.status === 'fulfilled';
  const healthy = recognitionOk && databaseOk && adminConfiguration.configured;

  if (!recognitionOk) logRequestFailure(req, 'RECOGNITION_HEALTH_FAILED');
  if (!databaseOk) logRequestFailure(req, 'DATABASE_HEALTH_FAILED');

  res.status(recognitionOk && databaseOk ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    services: {
      backend: 'ok',
      database: databaseOk ? databaseDriver : 'unavailable',
      compreface: recognitionOk
        ? 'ok'
        : (recognitionConfiguration.configured ? 'unavailable' : 'not_configured'),
      admin: adminConfiguration.configured ? 'ok' : 'not_configured'
    },
    timestamp: new Date().toISOString()
  });
});

app.get('/api/health/live', (_req, res) => {
  res.json({ status: 'ok', service: 'backend', timestamp: new Date().toISOString() });
});

if (shouldServeClient) {
  app.use(express.static(clientDistPath));
  app.get('/{*splat}', (req, res, next) => {
    const isApiRoute = /^\/(api|capture|recognize|recognize-face|csrf-token|kiosk|admin\/kiosks|admin\/checkins)(\/|$)/.test(req.path);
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
