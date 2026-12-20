import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'csv-parse/sync';
import { importEmployeeCsv, formatCheckinsCsv, MAX_EMPLOYEE_CSV_JSON_BYTES } from '../src/employee-csv.js';

const b64 = (value) => Buffer.from(value).toString('base64');

test('accepts UTF-8 BOM, semicolon, quoted punctuation and leading zeroes; classifies rows', async () => {
  const calls = [];
  const events = [];
  const result = await importEmployeeCsv(b64('\uFEFFLegajo;Nombre\r\n001;"Pérez, Ana"\r\n001;Repetido\r\nA02;Existente\r\nINV@;Inválido\r\nA04\r\nA05;No disponible\r\n'), {
    actorUserId: 7,
    createEmployee: async (data) => {
      calls.push(data);
      if (data.employeeCode === 'A02') throw Object.assign(new Error('Internal duplicate details'), { code: '23505', constraint: 'empleados_legajo_key' });
      if (data.employeeCode === 'A05') throw new Error('Internal connection details');
    },
    onInternalError: (event) => events.push(event)
  });
  assert.equal(result.created, 1);
  assert.equal(result.imported, 1);
  assert.equal(result.omitted, 2);
  assert.deepEqual(result.errors.map((e) => e.row), [5, 6, 7]);
  assert.deepEqual(result.omittedRows.map((e) => e.row), [3, 4]);
  assert.deepEqual(events, ['EMPLOYEE_IMPORT_WRITE_FAILED']);
  assert.deepEqual(calls.map((r) => r.employeeCode), ['001', 'A02', 'A05']);
  const { comprefaceSubject, ...firstEmployee } = calls[0];
  assert.match(comprefaceSubject, /^pending_[0-9a-f-]{36}$/);
  assert.deepEqual(firstEmployee, {
    displayName: 'Pérez, Ana', employeeCode: '001', comprefaceImageId: null, actorUserId: 7
  });
  assert.doesNotMatch(JSON.stringify(result), /Internal|Pérez/);
});

test('rejects invalid header, unsupported binary, oversized files and too many rows before writes', async () => {
  let writes = 0;
  const opts = { createEmployee: () => { writes++; } };
  const maxBytes = 256 * 1024;
  for (const [file, status] of [
    [b64('nombre,nombre\nAna,01'), 400],
    [b64(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xc3])), 400],
    [b64('nombre,legajo\nAna,01\n"Cierre faltante'), 400],
    [b64(Buffer.alloc(maxBytes + 1, 'a')), 413],
    [b64(`nombre,legajo\n${Array(1001).fill('Ana,AN01').join('\n')}`), 413]
  ]) {
    await assert.rejects(importEmployeeCsv(file, opts), { status });
  }
  assert.ok(MAX_EMPLOYEE_CSV_JSON_BYTES > JSON.stringify({ dataBase64: b64(Buffer.alloc(maxBytes)) }).length);
  assert.equal(writes, 0);
});

test('accepts both languages and comma-delimited CSV, keeps duplicate imports omitted in SQLite', async () => {
  const result = await importEmployeeCsv(b64('name,code\n"Ana \"\"N.\"\"",an_01'), {
    createEmployee: (row) => {
      assert.equal(row.displayName, 'Ana "N."');
      assert.equal(row.employeeCode, 'AN_01');
      throw Object.assign(new Error('UNIQUE constraint failed: empleados.legajo'), { code: 'ERR_SQLITE_ERROR' });
    }
  });
  assert.equal(result.created, 0);
  assert.equal(result.omitted, 1);
  assert.deepEqual(result.errors, []);
});

test('exports a valid spreadsheet text cell for punctuation and preserves numeric values', () => {
  const items = [
    { id: 1, displayName: 'Pérez, "Ana"', employeeCode: 'EM-20', checkedInAt: '2026-01-01T10:00:00Z', similarity: 0.9 },
    { id: 2, displayName: '＋ Nombre', employeeCode: ' \t-01', checkedInAt: '2026-01-01T12:00:00Z', detectionProbability: 0.95 }
  ];
  const rows = parse(formatCheckinsCsv(items));
  assert.equal(rows[1][1], items[0].displayName);
  assert.equal(rows[1][4], '0.9');
  assert.match(rows[2][1], /^Texto: /);
  assert.match(rows[2][2], /^Texto: /);
  assert.equal(rows[2][5], '0.95');
});

test('a repeated real SQLite import omits the existing code without changing names or records', async () => {
  process.env.DATABASE_PATH = ':memory:';
  const { createEmployee, listEmployees, closeDatabase } = await import('../database.js');
  try {
    assert.equal((await importEmployeeCsv(b64('nombre,legajo\nAna,AN01'), { createEmployee })).created, 1);
    const replay = await importEmployeeCsv(b64('nombre,legajo\nOtro nombre,AN01'), { createEmployee });
    assert.equal(replay.created, 0);
    assert.equal(replay.omitted, 1);
    assert.equal(listEmployees()[0].displayName, 'Ana');
    assert.equal(listEmployees().length, 1);
  } finally {
    closeDatabase();
  }
});
