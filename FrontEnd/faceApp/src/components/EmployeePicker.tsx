import { useEffect, useState } from 'react';
import { api,apiErrorMessage } from '../api';
import type { Employee } from '../types';

export type EmployeePage={employees:Employee[];page:number;pageSize:number;total:number};

export function EmployeePicker({value,onChange,onUnauthorized,activeOnly=false,disabled=false,required=false}:{
  value:Employee|null;onChange:(employee:Employee|null)=>void;onUnauthorized:()=>void;
  activeOnly?:boolean;disabled?:boolean;required?:boolean
}) {
  const [query,setQuery]=useState('');
  const [started,setStarted]=useState(false);
  const [result,setResult]=useState<EmployeePage|null>(null);
  const [state,setState]=useState<'idle'|'loading'|'ready'|'error'>('idle');
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    // When the user hasn't opened the picker, the report needs no staff list.
    if (!started) return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      void api.get<EmployeePage>('/api/employees',{params:{page:1,pageSize:20,search:query,active:activeOnly?'true':undefined},
        signal:controller.signal}).then(({data})=>{
        if (!controller.signal.aborted) {setResult(data);setState('ready');}
      }).catch((e:unknown)=>{
        if (!controller.signal.aborted) {setError(apiErrorMessage(e,onUnauthorized));setState('error');}
      });
    },150);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[query,activeOnly,reload,onUnauthorized,started]);
  const start=()=>{if (!started) {setState('loading');setStarted(true);}};
  const items=state==='ready' ? result?.employees ?? [] : [];
  const options=value && !items.some(x=>x.id===value.id) ? [value,...items] : items;
  return <div className="employee-picker">
    <label>Buscar empleado<input type="search" maxLength={120} value={query} disabled={disabled}
      onFocus={start} onChange={(e)=>{setStarted(true);setState('loading');setQuery(e.target.value);}} placeholder="Nombre o legajo"/></label>
    <label>Empleado<select required={required} value={value?.id ?? ''} disabled={disabled}
      onFocus={start} onChange={(e)=>onChange(options.find(item=>String(item.id)===e.target.value) ?? null)}>
      <option value="">{required ? 'Seleccionar' : 'Todos'}</option>
      {options.map(item=><option key={item.id} value={item.id}>{item.displayName} · {item.employeeCode}</option>)}
    </select></label>
    {state==='loading' && <small role="status">Buscando empleados…</small>}
    {state==='ready' && !items.length && <small>Sin coincidencias.</small>}
    {state==='ready' && result && result.total>result.pageSize && <small>Primeras {result.pageSize} coincidencias. Afiná la búsqueda.</small>}
    {state==='error' && <small role="alert">{error} <button type="button" onClick={()=>{setState('loading');setReload(x=>x+1);}}>Reintentar</button></small>}
  </div>;
}
