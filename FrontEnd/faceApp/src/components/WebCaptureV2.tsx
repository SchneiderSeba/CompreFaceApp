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
const TERMINAL_POLL_MS = 10_000;
const TERMINAL_CHECK_TIMEOUT_MS = 5_000;
type TerminalStatus = 'checking' | 'paired' | 'unpaired' | 'unavailable' | 'disconnect_failed';
type Attempt = { image: string; key: string; expiresAt: number; enrollment?: { name: string; employeeCode: string } };
const genericRefusal = 'No se pudo confirmar el ingreso. Vuelve a intentar o pide asistencia a un supervisor.';

export function WebCaptureV2({ canManagePeople, onUnauthorized, onRecognized }: WebCaptureV2Props) {
  const webcamRef = useRef<WebCam>(null);
  const pendingRef = useRef<Attempt | null>(null);
  const retryTimer = useRef<number | null>(null);
  const request = useRef<AbortController | null>(null);
  const leavingForWelcome = useRef(false);
  const terminalCheck = useRef<{ controller: AbortController; result: Promise<boolean> } | null>(null);
  const terminalStatus = useRef<TerminalStatus>('checking');
  const mutatingPairing = useRef(false);
  const mounted = useRef(false);
  const captureCheck = useRef(false);
  const [validatingCapture, setValidatingCapture] = useState(false);
  const [terminal, setTerminal] = useState<TerminalStatus>('checking');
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

  const cancelTerminalCheck = useCallback(() => {
    terminalCheck.current?.controller.abort();
    terminalCheck.current = null;
  }, []);

  const setTerminalStatus = useCallback((status: TerminalStatus) => {
    const previous = terminalStatus.current;
    terminalStatus.current = status;
    setTerminal(status);
    if (status !== 'paired') {
      request.current?.abort();
      dropAttempt();
      setCameraReady(false);
      if (previous !== status) setMessage(null);
    }
  }, [dropAttempt]);

  const refreshTerminal = useCallback((): Promise<boolean> => {
    if (!mounted.current || document.visibilityState !== 'visible' || !navigator.onLine || terminalStatus.current === 'disconnect_failed') return Promise.resolve(false);
    if (terminalCheck.current) return terminalCheck.current.result;
    const controller = new AbortController();
    const result = (async () => {
      try {
        const { data } = await api.get<{ active: boolean }>('/kiosk/session', {
          signal: controller.signal, timeout: TERMINAL_CHECK_TIMEOUT_MS,
        });
        if (controller.signal.aborted || !mounted.current || document.visibilityState !== 'visible' || !navigator.onLine) return false;
        const status = data.active === true ? 'paired' : data.active === false ? 'unpaired' : 'unavailable';
        setTerminalStatus(status);
        return status === 'paired';
      } catch (error) {
        if (!controller.signal.aborted && mounted.current) {
          setTerminalStatus(isApiError(error) && error.response?.status === 401 ? 'unpaired' : 'unavailable');
        }
        return false;
      } finally {
        if (terminalCheck.current?.controller === controller) terminalCheck.current = null;
      }
    })();
    terminalCheck.current = { controller, result };
    return result;
  }, [setTerminalStatus]);

  useEffect(() => {
    mounted.current = true;
    const revalidate = () => {
      if (!enrolling && !mutatingPairing.current && !leavingForWelcome.current && terminalStatus.current !== 'disconnect_failed' && document.visibilityState === 'visible') {
        if (!navigator.onLine) setTerminalStatus('unavailable');
        else void refreshTerminal();
      }
    };
    const visibilityChanged = () => {
      const visible = document.visibilityState === 'visible';
      setForeground(visible);
      if (!visible) {
        cancelTerminalCheck();
        request.current?.abort();
        dropAttempt();
        setCameraReady(false);
        if (!enrolling && terminalStatus.current !== 'disconnect_failed') setTerminalStatus('checking');
        setName('');
        setEmployeeCode('');
        setPairingCode('');
        setMessage(null);
      } else revalidate();
    };
    const offline = () => {
      if (!enrolling && terminalStatus.current !== 'disconnect_failed') {
        cancelTerminalCheck();
        setTerminalStatus('unavailable');
      }
    };
    revalidate();
    const poll = window.setInterval(() => {
      // Unpaired terminals need a new code, not continuous polling.
      if (terminalStatus.current !== 'unpaired') revalidate();
    }, TERMINAL_POLL_MS);
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('focus', revalidate);
    window.addEventListener('online', revalidate);
    window.addEventListener('offline', offline);
    return () => {
      mounted.current = false;
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('focus', revalidate);
      window.removeEventListener('online', revalidate);
      window.removeEventListener('offline', offline);
      cancelTerminalCheck();
      request.current?.abort();
      pendingRef.current = null;
      if (retryTimer.current != null) clearTimeout(retryTimer.current);
    };
  }, [cancelTerminalCheck, dropAttempt, enrolling, refreshTerminal, setTerminalStatus]);

  const pair = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutatingPairing.current) return;
    mutatingPairing.current = true;
    cancelTerminalCheck();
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
      mutatingPairing.current = false;
    }
  };

  const disconnect = async () => {
    if (mutatingPairing.current) return;
    mutatingPairing.current = true;
    cancelTerminalCheck();
    setTerminalStatus('checking');
    setPairingBusy(true);
    try {
      await api.delete('/kiosk/session');
      setTerminalStatus('unpaired');
    } catch {
      // The visitor deliberately requested disconnection. Never reopen the camera
      // automatically merely because the old cookie still validates.
      setTerminalStatus('disconnect_failed');
      setMessage('No se pudo confirmar la desconexión. Reintenta o pide al administrador que revoque esta terminal.');
    } finally {
      setPairingBusy(false);
      mutatingPairing.current = false;
    }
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
        cancelTerminalCheck();
        setTerminalStatus('unpaired');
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

  const verifyBeforeCapture = async (action: () => void | Promise<void>) => {
    if (captureCheck.current || request.current || leavingForWelcome.current ||
      mutatingPairing.current || document.visibilityState !== 'visible') return;
    captureCheck.current = true;
    setValidatingCapture(true);
    try {
      // The server is authoritative on every capture/retry, not the last UI state.
      if (!enrolling && (!await refreshTerminal() || terminalStatus.current !== 'paired' ||
        document.visibilityState !== 'visible' || !navigator.onLine)) return;
      await action();
    } finally {
      captureCheck.current = false;
      setValidatingCapture(false);
    }
  };

  const capture = async () => {
    if (!cameraAllowed || !cameraReady) return;
    await verifyBeforeCapture(async () => {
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
    });
  };
  const retry = () => verifyBeforeCapture(() => {
    const attempt = pendingRef.current;
    if (attempt) return enrolling ? sendEnrollment(attempt) : recognize(attempt);
  });

  return (
    <div className="webcam-container">
      {canManagePeople && <div className="mode-selector">
        <label><input type="radio" name="captureMode" checked={!enrolling} disabled={loading || validatingCapture || pairingBusy}
          onChange={() => { cancelTerminalCheck(); if (terminalStatus.current !== 'disconnect_failed') setTerminalStatus('checking'); setName(''); setEmployeeCode(''); setCaptureMode('recognize'); }} /> Fichaje</label>
        <label><input type="radio" name="captureMode" checked={enrolling} disabled={loading || validatingCapture || pairingBusy}
          onChange={() => { cancelTerminalCheck(); dropAttempt(); setMessage(null); setCaptureMode('new'); }} /> Alta con cámara</label>
      </div>}
      {!foreground ? <p>Vuelve a esta pestaña para usar la terminal.</p> : !cameraAllowed ? (
        <section className="login-panel">
          <h2>Terminal de asistencia</h2>
          {terminal === 'checking' ? <p>Verificando terminal…</p> : terminal === 'disconnect_failed' ? (
            <button type="button" className="secondary-action" disabled={pairingBusy}
              onClick={() => void disconnect()}>Reintentar desvinculación</button>
          ) : terminal === 'unavailable' ? (
            <button type="button" className="secondary-action" disabled={pairingBusy} onClick={() => void refreshTerminal()}>Reintentar conexión</button>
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
                <button type="button" className="capture-button" disabled={loading || validatingCapture}
                  onClick={() => void retry()}>Reintentar el mismo envío</button>
                <button type="button" className="secondary-action"
                  onClick={() => { dropAttempt(); setMessage(null); }}>Descartar captura</button>
              </>
            ) : (
              <button type="button" className="capture-button" onClick={() => void capture()}
                disabled={!cameraReady || loading || validatingCapture || pairingBusy || (enrolling && (!name.trim() || !employeeCode.trim()))}>
                {loading ? 'Procesando…' : validatingCapture ? 'Verificando terminal…' : enrolling ? 'Registrar rostro' : 'Registrar ingreso'}
              </button>
            )}
            {cameraError && <>
              <p role="alert" className="camera-error">{cameraError}</p>
              <button type="button" className="retry-camera-button"
                onClick={() => { setCameraReady(false); setCameraError(null); setCameraKey((key) => key + 1); }}>Reintentar cámara</button>
            </>}
            {!enrolling && <button type="button" className="secondary-action" disabled={pairingBusy || loading || validatingCapture}
              onClick={() => void disconnect()}>Desvincular esta terminal</button>}
          </div>
        </>
      )}
      {message && <p role="status" className="result-placeholder">{message}</p>}
    </div>
  );
}
