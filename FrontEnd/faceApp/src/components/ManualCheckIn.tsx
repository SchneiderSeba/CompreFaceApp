import { useEffect, useRef, useState } from 'react';
import { api, isApiError } from '../api';
import { EmployeePicker } from './EmployeePicker';
import type { Employee } from '../types';

type Pending = { key: string; employeeId: number; reason: string };
type Recovery = { pending: Pending | null; blocked: boolean };
const recover = (storageKey: string): Recovery => {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw === null) return { pending: null, blocked: false };
    const value = JSON.parse(raw) as Pending;
    if (typeof value.key !== 'string' || !/^[a-f0-9-]{36}$/i.test(value.key)
      || !Number.isSafeInteger(value.employeeId) || value.employeeId < 1
      || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 160) {
      return { pending: null, blocked: true };
    }
    return { pending: value, blocked: false };
  } catch { return { pending: null, blocked: true }; }
};

export function ManualCheckIn({actorId,onRecorded,onUnauthorized}: {
  actorId: number;
  onRecorded: () => void;
  onUnauthorized: () => void;
}) {
  const storageKey = 'faceapp.manual-check-in.v1.' + actorId;
  const [recovery,setRecovery] = useState(() => recover(storageKey));
  const [employee,setEmployee] = useState<Employee|null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController|null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);
  const pending = recovery.pending;
  const locked = busy || !!pending || recovery.blocked;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (request.current || recovery.blocked || (!pending && (!employee || !reason.trim()))) return;
    // Persist the immutable intent before sending; never create a second key
    // while acknowledgement of a submission remains uncertain.
    const attempt = pending ?? { key: crypto.randomUUID(), employeeId: employee!.id, reason: reason.trim() };
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(attempt));
    } catch {
      setRecovery({ pending, blocked: true });
      return;
    }
    setRecovery({ pending: attempt, blocked: false });
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setNotice('');
    const release = () => {
      try {
        sessionStorage.removeItem(storageKey);
        setRecovery({ pending: null, blocked: false });
        setEmployee(null);
        setReason('');
      } catch {
        setRecovery({ pending: attempt, blocked: true });
      }
    };
    try {
      const { data } = await api.post<{status: string; eventRef: string; occurredAt: string}>(
        '/admin/checkins/manual/recoverable', { actorId, employeeId: attempt.employeeId, reason: attempt.reason },
        { headers: { 'Idempotency-Key': attempt.key }, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (data.status !== 'recorded' || !data.eventRef || !data.occurredAt) {
        throw new Error('Respuesta de confirmación incompleta.');
      }
      release();
      setNotice('Ingreso manual confirmado.');
      onRecorded();
    } catch (e) {
      if (controller.signal.aborted) return;
      if (isApiError(e) && (e.response?.status === 401 || e.response?.data?.code === 'MANUAL_ACTOR_CHANGED')) onUnauthorized();
      else if (isApiError(e) && e.response?.status === 409 && e.response.data?.code === 'EMPLOYEE_UNAVAILABLE') {
        // The server checked this same key before rejecting the inactive employee.
        // No attendance exists for the intent; a new action may now be started.
        release();
        setNotice('El empleado ya no está activo. No se registró este ingreso.');
      } else setNotice('No se pudo confirmar el ingreso manual. Reintenta el mismo envío; no se generará otra marcación.');
    } finally { request.current = null; if (!controller.signal.aborted) setBusy(false); }
  };

  return <section className="dashboard-panel" aria-label="Registro sin biometría">
    <h3>Registro sin biometría</h3>
    <p>Verifica la identidad por un medio autorizado antes de registrar un ingreso. No incluyas datos médicos ni información sensible en el motivo.</p>
    <form className="filter-row" onSubmit={submit}>
      <EmployeePicker value={employee} onChange={setEmployee}
        onUnauthorized={onUnauthorized} disabled={locked} activeOnly required={!pending}/>
      <label>Motivo <input value={pending?.reason ?? reason} onChange={(e) => setReason(e.target.value)}
        maxLength={160} required disabled={locked} placeholder="Ej. método alternativo solicitado" /></label>
      <button className="primary-action" type="submit"
        disabled={busy || recovery.blocked || (!pending && (!employee || !reason.trim()))}>
        {busy ? 'Confirmando…' : pending ? 'Reintentar el mismo ingreso' : 'Registrar ingreso manual'}
      </button>
    </form>
    {pending && <p role="status">Ingreso pendiente de confirmación · empleado #{pending.employeeId}. Reintenta esta misma marcación antes de registrar otra.</p>}
    {recovery.blocked && <p role="alert">No se puede conservar la referencia de forma segura. Revisa el historial y recupera el almacenamiento de esta pestaña antes de registrar otro ingreso.</p>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
