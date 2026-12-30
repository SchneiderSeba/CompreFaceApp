import { faceOperationStore as store, getEmployeeById } from '../database-provider.js';
import { addCapturedFace, deleteCapturedFace, inspectFaceSubject, recognitionConfiguration, verifyFaceLink } from '../faceRecognice.js';
import { AppError } from './http-errors.js';
import { validateImage } from './image-policy.js';

export function requestKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) {
    throw new AppError('INVALID_OPERATION_REFERENCE', 'Referencia de operación inválida.', 400);
  }
  return value;
}

function pending(op) {
  return new AppError('FACE_OPERATION_PENDING',
    'No se confirmó la operación. Usá Diagnóstico facial para recuperarla sin subir otra foto.',
    409, { cause: op?.id });
}

async function clean(op) {
  const claimed = await store.claimCleanup(op.id);
  if (!claimed) return store.get(op.id);
  let removed = false;
  try {
    await deleteCapturedFace(claimed.cleanup_image_id);
    removed = true;
  } catch {
    // Retry a DELETE for this retired ID; never delete the newly committed reference.
  }
  await store.finishCleanup(op.id, removed, Boolean(op.new_image_id && op.cleanup_image_id === op.new_image_id));
  return store.get(op.id);
}

async function recover(op, actor) {
  if (op.state === 'cleanup_pending') return clean(op);
  if (op.state === 'orphan_watch') {
    const remote = await inspectFaceSubject(op.subject).catch(() => null);
    if (remote?.state !== 'found') return op;
    const next = await store.orphan(op.id, remote.imageId);
    return next ? clean(next) : store.get(op.id);
  }
  if (!['uploading','uncertain'].includes(op.state)) return op;
  if (op.kind === 'remove') {
    const next = await store.commit(op.id, null, actor);
    return next.state === 'cleanup_pending' ? clean(next) : next;
  }
  // An old process may still own the upload. Never expire a lease into another POST.
  if (op.state === 'uploading' && Date.now() - Number(op.created_ms) < recognitionConfiguration.timeoutMs + 5000) return op;
  const remote = await inspectFaceSubject(op.subject).catch(() => ({ state: 'unavailable' }));
  if (remote.state !== 'found') {
    await store.noteRecovery(op.id, {
      unavailable:'REMOTE_LOOKUP_FAILED', ambiguous:'REMOTE_AMBIGUOUS', empty:'REMOTE_RESULT_UNCONFIRMED'
    }[remote.state]);
    return store.get(op.id);
  }
  const next = await store.commit(op.id, remote.imageId, actor);
  return next.state === 'cleanup_pending' ? clean(next) : next;
}

async function publicResult(op) {
  if (['uploading','uncertain'].includes(op.state)) throw pending(op);
  if (op.state === 'orphan_watch' || op.state === 'failed' || op.error_code === 'LOCAL_CONFLICT'
    || (op.new_image_id && op.new_image_id === op.cleanup_image_id)) {
    throw new AppError(op.error_code === 'FACE_REJECTED' ? 'FACE_REJECTED' : 'FACE_OPERATION_CONFLICT',
      op.error_code === 'FACE_REJECTED' ? 'No se detectó un rostro claro. Elegí otra captura.'
        : 'No se aplicó el cambio: el vínculo o el legajo ya cambió.', op.error_code === 'FACE_REJECTED' ? 422 : 409);
  }
  return { employee: await getEmployeeById(op.employee_id), cleanupPending: op.state === 'cleanup_pending',
    ...(op.kind === 'enroll' ? { image_id: op.new_image_id, subject: op.subject } : {}) };
}

export async function applyFaceOperation({ image, ...input }) {
  // Validate before allocating an upload; the operation journal never stores image bytes.
  const validated = input.kind !== 'remove' ? await validateImage(image) : null;
  const { fresh, op } = await store.reserve(input);
  if (!fresh) return publicResult(await recover(op, input.actor));
  if (input.kind === 'remove') return publicResult(await recover(op, input.actor));
  let face;
  try {
    face = await addCapturedFace(validated, op.subject);
  } catch (error) {
    const rejected = error.status === 422;
    await store.markUpload(op.id, rejected ? 'failed' : 'uncertain', rejected ? 'FACE_REJECTED' : 'REMOTE_RESULT_UNKNOWN');
    if (!rejected) throw pending(op);
    return publicResult(await store.get(op.id));
  }
  // If commit fails, leave the durable reservation. Reconciliation discovers the image
  // by its unique subject without uploading again or deleting a possibly committed reference.
  const linked = await store.commit(op.id, face.image_id);
  return publicResult(linked.state === 'cleanup_pending' ? await clean(linked) : linked);
}

const expose = (op) => ({
  id: op.id, kind: op.kind, employeeId: op.employee_id == null ? null : Number(op.employee_id),
  status: op.state === 'uploading' && Date.now() - Number(op.changed_ms) >= recognitionConfiguration.timeoutMs + 5000
    ? 'uncertain' : op.state,
  attempts: Number(op.attempts), updatedAt: new Date(Number(op.changed_ms)).toISOString(), errorCode: op.error_code ?? null
});
export async function listFaceOperations() { return (await store.pending()).map(expose); }
export async function retryFaceOperation(id, actor) {
  const op = await store.get(id);
  if (!op) throw new AppError('NOT_FOUND','Operación no encontrada.',404);
  return expose(await recover(op, actor));
}

export async function verifyEmployeeFace(id) {
  const entry = await getEmployeeById(id);
  if (!entry) throw new AppError('NOT_FOUND','Empleado no encontrado.',404);
  if (!entry.comprefaceSubject || !entry.comprefaceImageId) return 'pending';
  const ok = await verifyFaceLink({ subject: entry.comprefaceSubject, imageId: entry.comprefaceImageId });
  const current = await getEmployeeById(id);
  if (!current || current.comprefaceSubject !== entry.comprefaceSubject ||
      current.comprefaceImageId !== entry.comprefaceImageId) return 'pending';
  return ok ? 'verified' : 'desynchronized';
}

export async function abandonFaceOperation(id, actor) {
  const operation = await store.get(id);
  if (!operation) throw new AppError('NOT_FOUND','Operación no encontrada.',404);
  if (operation.state !== 'uncertain' || Date.now() - Number(operation.created_ms) < 60_000
      || (await inspectFaceSubject(operation.subject)).state !== 'empty') {
    throw new AppError('FACE_OPERATION_PENDING',
      'Primero reconciliá la operación. Solo se puede descartar después de un minuto si el motor no tiene ninguna imagen.',409);
  }
  return expose(await store.abandon(id,actor));
}


const legacyView = row => ({id:row.id,employeeId:Number(row.employee_id),subject:row.subject||null,
  imageId:row.image_id||null,status:row.review_state,displacedAt:new Date(Number(row.displaced_ms)).toISOString(),
  reviewedAt:row.reviewed_ms==null?null:new Date(Number(row.reviewed_ms)).toISOString()});
export async function listLegacyReferences(page,pageSize) {
  const {rows,...metadata}=await store.listLegacy(page,pageSize);
  return {...metadata,references:rows.map(legacyView)};
}
export async function reviewLegacyReference(id,actor) {
  const row=await store.getLegacy(id);
  if(!row)throw new AppError('NOT_FOUND','Referencia no encontrada.',404);
  // Read only the metadata of the former subject, never fetch a picture or
  // DELETE anything. A missing subject is not proof of global image deletion.
  let observed='ambiguous';
  if(row.subject){
    let remote;
    try{remote=await inspectFaceSubject(row.subject);}
    catch{throw new AppError('PROVIDER_UNAVAILABLE','No se pudo consultar al motor.',503,{expose:true});}
    if(remote.state==='empty') observed='subject_empty';
    else if(remote.state==='found' && (!row.image_id||remote.imageId===row.image_id)) observed='present';
  }
  return legacyView(await store.reviewLegacy({id,actor,observed}));
}
