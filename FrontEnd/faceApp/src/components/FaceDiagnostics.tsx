import {useEffect,useState} from 'react';
import {api,apiErrorMessage,isApiError} from '../api';
import {LegacyFaceReferences} from './LegacyFaceReferences';
import type {FaceDiagnostic,FaceOperation} from '../types';

const pageSize = 20;
type DiagnosticPage = {
  page: number;
  total: number;
  diagnostics: FaceDiagnostic[];
  operations: FaceOperation[];
};
type PageRequest = {page: number};

export function FaceDiagnostics({onUnauthorized,revision}:{onUnauthorized:()=>void;revision:number}) {
  const [loaded,setLoaded]=useState<DiagnosticPage|null>(null);
  const [requested,setRequested]=useState<PageRequest>({page:1});
  const [completed,setCompleted]=useState<{request:PageRequest;revision:number;error:string}|null>(null);
  const diagnosticLoading=completed?.request!==requested || completed.revision!==revision;
  const pageError=diagnosticLoading ? '' : completed.error;
  const {page,diagnostics,operations,total}=loaded ?? {page:1,diagnostics:[],operations:[],total:0};
  const [reviewRevision,setReviewRevision]=useState(0);
  const [diagnosticNotice,setDiagnosticNotice]=useState('');
  const [diagnosticImage,setDiagnosticImage]=useState('');
  const [diagnosticSubject,setDiagnosticSubject]=useState('');
  const [diagnosticEmployeeId,setDiagnosticEmployeeId]=useState<number|null>(null);
  const [diagnosticSaving,setDiagnosticSaving]=useState(false);
  const handleError=(error:unknown)=>apiErrorMessage(error,onUnauthorized);
  useEffect(()=>{
    const request=new AbortController();
    void api.get<DiagnosticPage>('/api/admin/face-diagnostics',{
      params:{page:requested.page,pageSize},signal:request.signal
    }).then(({data})=>{
      if(request.signal.aborted) return;
      setLoaded(data);
      setCompleted({request:requested,revision,error:''});
    }).catch((error:unknown)=>{
      if(request.signal.aborted) return;
      setCompleted({request:requested,revision,error:apiErrorMessage(error,onUnauthorized,
        'No se pudo cargar el diagnóstico.')});
    });
    return ()=>request.abort();
  },[requested,revision,onUnauthorized]);

  const loadPage=(target:number)=>{
    setDiagnosticEmployeeId(null);
    setRequested({page:target});
  };

  const saveDiagnosticSubject = async (diagnostic: FaceDiagnostic) => {
    setDiagnosticSaving(true);
    setDiagnosticNotice('');
    try {
      await api.patch(`/api/admin/face-diagnostics/${diagnostic.employee.id}`, { subject: diagnosticSubject, imageId: diagnosticImage || null });
      loadPage(page);
      setReviewRevision(value=>value+1);
      setDiagnosticNotice(diagnosticImage ? 'Vínculo verificado y guardado.' : 'Sujeto guardado sin imagen. El fichaje facial queda pendiente.');
    } catch (unknownError) {
      setDiagnosticNotice(handleError(unknownError));
    } finally { setDiagnosticSaving(false); }
  };

  const verifyDiagnostic = async (id: number) => {
    setDiagnosticSaving(true);
    setDiagnosticNotice('');
    try {
      const { data } = await api.get<{ synchronization: FaceDiagnostic['synchronization'] }>(`/api/admin/face-diagnostics/${id}/verification`);
      setLoaded(current => current && {...current,diagnostics:current.diagnostics.map(item => item.employee.id === id ? { ...item, synchronization: data.synchronization } : item)});
    } catch (error) {
      setDiagnosticNotice('No se pudo verificar el vínculo en el motor.');
      handleError(error);
    } finally { setDiagnosticSaving(false); }
  };

  const retryOperation = async (id: string, abandon = false) => {
    if (abandon && !window.confirm('¿Descartar este envío? Si el motor confirma la captura más tarde, no se vinculará al empleado. Revisá la limpieza desde este panel.')) return;
    setDiagnosticSaving(true);
    setDiagnosticNotice('');
    try {
      const { data } = await api.post<{ operation: FaceOperation }>(`/api/admin/face-operations/${id}/${abandon ? 'abandon' : 'retry'}`);
      loadPage(page);
      setDiagnosticNotice(data.operation.errorCode === 'LEGACY_REFERENCE_REVIEW' ? 'Limpieza bloqueada: la referencia histórica requiere revisión supervisada.'
        : data.operation.status === 'complete' ? 'Operación confirmada.'
        : data.operation.status === 'failed' ? 'El cambio no se aplicó: los datos locales ya cambiaron.'
        : data.operation.status === 'orphan_watch' ? 'El envío está descartado. Podés usar una nueva captura; queda pendiente la revisión de la referencia descartada.'
        : 'Sigue pendiente. No se volvió a enviar la foto.');
    } catch (error) {
      setDiagnosticNotice(isApiError(error) && error.response?.status === 409
        ? 'Primero reconciliá. Solo se puede descartar después de un minuto si el motor no tiene una imagen.' : handleError(error));
    } finally { setDiagnosticSaving(false); }
  };

  return (
            <section className="dashboard-panel employee-table-panel">
              <div className="panel-heading"><div><p className="app-kicker">CompreFace</p><h3>Diagnóstico de sincronización</h3></div></div>
              {diagnosticLoading && <p role="status">Cargando página {requested.page}…</p>}
              {pageError && <p role="alert">Página {requested.page}: {pageError}{' '}
                <button type="button" className="secondary-action" disabled={diagnosticLoading || diagnosticSaving}
                  onClick={()=>loadPage(requested.page)}>Reintentar página {requested.page}</button>
              </p>}
              {diagnosticNotice && <p role="status">{diagnosticNotice}</p>}
              {operations.length > 0 && <ul aria-label="Operaciones faciales pendientes">{operations.map(operation => <li key={operation.id}>
                {({enroll:'Alta',replace:'Reemplazo',remove:'Eliminación'})[operation.kind]} · {operation.employeeId ? `Empleado #${operation.employeeId} · ` : ''}
                {operation.errorCode === 'LEGACY_REFERENCE_REVIEW' ? 'Limpieza bloqueada: referencia histórica' : operation.status === 'cleanup_pending' ? 'Limpieza pendiente' : operation.status === 'uploading' ? 'Procesando' : operation.status === 'orphan_watch' ? 'Descartada, sin confirmar ausencia en el motor' : 'Resultado pendiente de verificar'} · {operation.attempts} intento(s)
                <button type="button" className="secondary-action" disabled={diagnosticLoading || diagnosticSaving} onClick={() => void retryOperation(operation.id)}>Reconciliar</button>
                {operation.status === 'uncertain' && operation.errorCode === 'REMOTE_RESULT_UNCONFIRMED' &&
                  <button type="button" className="secondary-action" disabled={diagnosticLoading || diagnosticSaving} onClick={() => void retryOperation(operation.id, true)}>Descartar envío</button>}
              </li>)}</ul>}
              <p>Para reasignar, ingresá también el ID de imagen. Si lo dejás vacío, se invalida el vínculo anterior y se suspende el fichaje facial de esa ficha.</p>
              <div className="employee-table-wrap">
                <table className="employee-table">
                  <thead><tr><th>Empleado</th><th>Subject</th><th>Image ID</th><th>Estado</th><th>Acción</th></tr></thead>
                  <tbody>{diagnostics.map((diagnostic) => (
                    <tr key={diagnostic.employee.id}>
                      <td>{diagnostic.employee.displayName}</td>
                      <td><input aria-label={`Subject de ${diagnostic.employee.displayName}`} value={diagnosticEmployeeId === diagnostic.employee.id ? diagnosticSubject : (diagnostic.subject ?? '')} onChange={(event) => { if (diagnosticEmployeeId !== diagnostic.employee.id) setDiagnosticImage(''); setDiagnosticEmployeeId(diagnostic.employee.id); setDiagnosticSubject(event.target.value); }} /></td>
                      <td>{diagnosticEmployeeId === diagnostic.employee.id
                        ? <input aria-label={`Nuevo ID de imagen de ${diagnostic.employee.displayName}`} value={diagnosticImage} onChange={(event) => setDiagnosticImage(event.target.value)} />
                        : diagnostic.imageId || '—'}</td>
                      <td>{({ registered:'Registrado localmente', pending:'Pendiente', verified:'Verificado', desynchronized:'Desincronizado' })[diagnostic.synchronization]}</td>
                      <td><button type="button" className="secondary-action" disabled={diagnosticLoading || diagnosticSaving || !diagnostic.imageId} onClick={() => void verifyDiagnostic(diagnostic.employee.id)}>Verificar</button><button type="button" className="secondary-action" disabled={diagnosticLoading || diagnosticSaving || !diagnosticSubject || diagnosticEmployeeId !== diagnostic.employee.id} onClick={() => void saveDiagnosticSubject(diagnostic)}>Guardar</button></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              {loaded && <div className="modal-actions">
                <button type="button" className="secondary-action" disabled={page<=1 || diagnosticLoading || diagnosticSaving}
                  onClick={()=>loadPage(page-1)}>Anterior</button>
                <span>Página {page} de {Math.max(1,Math.ceil(total/pageSize))}</span>
                <button type="button" className="secondary-action" disabled={page*pageSize>=total || diagnosticLoading || diagnosticSaving}
                  onClick={()=>loadPage(page+1)}>Siguiente</button>
              </div>}
              <LegacyFaceReferences onUnauthorized={onUnauthorized} revision={revision+reviewRevision} />
            </section>
  );
}
