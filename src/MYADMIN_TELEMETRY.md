# Integración MyAdmin Cloud (opt-in)

El backend expone **GET /internal/telemetry** únicamente cuando el propietario configura un secreto de lectura independiente en MYADMIN_TELEMETRY_READ_TOKEN (32-256 caracteres ASCII alfanuméricos, guion o guion bajo). Sin secreto válido, o con ventana fuera de rango, la ruta devuelve 404 y la aplicación sigue funcionando normalmente. Se requiere Authorization: Bearer <secreto>. No se utilizan cookies/sesiones administrativas, credenciales del motor ni parámetros URL. Solo ruta exacta GET, sin query; las otras peticiones se rechazan. El token, las cabeceras, las cookies, los cuerpos y las URL sin filtrar nunca se registran ni se exportan. Las respuestas usan no-store. Hay un límite local de 10 lecturas autenticadas por minuto (ráfaga 10).

Minimizar permisos: crear un secreto diferente a los demás servicios. En Railway configura la variable únicamente en el backend API existente, **no** en el motor CompreFace privado. En MyAdmin Cloud, registra este servicio con su propio token de lectura en una variable privada. No publicar el motor biométrico, ni abrir un puerto nuevo, ni configurar un token en el frontend. El colector usa el origen HTTPS existente del backend y valida el certificado. La frecuencia se modifica centralmente en MYADMIN_PULL_REGISTRY_JSON; el backend no programa envíos ni realiza peticiones adicionales.

Ámbito fijo: application comprefaceapp, service backend, environment production. El sobre respeta schema_version 1, batch_id UUIDv4 por captura, captured_at UTC ISO 8601 con milisegundos, instance_id UUIDv4 por proceso, counter_mode cumulative, version de package.json y commit del despliegue (hexadecimal o unknown). Los contadores se acumulan sin resetearse al leer; un reinicio de proceso cambia la instancia. No representan datos individuales.

**Ventana:** MYADMIN_TELEMETRY_WINDOW_SECONDS (30-3600 s, por defecto 60) controla los histogramas de latencia y vigencia de observaciones de dependencia. El intervalo de consulta de MyAdmin Cloud es diferente de la ventana y se configura en el colector. No es OTLP; utiliza el protocolo agregado definido en MyAdmin Cloud.

## Métricas observadas

- requests_total, errors_total (HTTP 400-599), requests_4xx, requests_5xx, rate_limit_hits, login_failures (401 en la ruta fija de login): durante todo el proceso; se cuenta solo finish de cada respuesta normal. Las conexiones interrumpidas no se imputan como códigos HTTP, ni se incluyen peticiones al endpoint de telemetría.
- latency_p50_ms/p95_ms/p99_ms: aproximaciones (límite superior de cubeta) de tiempos de respuesta completados dentro de la ventana. Histogramas de tamaño fijo por segundo. Sin muestras recientes, se omiten, no se inventa cero. No se combinan percentiles entre ventanas.
- uptime_seconds, memory_bytes: estado de proceso al consultar.
- recognition_successes / recognition_failures: intentos autorizados que realmente llegaron a la etapa de reconocimiento (tiempo de proveedor observado); los aceptados y retry/error no son número de empleados únicos o marcaciones únicas. Un reintento idempotente aceptado cuenta como intento, sin cambiar la idempotencia de asistencia. Fotos inválidas, acceso no autorizado y solicitudes rechazadas antes de llamar al proveedor no se cuentan. recognition_latency_ms es p95 aproximado del tiempo existente de la etapa de reconocimiento, no identificación ni similitud; sin muestras se omite.
- db y recognition: estado obtenido solo de las comprobaciones de salud ya existentes, no consultas nuevas. Sin observación reciente o motor no configurado, unknown; fallo observado en health, down. No se presupone que una comprobación anterior sigue vigente.
- No hay cola de espera del motor en esta API; el límite concurrente rechaza sobrecarga. No se informa una profundidad o latencia de cola ficticia.

Rutas fijas permitidas (los parámetros de consulta jamás se incluyen y las demás rutas solo influyen en totales globales): GET /api/health, GET /api/health/live, GET /api/health/ready, GET /api/health/recognition, POST /api/auth/login, POST /recognize (incluye alias /recognize-face). Los contadores por ruta son acumulados; percentiles solo de ventana. Una ruta sin muestra de latencia reciente no se exporta. Eventos vacíos.

**Privacidad:** no se recolecta ni exporta ninguna imagen, embedding, probabilidad/similitud, identidad, nombre, ID de empleado, terminal, evento de asistencia, datos de proveedor, logs, contenido de solicitudes/respuestas, cookies, IP, credencial o ruta dinámica. Solo contadores operativos y tiempos agregados, sin nuevas consultas a DB o CompreFace. Las métricas se calculan pasivamente en memoria y fallos de telemetría no alteran las decisiones de asistencia ni la autenticación.

Configuración del colector (ejemplo ficticio; registro con digest aleatorio inalcanzable de push cuando pull está activo):
    [{"application":"comprefaceapp","service":"backend","environment":"production","token_sha256":"REPLACE_WITH_RANDOM_UNREACHABLE_DIGEST","routes":["GET /api/health","GET /api/health/live","GET /api/health/ready","GET /api/health/recognition","POST /api/auth/login","POST /recognize"],"events":[]}]
Pull:
    [{"application":"comprefaceapp","service":"backend","environment":"production","url":"https://your-backend.example.com/internal/telemetry","token_env":"COMPREFACEAPP_TELEMETRY_READ_TOKEN","interval_seconds":60,"timeout_seconds":10}]

El valor privado de COMPREFACEAPP_TELEMETRY_READ_TOKEN del colector coincide con MYADMIN_TELEMETRY_READ_TOKEN del backend. Los nombres de variables son distintos porque representan lados de la integración; nunca usar token del escritorio, hash del registro o clave API de CompreFace.

Prueba local:
    node --test tests/myadmin-telemetry.test.js tests/api.test.js

Los tests usan datos y proveedor sintéticos en loopback y SQLite temporal; no montar bases productivas. No se habilita ni contacta ningún servicio sin configuración explícita.
