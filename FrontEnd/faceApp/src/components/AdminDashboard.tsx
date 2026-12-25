import {useState,useRef,useEffect,useCallback} from 'react';
import {api,apiErrorMessage} from '../api';
import {KioskAdmin} from './KioskAdmin';
import {AttendanceReports} from './AttendanceReports';
import {EmployeeDirectory} from './EmployeeDirectory';
import {EmployeeModal} from './EmployeeModal';
import type {AuthUser,Employee} from '../types';
import './AdminDashboard.css';

interface AdminDashboardProps {
  user:AuthUser;
  section:'charts'|'employees'|'kiosks';
  onNavigate:(path:string)=>void;
  onLogout:()=>void;
  logoutError:string|null;
  loggingOut:boolean;
  onUnauthorized:()=>void;
}
export function AdminDashboard({user,section,onNavigate,onLogout,logoutError,loggingOut,onUnauthorized}:AdminDashboardProps) {
  const [selected,setSelected]=useState<Employee|null>(null);
  const [error,setError]=useState('');
  const [revision,setRevision]=useState(0);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[section]);
  const close=useCallback(()=>setSelected(null),[]);
  const open=async(id:number)=>{
    request.current?.abort();
    const active=new AbortController();request.current=active;
    setError('');
    try {
      const {data}=await api.get<{employee:Employee}>('/api/employees/'+id,{signal:active.signal});
      if(!active.signal.aborted) setSelected(data.employee);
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

        {logoutError && <p role="alert" className="admin-state admin-state--error">{logoutError}</p>}
        {error && <p role="alert" className="admin-state admin-state--error">{error}</p>}
        {section==='kiosks' && <KioskAdmin onUnauthorized={onUnauthorized}/>}
        {section==='charts' && <AttendanceReports onEmployee={(id)=>void open(id)} onUnauthorized={onUnauthorized}/>}
        {section==='employees' && <EmployeeDirectory key={user.id} actorId={user.id} revision={revision} onEmployee={setSelected} onUnauthorized={onUnauthorized}/>}
      </main>
      {selected && <EmployeeModal key={selected.id} employee={selected} onClose={close}
        onChanged={()=>setRevision(n=>n+1)} onUnauthorized={onUnauthorized}/>}
    </div>
  );
}
