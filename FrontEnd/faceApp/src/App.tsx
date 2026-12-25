import { useCallback, useEffect, useState } from 'react';
import { api, isApiError } from './api';
import './App.css';
import { isOperationalTimeZone } from './displayDate';
import { AdminDashboard } from './components/AdminDashboard';
import { WebCaptureV2 } from './components/WebCaptureV2';
import { Welcome } from './components/Welcome';
import ParticlesBackground from './components/ParticlesBackground';
import type { AuthUser, RecognitionResponse } from './types';

function App() {
  const [route, setRoute] = useState(window.location.pathname);
  const [reduceMotion,setReduceMotion]=useState(()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(()=>{
    const preference=window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync=()=>setReduceMotion(preference.matches);
    preference.addEventListener('change',sync);
    return ()=>preference.removeEventListener('change',sync);
  },[]);
  const [operationalTimeZone, setOperationalTimeZone] = useState<string | null>(null);
  const [zoneRetry, setZoneRetry] = useState(0);
  const retryTimeZone = useCallback(() => setZoneRetry(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void api.get<{ timeZone: string }>('/api/operational-time-zone', { signal: controller.signal })
      .then(({data}) => {
        if (!controller.signal.aborted) setOperationalTimeZone(isOperationalTimeZone(data.timeZone) ? data.timeZone : null);
      }).catch(() => {
        if (!controller.signal.aborted) setOperationalTimeZone(null);
      });
    return () => controller.abort();
  }, [route, zoneRetry]);
  useEffect(() => {
    window.addEventListener('focus', retryTimeZone);
    window.addEventListener('online', retryTimeZone);
    return () => {
      window.removeEventListener('focus', retryTimeZone);
      window.removeEventListener('online', retryTimeZone);
    };
  },[retryTimeZone]);

  const [welcomeRecognition, setWelcomeRecognition] = useState<RecognitionResponse | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  const navigate = useCallback((path: string) => {
    setWelcomeRecognition(null);
    window.history.pushState({}, '', path);
    setRoute(path);
  }, []);

  const clearSession = useCallback(() => {
    setUser(null);
    navigate('/admin');
  }, [navigate]);

  useEffect(() => {
    // Previous builds persisted a complete employee record; remove it without reading it.
    try { sessionStorage.removeItem('lastCheckIn'); } catch { /* Storage may be disabled. */ }
    api.get<{ user: AuthUser }>(`/api/auth/me`, { withCredentials: true })
      .then((response) => setUser(response.data.user))
      .catch(() => setUser(null))
      .finally(() => setCheckingSession(false));
  }, []);

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setAuthLoading(true);
    setAuthError(null);
    try {
      const response = await api.post<{ user: AuthUser }>(`/api/auth/login`, {
        username,
        password
      }, { withCredentials: true });
      setUser(response.data.user);
      setPassword('');
    } catch (unknownError) {
      const message = isApiError(unknownError)
        ? unknownError.response?.status === 429 ? 'Demasiados intentos. Espera antes de volver a probar.' : 'No se pudo iniciar sesión. Revisa las credenciales.'
        : 'No se pudo iniciar sesión';
      setAuthError(message);
    } finally {
      setAuthLoading(false);
    }
  };

  const logout = async () => {
    setLoggingOut(true);
    setLogoutError(null);
    setWelcomeRecognition(null);
    try {
      await api.post('/api/auth/logout', {});
      setUser(null);
      navigate('/');
    } catch {
      setLogoutError('No se pudo confirmar el cierre de sesión. Reintenta antes de dejar este dispositivo.');
    } finally {
      setLoggingOut(false);
    }
  };

  const isAdmin = user?.role === 'admin';

  useEffect(() => {
    const onPopState = () => {
      setWelcomeRecognition(null);
      setRoute(window.location.pathname);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const showWelcome = useCallback((recognition: RecognitionResponse) => {
    // No browser storage or history entry contains an employee record.
    window.history.replaceState({}, '', '/welcome');
    setRoute('/welcome');
    setWelcomeRecognition(recognition);
  }, []);

  const returnToCheckIn = useCallback(() => {
    setWelcomeRecognition(null);
    window.history.replaceState({}, '', '/');
    setRoute('/');
  }, []);

  const particles = import.meta.env.VITE_UI_PARTICLES==='false' || reduceMotion ? null : (
    <ParticlesBackground
      particleColors={['#ffffff', '#ffffff']}
      particleCount={200}
      particleSpread={10}
      speed={0.1}
      particleBaseSize={100}
      moveParticlesOnHover
      alphaParticles={false}
      disableRotation={false}
    />
  );

  if (route === '/welcome' && welcomeRecognition) {
    return (
      <>
        {particles}
        <Welcome recognition={welcomeRecognition} onFinish={returnToCheckIn} timeZone={operationalTimeZone} />
      </>
    );
  }

  if (route.startsWith('/admin')) {
    if (checkingSession) {
      return <>{particles}<div className="admin-login-page"><p>Verificando sesión…</p></div></>;
    }

    if (isAdmin) {
      const section = route === '/admin/employees' ? 'employees' : route === '/admin/terminals' ? 'kiosks' : 'charts';
      return (
        <>
          {particles}
          <AdminDashboard
            user={user}
            timeZone={operationalTimeZone}
            onRetryTimeZone={retryTimeZone}
            section={section}
            onNavigate={navigate}
            onLogout={() => void logout()}
            logoutError={logoutError}
            loggingOut={loggingOut}
            onUnauthorized={clearSession}
          />
        </>
      );
    }

    return (
      <>
        {particles}
        <main className="admin-login-page">
          <button className="admin-login-back" type="button" onClick={() => navigate('/')}>← Volver al check-in</button>
          <form className="login-panel admin-login-panel" onSubmit={login}>
            <div>
              <p className="app-kicker">Área restringida</p>
              <h2>Administración</h2>
              <p>Inicia sesión para gestionar empleados y consultar sus registros.</p>
            </div>
            <label>
              Usuario
              <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required autoFocus />
            </label>
            <label>
              Contraseña
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
            </label>
            {authError && <p className="login-error">{authError}</p>}
            <button className="primary-action" disabled={authLoading}>{authLoading ? 'Verificando…' : 'Ingresar'}</button>
          </form>
        </main>
      </>
    );
  }

  return (
    <>
      {particles}

      <div className="app-container">
        <header className="app-header">
          <div>
            <p className="app-kicker">Control de acceso</p>
            <h1 className="app-title">Face Recognition</h1>
          </div>

          {!checkingSession && (
            isAdmin ? (
              <div className="session-control">
                <span>
                  <small>Administrador</small>
                  {user.displayName}
                </span>
                <button type="button" className="secondary-action" onClick={() => navigate('/admin/charts')}>Dashboard</button>
                <button type="button" className="secondary-action" onClick={() => void logout()} disabled={loggingOut}>{loggingOut ? 'Cerrando…' : 'Cerrar sesión'}</button>
              </div>
            ) : (
              <button type="button" className="secondary-action" onClick={() => navigate('/admin')}>
                Acceso administrador
              </button>
            )
          )}
        </header>

        {logoutError && <p role="alert" className="login-error">{logoutError}</p>}
        {!loggingOut && <WebCaptureV2 canManagePeople={isAdmin} onUnauthorized={clearSession} onRecognized={showWelcome} />}
      </div>
    </>
  );
}

export default App;
