import { AppError, ERROR_CODES } from './http-errors.js';

const EMPLOYEE_CODE = /^[A-Z0-9_-]{2,32}$/;
const SUBJECT = /^\S{1,120}$/;

export function requireString(value, field, { max = 120, trim = true } = {}) {
  const normalized = typeof value === 'string' && trim ? value.trim() : value;
  if (typeof normalized !== 'string' || !normalized || normalized.length > max) {
    throw new AppError(ERROR_CODES.INVALID_INPUT, `${field} es obligatorio y no puede superar ${max} caracteres`, 400);
  }
  return normalized;
}

export function parseEmployeeInput(body = {}) {
  body ??= {};
  const displayName = requireString(body.displayName ?? body.name, 'El nombre');
  const employeeCode = requireString(body.employeeCode, 'El legajo').toUpperCase();
  if (!EMPLOYEE_CODE.test(employeeCode)) {
    throw new AppError(ERROR_CODES.INVALID_INPUT, 'El legajo debe tener entre 2 y 32 letras, números, guiones o guiones bajos', 400);
  }
  return { displayName, employeeCode };
}

export function parseSubjectInput(value) {
  const subject = requireString(value, 'El sujeto de CompreFace');
  if (!SUBJECT.test(subject)) throw new AppError(ERROR_CODES.INVALID_INPUT, 'El sujeto de CompreFace no es válido', 400);
  return subject;
}

export function parsePositiveId(value, field = 'El identificador') {
  const id = /^[1-9]\d*$/.test(String(value ?? '')) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError(ERROR_CODES.INVALID_INPUT, `${field} no es válido`, 400);
  return id;
}


export function parseFaceLink(body = {}) {
  const subject = parseSubjectInput(body?.subject);
  const imageId = body?.imageId == null ? null : typeof body.imageId === 'string' ? body.imageId.trim() : false;
  if (imageId === false || imageId && !/^[a-zA-Z0-9_-]{1,128}$/.test(imageId)) {
    throw new AppError(ERROR_CODES.INVALID_INPUT,'Referencia de imagen inválida.',400);
  }
  return {subject,imageId:imageId || null};
}

export function parseEmployeeFilters(query) {
  const {search='',active,sort='name',page='1',pageSize='20'} = query;
  if (typeof search!=='string' || search.length>120 || !['name','code','created'].includes(sort) ||
      active!==undefined && !['true','false'].includes(active)) {
    throw new AppError(ERROR_CODES.INVALID_INPUT,'Filtros de empleados inválidos.',400);
  }
  const normalizedPage = parsePositiveId(page,'La página');
  const size = parsePositiveId(pageSize,'El tamaño de página');
  if (size>100 || normalizedPage>10000) throw new AppError(ERROR_CODES.INVALID_INPUT,'Página fuera de rango.',400);
  return {search:search.trim(),active:active===undefined ? undefined : active==='true',sort,page:normalizedPage,pageSize:size};
}

export function isUniqueViolation(error) {
  return ['23505','SQLITE_CONSTRAINT_UNIQUE'].includes(error?.code) ||
    (error?.code==='ERR_SQLITE_ERROR' && error?.errcode===2067);
}
