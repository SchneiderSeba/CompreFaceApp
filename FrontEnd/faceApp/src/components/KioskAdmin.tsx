import { useCallback, useEffect, useState } from 'react';
import { api, isApiError } from '../api';

interface Kiosk {
  id: string | number;
  label: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}
interface Pairing extends Kiosk {
  pairingCode: string;
  expiresAt: string;
}

export function KioskAdmin({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [kiosks, setKiosks] = useState<Kiosk[]>([]);
  const [label, setLabel] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const error = useCallback((e: unknown, fallback: string) => {
    if (isApiError(e) && e.response?.status === 401) onUnauthorized();
    else setMessage(fallback);
  }, [onUnauthorized]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const { data } = await api.get<Kiosk[]>('/admin/kiosks', { signal });
      if (!signal?.aborted) setKiosks(data);
    } catch (e) {
      if (!signal?.aborted) error(e, 'No se pudieron consultar las terminales.');
    }
  }, [error]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!pairing) return;
    const duration = Math.max(0, new Date(pairing.expiresAt).getTime() - Date.now());
    const timer = window.setTimeout(() => setPairing(null), duration);
    const hide = () => { if (document.visibilityState === 'hidden') setPairing(null); };
    document.addEventListener('visibilitychange', hide);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', hide); };
  }, [pairing]);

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

  const revoke = async (kiosk: Kiosk) => {
    if (!window.confirm('¿Revocar esta terminal? No podrá registrar ingresos hasta una nueva vinculación.')) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.delete(`/admin/kiosks/${encodeURIComponent(kiosk.id)}`);
      setPairing((current) => current?.id === kiosk.id ? null : current);
      setMessage('Terminal revocada.');
      await load();
    } catch (e) { error(e, 'No se pudo confirmar la revocación.'); }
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
      {pairing && <p role="status">Código de un solo uso: <strong>{pairing.pairingCode}</strong> · vence a las {new Date(pairing.expiresAt).toLocaleTimeString()}.
        <button type="button" className="secondary-action" onClick={() => setPairing(null)}>Ocultar</button></p>}
      {message && <p role="status">{message}</p>}
      <div className="employee-table-wrap">
        <table className="employee-table">
          <thead><tr><th>Terminal</th><th>Estado</th><th>Último uso</th><th>Acción</th></tr></thead>
          <tbody>{kiosks.map((kiosk) => <tr key={kiosk.id}>
            <td>{kiosk.label}</td><td>{kiosk.revokedAt ? 'Revocada' : kiosk.lastUsedAt ? 'Vinculada' : 'Pendiente de uso'}</td>
            <td>{kiosk.lastUsedAt ? new Date(kiosk.lastUsedAt).toLocaleString() : 'Sin uso registrado'}</td>
            <td><button type="button" className="secondary-action" disabled={busy || Boolean(kiosk.revokedAt)} onClick={() => void revoke(kiosk)}>Revocar</button></td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}
