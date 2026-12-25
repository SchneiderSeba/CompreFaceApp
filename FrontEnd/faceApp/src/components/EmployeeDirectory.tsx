import {useEffect,useRef,useState} from 'react';
import {api,apiErrorMessage} from '../api';
import {readLocalFile} from '../localFiles';
import type {Employee} from '../types';
import {AddManually} from './AddManually';
import type {EmployeePage} from './EmployeePicker';
import {FaceDiagnostics} from './FaceDiagnostics';
import {formatDateTime} from '../displayDate';
import {ManualCheckIn} from './ManualCheckIn';

type ImportResult={
  created:number;omitted:number;
  errors:Array<{row:number;error:string}>;
  omittedRows:Array<{row:number;reason:string}>;
};

export function EmployeeDirectory({actorId,timeZone,revision,onEmployee,onUnauthorized}:{
  actorId:number;timeZone:string|null;revision:number;onEmployee:(employee:Employee)=>void;onUnauthorized:()=>void;
}) {
  const [mode,setMode]=useState<'directory'|'diagnostics'>('directory');
  const [filter,setFilter]=useState({search:'',active:'all',sort:'name',page:1});
  const [data,setData]=useState<EmployeePage|null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [operationError,setOperationError]=useState('');
  const [localVersion,setLocalVersion]=useState(0);
  const [importResult,setImportResult]=useState<ImportResult|null>(null);
  const [importing,setImporting]=useState(false);
  const [statusBusy,setStatusBusy]=useState<number|null>(null);
  const file=useRef<HTMLInputElement>(null);
  const reload=()=>{setLoading(true);setLocalVersion(n=>n+1);};
  useEffect(()=>{
    if (mode!=='directory') return;
    const controller=new AbortController();
    const timeout=setTimeout(()=>{
      void api.get<EmployeePage>('/api/employees',{params:{
        search:filter.search,active:filter.active==='all' ? undefined : filter.active,
        sort:filter.sort,page:filter.page,pageSize:20
      },signal:controller.signal}).then(({data:page})=>{
        if (!controller.signal.aborted) {
          setData(page);setError('');setLoading(false);
          const last=Math.max(1,Math.ceil(page.total/page.pageSize));
          if (page.page>last) {setLoading(true);setFilter(current=>({...current,page:last}));}
        }
      }).catch((failure:unknown)=>{
        if (!controller.signal.aborted) {setError(apiErrorMessage(failure,onUnauthorized,'No se pudo cargar el directorio.'));setLoading(false);}
      });
    },150);
    return ()=>{clearTimeout(timeout);controller.abort();};
  },[filter,mode,revision,localVersion,onUnauthorized]);

  const change=(next:Partial<typeof filter>)=>{
    setLoading(true);setError('');
    setFilter(current=>({...current,page:1,...next}));
  };

  const toggle=async(employee:Employee)=>{
    if (!window.confirm(`${employee.active===false?'Reactivar':'Desactivar'} a ${employee.displayName}? El historial se conservará.`)) return;
    setOperationError('');setStatusBusy(employee.id);
    try {await api.patch('/api/employees/'+employee.id+'/status',{active:employee.active===false});reload();}
    catch(error) {setOperationError(apiErrorMessage(error,onUnauthorized));}
    finally {setStatusBusy(null);}
  };

  const upload=async(event:React.ChangeEvent<HTMLInputElement>)=>{
    const selected=event.target.files?.[0];
    event.target.value='';
    if(!selected || importing) return;
    setImporting(true);setOperationError('');setImportResult(null);
    try {
      const dataBase64=await readLocalFile(selected,'csv');
      const {data}=await api.post<ImportResult>('/api/admin/employees/import',{dataBase64});
      setImportResult(data);reload();
    } catch(error) {setOperationError(error instanceof Error && !('isAxiosError' in error) ? error.message : apiErrorMessage(error,onUnauthorized));}
    finally {setImporting(false);}
  };

  return <div className="admin-content">
    <div className="employee-actions" aria-label="Herramientas de empleados">
      <button type="button" className="secondary-action" aria-pressed={mode==='directory'}
        onClick={()=>{if(mode!=='directory'){setLoading(true);setMode('directory');}}}>Directorio</button>
      <button type="button" className="secondary-action" aria-pressed={mode==='diagnostics'}
        onClick={()=>setMode('diagnostics')}>Diagnóstico de sincronización</button>
    </div>
    {mode==='diagnostics' ? <FaceDiagnostics key={revision} onUnauthorized={onUnauthorized} revision={revision}/> : <>
      <ManualCheckIn key={actorId} actorId={actorId} onRecorded={reload} onUnauthorized={onUnauthorized}/>
      <AddManually onUnauthorized={onUnauthorized} onEmployeeCreated={reload} showEmployeeList={false}/>
      <section className="dashboard-panel employee-table-panel" aria-label="Directorio de empleados">
        <div className="panel-heading">
          <div><p className="app-kicker">Base de datos</p><h3>Empleados registrados</h3></div>
          <div className="employee-actions">
            <button type="button" className="secondary-action" onClick={()=>file.current?.click()} disabled={importing}>Importar CSV</button>
            <input ref={file} hidden type="file" accept=".csv,text/csv" onChange={upload}/>
            {data && !loading && !error && <span className="table-count">{data.total}</span>}
          </div>
        </div>
        {operationError && <p role="alert">{operationError}</p>}
        {importResult && <div role="status">
          <p>Creados: {importResult.created} · Omitidos: {importResult.omitted} · Filas con error: {importResult.errors.length}</p>
          {(importResult.errors.length>0 || importResult.omittedRows.length>0) && <details><summary>Ver filas</summary><ul>
            {[...importResult.errors.map(x=>({row:x.row,note:x.error})),...importResult.omittedRows.map(x=>({row:x.row,note:x.reason}))]
              .map(({row,note},index)=><li key={row+'-'+index}>Fila {row}: {note}</li>)}
          </ul></details>}
        </div>}
        <div className="employee-filters">
          <input type="search" aria-label="Filtrar directorio" placeholder="Buscar nombre o legajo" maxLength={120}
            value={filter.search} onChange={e=>change({search:e.target.value})}/>
          <select aria-label="Vigencia" value={filter.active} onChange={e=>change({active:e.target.value})}>
            <option value="all">Todos</option><option value="true">Activos</option><option value="false">Inactivos</option></select>
          <select aria-label="Orden" value={filter.sort} onChange={e=>change({sort:e.target.value})}>
            <option value="name">Ordenar por nombre</option><option value="code">Ordenar por legajo</option><option value="created">Más recientes</option></select>
        </div>
        {loading && <p role="status">Cargando empleados…</p>}
        {error && <p role="alert">{error} <button type="button" onClick={reload}>Reintentar</button></p>}
        {!loading && !error && data && <>
          <div className="employee-table-wrap"><table className="employee-table">
            <thead><tr><th>Empleado</th><th>Legajo</th><th>Check-ins</th><th>Último ingreso</th><th>Alta</th></tr></thead>
            <tbody>{data.employees.map(employee=><tr key={employee.id}>
              <td><button className="employee-name-button" type="button" onClick={()=>onEmployee(employee)}>
                <span className="employee-avatar">{employee.displayName.charAt(0).toUpperCase()}</span><strong>{employee.displayName}</strong></button></td>
              <td>{employee.employeeCode} {employee.active===false && <span className="status-pill">Inactivo</span>}</td>
              <td>{employee.checkInCount}</td><td>{formatDateTime(employee.lastCheckInAt,timeZone)}</td>
              <td>{formatDateTime(employee.createdAt,timeZone)}<button type="button" className="table-action" disabled={statusBusy!==null}
                onClick={()=>void toggle(employee)}>{employee.active===false?'Reactivar':'Desactivar'}</button></td>
            </tr>)}</tbody>
          </table>{!data.employees.length && <p className="admin-empty">Sin coincidencias.</p>}</div>
          <div className="modal-actions">
            <button type="button" className="secondary-action" disabled={data.page<=1} onClick={()=>change({page:data.page-1})}>Anterior</button>
            <span>Página {data.page} de {Math.max(1,Math.ceil(data.total/data.pageSize))}</span>
            <button type="button" className="secondary-action" disabled={data.page*data.pageSize>=data.total}
              onClick={()=>change({page:data.page+1})}>Siguiente</button>
          </div>
        </>}
      </section>
    </>}
  </div>;
}
