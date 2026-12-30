import { useEffect, useState } from 'react';
import { api, isApiError } from '../api';
import { formatDateTime } from '../displayDate';

type Entry = {
  id: number;
  action: string;
  actor: { id: number; displayName: string | null } | null;
  createdAt: string;
  details: { reason?: string; eventId?: number; checkedInAt?: string; fields?: string[]; outcome?: string };
};
const actions: Record<string,string> = {
  'employee.created':'Alta de ficha', 'employee.updated':'Edición de ficha',
  'employee.deactivated':'Baja lógica', 'employee.reactivated':'Reactivación',
  'employee.face_removed':'Rostro eliminado', 'employee.face_reassigned':'Vínculo facial reasignado',
  'employee.face_attached':'Rostro registrado', 'employee.face_replaced':'Rostro reemplazado',
  'employee.legacy_face_reviewed':'Referencia facial histórica revisada',
  'employee.face_operation_abandoned':'Operación facial descartada',
  'employee.manual_check_in':'Marcación manual', 'employee.check_in_voided':'Marcación anulada'
};
export function EmployeeAudit({ employeeId, timeZone, onUnauthorized }: {employeeId:number;timeZone:string|null;onUnauthorized:()=>void}) {
  const [page,setPage] = useState(1);
  const [items,setItems] = useState<Entry[]>([]);
  const [status,setStatus] = useState<'loading'|'ready'|'error'>('loading');
  const [reload,setReload] = useState(0);
  useEffect(()=>{
    const request=new AbortController();
    void api.get<{audit:Entry[]}>('/api/admin/audit-log',{params:{employeeId,page},signal:request.signal})
      .then(({data})=>{
        if (!request.signal.aborted) { setItems(data.audit);setStatus('ready'); }
      }).catch((error:unknown)=>{
        if (request.signal.aborted) return;
        if (isApiError(error) && error.response?.status===401) onUnauthorized();
        setStatus('error');
      });
    return ()=>request.abort();
  },[employeeId,page,reload,onUnauthorized]);

  return <section className="employee-audit" aria-label="Historial de cambios">
    <h3>Historial de cambios</h3>
    {status==='loading' && <p role="status">Cargando auditoría…</p>}
    {status==='error' && <p role="alert">No se pudo cargar el historial. <button type="button" className="secondary-action" onClick={()=>{setStatus('loading');setReload(x=>x+1);}}>Reintentar</button></p>}
    {status==='ready' && <>
      {items.length===0 ? <p>No hay cambios registrados en esta página.</p> : <ol>
        {items.map(item=><li key={item.id}>
          <strong>{actions[item.action] || 'Cambio registrado'}</strong>
          <small>{formatDateTime(item.createdAt,timeZone)} · {item.actor ? item.actor.displayName || 'Cuenta #'+item.actor.id : 'Sin actor registrado'}</small>
          {item.details.checkedInAt && <small>Original #{item.details.eventId}: {formatDateTime(item.details.checkedInAt,timeZone)}</small>}
          {item.details.outcome && <small>Resultado: {({linked:'Vínculo local existente',present:'Presente en el motor',subject_empty:'Sujeto sin imágenes',ambiguous:'Resultado ambiguo'} as Record<string,string>)[item.details.outcome] || 'Revisión registrada'}</small>}
          {item.details.reason && <span>Motivo: {item.details.reason}</span>}
          {!!item.details.fields?.length && <small>Campos modificados: {item.details.fields.join(', ')}</small>}
        </li>)}
      </ol>}
      {(page>1 || items.length===50) && <div className="modal-actions">
        <button type="button" disabled={page===1} onClick={()=>{setStatus('loading');setPage(page-1);}}>Anteriores</button>
        <span>Página {page}</span>
        <button type="button" disabled={items.length<50} onClick={()=>{setStatus('loading');setPage(page+1);}}>Siguientes</button>
      </div>}
    </>}
  </section>;
}
