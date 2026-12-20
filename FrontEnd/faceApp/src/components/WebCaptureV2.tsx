import WebCam from 'react-webcam';
import './WebCaptureV2.css';
import { useState, useRef, useCallback, useEffect } from 'react';
import { api, isApiError } from '../api';
import { ReflectiveCard } from './ReflectiveCard';
import type { RecognitionResponse } from '../types';

interface WebCaptureV2Props {
  canManagePeople: boolean;
  onUnauthorized: () => void;
  onRecognized: (recognition: RecognitionResponse) => void;
}
type Attempt = { image: string; key: string; expiresAt: number; enrollment?: { name: string; employeeCode: string } };
const genericRefusal = 'No se pudo confirmar el ingreso. Vuelve a intentar o pide asistencia a un supervisor.';

export function WebCaptureV2({ canManagePeople, onUnauthorized, onRecognized }: WebCaptureV2Props) {
  const webcamRef = useRef<WebCam>(null);
  const pendingRef = useRef<Attempt | null>(null);
  const retryTimer = useRef<number | null>(null);
  const request = useRef<AbortController | null>(null);
  const leavingForWelcome = useRef(false);
  const [terminal, setTerminal] = useState<'checking' | 'paired' | 'unpaired' | 'unavailable'>('checking');
  const [pairingCode, setPairingCode] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [captureMode, setCaptureMode] = useState<'new' | 'recognize'>('recognize');
  const [name, setName] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraKey, setCameraKey] = useState(0);
  const [foreground, setForeground] = useState(() => document.visibilityState === 'visible');
  const enrolling = canManagePeople && captureMode === 'new';
  const cameraAllowed = foreground && (terminal === 'paired' || enrolling);

  const dropAttempt = useCallback(() => {
    pendingRef.current = null;
    if (retryTimer.current != null) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    setCanRetry(false);
  }, []);

  const refreshTerminal = useCallback(async (signal?: AbortSignal) => {
    try {
      const { data } = await api.get<{ active: boolean }>('/kiosk/session', { signal });
      if (!signal?.aborted) setTerminal(data.active ? 'paired' : 'unpaired');
    } catch (error) {
      if (!signal?.aborted) setTerminal(isApiError(error) && error.response?.status === 401 ? 'unpaired' : 'unavailable');
    }
  }, []);

  useEffect(() => {
    const state = new AbortController();
    void refreshTerminal(state.signal);
    const hide = () => {
      const visible = document.visibilityState === 'visible';
      setForeground(visible);
      setCameraReady(false);
      if (!visible) {
        request.current?.abort();
        dropAttempt();
        setName('');
        setEmployeeCode('');
        setPairingCode('');
        setMessage(null);
      } else void refreshTerminal(state.signal);
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      state.abort();
      request.current?.abort();
      pendingRef.current = null;
      if (retryTimer.current != null) clearTimeout(retryTimer.current);
    };
  }, [dropAttempt, refreshTerminal]);

  const pair = async (event: React.FormEvent) => {
    event.preventDefault();
    setPairingBusy(true);
    setMessage(null);
    try {
      await api.post('/kiosk/pair', { code: pairingCode.trim() });
      await refreshTerminal();
    } catch {
      setMessage('No se pudo vincular la terminal. Pide un código nuevo al administrador.');
    } finally {
      setPairingCode('');
      setPairingBusy(false);
    }
  };

  const disconnect = async () => {
    dropAttempt();
    setPairingBusy(true);
    setMessage(null);
    try {
      await api.delete('/kiosk/session');
      setTerminal('unpaired');
      setCameraReady(false);
    } catch {
      setMessage('No se pudo confirmar la desconexión. Reintenta o pide al administrador que revoque esta terminal.');
    } finally { setPairingBusy(false); }
  };

  const recognize = async (attempt: Attempt) => {
    if (request.current || leavingForWelcome.current) return;
    if (Date.now() >= attempt.expiresAt) { dropAttempt(); setMessage(genericRefusal); return; }
    if (retryTimer.current != null) clearTimeout(retryTimer.current);
    setCanRetry(false);
    setLoading(true);
    setMessage(null);
    const op = new AbortController();
    request.current = op;
    try {
      const { data } = await api.post<RecognitionResponse>('/recognize-face', { image: attempt.image },
        { signal: op.signal, headers: { 'Idempotency-Key': attempt.key } });
      if (op.signal.aborted) return;
      dropAttempt();
      if (data.status === 'accepted' && data.eventRef != null && typeof data.occurredAt === 'string') {
        leavingForWelcome.current = true;
        onRecognized({ status: 'accepted', firstName: data.firstName, occurredAt: data.occurredAt, eventRef: data.eventRef });
      } else setMessage(genericRefusal);
    } catch (error) {
      if (op.signal.aborted) return;
      if (isApiError(error) && error.response?.status === 401) {
        dropAttempt();
        setTerminal('unpaired');
        setCameraReady(false);
        setMessage('La terminal ya no está habilitada.');
      } else if (Date.now() < attempt.expiresAt && isApiError(error) && (!error.response || error.response.status >= 500)) {
        // Keep only this in-memory capture briefly: same photo and key on network retry.
        pendingRef.current = attempt;
        setCanRetry(true);
        retryTimer.current = window.setTimeout(dropAttempt, attempt.expiresAt - Date.now());
        setMessage('No se pudo confirmar la respuesta. Reintenta el mismo envío o pide asistencia.');
      } else {
        dropAttempt();
        setMessage(genericRefusal);
      }
    } finally {
      request.current = null;
      setLoading(false);
    }
  };

  const sendEnrollment = async (attempt: Attempt) => {
    if (!attempt.enrollment || request.current || Date.now() >= attempt.expiresAt) { dropAttempt(); return; }
    dropAttempt();
    const op = new AbortController();
    request.current = op;
    setLoading(true);
    try {
      await api.post('/capture', { image: attempt.image, ...attempt.enrollment },
        { signal: op.signal, headers: { 'Idempotency-Key': attempt.key } });
      if (!op.signal.aborted) {
        setMessage('Alta completada. Puedes revisar la ficha en Administración.');
        setName('');
        setEmployeeCode('');
      }
    } catch (error) {
      if (!op.signal.aborted) {
        if (isApiError(error) && error.response?.status === 401) onUnauthorized();
        else if (Date.now() < attempt.expiresAt && isApiError(error) && (!error.response || error.response.status >= 500)) {
          pendingRef.current = attempt;
          setCanRetry(true);
          retryTimer.current = window.setTimeout(dropAttempt, attempt.expiresAt - Date.now());
          setMessage('No se confirmó el alta. Reintentá el mismo envío o consultá Diagnóstico facial.');
        } else setMessage('No se confirmó el alta. Revisá la captura y Diagnóstico facial en Administración.');
      }
    } finally {
      request.current = null;
      setLoading(false);
    }
  };

  const capture = async () => {
    if (!cameraAllowed || !cameraReady || request.current || leavingForWelcome.current) return;
    dropAttempt();
    setMessage(null);
    const image = webcamRef.current?.getScreenshot();
    if (!image) {
      setMessage('No se pudo capturar una imagen. Revisa la cámara.');
      return;
    }
    const attempt = { image, key: crypto.randomUUID(), expiresAt: Date.now() + 30_000 };
    if (!enrolling) return recognize(attempt);
    return sendEnrollment({ ...attempt, enrollment: { name: name.trim(), employeeCode: employeeCode.trim() } });
  };

  return (
    <div className="webcam-container">
      {canManagePeople && <div className="mode-selector">
        <label><input type="radio" name="captureMode" checked={!enrolling} disabled={loading}
          onChange={() => { dropAttempt(); setMessage(null); setName(''); setEmployeeCode(''); setCaptureMode('recognize'); }} /> Fichaje</label>
        <label><input type="radio" name="captureMode" checked={enrolling} disabled={loading}
          onChange={() => { dropAttempt(); setMessage(null); setCaptureMode('new'); }} /> Alta con cámara</label>
      </div>}
      {!foreground ? <p>Vuelve a esta pestaña para usar la terminal.</p> : !cameraAllowed ? (
        <section className="login-panel">
          <h2>Terminal de asistencia</h2>
          {terminal === 'checking' ? <p>Verificando terminal…</p> : terminal === 'unavailable' ? (
            <button type="button" className="secondary-action" onClick={() => void refreshTerminal()}>Reintentar conexión</button>
          ) : (
            <form onSubmit={pair}>
              <p>Pide a un administrador un código de vinculación. Los empleados no necesitan contraseña para fichar.</p>
              <label>Código de vinculación <input value={pairingCode} onChange={(e) => setPairingCode(e.target.value)}
                autoComplete="off" maxLength={100} required /></label>
              <button type="submit" className="primary-action" disabled={pairingBusy || !pairingCode.trim()}>Vincular terminal</button>
            </form>
          )}
        </section>
      ) : (
        <>
          <ReflectiveCard className="webcam-card" blurStrength={16} metalness={0.9} roughness={0.6}>
            <WebCam key={cameraKey} ref={webcamRef} className="webcam-video" audio={false}
              screenshotFormat="image/jpeg" screenshotQuality={0.9} mirrored
              videoConstraints={{ width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }}
              onPlaying={() => { setCameraReady(true); setCameraError(null); }}
              onUserMediaError={() => { setCameraError('No se pudo abrir la cámara. Revisa los permisos del navegador.'); setCameraReady(false); }} />
          </ReflectiveCard>
          <div className="controls-section">
            {enrolling ? (
              <div className="new-face-fields">
                <label>Nombre completo <input value={name} disabled={loading || canRetry} onChange={(e) => setName(e.target.value)} maxLength={120} /></label>
                <label>Legajo <input value={employeeCode} disabled={loading || canRetry} onChange={(e) => setEmployeeCode(e.target.value.toUpperCase())} maxLength={32} /></label>
              </div>
            ) : <p className="mode-description">Fichaje con supervisión. Si no puedes usar la cámara, pide un registro manual al supervisor.</p>}
            {canRetry ? (
              <>
                <button type="button" className="capture-button" disabled={loading}
                  onClick={() => { const attempt = pendingRef.current; if (attempt) void (enrolling ? sendEnrollment(attempt) : recognize(attempt)); }}>Reintentar el mismo envío</button>
                <button type="button" className="secondary-action"
                  onClick={() => { dropAttempt(); setMessage(null); }}>Descartar captura</button>
              </>
            ) : (
              <button type="button" className="capture-button" onClick={() => void capture()}
                disabled={!cameraReady || loading || pairingBusy || (enrolling && (!name.trim() || !employeeCode.trim()))}>
                {loading ? 'Procesando…' : enrolling ? 'Registrar rostro' : 'Registrar ingreso'}
              </button>
            )}
            {cameraError && <>
              <p role="alert" className="camera-error">{cameraError}</p>
              <button type="button" className="retry-camera-button"
                onClick={() => { setCameraReady(false); setCameraError(null); setCameraKey((key) => key + 1); }}>Reintentar cámara</button>
            </>}
            {!enrolling && <button type="button" className="secondary-action" disabled={pairingBusy || loading}
              onClick={() => void disconnect()}>Desvincular esta terminal</button>}
          </div>
        </>
      )}
      {message && <p role="status" className="result-placeholder">{message}</p>}
    </div>
  );
}
