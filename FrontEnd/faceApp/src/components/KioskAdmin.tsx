import { useCallback, useEffect, useRef, useState } from 'react';
import { api, isApiError } from '../api';
import { formatDateTime } from '../displayDate';

type KioskStatus = 'pending' | 'bound' | 'expired' | 'revoked';
const statusLabels: Record<KioskStatus, string> = {
  pending: 'Pendiente de uso',
  bound: 'Vinculada',
  expired: 'Vencida',
  revoked: 'Revocada',
};
interface Kiosk {
  id: string | number;
  label: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  status: KioskStatus;
  pairingExpiresAt: string | null;
  sessionExpiresAt: string | null;
}
interface Pairing {
  id: Kiosk['id'];
  label: string;
  pairingCode: string;
  expiresAt: string;
}

export function KioskAdmin({ timeZone, onUnauthorized }: { timeZone: string | null; onUnauthorized: () => void }) {
  const [kiosks, setKiosks] = useState<Kiosk[]>([]);
  const [label, setLabel] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [listError, setListError] = useState(false);
  const [checking, setChecking] = useState(true);
  const activeLoad = useRef<AbortController | null>(null);

  const error = useCallback((e: unknown, fallback: string) => {
    if (isApiError(e) && e.response?.status === 401) onUnauthorized();
    else setMessage(fallback);
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    activeLoad.current?.abort();
    const controller = new AbortController();
    activeLoad.current = controller;
    setChecking(true);
    try {
      const { data } = await api.get<Kiosk[]>('/admin/kiosks', { signal: controller.signal });
      if (controller.signal.aborted) return;
      setKiosks(data);
      setListError(false);
      setPairing(current => {
        if (!current) return null;
        const row = data.find(kiosk => kiosk.id === current.id);
        return row?.status === 'pending' && row.pairingExpiresAt === current.expiresAt ? current : null;
      });
    } catch (e) {
      if (!controller.signal.aborted) {
        setListError(true);
        if (isApiError(e) && e.response?.status === 401) onUnauthorized();
      }
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
    const refreshVisible = () => { if (!document.hidden) void load(); };
    const timer = window.setInterval(refreshVisible, 30_000);
    document.addEventListener('visibilitychange', refreshVisible);
    window.addEventListener('focus', refreshVisible);
    return () => {
      activeLoad.current?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.removeEventListener('focus', refreshVisible);
    };
  }, [load]);

  useEffect(() => {
    if (!pairing) return;
    const duration = Math.max(0, new Date(pairing.expiresAt).getTime() - Date.now());
    const timer = window.setTimeout(() => { setPairing(null); void load(); }, duration);
    const hide = () => { if (document.visibilityState === 'hidden') setPairing(null); };
    document.addEventListener('visibilitychange', hide);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', hide); };
  }, [pairing, load]);

  const register = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setPairing(null);
    setMessage(null);
    try {
      const { data } = await api.post<Pairing>('/admin/kiosks', { label: label.trim() });
      setPairing(data);
      setLabel('');
      await load();
    } catch (e) { error(e, 'No se pudo crear el código.'); }
    finally { setBusy(false); }
  };

  const reissue = async (kiosk: Kiosk) => {
    if (!window.confirm('¿Generar un nuevo código de un solo uso? El código anterior dejará de funcionar.')) return;
    setBusy(true);
    setPairing(null);
    setMessage(null);
    try {
      const { data } = await api.post<Pairing>(`/admin/kiosks/${encodeURIComponent(kiosk.id)}/reissue`, {});
      setPairing(data);
    } catch (e) { error(e, 'No se pudo renovar el código. Comprueba el estado de la terminal.'); }
    finally { await load(); setBusy(false); }
  };

  const revoke = async (kiosk: Kiosk) => {
    if (!window.confirm('¿Revocar esta terminal? Se invalidará permanentemente. Para usar la tablet otra vez, tendrás que crear una terminal nueva.')) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.delete(`/admin/kiosks/${encodeURIComponent(kiosk.id)}`);
      setPairing((current) => current?.id === kiosk.id ? null : current);
      setMessage('Terminal revocada.');
      await load();
    } catch (e) { error(e, 'No se pudo confirmar la revocación.'); await load(); }
    finally { setBusy(false); }
  };

  return (
    <section className="dashboard-panel employee-table-panel">
      <h3>Terminales de asistencia</h3>
      <p>Genera un código temporal y úsalo en la tablet que autorizas. La vinculación identifica la terminal, no certifica presencia.</p>
      <form className="filter-row" onSubmit={register}>
        <label>Etiqueta de la terminal <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} required /></label>
        <button type="submit" className="primary-action" disabled={busy || !label.trim()}>Generar código</button>
      </form>
      {pairing && <p role="status">Código de un solo uso: <strong>{pairing.pairingCode}</strong> · vence: {formatDateTime(pairing.expiresAt,timeZone,'Sin registros',true)}.
        <button type="button" className="secondary-action" onClick={() => setPairing(null)}>Ocultar</button></p>}
      {message && <p role="status">{message}</p>}
      <button type="button" className="secondary-action" onClick={() => void load()} disabled={checking || busy}>Actualizar estados</button>
      {listError && <p role="alert">No se pudieron consultar las terminales. Los estados visibles corresponden a la última consulta confirmada.</p>}
      {checking && <p role="status">Consultando estados…</p>}
      <div className="employee-table-wrap">
        <table className="employee-table">
          <thead><tr><th>Terminal</th><th>Estado</th><th>Vencimiento</th><th>Último uso</th><th>Acción</th></tr></thead>
          <tbody>{kiosks.map((kiosk) => <tr key={kiosk.id}>
            <td>{kiosk.label}</td><td>{statusLabels[kiosk.status] ?? 'No confirmado'}</td>
            <td>{(kiosk.sessionExpiresAt || kiosk.pairingExpiresAt)
              ? formatDateTime(kiosk.sessionExpiresAt || kiosk.pairingExpiresAt,timeZone,'Sin registros',true)
              : '—'}</td>
            <td>{formatDateTime(kiosk.lastUsedAt,timeZone,'Sin uso registrado',true)}</td>
            <td>
              {(kiosk.status === 'expired' || kiosk.status === 'pending') &&
                <button type="button" className="secondary-action" disabled={busy || listError}
                  onClick={() => void reissue(kiosk)}>Renovar código</button>}
              <button type="button" className="secondary-action" disabled={busy || listError || kiosk.status === 'revoked'} onClick={() => void revoke(kiosk)}>Revocar</button>
            </td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}
