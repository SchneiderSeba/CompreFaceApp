import {useEffect,useState} from 'react';
import {api,apiErrorMessage} from '../api';

const labels:Record<string,string> = {
  pending:'Pendiente de revisión',linked:'Aún vinculada localmente',
  present:'Presente en el motor',subject_empty:'Sujeto sin imágenes (no prueba borrado global)',
  ambiguous:'Resultado ambiguo: revisión manual',
};
type Reference = {id:string;employeeId:number;subject:string|null;imageId:string|null;status:string;displacedAt:string;reviewedAt:string|null};
type Result = {page:number;total:number;references:Reference[]};

export function LegacyFaceReferences({onUnauthorized,revision}:{onUnauthorized:()=>void;revision:number}) {
  const [open,setOpen]=useState(false);
  const [request,setRequest]=useState({page:1});
  const [result,setResult]=useState<Result|null>(null);
  const [completed,setCompleted]=useState<{request:typeof request;revision:number;error:string}|null>(null);
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const loading=open&&(completed?.request!==request||completed?.revision!==revision);
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void api.get<Result>('/api/admin/legacy-face-references',{params:{page:request.page,pageSize:20},signal:controller.signal})
      .then(({data})=>{
        if(controller.signal.aborted)return;
        setResult(data);setCompleted({request,revision,error:''});
      }).catch((error:unknown)=>{
        if(controller.signal.aborted)return;
        setCompleted({request,revision,error:apiErrorMessage(error,onUnauthorized,'No se pudo consultar el inventario.')});
      });
    return ()=>controller.abort();
  },[open,request,revision,onUnauthorized]);
  const review=async(item:Reference)=>{
    setBusy(true);setNotice('');
    try {
      const {data}=await api.post<{reference:Reference}>(`/api/admin/legacy-face-references/${item.id}/review`);
      setResult(current=>current&&({...current,references:current.references.map(row=>row.id===item.id?data.reference:row)}));
      setNotice('Revisión registrada. No se eliminó ninguna imagen.');
    }catch(error){setNotice(apiErrorMessage(error,onUnauthorized,'No se pudo revisar la referencia.'));}
    finally{setBusy(false);}
  };
  return <section aria-label="Inventario de referencias faciales históricas">
    <h3>Referencias faciales históricas</h3>
    <p>La reasignación conserva las referencias desplazadas para revisión supervisada. No se borran automáticamente ni se descargan fotografías.</p>
    <button type="button" className="secondary-action" aria-expanded={open} onClick={()=>{setOpen(!open);if(!open)setRequest({page:1});}}>
      {open?'Ocultar inventario':'Ver inventario de referencias'}
    </button>
    {open&&<>
      {loading&&<p role="status">Cargando inventario…</p>}
      {!loading&&completed?.error&&<p role="alert">{completed.error} <button type="button" className="secondary-action" onClick={()=>setRequest({page:request.page})}>Reintentar inventario</button></p>}
      {notice&&<p role="status">{notice}</p>}
      {result&&<>
        {result.references.length===0?<p>Sin referencias desplazadas registradas.</p>:
          <div className="employee-table-wrap"><table className="employee-table">
            <thead><tr><th>Empleado anterior</th><th>Subject</th><th>Image ID</th><th>Última revisión</th><th>Acción</th></tr></thead>
            <tbody>{result.references.map(item=><tr key={item.id}>
              <td>#{item.employeeId}</td><td>{item.subject||'—'}</td><td>{item.imageId||'—'}</td>
              <td>{labels[item.status]||'Desconocido'}{item.reviewedAt&&<small> · {item.reviewedAt}</small>}</td>
              <td><button type="button" className="secondary-action" disabled={loading||busy} onClick={()=>void review(item)}>Revisar referencia</button></td>
            </tr>)}</tbody>
          </table></div>}
        <div className="modal-actions">
          <button type="button" className="secondary-action" disabled={loading||busy||result.page<=1} onClick={()=>setRequest({page:result.page-1})}>Referencias anteriores</button>
          <span>Página {result.page} de {Math.max(1,Math.ceil(result.total/20))}</span>
          <button type="button" className="secondary-action" disabled={loading||busy||result.page*20>=result.total} onClick={()=>setRequest({page:result.page+1})}>Referencias siguientes</button>
        </div>
      </>}
    </>}
  </section>;
}
