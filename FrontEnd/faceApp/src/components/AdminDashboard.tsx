import {useState,useRef,useEffect,useCallback} from 'react';
import {api,apiErrorMessage} from '../api';
import {KioskAdmin} from './KioskAdmin';
import {AttendanceReports} from './AttendanceReports';
import {EmployeeDirectory} from './EmployeeDirectory';
import {EmployeeModal} from './EmployeeModal';
import {zoneLabel} from '../displayDate';
import type {AuthUser,Employee} from '../types';
import './AdminDashboard.css';

interface AdminDashboardProps {
  user:AuthUser;
  timeZone:string|null;
  onRetryTimeZone:()=>void;
  section:'charts'|'employees'|'kiosks';
  onNavigate:(path:string)=>void;
  onLogout:()=>void;
  logoutError:string|null;
  loggingOut:boolean;
  onUnauthorized:()=>void;
}
export function AdminDashboard({user,timeZone,onRetryTimeZone,section,onNavigate,onLogout,logoutError,loggingOut,onUnauthorized}:AdminDashboardProps) {
  const [selected,setSelected]=useState<{employee:Employee;reportZone?:string}|null>(null);
  const [error,setError]=useState('');
  const [revision,setRevision]=useState(0);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[section]);
  const close=useCallback(()=>setSelected(null),[]);
  const open=async(id:number,reportZone:string)=>{
    request.current?.abort();
    const active=new AbortController();request.current=active;
    setError('');
    try {
      const {data}=await api.get<{employee:Employee}>('/api/employees/'+id,{signal:active.signal});
      if(!active.signal.aborted) setSelected({employee:data.employee,reportZone});
    } catch(error) {
      if(!active.signal.aborted) setError(apiErrorMessage(error,onUnauthorized,'No se pudo abrir la ficha.'));
    }
  };
  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <div>
          <p className="app-kicker">Face Recognition</p>
          <h1>Administración</h1>
        </div>
        <nav aria-label="Administración">
          <button
            className={section === 'charts' ? 'active' : ''}
            onClick={() => onNavigate('/admin/charts')}
          >
            <span>▥</span> Reportes
          </button>
          <button
            className={section === 'employees' ? 'active' : ''}
            onClick={() => onNavigate('/admin/employees')}
          >
            <span>♙</span> Empleados
          </button>
          <button className={section === 'kiosks' ? 'active' : ''} onClick={() => onNavigate('/admin/terminals')}>
            <span>▣</span> Terminales
          </button>
        </nav>
        <div className="admin-sidebar-footer">
          <button onClick={() => onNavigate('/')}><span>←</span> Volver al check-in</button>
          <button onClick={onLogout} disabled={loggingOut}><span>↪</span> {loggingOut ? 'Cerrando…' : 'Cerrar sesión'}</button>
        </div>
      </aside>

      <main className="admin-main">
        <header className="admin-topbar">
          <div>
            <p className="app-kicker">Panel protegido</p>
            <h2>{section === 'charts' ? 'Reportes de asistencia' : section === 'employees' ? 'Gestión de empleados' : 'Terminales de asistencia'}</h2>
          </div>
          <div className="admin-identity">
            <span>{user.displayName.charAt(0).toUpperCase()}</span>
            <div><small>Administrador</small><strong>{user.displayName}</strong></div>
          </div>
        </header>

        {section!=='charts' && <p className="report-note">{zoneLabel(timeZone)} {!timeZone && <button type="button" className="secondary-action" onClick={onRetryTimeZone}>Reintentar zona horaria</button>}</p>}
        {logoutError && <p role="alert" className="admin-state admin-state--error">{logoutError}</p>}
        {error && <p role="alert" className="admin-state admin-state--error">{error}</p>}
        {section==='kiosks' && <KioskAdmin timeZone={timeZone} onUnauthorized={onUnauthorized}/>}
        {section==='charts' && <AttendanceReports onEmployee={(id,zone)=>void open(id,zone)} onUnauthorized={onUnauthorized}/>}
        {section==='employees' && <EmployeeDirectory key={user.id} actorId={user.id} timeZone={timeZone} revision={revision} onEmployee={employee=>setSelected({employee})} onUnauthorized={onUnauthorized}/>}
      </main>
      {selected && <EmployeeModal key={selected.employee.id} employee={selected.employee} timeZone={selected.reportZone ?? timeZone} onClose={close}
        onChanged={()=>setRevision(n=>n+1)} onUnauthorized={onUnauthorized}/>}
    </div>
  );
}
