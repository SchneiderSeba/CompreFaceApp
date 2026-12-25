import {formatDateTime,zoneLabel} from '../displayDate';
import {useEffect,useRef,useState} from 'react';
import {api,apiErrorMessage,isApiError} from '../api';
import {readLocalFile} from '../localFiles';
import {EmployeeAudit} from './EmployeeAudit';
import type {Employee} from '../types';

export function EmployeeModal({employee,timeZone,onClose,onChanged,onUnauthorized}:{
  employee:Employee;timeZone:string|null;onClose:()=>void;onChanged:(employee?:Employee)=>void;onUnauthorized:()=>void;
}) {
  const [selectedEmployee,setSelectedEmployee]=useState(employee);
  const [editName,setEditName]=useState(employee.displayName);
  const [editCode,setEditCode]=useState(employee.employeeCode);
  const [saving,setSaving]=useState(false);
  const [editError,setEditError]=useState<string|null>(null);
  const [showAudit,setShowAudit]=useState(false);
  const [replaceNeedsRetry,setReplaceNeedsRetry]=useState(false);
  const faceBusy=useRef(false);
  const replaceAttempt=useRef<{id:number;image:string;key:string}|null>(null);
  const removeAttempt=useRef<{id:number;key:string}|null>(null);
  const handleError=(error:unknown)=>apiErrorMessage(error,onUnauthorized);
  useEffect(()=>{
    const close=(e:KeyboardEvent)=>{if(e.key==='Escape') onClose();};
    window.addEventListener('keydown',close);
    return ()=>window.removeEventListener('keydown',close);
  },[onClose]);
  const saveEmployee = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedEmployee) return;
    setSaving(true);
    setEditError(null);
    try {
      const response = await api.patch<{ employee: Employee }>(
        `/api/employees/${selectedEmployee.id}`,
        { displayName: editName, employeeCode: editCode },
        { withCredentials: true }
      );
      onChanged(response.data.employee);
      onClose();
    } catch (unknownError) {
      setEditError(handleError(unknownError));
    } finally {
      setSaving(false);
    }
  };

  const sendReplacement = async (attempt: { id: number; image: string; key: string }) => {
    setReplaceNeedsRetry(false);
    try {
      const { data } = await api.post<{ employee: Employee; cleanupPending: boolean }>(
        `/api/employees/${attempt.id}/face`, { image: attempt.image }, { headers: { 'Idempotency-Key': attempt.key } });
      replaceAttempt.current = null;
      setSelectedEmployee(current => current?.id === attempt.id ? data.employee : current);
      setEditError(data.cleanupPending ? 'Rostro actualizado. La limpieza anterior quedó pendiente en Diagnóstico.' : null);
      onChanged();
    } catch (error) {
      if (isApiError(error) && error.response && error.response.status < 500) replaceAttempt.current = null;
      else setReplaceNeedsRetry(true);
      setEditError(isApiError(error) && error.response?.status === 422 ? 'No se detectó un rostro claro.'
        : 'No se confirmó el reemplazo. Consultá Diagnóstico antes de elegir otra foto.');
      handleError(error);
      onChanged();
    }
  };

  const replaceFace = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !selectedEmployee || faceBusy.current) return;
    event.target.value = '';
    faceBusy.current = true;
    setSaving(true);
    setEditError(null);
    try {
      replaceAttempt.current = { id: selectedEmployee.id, image: await readLocalFile(file,'image'), key: crypto.randomUUID() };
      await sendReplacement(replaceAttempt.current);
    } catch (error) { setEditError(error instanceof Error ? error.message : 'No se pudo leer la imagen.'); }
    finally { faceBusy.current = false; setSaving(false); }
  };

  const retryReplacement = async () => {
    if (!replaceAttempt.current || faceBusy.current) return;
    faceBusy.current = true;
    setSaving(true);
    try { await sendReplacement(replaceAttempt.current); }
    finally { faceBusy.current = false; setSaving(false); }
  };

  const removeFace = async () => {
    if (!selectedEmployee || faceBusy.current || !window.confirm('¿Eliminar el rostro facial de este empleado? El empleado y su historial se conservarán.')) return;
    const id = selectedEmployee.id;
    if (removeAttempt.current?.id !== id) removeAttempt.current = { id, key: crypto.randomUUID() };
    faceBusy.current = true;
    setSaving(true);
    try {
      const { data } = await api.delete<{ cleanupPending: boolean }>(`/api/employees/${id}/face`,
        { headers: { 'Idempotency-Key': removeAttempt.current.key } });
      removeAttempt.current = null;
      onChanged();
      setSelectedEmployee(current=>({...current,comprefaceImageId:null,comprefaceSubject:null}));
      setEditError(data.cleanupPending ? 'Vínculo retirado. Falta confirmar el borrado en el motor.' : null);
    } catch (unknownError) { setEditError(handleError(unknownError)); }
    finally { faceBusy.current = false; setSaving(false); }
  };

  return (
        <div className="employee-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}>
          <section className="employee-modal" role="dialog" aria-modal="true" aria-labelledby="employee-modal-title">
            <header>
              <div><p className="app-kicker">Ficha del empleado</p><h2 id="employee-modal-title">{selectedEmployee.displayName}</h2></div>
              <button aria-label="Cerrar" onClick={() => onClose()}>×</button>
            </header>
            <p className="report-note">{zoneLabel(timeZone)}</p>
            <form onSubmit={saveEmployee}>
              <label>Nombre completo<input value={editName} maxLength={120} required onChange={(event) => setEditName(event.target.value)} /></label>
              <label>Legajo<input value={editCode} pattern={"[A-Za-z0-9_\\-]{2,32}"} required onChange={(event) => setEditCode(event.target.value.toUpperCase())} /></label>
              <div className="employee-readonly-grid">
                <div><span>Referencia facial</span><strong>{selectedEmployee.comprefaceSubject ?? 'Sin vínculo'}</strong></div>
                <div><span>Check-ins</span><strong>{selectedEmployee.checkInCount}</strong></div>
                <div><span>Último ingreso</span><strong>{formatDateTime(selectedEmployee.lastCheckInAt,timeZone)}</strong></div>
                <div><span>Registrado</span><strong>{formatDateTime(selectedEmployee.createdAt,timeZone)}</strong></div>
                <div><span>Última edición</span><strong>{formatDateTime(selectedEmployee.updatedAt,timeZone)}</strong></div>
              </div>
              <div className="face-management"><strong>Rostro facial</strong><span>{selectedEmployee.comprefaceImageId ? 'Registrado en CompreFace' : 'Sin rostro registrado'}</span><label className="secondary-action">{selectedEmployee.comprefaceImageId ? 'Reemplazar rostro' : 'Registrar rostro'}<input hidden type="file" accept="image/jpeg,image/png" disabled={saving} onChange={replaceFace} /></label>{selectedEmployee.comprefaceImageId && <button type="button" className="danger-action" disabled={saving} onClick={() => void removeFace()}>Eliminar rostro</button>}{replaceNeedsRetry && editError && <button type="button" disabled={saving} onClick={() => void retryReplacement()}>Reintentar el mismo envío</button>}</div>
              {editError && <p className="form-message form-message--error">{editError}</p>}
              <div className="modal-actions">
                <button type="button" className="secondary-action" onClick={() => onClose()}>Cancelar</button>
                <button className="primary-action" disabled={saving || !editName.trim() || !editCode.trim()}>{saving ? 'Guardando…' : 'Guardar cambios'}</button>
              </div>
            </form>
            <button type="button" className="secondary-action" aria-expanded={showAudit}
              onClick={()=>setShowAudit(value=>!value)}>{showAudit ? 'Ocultar historial' : 'Ver historial de cambios'}</button>
            {showAudit && <EmployeeAudit key={selectedEmployee.id} employeeId={selectedEmployee.id} timeZone={timeZone} onUnauthorized={onUnauthorized}/>}
          </section>
        </div>
  );
}
