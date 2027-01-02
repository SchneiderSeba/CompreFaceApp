import { AppError } from './http-errors.js';
import { auditView } from './data-integrity.js';

const invalidCursor = () => new AppError('INVALID_CURSOR', 'El cursor de auditoría no es válido. Actualiza el historial.', 400);
const makeCursor = (scope, anchor, before = 0) => `v1.${scope}.${anchor}.${before}`;

function parseCursor(cursor, scope) {
  if (typeof cursor !== 'string' || cursor.length > 64) throw invalidCursor();
  const match = /^v1\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(cursor);
  if (!match) throw invalidCursor();
  const [cursorScope, anchor, before] = match.slice(1).map(Number);
  if (![cursorScope, anchor, before].every(Number.isSafeInteger) || cursorScope !== scope || before > anchor) {
    throw invalidCursor();
  }
  return { anchor, before };
}

// Freeze the insertion high-water mark when opening the history. It excludes
// later allocated IDs, including backdated inserts, from this traversal.
// This is an ID fence, not a long-lived MVCC transaction across HTTP requests.
export async function readAuditPage(query, { entityId, cursor, pageSize = 50 } = {}, serializeDate = value => value) {
  const size = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 50));
  const scope = entityId ?? 0;
  const parsed = cursor === undefined ? null : parseCursor(cursor, scope);
  const anchor = parsed?.anchor ?? Number((await query('SELECT COALESCE(MAX(id),0) AS anchor FROM audit_log', []))[0].anchor);
  const before = parsed?.before ?? 0;
  if (!Number.isSafeInteger(anchor) || anchor < 0) throw new Error('Unsupported audit ID range');

  const params = [anchor];
  let where = 'a.id <= $1';
  if (entityId !== undefined) {
    params.push(entityId);
    where += " AND a.entity_type='employee' AND a.entity_id=$2";
  }
  if (before) {
    const boundary = '$' + params.push(before);
    const exists = await query(`SELECT 1 FROM audit_log a WHERE ${where} AND a.id=${boundary}`, params);
    if (!exists.length) throw invalidCursor();
    // Compare the stored tuple in SQL, avoiding JavaScript Date's loss of
    // PostgreSQL microseconds and SQLite's native text timestamp ordering.
    where += ` AND (a.created_at,a.id) < (SELECT created_at,id FROM audit_log WHERE id=${boundary})`;
  }

  const limit = '$' + params.push(size + 1);
  const rows = await query(`SELECT a.*,u.display_name AS actor_name FROM audit_log a LEFT JOIN users u ON a.actor_user_id=u.id
    WHERE ${where} ORDER BY a.created_at DESC,a.id DESC LIMIT ${limit}`, params);
  const visible = rows.slice(0, size);
  return {
    audit: visible.map(row => auditView(row, serializeDate(row.created_at))),
    pageSize: size,
    currentCursor: makeCursor(scope, anchor, before),
    nextCursor: rows.length > size ? makeCursor(scope, anchor, visible.at(-1).id) : null
  };
}
