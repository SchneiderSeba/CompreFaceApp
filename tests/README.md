# Pruebas de recuperación

Desde la raíz, `node --test tests/recovery-safety.test.js` prueba el CLI con ejecutables PostgreSQL simulados y datos sintéticos, sin abrir conexiones ni crear/limpiar bases reales. Incluye nombres de origen/destino repetidos (aunque cambie la dirección), opciones ambiguas, destino remoto, confirmación ausente y destino no vacío. La ruta exitosa verifica el uso de una transacción sin limpieza y sin credenciales en argumentos.

La integración de salud del backend se omite por defecto. Con `RUN_INTEGRATION_TESTS=true` requiere `INTEGRATION_BACKEND_URL` explícita, en loopback. Ejecute únicamente con backend, CompreFace y PostgreSQL aislados de producción. No use túneles a producción. Vea el procedimiento de recuperación del README raíz.
