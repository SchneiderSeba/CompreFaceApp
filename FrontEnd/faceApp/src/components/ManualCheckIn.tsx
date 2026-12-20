import { useRef, useState } from 'react';
import { api, isApiError } from '../api';
import { EmployeePicker } from './EmployeePicker';
import type { Employee } from '../types';

export function ManualCheckIn({onRecorded,onUnauthorized}: {
  onRecorded: () => void;
  onUnauthorized: () => void;
}) {
  const [employee,setEmployee] = useState<Employee|null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const key = useRef<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !employee) return;
    setBusy(true);
    setNotice('');
    key.current ??= crypto.randomUUID();
    try {
      await api.post('/admin/checkins/manual', { employeeId: employee.id, reason: reason.trim() },
        { headers: { 'Idempotency-Key': key.current } });
      setNotice('Ingreso manual confirmado.');
      key.current = null;
      setEmployee(null);
      setReason('');
      onRecorded();
    } catch (e) {
      if (isApiError(e) && e.response?.status === 401) onUnauthorized();
      else setNotice('No se pudo confirmar el ingreso manual. Revisa el historial antes de repetir.');
    } finally { setBusy(false); }
  };

  return <section className="dashboard-panel">
    <h3>Registro sin biometría</h3>
    <p>Verifica la identidad por un medio autorizado antes de registrar un ingreso. No incluyas datos médicos ni información sensible en el motivo.</p>
    <form className="filter-row" onSubmit={submit}>
      <EmployeePicker value={employee} onChange={value=>{key.current=null;setEmployee(value);}}
        onUnauthorized={onUnauthorized} disabled={busy} activeOnly required/>
      <label>Motivo <input value={reason} onChange={(e) => { key.current = null; setReason(e.target.value); }}
        maxLength={160} required disabled={busy} placeholder="Ej. método alternativo solicitado" /></label>
      <button className="primary-action" type="submit" disabled={busy || !employee || !reason.trim()}>Registrar ingreso manual</button>
    </form>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
