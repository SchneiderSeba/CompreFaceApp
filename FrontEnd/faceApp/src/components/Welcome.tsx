import { useEffect } from 'react';
import { flushSync } from 'react-dom';
import type { RecognitionResponse } from '../types';
import './Welcome.css';
import { formatDateTime, zoneLabel } from '../displayDate';

export function Welcome({ recognition, onFinish, timeZone }: {
  recognition: RecognitionResponse;
  timeZone: string | null;
  onFinish: () => void;
}) {
  useEffect(() => {
    const timer = window.setTimeout(onFinish, 7000);
    const clearBeforeRestore = () => flushSync(onFinish);
    const hide = () => { if (document.visibilityState === 'hidden') clearBeforeRestore(); };
    window.addEventListener('pagehide', clearBeforeRestore);
    document.addEventListener('visibilitychange', hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', clearBeforeRestore);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [onFinish]);

  const date = new Date(recognition.occurredAt);
  return (
    <main className="welcome-page">
      <section className="welcome-card" aria-live="polite">
        <div className="welcome-check" aria-hidden="true">✓</div>
        <p className="app-kicker">Check-in confirmado</p>
        <h1>{recognition.firstName ? `¡Hola, ${recognition.firstName}!` : 'Registro confirmado'}</h1>
        {Number.isFinite(date.getTime()) && (
          <p className="welcome-time"><time dateTime={date.toISOString()}>
            {formatDateTime(recognition.occurredAt,timeZone,'Sin registros',true)}
          </time><br/><small>{zoneLabel(timeZone)}</small></p>
        )}
        <p>Referencia: {recognition.eventRef}</p>
        <button type="button" className="primary-action welcome-button" onClick={onFinish}>
          Registrar otro ingreso
        </button>
      </section>
    </main>
  );
}
