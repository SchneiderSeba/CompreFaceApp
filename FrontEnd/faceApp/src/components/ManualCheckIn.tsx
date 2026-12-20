import { useRef, useState } from 'react';
import { api, isApiError } from '../api';
import type { Employee } from '../types';

export function ManualCheckIn({ employees, onRecorded, onUnauthorized }: {
  employees: Employee[];
  onRecorded: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const [employeeId, setEmployeeId] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const key = useRef<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setNotice('');
    key.current ??= crypto.randomUUID();
    try {
      await api.post('/admin/checkins/manual', { employeeId: Number(employeeId), reason: reason.trim() },
        { headers: { 'Idempotency-Key': key.current } });
      setNotice('Ingreso manual confirmado.');
      key.current = null;
      setEmployeeId('');
      setReason('');
      await onRecorded();
    } catch (e) {
      if (isApiError(e) && e.response?.status === 401) onUnauthorized();
      else setNotice('No se pudo confirmar el ingreso manual. Revisa el historial antes de repetir.');
    } finally { setBusy(false); }
  };

  return <section className="dashboard-panel">
    <h3>Registro sin biometría</h3>
    <p>Verifica la identidad por un medio autorizado antes de registrar un ingreso. No incluyas datos médicos ni información sensible en el motivo.</p>
    <form className="filter-row" onSubmit={submit}>
      <label>Empleado <select value={employeeId} required disabled={busy}
        onChange={(e) => { key.current = null; setEmployeeId(e.target.value); }}>
        <option value="">Selecciona un empleado activo</option>
        {employees.filter((item) => item.active !== false).map((item) => <option key={item.id} value={item.id}>{item.displayName} · {item.employeeCode}</option>)}
      </select></label>
      <label>Motivo <input value={reason} onChange={(e) => { key.current = null; setReason(e.target.value); }}
        maxLength={160} required disabled={busy} placeholder="Ej. método alternativo solicitado" /></label>
      <button className="primary-action" type="submit" disabled={busy || !employeeId || !reason.trim()}>Registrar ingreso manual</button>
    </form>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
