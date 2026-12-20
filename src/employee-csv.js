import {setImmediate as yieldLoop} from 'node:timers/promises';
import { parse } from 'csv-parse/sync';
import { AppError, ERROR_CODES } from './http-errors.js';
import { parseEmployeeInput } from './validators.js';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENCODED = 4 * Math.ceil(MAX_FILE_BYTES / 3);
export const MAX_EMPLOYEE_CSV_JSON_BYTES = MAX_ENCODED + 1024;
const MAX_ROWS = 1000;
const COLUMNS = new Map([
  ['nombre', 'displayName'], ['name', 'displayName'], ['displayname', 'displayName'],
  ['legajo', 'employeeCode'], ['employeecode', 'employeeCode'], ['code', 'employeeCode']
]);

function invalid(message, status = 400) {
  return new AppError(ERROR_CODES.INVALID_INPUT, message, status);
}

function decodeCsv(dataBase64) {
  if (typeof dataBase64 !== 'string' || !dataBase64) throw invalid('Se requiere un archivo CSV');
  if (dataBase64.length > MAX_ENCODED) throw invalid('El CSV supera el límite de 256 KiB', 413);
  if (dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
    throw invalid('No se pudo leer el archivo CSV');
  }
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length > MAX_FILE_BYTES) throw invalid('El CSV supera el límite de 256 KiB', 413);
  if (bytes.toString('base64') !== dataBase64) throw invalid('No se pudo leer el archivo CSV');
  let csv;
  try {
    csv = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid('Solo se admite CSV de texto UTF-8');
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(csv)) throw invalid('Solo se admite CSV de texto UTF-8');
  return csv;
}

function readCsv(text) {
  const options = { bom: true, skip_empty_lines: true, info: true, max_record_size: 2048 };
  for (const delimiter of [',', ';']) {
    let columns, records;

    // Header aliases are restricted and there must be exactly one column for each field.
    // Avoid parsing the whole file under a delimiter that does not match the header.
    try {
      const header = parse(text, { ...options, delimiter, to: 1 });
      columns = header[0]?.record.map((key) => COLUMNS.get(key.trim().toLowerCase()));
      if (columns?.length !== 2 || columns.some((v) => !v) || new Set(columns).size !== 2) continue;
    } catch {
      continue;
    }
    try {
      records = parse(text, { ...options, delimiter, to: MAX_ROWS + 2, relax_column_count: true });
    } catch {
      throw invalid('El CSV contiene filas con formato inválido');
    }
    if (records.length > MAX_ROWS + 1) throw invalid('El CSV no puede superar 1.000 filas de empleados', 413);
    if (records.length === 1) throw invalid('El CSV debe contener al menos un empleado');
    return { columns, records: records.slice(1) };
  }
  throw invalid('El CSV debe tener dos columnas: nombre y legajo');
}

function duplicateCode(error) {
  return error?.code === '23505' && error.constraint === 'empleados_legajo_key' ||
    (error?.code === 'ERR_SQLITE_ERROR' || error?.code === 'SQLITE_CONSTRAINT_UNIQUE') &&
      error.message?.includes('UNIQUE constraint failed: empleados.legajo');
}

export async function importEmployeeCsv(dataBase64, { createEmployee, actorUserId, onInternalError = () => {} }) {
  const { columns, records } = readCsv(decodeCsv(dataBase64));
  let created = 0;
  const omittedRows = [];
  const errors = [];
  const validated = [];
  const fileCodes = new Set();

  // Validate the entire bounded file before running the first write.
  for (const { record, info } of records) {
    const row = info.lines;
    if (record.length !== columns.length) {
      errors.push({ row, error: 'La fila debe tener exactamente dos columnas' });
      continue;
    }
    try {
      if (record.some((value) => /[\r\n\t]/.test(value.trim()))) throw invalid('No se permiten saltos de línea ni tabulaciones en los campos');
      const employee = parseEmployeeInput(Object.fromEntries(columns.map((key, index) => [key, record[index]])));
      if (fileCodes.has(employee.employeeCode)) {
        omittedRows.push({ row, reason: 'Legajo repetido en el archivo' });
      } else {
        fileCodes.add(employee.employeeCode);
        validated.push({ row, employee });
      }
    } catch (error) {
      errors.push({ row, error: error.expose ? error.message : 'La fila contiene datos inválidos' });
    }
  }

  let processed=0;
  for (const { row, employee } of validated) {
    // SQLite resolves writes immediately; yield periodically so health and check-in can run.
    if (++processed % 25===0) await yieldLoop();
    try {
      await createEmployee({
        ...employee, comprefaceSubject: null, comprefaceImageId: null, actorUserId
      });
      created++;
    } catch (error) {
      if (duplicateCode(error)) omittedRows.push({ row, reason: 'El legajo ya existe' });
      else {
        onInternalError('EMPLOYEE_IMPORT_WRITE_FAILED');
        errors.push({ row, error: 'No se pudo crear el empleado' });
      }
    }
  }
  return {
    created, imported: created, omitted: omittedRows.length,
    omittedRows: omittedRows.sort((a, b) => a.row - b.row), errors: errors.sort((a, b) => a.row - b.row)
  };
}

function quoteCsv(value) {
  return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

function spreadsheetText(value) {
  const text = String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ');
  // A visible prefix is stable even if a spreadsheet strips quotes/escape markers on re-export.
  // NFKC checks compatibility-width formula markers without changing the displayed value.
  return /^[\s\p{Cf}]*[=+\-@]/u.test(text.normalize('NFKC')) ? `Texto: ${text}` : text;
}

export function formatCheckinsCsv(items, { includeHeader = true, timeZone } = {}) {
  const formatter = timeZone ? new Intl.DateTimeFormat('sv-SE',{
    timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
  }) : null;
  return [
    ...(includeHeader ? [['id','empleado','legajo','fecha','similitud','deteccion',
      ...(formatter ? ['fecha_sede','zona_horaria','metodo'] : [])]] : []),
    ...items.map(({ id, displayName, employeeCode, checkedInAt, similarity, detectionProbability, method }) => [
      id, spreadsheetText(displayName), spreadsheetText(employeeCode), checkedInAt, similarity, detectionProbability,
      ...(formatter ? [formatter.format(Date.parse(checkedInAt)),timeZone,method ?? ''] : [])
    ])
  ].map((row) => row.map(quoteCsv).join(',')).join('\r\n');
}
