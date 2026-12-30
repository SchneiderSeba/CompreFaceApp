import { randomUUID } from 'node:crypto';
import { AppError } from './http-errors.js';

// SQL is shared by PostgreSQL and SQLite. A generator keeps SQLite work synchronous;
// neither adapter ever holds a transaction open while communicating with CompreFace.
export const faceOperationSchema = `
CREATE TABLE IF NOT EXISTS face_operations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('enroll','replace','remove')),
  actor_user_id BIGINT NOT NULL REFERENCES users(id),
  request_key TEXT NOT NULL,
  resource TEXT NOT NULL,
  employee_id BIGINT REFERENCES empleados(id),
  employee_code TEXT,
  display_name TEXT,
  subject TEXT NOT NULL,
  previous_subject TEXT,
  previous_image_id TEXT,
  new_image_id TEXT,
  cleanup_image_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('uploading','uncertain','cleanup_pending','complete','failed','orphan_watch')),
  created_ms BIGINT NOT NULL,
  changed_ms BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  error_code TEXT,
  UNIQUE (kind, actor_user_id, request_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS face_operations_active_resource ON face_operations(resource)
WHERE state IN ('uploading','uncertain');
CREATE INDEX IF NOT EXISTS face_operations_pending ON face_operations(state, changed_ms);
CREATE INDEX IF NOT EXISTS face_operations_retired ON face_operations(cleanup_image_id);
`;

// Legacy references are not proven to belong exclusively to an employee.
// This journal is separate from auto-cleanup operations and is metadata only.
export const legacyReferenceSchema = `
CREATE TABLE IF NOT EXISTS legacy_face_references (
  id TEXT PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES empleados(id),
  displaced_by BIGINT NOT NULL REFERENCES users(id),
  subject TEXT,
  image_id TEXT,
  displaced_ms BIGINT NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'pending' CHECK (review_state IN ('pending','linked','present','subject_empty','ambiguous')),
  reviewed_by BIGINT REFERENCES users(id),
  reviewed_ms BIGINT,
  CHECK (subject IS NOT NULL OR image_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS legacy_face_references_review ON legacy_face_references(displaced_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS legacy_face_references_image ON legacy_face_references(image_id);
CREATE INDEX IF NOT EXISTS legacy_face_references_subject ON legacy_face_references(subject);
`;

const q = (sql, ...args) => ({ sql, args });
const same = (a, b) => String(a ?? '') === String(b ?? '');
const pending = (op) => new AppError('FACE_OPERATION_PENDING',
  'Hay una operación facial pendiente. Revisala en Diagnóstico facial antes de volver a enviar.', 409,
  { cause: op?.id });
const conflict = () => new AppError('INCOMPATIBLE_REQUEST', 'La referencia corresponde a otra operación.', 409);
const audit = (actor, action, id, fields) => q(
  'INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)',
  actor, action, 'employee', id, JSON.stringify(fields));
const byId = (id) => q('SELECT * FROM face_operations WHERE id = ?', id);
const employee = (id) => q('SELECT * FROM empleados WHERE id = ?', id);
const liveOperation = (resource) => q(
  "SELECT id FROM face_operations WHERE resource = ? AND state IN ('uploading','uncertain')", resource);

export function createFaceOperationStore(tx) {
  return {
    reserve: (input) => tx(function* () {
      const { kind, actor, key, employeeId = null, code = null, displayName = null } = input;
      const [old] = yield q('SELECT * FROM face_operations WHERE kind = ? AND actor_user_id = ? AND request_key = ?', kind, actor, key);
      if (old) {
        if (old.state === 'orphan_watch' || old.error_code === 'LOCAL_CONFLICT') return { fresh: false, op: old };
        if (kind === 'enroll' ? !same(old.employee_code, code) || !same(old.display_name, displayName)
          : !same(old.employee_id, employeeId)) throw conflict();
        return { fresh: false, op: old };
      }
      const resource = kind === 'enroll' ? 'code:' + code : 'employee:' + employeeId;
      if ((yield liveOperation(resource)).length) throw pending();
      const [previous] = employeeId ? yield employee(employeeId) : [];
      if (employeeId && !previous) throw new AppError('NOT_FOUND', 'Empleado no encontrado.', 404);
      if (code && (yield q('SELECT id FROM empleados WHERE legajo = ?', code)).length) {
        throw new AppError('DUPLICATE', 'Ya existe un empleado con ese legajo.', 409);
      }
      if (kind === 'remove' && !previous.compreface_image_id) {
        throw new AppError('FACE_NOT_LINKED','El empleado no tiene un rostro para eliminar.',409);
      }
      const id = randomUUID();
      const subject = kind === 'remove' ? previous.compreface_subject : 'face_' + id;
      const now = Date.now();
      const [op] = yield q(`
        INSERT INTO face_operations (id,kind,actor_user_id,request_key,resource,employee_id,employee_code,
          display_name,subject,previous_subject,previous_image_id,state,created_ms,changed_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'uploading',?,?) RETURNING *
      `, id,kind,actor,key,resource,employeeId,code,displayName,subject,
        previous?.compreface_subject ?? null,previous?.compreface_image_id ?? null,now,now);
      return { fresh: true, op };
    }),
    get: (id) => tx(function* () { return (yield byId(id))[0]; }),
    markUpload: (id, state, error) => tx(function* () {
      yield q("UPDATE face_operations SET state=?,error_code=?,changed_ms=? WHERE id=? AND state='uploading'",
        state,error,Date.now(),id);
    }),
    noteRecovery: (id, error) => tx(function* () {
      yield q(`UPDATE face_operations SET state='uncertain',error_code=?,changed_ms=?,attempts=attempts+1
        WHERE id=? AND state IN ('uploading','uncertain')`,error,Date.now(),id);
    }),
    commit: (id, imageId, recoveryActor = null) => tx(function* () {
      const [op] = yield byId(id);
      if (!op || !['uploading','uncertain'].includes(op.state)) return op;
      const [previous] = op.employee_id ? yield employee(op.employee_id) : [];
      const remove = op.kind === 'remove';
      const enroll = op.kind === 'enroll';
      let employeeId = op.employee_id;
      let cleanup = op.previous_image_id;
      let error = null;
      if (enroll && (yield q('SELECT id FROM empleados WHERE legajo = ?', op.employee_code)).length
        || !enroll && (!previous || !same(previous.compreface_subject, op.previous_subject)
          || !same(previous.compreface_image_id, op.previous_image_id))) {
        // A newer change wins. Only the unused reference from this operation is eligible for cleanup.
        cleanup = imageId;
        error = 'LOCAL_CONFLICT';
      } else {
        const [row] = enroll
          ? yield q(`
            INSERT INTO empleados(nombre_completo,legajo,compreface_subject,compreface_image_id,created_by,updated_by)
            VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id
          `,op.display_name,op.employee_code,op.subject,imageId,op.actor_user_id,op.actor_user_id)
          : yield q(`
            UPDATE empleados SET compreface_subject=?,compreface_image_id=?,updated_by=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? RETURNING id
          `,remove ? null : op.subject,imageId,op.actor_user_id,employeeId);
        if (!row) {
          cleanup = imageId;
          error = 'LOCAL_CONFLICT';
        } else {
          employeeId = row.id;
          yield audit(op.actor_user_id, enroll ? 'employee.created' : remove ? 'employee.face_removed' : op.previous_image_id ? 'employee.face_replaced' : 'employee.face_attached',
            employeeId, { operationId: id, ...(recoveryActor ? { recoveredBy: recoveryActor } : {}) });
        }
      }
      const state = cleanup ? 'cleanup_pending' : error ? 'failed' : 'complete';
      const [result] = yield q(`
        UPDATE face_operations SET employee_id=?,new_image_id=?,cleanup_image_id=?,state=?,changed_ms=?,
          error_code=? WHERE id=? RETURNING *
      `,employeeId,imageId,cleanup,state,Date.now(),error,id);
      return result;
    }),
    abandon: (id, actor) => tx(function* () {
      const [op] = yield byId(id);
      if (op?.state !== 'uncertain') throw pending(op);
      const [next] = yield q(`UPDATE face_operations SET state='orphan_watch',error_code='ABANDONED_AWAITING_REMOTE',
        display_name=NULL,changed_ms=? WHERE id=? RETURNING *`,Date.now(),id);
      yield audit(actor,'employee.face_operation_abandoned',op.employee_id,{ operationId:id });
      return next;
    }),
    orphan: (id, imageId) => tx(function* () {
      const [next] = yield q(`UPDATE face_operations SET state='cleanup_pending',new_image_id=?,cleanup_image_id=?,
        changed_ms=?,error_code='LOCAL_CONFLICT' WHERE id=? AND state='orphan_watch' RETURNING *`,imageId,imageId,Date.now(),id);
      return next;
    }),
    claimCleanup: (id) => tx(function* () {
      const [op] = yield byId(id);
      if (op?.state !== 'cleanup_pending') return null;
      if ((yield q('SELECT id FROM empleados WHERE compreface_image_id = ?',op.cleanup_image_id)).length) {
        yield q("UPDATE face_operations SET error_code='REFERENCE_STILL_LINKED',changed_ms=? WHERE id=?", Date.now(),id);
        return null;
      }
      // Never send DELETE for an image flagged by legacy reconciliation,
      // or a subject known only by its legacy reference. Legacy users may share it.
      if ((yield q(`SELECT id FROM legacy_face_references WHERE image_id=? OR
          (image_id IS NULL AND subject=?)`,op.cleanup_image_id,op.previous_subject)).length ||
          (yield q(`SELECT id FROM users WHERE role='employee' AND (compreface_image_id=? OR
            (compreface_image_id IS NULL AND compreface_subject=?))`,op.cleanup_image_id,op.previous_subject)).length) {
        yield q("UPDATE face_operations SET error_code='LEGACY_REFERENCE_REVIEW',changed_ms=? WHERE id=?",Date.now(),id);
        return null;
      }
      const [row] = yield q('UPDATE face_operations SET attempts=attempts+1,changed_ms=? WHERE id=? RETURNING *',
        Date.now(),id);
      return row;
    }),
    finishCleanup: (id, success, localConflict) => tx(function* () {
      yield q(`UPDATE face_operations SET state=?,error_code=?,changed_ms=?
        WHERE id=? AND state='cleanup_pending'`,
        success ? (localConflict ? 'failed' : 'complete') : 'cleanup_pending',
        localConflict ? 'LOCAL_CONFLICT' : (success ? null : 'REMOTE_CLEANUP_PENDING'),Date.now(),id);
    }),
    pending: () => tx(function* () {
      return yield q(`SELECT id,kind,employee_id,state,attempts,changed_ms,error_code FROM face_operations
        WHERE state IN ('uploading','uncertain','cleanup_pending','orphan_watch') ORDER BY changed_ms DESC LIMIT 100`);
    }, false),
    listLegacy: (page,pageSize) => tx(function* () {
      const [count] = yield q('SELECT COUNT(*) AS n FROM legacy_face_references');
      const total=Number(count.n), current=Math.min(page,Math.max(1,Math.ceil(total/pageSize)));
      const rows=yield q(`SELECT id,employee_id,subject,image_id,displaced_ms,review_state,reviewed_ms
        FROM legacy_face_references ORDER BY displaced_ms DESC,id DESC LIMIT ? OFFSET ?`,pageSize,(current-1)*pageSize);
      return {page:current,pageSize,total,rows};
    },false),
    getLegacy: id=>tx(function* () {
      return (yield q('SELECT * FROM legacy_face_references WHERE id=?',id))[0];
    },false),
    reviewLegacy: ({id,actor,observed})=>tx(function* () {
      const [row]=yield q('SELECT * FROM legacy_face_references WHERE id=?',id);
      if(!row)throw new AppError('NOT_FOUND','Referencia no encontrada.',404);
      // Check both modern and legacy records and any active operation. A
      // reference might still belong to an employee even if the former link moved.
      const [linked]=yield q(`SELECT CASE WHEN EXISTS (SELECT 1 FROM empleados WHERE compreface_subject=? OR compreface_image_id=?)
        OR EXISTS (SELECT 1 FROM users WHERE role='employee' AND (compreface_subject=? OR compreface_image_id=?))
        OR EXISTS (SELECT 1 FROM face_operations WHERE state IN ('uploading','uncertain','orphan_watch','cleanup_pending') AND
          (subject=? OR previous_subject=? OR previous_image_id=? OR new_image_id=? OR cleanup_image_id=?)) THEN 1 ELSE 0 END AS linked`,
        row.subject,row.image_id,row.subject,row.image_id,row.subject,row.subject,row.image_id,row.image_id,row.image_id);
      const state=Number(linked.linked)===1?'linked':observed;
      const [updated]=yield q(`UPDATE legacy_face_references SET review_state=?,reviewed_by=?,reviewed_ms=? WHERE id=? RETURNING *`,state,actor,Date.now(),id);
      yield audit(actor,'employee.legacy_face_reviewed',row.employee_id,{reviewId:id,outcome:state});
      return updated;
    }),
    reassign: ({ id, actor, subject, imageId }) => tx(function* () {
      const [previous] = yield employee(id);
      if (!previous) throw new AppError('NOT_FOUND','Empleado no encontrado.',404);
      // Also prevent a reserved subject from being reassigned while its first write is unresolved.
      if ((yield liveOperation('employee:' + id)).length ||
          (yield q("SELECT id FROM face_operations WHERE subject=? AND state IN ('uploading','uncertain','orphan_watch')",subject)).length) {
        throw pending();
      }
      if (imageId && ((yield q('SELECT id FROM face_operations WHERE cleanup_image_id=?',imageId)).length
          || (yield q('SELECT id FROM empleados WHERE compreface_image_id=? AND id<>?',imageId,id)).length)) {
        throw new AppError('UNAVAILABLE_FACE_REFERENCE','Esa referencia está retirada o pertenece a otro empleado.',409);
      }
      const [updated] = yield q(`UPDATE empleados SET compreface_subject=?,compreface_image_id=?,
        updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? RETURNING id`,subject,imageId,actor,id);
      const previousSubject=previous.compreface_subject||null,previousImage=previous.compreface_image_id||null;
      const displaced=(previousSubject||previousImage) && (!same(previousSubject,subject)||previousImage&&!same(previousImage,imageId));
      let reviewId;
      if(displaced){
        reviewId=randomUUID();
        yield q(`INSERT INTO legacy_face_references(id,employee_id,displaced_by,subject,image_id,displaced_ms)
          VALUES (?,?,?,?,?,?)`,reviewId,id,actor,previousSubject,previousImage,Date.now());
      }
      yield audit(actor,'employee.face_reassigned',id,{verified:Boolean(imageId),...(reviewId?{reviewId}:{})});
      return updated;
    })
  };
}
