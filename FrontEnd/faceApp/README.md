# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is enabled on this template. See [this documentation](https://react.dev/learn/react-compiler) for more information.

Note: This will impact Vite dev & build performances.

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```


## Kiosco y privacidad

La cámara solo se habilita con una terminal vinculada. El código se genera en Administración → Terminales y no se guarda en el cliente. La sesión de kiosco usa su propia cookie HttpOnly; no da acceso al panel.

En fichaje, la terminal se comprueba cada 10 segundos mientras la pestaña es visible, al recuperar foco o conexión y antes de cada captura/reintento. Un rechazo, dato inválido o fallo de comprobación (límite de 5 segundos) cierra la cámara y descarta la imagen pendiente; también se cierra al perder conexión o visibilidad. El regreso de la conexión requiere confirmación del servidor antes de reabrirla. Si el usuario pide desvincular y el servidor no lo confirma, la cámara queda cerrada hasta reintentar la desvinculación. La comprobación no reemplaza la autorización de cada marcación en el servidor. El alta administrativa conserva su autorización independiente.

En Administración → Terminales, el estado proviene del servidor: código pendiente (10 minutos), sesión vinculada (31 días), vencida o revocada. Se muestran las fechas de vencimiento y el último uso por separado. La lista se actualiza al volver a la pestaña, cada 30 segundos si es visible y mediante «Actualizar estados»; un fallo indica que se muestran datos de la última consulta confirmada. «Renovar código» requiere confirmación, invalida el código anterior y solo se ofrece para terminales pendientes o vencidas. La revocación es definitiva para esa identidad; una tablet revocada necesita una terminal nueva. El código temporal se oculta al canjearse, vencer o abandonar la pestaña.

La bienvenida contiene únicamente la confirmación mínima en memoria y vence a los siete segundos. Volver, recargar, iniciar otra captura o cerrar sesión no permite recuperar la bienvenida anterior. La interfaz nunca recibe puntuaciones ni la ficha del empleado desde el kiosco. Un supervisor puede realizar una marcación manual sin foto desde el panel.

### Railway con un mismo origen para panel, terminal y API

En producción, configurar `VITE_API_SAME_ORIGIN=true` y `API_PROXY_TARGET` en el servicio
frontend, con el origen interno del backend y su puerto. Definir los dominios públicos
exactos en `FRONTEND_ALLOWED_HOSTS` (lista separada por comas) y en `CLIENT_ORIGIN` del
backend (orígenes HTTPS completos). El frontend solicita rutas relativas y el proxy
solo reenvía rutas de API conocidas, sin redirigir al navegador a otro dominio. Esto
permite usar las cookies first-party `Secure`, `HttpOnly` y `SameSite=Lax` sin habilitar
cookies de terceros. Las rutas de navegación del panel permanecen en la SPA. No
habilitar `TRUST_PROXY_HOPS` sin verificar primero la cadena de proxies; las cuotas
por IP pueden compartirse detrás del proxy en el piloto, además de la cuota por terminal.

### Diagnóstico y reintentos de operaciones faciales

En **Administración → Empleados → Diagnóstico de sincronización**, «Verificar»
consulta el motor sin descargar fotos y «Reconciliar» reintenta confirmar o
limpiar una operación existente sin volver a subir la captura. Si el resultado
del alta sigue desconocido y el motor no encuentra ninguna imagen, un admin
puede descartar el envío; aparecerá como descartado para controlar capturas
tardías. La ficha solo se vuelve a habilitar con un vínculo confirmado.
En alta, reemplazo y marcación, reintentar conserva la clave de la misma acción.
No es necesario volver a tomar una foto para reconciliar una operación pendiente.

**Registro sin biometría:** antes de enviar se conserva en sessionStorage de la
pestaña, por administrador, únicamente la clave, el ID del empleado y el motivo
no sensible. No se guarda ninguna foto ni ficha. Si se pierde la respuesta,
`Reintentar el mismo ingreso` conserva la intención incluso al recargar o regresar
desde otra sección. No se puede editar ni iniciar otra hasta confirmar o recibir
la negativa definitiva por empleado inactivo. Si cambia la sesión, no se reenvía
bajo otra cuenta. Si se cierra la pestaña, se elimina el almacenamiento o no
puede recuperarse la referencia, hay que comprobar el historial antes de
registrar de nuevo. El frontend no vuelve al endpoint legacy si el nuevo todavía
no está desplegado.

### Administración → Reportes

Aplicá **Hoy**, **Últimos 7 días**, **Últimos 30 días** o un rango personalizado;
el filtro de empleado es opcional. Aplicar vuelve a la primera página y fija
el corte que usan el detalle y el CSV. El panel muestra la zona, fechas y hora
de referencia de la sede. El directorio, la ficha, la auditoría, las terminales
y la bienvenida usan también `REPORT_TIME_ZONE`, no la zona del navegador.
Se muestra el desplazamiento UTC para distinguir las dos horas locales iguales
al terminar el horario de verano. Si la configuración no se puede confirmar,
las fechas fuera del reporte se muestran como **UTC provisional** y se ofrece
reintentar. El reporte conserva su zona confirmada por el backend.
**Descargar CSV completo** incluye todas las filas
del período, no solo las de la página visible. Las etiquetas «primer ingreso
después de hora» y «sin marcación» son descriptivas; no representan turnos,
tardanzas justificadas o ausencias.

### Auditoría de empleados y correcciones

En `/admin/charts`, la acción **Anular** pide un motivo y refresca el mismo período con un corte
nuevo después de guardar. La marcación original no se borra. La ficha del empleado ofrece
**Ver historial de cambios** con fechas, actores y motivos; si no había un actor registrado,
se indica explícitamente. Las fichas sin rostro muestran **Sin vínculo** y siguen habilitadas
para la marcación manual mientras estén activas.

### Panel, entorno y rendimiento

- **Reportes:** aplicar filtros recarga el resumen. Cambiar la página carga solo el detalle y
  conserva su corte. El selector de empleados busca solo al interactuar; abrir la ficha trae
  solo el empleado elegido. El CSV conserva el mismo corte.
- **Empleados:** directorio paginado en el servidor (20 por página), con buscador, estado y orden.
  **Diagnóstico de sincronización** carga por separado y también pagina. Los errores no bloquean
  las otras vistas y las consultas anteriores se cancelan al cambiar de filtro.
  Si falla otra página del diagnóstico, la última página confirmada conserva sus
  filas y número. **Reintentar página N** vuelve a pedir la página fallida sin
  reiniciar el directorio.
- Las fotos JPEG/PNG de hasta 2 MiB y CSV de hasta 256 KiB se leen de manera asíncrona con
  los mismos límites antes de enviarlos. Vite dev siempre llama al proxy local, incluso si hay
  un `VITE_API_URL` anterior en el entorno. En Railway se mantiene el proxy del mismo origen.
- `VITE_UI_PARTICLES=false` deshabilita el fondo WebGL; también se respeta la preferencia del
  sistema de movimiento reducido. Esto no afecta la captura ni los registros.

### Pruebas de navegador

Desde este módulo: `npm ci`, `npx playwright install chromium` y
`npm run test:browser`. Se abre el panel real con respuestas sintéticas; no
hace falta iniciar el backend ni usar cuentas o datos reales.


## Validación automatizada
En pull requests y pushes a main, el job Frontend / Chromium de GitHub Actions instala las dependencias con Node 22 y `npm ci`, ejecuta `npm run lint`, `npm run build` y `npm run test:browser`. Playwright levanta el frontend local en loopback con partículas desactivadas y respuestas sintéticas; no usa la API de producción ni fotografías reales. Para repetirlo localmente: `npx playwright install chromium` y los mismos comandos.

## Diagnóstico facial: referencias históricas
El inventario se abre bajo Diagnóstico y permite revisar referencias desplazadas con metadatos, sin cargar imágenes ni eliminar vínculos. La acción registra el resultado en el backend y conserva la lista paginada.

## Navegación del historial de empleados
La ficha usa cursores de auditoría con límite de 50: Siguientes y Anteriores conservan la misma cota de IDs y el orden fecha/ID, incluso si se registran nuevos cambios durante la consulta. Actualizar historial vuelve al inicio y obtiene la cota más reciente. Un error puede reintentarse sin perder la página; la actualización permite iniciar otra consulta.
