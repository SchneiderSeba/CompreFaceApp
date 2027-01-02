# Pruebas automatizadas

## CI de calidad

`.github/workflows/quality.yml` ejecuta la suite completa en dos jobs: SQLite y PostgreSQL 17 real. El segundo crea cuatro bases vacías e independientes en un contenedor efímero: `faceapp_api`, `faceapp_attendance`, `faceapp_migration` y `faceapp_sessions`, configuradas mediante `CF_TEST_API_DATABASE_URL`, `ATTENDANCE_TEST_DATABASE_URL`, `CF_TEST_MIGRATION_DATABASE_URL` y `FACEAPP_SESSION_TEST_DATABASE_URL`. Comprueba que las pruebas específicas de bloqueo y migración PostgreSQL se ejecutan sin skip. En ambos jobs `RUN_INTEGRATION_TESTS=false`; los smoke tests de staging quedan excluidos. No utilices estas variables con una base real ni con datos de trabajadores.

## Pruebas de recuperación

Desde la raíz, `node --test tests/recovery-safety.test.js` prueba el CLI con ejecutables PostgreSQL simulados y datos sintéticos, sin abrir conexiones ni crear/limpiar bases reales. Incluye nombres de origen/destino repetidos (aunque cambie la dirección), opciones ambiguas, destino remoto, confirmación ausente y destino no vacío. La ruta exitosa verifica el uso de una transacción sin limpieza y sin credenciales en argumentos.

La integración de salud del backend se omite por defecto. Con `RUN_INTEGRATION_TESTS=true` requiere `INTEGRATION_BACKEND_URL` explícita, en loopback. Ejecute únicamente con backend, CompreFace y PostgreSQL aislados de producción. No use túneles a producción. Vea el procedimiento de recuperación del README raíz.


## Referencias faciales históricas
La prueba HTTP de `tests/api.test.js` verifica inventario, permisos, revisión de metadatos sin borrado remoto y auditoría con datos sintéticos en SQLite y PostgreSQL. Playwright prueba el panel de revisión.

## Terminales
`node --test tests/kiosk-store.test.js` usa un reloj simulado para comprobar el límite exacto de vencimiento, renovación y revocación en SQLite sin secretos en listados. `tests/api.test.js` verifica permisos, CSRF, estado y renovación en las rutas reales con datos sintéticos, tanto con SQLite como con el PostgreSQL de prueba configurado. El frontend prueba la vista de terminales con Playwright y API simulada.

## Marcación manual recuperable
La prueba HTTP de `tests/api.test.js` verifica la misma respuesta después de la baja, rechazo de cambios de motivo y cuenta, ausencia de registros duplicados y dos intenciones genuinamente distintas. Se ejecuta en SQLite y PostgreSQL. Playwright simula una confirmación perdida con recarga y cambio de sección.

## Zona operativa
La API prueba el origen de la zona y la respuesta sin caché. Chromium emula un navegador en Los Ángeles con sede en Dublín: compara el mismo instante en reportes, directorio, ficha, auditoría y terminales, incluyendo el cambio de hora de otoño y recuperación de una consulta de zona fallida.

`tests/login-policy.test.js` comprueba derivación con hash ficticio, límites por identidad/IP/global, capacidad concurrente y expiración con datos sintéticos. La API sigue verificando la autorización y CSRF en las pruebas HTTP.

La prueba HTTP de presupuesto CSV genera filas sintéticas para exigir respuesta 413 sin descarga parcial y coordina una escritura de asistencia y una petición autenticada durante la pausa entre páginas, comprobando que la instantánea no incorpore cambios posteriores. Se ejecuta en SQLite y en el PostgreSQL de CI, nunca sobre producción.

## Telemetría MyAdmin Cloud
`node --test tests/myadmin-telemetry.test.js tests/api.test.js`: prueba HTTP real de opt-in, token dedicado (sesión admin no válida), sin caché ni parámetros/secretos, límites y caducidad de histogramas, contadores acumulados, observaciones de salud e intentos de reconocimiento sobre el proveedor sintético; verifica que leer telemetría no llama al motor ni expone identidad/biometría. Las pruebas usan servicios locales y bases desechables.

## Historial de auditoría por cursor
La prueba HTTP de `tests/api.test.js` comprueba el historial de 100 registros preexistentes y 60 insertados entre páginas, empates y precisión submilisegundo, navegación hacia atrás, actualización, permisos y cursores inválidos en ambos motores. Chromium comprueba la navegación y el reintento de error desde la ficha de empleados.
