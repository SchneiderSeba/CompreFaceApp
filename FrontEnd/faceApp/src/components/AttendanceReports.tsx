import { useEffect, useMemo, useState } from 'react';
import { apiPath, api, isApiError } from '../api';
import { EmployeePicker } from './EmployeePicker';
import type { AttendanceReport, Employee } from '../types';

type Period = 'day' | 'week' | 'month' | 'range';
type Filters = { period: Period; from: string; to: string; employeeId: string };
type Query = { filters: Filters; page: number; asOf?: string };
const initial: Filters = { period: 'week', from: '', to: '', employeeId: '' };
const periods: Record<Period,string> = { day:'Hoy',week:'Últimos 7 días',month:'Últimos 30 días',range:'Rango personalizado' };
const reportParams = (query: Query, asOf = query.asOf) => ({
  period: query.filters.period,
  ...(query.filters.period === 'range' ? {from:query.filters.from,to:query.filters.to} : {}),
  ...(query.filters.employeeId ? {employeeId:query.filters.employeeId} : {}),
  ...(asOf ? {asOf} : {}),
  page: String(query.page)
});
const civilDate = (day: string, short = false) => new Date(day+'T00:00:00Z').toLocaleDateString('es',{
  day:'numeric', month:'short', ...(short ? {} : {year:'numeric'}), timeZone:'UTC'
});
const method = (value: string | null | undefined) => value === 'manual' ? 'Marcación manual'
  : value === 'face' ? 'Marcación facial' : 'Método no registrado';

export function AttendanceReports({onEmployee,onUnauthorized}: {
  onEmployee:(id:number)=>void;onUnauthorized:()=>void
}) {
  const [draft,setDraft] = useState(initial);
  const [picked,setPicked] = useState<Employee|null>(null);
  const [appliedName,setAppliedName] = useState('');
  const [query,setQuery] = useState<Query>({filters:initial,page:1});
  const [result,setResult] = useState<AttendanceReport | null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(true);
  const [adjustment,setAdjustment] = useState<{id:number;label:string}|null>(null);
  const [reason,setReason] = useState('');
  const [saving,setSaving] = useState(false);
  const [adjustmentError,setAdjustmentError] = useState('');
  const [notice,setNotice] = useState('');

  const saveAdjustment = async (event:React.FormEvent) => {
    event.preventDefault();
    if (!adjustment || !reason.trim() || saving || busy) return;
    setSaving(true);setAdjustmentError('');setNotice('');
    try {
      await api.post('/api/admin/check-ins/'+adjustment.id+'/void',{reason:reason.trim()});
      setNotice('Marcación anulada. El original y el motivo se conservan en el historial del empleado.');
      setAdjustment(null);setBusy(true);setQuery(previous=>({filters:previous.filters,page:previous.page}));
    } catch (error) {
      if (isApiError(error) && error.response?.status===401) onUnauthorized();
      else if (isApiError(error) && error.response?.status===409) {
        setNotice('La marcación ya se había anulado. Se actualizó el reporte.');
        setAdjustment(null);setBusy(true);setQuery(previous=>({filters:previous.filters,page:previous.page}));
      } else setAdjustmentError('No se pudo anular la marcación. Revisá el motivo e intentá otra vez.');
    } finally { setSaving(false); }
  };


  useEffect(()=>{
    const request=new AbortController();
    async function load() {
      setBusy(true);
      setError('');
      try {
        if (query.asOf) {
          const {data}=await api.get<AttendanceReport['checkIns']>('/api/admin/check-ins',{
            params:reportParams(query),signal:request.signal
          });
          if(!request.signal.aborted) setResult(previous=>previous ? {...previous,checkIns:data} : null);
        } else {
          const {data}=await api.get<AttendanceReport>('/api/admin/reports',{params:reportParams(query),signal:request.signal});
          if(!request.signal.aborted) setResult(data);
        }
      } catch (reason) {
        if (request.signal.aborted) return;
        if (isApiError(reason) && reason.response?.status===401) onUnauthorized();
        else setError(isApiError(reason) && reason.response?.status===400
          ? reason.response.data?.error || 'Revisá los filtros.'
          : 'No se pudo cargar el reporte. Podés volver a aplicar los filtros.');
      } finally { if (!request.signal.aborted) setBusy(false); }
    }
    void load();
    return ()=>request.abort();
  },[query,onUnauthorized]);

  const invalidRange = draft.period === 'range' && (!draft.from || !draft.to || draft.from>draft.to);
  const summary=result?.report;
  const zone=summary?.period.timeZone;
  const dateTime=useMemo(()=>new Intl.DateTimeFormat('es',{
    dateStyle:'short',timeStyle:'short',timeZone:zone || 'UTC'
  }),[zone]);
  const formattedInstant=(timestamp:string)=>dateTime.format(new Date(timestamp));
  const history=result?.checkIns;
  const maxDaily=Math.max(1,...(summary?.chart.map(row=>row.count) || []));
  const maxEmployee=Math.max(1,...(result?.employeeActivity.map(row=>row.count) || []));
  const pageTo=(page:number)=>{
    if (summary) { setAdjustment(null);setBusy(true);setQuery(previous=>({...previous,page,asOf:summary.period.asOf})); }
  };
  const filterChanged=Object.keys(draft).some(k=>draft[k as keyof Filters]!==query.filters[k as keyof Filters]);
  const csvUrl = summary && !busy && !error && !filterChanged
    ? apiPath('/api/admin/reports/daily.csv')+'?'+new URLSearchParams(reportParams(query,summary.period.asOf)).toString()
    : '';

  return <div className="admin-content" aria-busy={busy}>
    <section className="dashboard-panel report-filters" aria-label="Filtros de asistencia">
      <div className="panel-heading">
        <div><p className="app-kicker">Reportes</p><h3>Período y empleado</h3></div>
        {csvUrl ? <a className="secondary-action" href={csvUrl} target="_blank" rel="noopener">Descargar CSV completo</a>
          : <button className="secondary-action" disabled>Descargar CSV completo</button>}
      </div>
      <form className="filter-row" onSubmit={(event)=>{
        event.preventDefault();
        if (!invalidRange && !saving) { setAdjustment(null);setBusy(true);setAppliedName(picked?.displayName ?? '');setQuery({filters:draft,page:1}); }
      }}>
        <label>Período<select value={draft.period} onChange={(e)=>setDraft({...draft,period:e.target.value as Period})}>
          {Object.entries(periods).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select></label>
        {draft.period==='range' && <>
          <label>Desde<input type="date" required value={draft.from} onChange={(e)=>setDraft({...draft,from:e.target.value})}/></label>
          <label>Hasta<input type="date" required min={draft.from || undefined} value={draft.to} onChange={(e)=>setDraft({...draft,to:e.target.value})}/></label>
        </>}
        <EmployeePicker value={picked} onChange={(employee)=>{setPicked(employee);setDraft({...draft,employeeId:employee ? String(employee.id) : ''});}}
          onUnauthorized={onUnauthorized} disabled={saving}/>
        <button className="primary-action" type="submit" disabled={invalidRange || busy || saving}>Aplicar filtros</button>
      </form>
      {draft.period==='range' && <p className="report-note">Ambas fechas se incluyen. Máximo: 366 días.</p>}
      {busy && <p role="status">Cargando reporte…</p>}
      {error && <p role="alert" className="admin-state admin-state--error">{error}</p>}
      {summary && !busy && !error && <p className="report-note">
        <strong>{civilDate(summary.period.from)} al {civilDate(summary.period.to)}</strong> · {summary.period.timeZone} ·
        corte {formattedInstant(summary.period.asOf)}
        {query.filters.employeeId && <> · {appliedName || 'Empleado seleccionado'}</>}
      </p>}
    </section>
    {!busy && !error && result && summary && history && <>
      <section className="stat-grid" aria-label="Resumen del período">
        <article><span>Marcaciones</span><strong>{summary.checkIns}</strong><small>del período aplicado</small></article>
        <article><span>Personas con marcación</span><strong>{summary.withCheckIn}</strong><small>al menos un evento</small></article>
        <article><span>Primeros ingresos</span><strong>{summary.firstEntries}</strong><small>uno por persona y jornada</small></article>
        <article><span>Primer ingreso después de hora</span><strong>{summary.lateCheckIns}</strong><small>después de las {summary.workdayStart} ({summary.period.timeZone})</small></article>
        <article><span>Personas sin marcación</span><strong>{summary.withoutCheckIn}</strong><small>de {summary.eligibleEmployees} fichas activas en el alcance</small></article>
      </section>
      <p className="report-note">La hora de referencia no reemplaza un turno. «Sin marcación» no significa ausencia: solo considera fichas hoy activas y creadas antes del fin observado.</p>
      <section className="dashboard-grid">
        <article className="dashboard-panel">
          <div className="panel-heading"><div><p className="app-kicker">{periods[summary.period.type]}</p><h3>Marcaciones por día</h3></div></div>
          <div className="daily-chart report-daily-chart" aria-label="Gráfico de marcaciones diarias">
            {summary.chart.map(item=><div key={item.day} className="daily-column" title={civilDate(item.day)+': '+item.count+' marcaciones'}>
              <span className="daily-value">{item.count}</span>
              <div><i style={{height:`${(item.count/maxDaily)*100}%`}}/></div>
              <small>{civilDate(item.day,true)}</small>
            </div>)}
          </div>
        </article>
        <article className="dashboard-panel">
          <div className="panel-heading"><div><p className="app-kicker">Hasta 50 personas con marcas</p><h3>Actividad por empleado</h3></div></div>
          <div className="activity-chart">
            {result.employeeActivity.length===0 && <p className="admin-empty">No hay marcaciones para comparar.</p>}
            {result.employeeActivity.map(item=><button type="button" key={item.employeeId} onClick={()=>onEmployee(item.employeeId)}>
              <span><strong>{item.displayName}</strong><small>{item.employeeCode}</small></span>
              <i><b style={{width:`${item.count/maxEmployee*100}%`}}/></i><em>{item.count}</em>
            </button>)}
          </div>
        </article>
      </section>
      <section className="dashboard-panel recent-panel">
        <div className="panel-heading"><div><p className="app-kicker">Historial filtrado</p><h3>Detalle de marcaciones</h3></div><span>{history.total} registros</span></div>
        {notice && <p role="status">{notice}</p>}
        {adjustment && <form className="attendance-adjustment" onSubmit={saveAdjustment}>
          <strong>Anular la marcación de {adjustment.label}</strong>
          <p>Se quitará de los reportes nuevos sin borrar la marcación original. Esta acción queda auditada.</p>
          <label>Motivo de anulación<textarea required maxLength={240} value={reason} disabled={saving} onChange={(e)=>setReason(e.target.value)}/></label>
          {adjustmentError && <p role="alert">{adjustmentError}</p>}
          <div className="modal-actions"><button type="button" className="secondary-action" disabled={saving} onClick={()=>setAdjustment(null)}>Cancelar</button>
            <button type="submit" className="danger-action" disabled={saving || !reason.trim()}>Confirmar anulación</button></div>
        </form>}
        {history.items.length===0 ? <p className="admin-empty">No hay registros para los filtros seleccionados.</p> :
          <div className="recent-list">{history.items.map(item=><div key={item.id}>
            <span className="employee-avatar">{item.displayName.charAt(0).toUpperCase()}</span>
            <span><strong>{item.displayName}</strong><small>{item.employeeCode} · {formattedInstant(item.checkedInAt)}</small></span>
            <b>{item.similarity==null ? '—' : `${(item.similarity*100).toFixed(1)}%`}</b>
            <small>{method(item.method)} · Detección: {item.detectionProbability==null ? '—' : `${(item.detectionProbability*100).toFixed(1)}%`}</small>
            <button type="button" className="secondary-action report-void" disabled={!!adjustment || saving || filterChanged}
              aria-label={`Anular marcación de ${item.displayName}, ${formattedInstant(item.checkedInAt)}`}
              onClick={()=>{setReason('');setNotice('');setAdjustmentError('');
                setAdjustment({id:item.id,label:item.displayName+' · '+formattedInstant(item.checkedInAt)});}}>Anular</button>
          </div>)}</div>}
        <div className="modal-actions">
          <button type="button" className="secondary-action" disabled={history.page<=1 || filterChanged || saving} onClick={()=>pageTo(history.page-1)}>Anterior</button>
          <span>Página {history.page} de {Math.max(1,Math.ceil(history.total/history.pageSize))}</span>
          <button type="button" className="secondary-action" disabled={history.page*history.pageSize>=history.total || filterChanged || saving} onClick={()=>pageTo(history.page+1)}>Siguiente</button>
        </div>
      </section>
    </>}
  </div>;
}
