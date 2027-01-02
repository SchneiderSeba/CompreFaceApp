## Backups, restauración y pruebas de integración

La base PostgreSQL de Railway es persistente mediante su volumen, pero la persistencia no sustituye un backup. En producción se debe habilitar el plan de backups/PITR de Railway o ejecutar un backup lógico periódico desde un entorno seguro. Los dumps nunca deben guardarse en el repositorio.

Procedimiento recomendado:

1. Configure `BACKUP_SOURCE_DATABASE_URL` en la sesión privada con el origen real y ejecute `node scripts/database-recovery.mjs backup faceapp-YYYYMMDD-HHmm.dump`. El script no sobrescribe dumps. Guárdelos en almacenamiento privado, cifrado y con retención; un archivo parcial tras un fallo no es utilizable.
2. Para ensayar, arranque una instancia PostgreSQL aislada local, sin túneles hacia producción, con datos sintéticos o anonimizados. Cree una base **vacía** con nombre exclusivo `faceapp_restore_ensayo`. Configure por separado `RESTORE_TARGET_DATABASE_URL` (por ejemplo `postgresql://<user>:<password>@127.0.0.1:5432/faceapp_restore_ensayo?sslmode=disable`) y `RESTORE_CONFIRM_DATABASE=faceapp_restore_ensayo`. Los valores reales se introducen localmente; no se versionan ni comparten en logs.
3. Ejecute `node scripts/database-recovery.mjs restore faceapp-YYYYMMDD-HHmm.dump`. Se rechazan nombres iguales a la base origen incluso con host o usuario distintos, destinos no locales, parámetros de URL ambiguos, nombres sin prefijo y bases no vacías; el destino debe ser desechable y aislado. No se usa `--clean`, ni se elimina o crea una base. La restauración es transaccional y omite ACL y propietarios originales. Use clientes PostgreSQL compatibles con el servidor y dump, disponibles en PATH. Si hay un conflicto de permisos, revise el entorno de ensayo en lugar de relajar las protecciones.
4. Arranque el backend de ensayo conectado exclusivamente a la base restaurada, con CompreFace de ensayo. Verifique salud, login, empleados y un check-in sintético (sin datos biométricos reales). Para una recuperación de producción se necesita un procedimiento y autorización separados; este script es exclusivamente de ensayo.

Las migraciones PostgreSQL se ejecutan en orden desde `migration_history` y son idempotentes. Deben probarse primero en staging.

Las pruebas de integración de salud son opt-in y requieren un destino local explícito (el nombre histórico del archivo se conserva):

```bash
RUN_INTEGRATION_TESTS=true INTEGRATION_BACKEND_URL=http://127.0.0.1:3000 node --test tests/integration.production.test.js
```

Nunca se usa la URL de Railway por defecto y se rechazan redirecciones HTTP. Vea [las pruebas de recuperación](tests/README.md).

<div align="center">

# 🧠 FaceApp

<p align="center">
   <img src="https://img.shields.io/badge/Node.js-22.5+-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js"/>
   <img src="https://img.shields.io/badge/Express-000000?style=for-the-badge&logo=express&logoColor=white" alt="Express"/>
   <img src="https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=white" alt="React"/>
   <img src="https://img.shields.io/badge/Vite-646CFF?style=for-the-badge&logo=vite&logoColor=white" alt="Vite"/>
   <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript"/>
   <img src="https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker"/>
   <img src="https://img.shields.io/badge/CompreFace-FF6F61?style=for-the-badge" alt="CompreFace"/>
</p>

<p align="center">
   <strong>Reconocimiento facial asistido por IA y CompreFace</strong><br/>
   Captura, almacena y reconoce rostros en tiempo real desde la web
</p>

<p align="center">
   <a href="https://comprefacefront-production.up.railway.app/" target="_blank">
      <img src="https://img.shields.io/badge/🧪_Demo_Online-Probar_App-10B981?style=for-the-badge" alt="Demo Online"/>
   </a>
</p>

</div>

---

## 📌 Características principales

<table>
<tr>
<td width="50%" valign="top">

### 🖼️ Para Usuarios

- 📷 **Captura facial desde webcam**  
   Toma de imágenes en tiempo real desde el navegador
- 🆕 **Inscripción de nuevos rostros**  
   Guarda y asocia nombre a cada rostro
- 🔍 **Reconocimiento facial instantáneo**  
   Compara y detecta coincidencias en la galería
- 📊 **Resultados detallados**  
   Similitud, probabilidad y metadatos
- 🔄 **Interfaz reactiva**  
   Cambia entre modos "Nuevo" y "Reconocer"
- 🖥️ **UI responsiva**  
   Adaptada a móviles y desktop

</td>
<td width="50%" valign="top">

### ⚙️ Para Desarrolladores

- 🚀 **Backend Node.js + Express**  
   Endpoints `/capture` y `/recognize` para la API
- 🧠 **Integración con CompreFace**  
   Orquestación vía Docker Compose
- 🗂️ **Almacenamiento temporal**  
   Manejo de imágenes en carpetas locales
- 🧪 **API documentada**  
   Fácil de consumir desde cualquier frontend
- 🛠️ **Configuración sencilla**  
   Variables `.env` y scripts listos
- 🧩 **Extensible**  
   Pensado para agregar nuevas features

</td>
</tr>
</table>

---

<div align="center">

## 🛠️ Stack Tecnológico

</div>

<table align="center">
<tr>
<td align="center" width="96">
<img src="https://cdn.jsdelivr.net/gh/devicons/devicon/icons/nodejs/nodejs-original.svg" width="48" height="48" alt="Node.js" />
<br>Node.js 22.5+
</td>
<td align="center" width="96">
<img src="https://cdn.jsdelivr.net/gh/devicons/devicon/icons/express/express-original.svg" width="48" height="48" alt="Express" />
<br>Express
</td>
<td align="center" width="96">
<img src="https://cdn.jsdelivr.net/gh/devicons/devicon/icons/react/react-original.svg" width="48" height="48" alt="React" />
<br>React 19
</td>
<td align="center" width="96">
<img src="https://cdn.jsdelivr.net/gh/devicons/devicon/icons/typescript/typescript-original.svg" width="48" height="48" alt="TypeScript" />
<br>TypeScript
</td>
<td align="center" width="96">
<img src="https://vitejs.dev/logo.svg" width="48" height="48" alt="Vite" />
<br>Vite
</td>
<td align="center" width="96">
<img src="https://cdn.jsdelivr.net/gh/devicons/devicon/icons/docker/docker-original.svg" width="48" height="48" alt="Docker" />
<br>Docker
</td>
<td align="center" width="96">
<img src="https://raw.githubusercontent.com/exadel-inc/CompreFace/master/docs/images/logo.png" width="48" height="48" alt="CompreFace" />
<br>CompreFace
</td>
</tr>
</table>

<div align="center">

| Tecnología | Uso |
|:----------:|:---:|
| **Node.js + Express** | Backend y API REST |
| **CompreFace** | Motor de reconocimiento facial con IA |
| **React 19 + Vite** | Interfaz de usuario moderna y rápida |
| **TypeScript** | Tipado estricto en frontend |
| **Docker Compose** | Orquestación de servicios |
| **React Webcam** | Captura de imágenes desde navegador |
| **SQLite** | Usuarios, roles y sesiones administrativas |

</div>

---

## 📂 Estructura del proyecto

```
FaceApp/
├── index.js                    # Entry point del backend
├── clientCompreFace.js         # Cliente para consumir CompreFace API
├── database.js                 # SQLite: administradores, empleados y sesiones
├── auth.js                     # Cookies de sesión y autorización por rol
├── faceRecognice.js            # Lógica de reconocimiento facial
├── package.json                # Dependencias del backend
├── railway.toml                # Configuración de despliegue
├── CompreFaceDok/              # Stack Docker de CompreFace
│   └── docker-compose.yml      # Orquestación de servicios ML
├── FrontEnd/faceApp/           # Frontend React + Vite + TS
│   ├── src/
│   │   ├── App.tsx             # Componente principal
│   │   ├── main.tsx            # Entry point del frontend
│   │   ├── components/
│   │   │   ├── WebCapture.tsx  # Captura webcam y modos
│   │   │   └── AddManually.tsx # Agregar rostros manualmente
│   │   └── types/
│   │       └── index.ts        # Tipos TypeScript
│   ├── public/                 # Recursos estáticos
│   ├── package.json            # Dependencias del frontend
│   └── vite.config.ts          # Configuración Vite
├── image/                      # Imágenes almacenadas
├── TempImage/                  # Imágenes temporales
└── README.md                   # Este archivo
```

---

## 🔐 Seguridad y Privacidad

### Piloto supervisado

- Un administrador habilita una tablet en **Terminales**. El código de vinculación se usa una sola vez y vence a los 10 minutos. La sesión de kiosco dura hasta 31 días y puede revocarse desde el panel, sin dar permisos administrativos al dispositivo.
- El servidor solo registra una asistencia si hay una cara detectable, una coincidencia suficiente y separada de la segunda, una única referencia facial comprobada en CompreFace y un empleado activo. Vuelve a verificar el vínculo, el estado y la terminal antes de guardar. La tablet solo recibe el resultado mínimo; la bienvenida vence automáticamente y no se conserva al recargar.
- La captura se valida como JPEG o PNG de hasta 2 MiB y 2048 px por lado y se reenvía normalizada, sin metadatos. La aplicación no guarda nuevas capturas en disco ni imprime datos de captura en los logs.
- **Marcación manual** permite que un administrador registre a una persona activa luego de verificarla en forma presencial, con motivo y auditoría, sin captura ni puntuación biométrica.
- La coincidencia **no acredita presencia**. No usar para autoservicio, apertura de puertas, pagos o sanciones hasta completar el piloto, calibrar en las tablets previstas y evaluar detección de presentación. Ver [privacidad, retención y puesta en marcha](PRIVACIDAD_PILOTO.md).

### Administración

Las sesiones de administración se renuevan por actividad, vencen a los 30 minutos de inactividad o a las 8 horas del inicio de sesión y rotan el token al renovar. Deshabilitar administración o cambiar credenciales invalida sus sesiones. El cierre confirma la revocación en servidor. Las escrituras requieren un `Origin` permitido y el token CSRF de `GET /csrf-token`.

La clave del motor permanece en el backend. El servicio y su base deben quedar en una red privada o detrás de controles de acceso explícitos. Ver [configuración de CompreFace](CompreFaceDok/README.md).

---

## 🧮 Funcionalidades técnicas destacadas

### API Endpoints
- **POST `/api/auth/login`** - Inicia una sesión administrativa
- **GET `/api/auth/me`** - Recupera la sesión activa
- **POST `/api/auth/logout`** - Cierra e invalida la sesión
- **GET `/api/employees`** - Lista empleados (solo admin)
- **GET `/api/employees?search=&active=&sort=&page=&pageSize=`** - Lista filtrada y paginada de empleados.
- **POST `/api/employees`** / **POST `/capture`** - Registra empleado y rostro (solo admin)
  - Body: `{ image: string (base64), name: string, employeeCode: string }`
  - Response: Detalles del rostro agregado con `image_id`
  
- **POST `/recognize-face`** (alias `/recognize`) - Solo kiosco activo. Exige `Idempotency-Key` de 16–128 caracteres; una aceptación devuelve únicamente `status`, `firstName`, `occurredAt` y `eventRef`. Un resultado incierto no se guarda.
- **GET/POST/DELETE `/admin/kiosks`** - Listado y creación; el borrado en `/admin/kiosks/:id` revoca permanentemente la terminal. El GET incluye `status` calculado en el servidor (`pending`, `bound`, `expired`, `revoked`) y vencimientos no secretos. **POST `/admin/kiosks/:id/reissue`** renueva el código de una terminal pendiente o vencida sin borrar su último uso; invalida códigos anteriores y no permite reemplazar una sesión activa ni rehabilitar una terminal revocada. **GET/DELETE `/kiosk/session`** consulta o cierra la sesión del dispositivo; **POST `/kiosk/pair`** canjea el código.
- **POST `/admin/checkins/manual`** - Marcación no biométrica de un empleado activo, con motivo obligatorio y auditoría.
- **PATCH `/api/employees/:id`** - Edita el nombre y legajo de un empleado (solo admin).
- **PATCH `/api/employees/:id/status`** - Desactiva o reactiva un empleado sin borrar su historial.
- **POST `/api/employees/:id/face`** / **DELETE `/api/employees/:id/face`** - Reemplaza o elimina su rostro en CompreFace.
- **POST `/api/admin/employees/import`** - Importa únicamente CSV UTF-8 (coma o punto y coma, columnas nombre y legajo, hasta 256 KiB y 1.000 filas). Devuelve creados, omitidos y errores por fila. Excel debe exportarse a CSV.
- **GET `/api/admin/audit-log`** - Consulta auditoría de altas, ediciones, bajas, reactivaciones y cambios faciales. La navegación por cursor (50 registros, orden descendente por fecha e ID) excluye IDs asignados después de abrir la consulta. Sin cursor inicia un historial actualizado; usar `currentCursor` para volver a la misma página y `nextCursor` para avanzar (`null` al final). El cursor se vincula al filtro `employeeId` y no se combina con el parámetro legado `page`. No es una transacción MVCC sostenida; las transacciones ya iniciadas pero aún no confirmadas pueden requerir una actualización para verse.
- **POST `/api/auth/refresh`** - Renueva una sesión administrativa activa.
- **GET `/api/admin/face-diagnostics`** - Muestra subjects, image IDs y estado de sincronización.
- **PATCH `/api/admin/face-diagnostics/:id`** - Reasigna un subject legacy a un empleado.
- **GET `/api/admin/reports`** - Devuelve métricas filtrables por período, fechas y empleado.
- **GET `/api/admin/check-ins`** - Historial paginado server-side con similitud y probabilidad de detección.
- **GET `/api/admin/reports/daily.csv`** - Descarga un reporte CSV filtrable que trata campos de usuario como texto en la planilla. La exportación completa paginada corresponde al apartado 3 del análisis.

La especificación OpenAPI está en `openapi.yaml`. Las altas y reconocimientos aceptan `Idempotency-Key` para evitar duplicados por reintentos.

El panel `/admin/employees` incluye búsqueda, filtros por estado, ordenamiento, importación de CSV, edición validada, reemplazo/eliminación de rostros y desactivación reversible. Las bajas son lógicas y preservan los check-ins y la auditoría.

El dashboard permite consultar vistas de día, semana, mes y rango personalizado; filtrar por empleado/fechas; consultar primeros ingresos, tardanzas, empleados activos y ausencias; y exportar el detalle de check-ins a CSV. El envío automático por correo requiere conectar un proveedor SMTP/transactional y no se activa por defecto para no almacenar credenciales en el repositorio.

### Calidad y validación

- `npm run check` valida la sintaxis de los módulos backend.
- `npm test` ejecuta la suite Node integrada.
- `cd FrontEnd/faceApp && npm run lint` valida el frontend.
- `cd FrontEnd/faceApp && npm run build` ejecuta type-check y build de producción.
- `cd FrontEnd/faceApp && npm run test:browser` comprueba la interfaz con Chromium y respuestas de API sintéticas.
- El workflow [Quality](.github/workflows/quality.yml) usa Node 22 en cada pull request y push a main, con tres jobs independientes: pruebas backend SQLite, backend PostgreSQL 17 con cuatro bases desechables separadas (API, asistencia, migraciones y sesiones), y frontend (lint, build, Playwright). Las pruebas de migración y concurrencia exclusivas de PostgreSQL no pueden omitirse en ese job. No necesita secretos, datos biométricos ni conexión a Railway; el smoke de integración sigue desactivado.
- **GET `/api/admin/dashboard`** - Devuelve totales, actividad diaria, actividad por empleado y últimos check-ins (solo admin).

### Rutas de la interfaz

- `/` - Reconocimiento facial y check-in.
- `/welcome` - Confirmación temporal. Recargar no recupera los datos anteriores.
- `/admin/terminals` - Habilitación y revocación de kioscos.
- **Marcación manual** en el panel de administración ofrece la alternativa sin biometría.
- `/admin/charts` - Dashboard protegido con métricas de ingresos.
- `/admin/employees` - Alta, listado y edición de empleados.

### Persistencia de empleados y check-ins

SQLite mantiene separadas las credenciales administrativas y la información laboral:

- `users`: cuentas administrativas que pueden iniciar sesión.
- `empleados`: nombre, legajo y referencias del rostro registrado en CompreFace.
- `sessions`: sesiones de administradores.
- `check_ins`: historial de ingresos, fecha/hora y métricas de reconocimiento.

Los empleados guardados por versiones anteriores dentro de `users` se copian automáticamente a `empleados` al iniciar el backend. Después de un reconocimiento exitoso, la interfaz espera dos segundos y abre `/welcome` con la información del empleado y del check-in.
  - Body: `{ image: string (base64) }`
  - Response: Lista de sujetos con similitud, probabilidad y bounding box

### Arquitectura de Datos
```mermaid
flowchart LR
    A[WebCam en navegador] -->|Foto base64| B[Backend Node.js]
    B -->|Forwarding| C[CompreFace API]
    C -->|Resultado JSON| B -->|Payload normalizado| A
    B <-->|Usuarios, roles y sesiones| D[(SQLite)]
```

### Captura de Imágenes
- **React Webcam** captura imágenes a 1280×720
- **Base64 encoding** para transferencia segura
- **Espejo activado** para mejor experiencia de usuario
- **Soporte multi-navegador** (Chrome, Firefox, Edge, Safari)

### Procesamiento ML
- **Modelos pre-entrenados** incluidos en CompreFace
- **Detección de rostros** con bounding boxes
- **Reconocimiento facial** con porcentaje de similitud
- **Múltiples algoritmos** disponibles (FaceNet, MobileNet, SubCenter-ArcFace)

---

<div align="center">

## 🚧 Estado del Proyecto

<img src="https://img.shields.io/badge/Estado-Activo-10B981?style=for-the-badge" alt="Estado"/>
<img src="https://img.shields.io/badge/Versión-1.0-3B82F6?style=for-the-badge" alt="Versión"/>
<img src="https://img.shields.io/badge/Licencia-MIT-F59E0B?style=for-the-badge" alt="Licencia"/>

</div>

**✅ Versión 1.0 - MVP Funcional**  
Sistema completo de captura, inscripción y reconocimiento facial en tiempo real.

> 🔮 Mejoras y nuevas features planificadas en el roadmap.

---

<div align="center">

## 🎯 Casos de Uso

</div>

<table>
<tr>
<td width="50%" valign="top">

### 🆕 Flujo de Inscripción

```mermaid
graph TD
    A[Abre la app] --> B[Selecciona modo Nuevo]
    B --> C[Permite acceso a webcam]
    C --> D[Captura foto del rostro]
    D --> E[Ingresa nombre de la persona]
    E --> F[Envía a /capture]
    F --> G[CompreFace procesa y almacena]
    G --> H[Recibe confirmación con image_id]
    H --> I[Puede agregar más rostros]
```

</td>
<td width="50%" valign="top">

### 🔍 Flujo de Reconocimiento

```mermaid
graph TD
    A[Tablet vinculada] --> B[Captura supervisada]
    B --> C[Valida imagen y sesión]
    C --> D[Motor devuelve candidatos]
    D --> E{Una cara, coincidencia clara y vínculo activo?}
    E -->|Sí| F[Guarda y muestra confirmación temporal]
    E -->|No| G[No guarda; repetir o pedir marcación manual]
```

</td>
</tr>
</table>

---

## ⚡ Instalación y configuración

### 1️⃣ Clonar el repositorio

```bash
git clone https://github.com/SchneiderSeba/CompreFaceApp.git
cd CompreFaceApp
```

### 2️⃣ Configurar variables de entorno

Crear archivo `.env` en la raíz:

```env
PORT=3000
COMPREFACE_URL=http://127.0.0.1
COMPREFACE_PORT=8000
COMPREFACE_DETECTION_THRESHOLD=0.8
COMPREFACE_SIMILARITY_THRESHOLD=0.90
COMPREFACE_AMBIGUITY_MARGIN=0.08
COMPREFACE_TIMEOUT_MS=8000
COMPRE_FACE_API_KEY=tu_api_key_aqui
COMPREFACE_API_KEY_ENV=COMPRE_FACE_API_KEY
CLIENT_ORIGIN=http://localhost:3000,http://localhost:5173,https://comprefacefront-production.up.railway.app,https://facerecognize.schneidersebastian.com
DATABASE_PATH=./data/faceapp.sqlite
DATABASE_POOL_MAX=10
ADMIN_USERNAME=admin
ADMIN_PASSWORD=una_contraseña_segura_de_12_caracteres_o_más
ADMIN_DISPLAY_NAME=Administrador
```

> En producción, configura `DATABASE_PATH` dentro de un volumen persistente (por ejemplo `/data/faceapp.sqlite`). Si cambias `ADMIN_USERNAME`, `ADMIN_PASSWORD` o `ADMIN_DISPLAY_NAME`, el administrador se actualiza en el siguiente arranque; cambiar la contraseña invalida sus sesiones existentes.

Para producción se recomienda PostgreSQL. Al definir `DATABASE_URL`, el backend cambia automáticamente al adaptador PostgreSQL, crea el esquema y, si todavía existe el SQLite indicado por `DATABASE_PATH`, migra una sola vez sus empleados y check-ins. SQLite se mantiene como alternativa para desarrollo y pruebas.

En Railway configura la variable del backend mediante una referencia al servicio PostgreSQL:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
```

El endpoint `/api/health` informa `services.database` como `postgresql`, `sqlite` o `unavailable`.

### Variables del backend en Railway

Railway no lee el archivo `.env` local. Configura estas variables en el servicio del backend:

- `ADMIN_USERNAME`: nombre de acceso del administrador.
- `ADMIN_PASSWORD`: contraseña de al menos 12 caracteres.
- `ADMIN_DISPLAY_NAME`: nombre que se muestra en la interfaz.
- `COMPRE_FACE_API_KEY`: clave del servicio de reconocimiento.
- `COMPREFACE_URL`: `https://compreface.schneidersebastian.com`.
- `COMPREFACE_PORT`: `443`.
- `COMPREFACE_DETECTION_THRESHOLD`: confianza mínima del detector. `COMPREFACE_SIMILARITY_THRESHOLD` (0.90), `COMPREFACE_AMBIGUITY_MARGIN` (0.08) y `COMPREFACE_TIMEOUT_MS` (8000) son parámetros conservadores iniciales del código, no una calibración para producción.
- `CLIENT_ORIGIN`: orígenes HTTPS exactos del frontend (separados por comas), incluido el del backend si sirve la interfaz. Producción no admite orígenes por defecto.
- `COOKIE_CROSS_SITE`: usar `true` solo si frontend y API son realmente de sitios distintos; exige HTTPS y un navegador que acepte estas cookies. Preferir mismo sitio.
- `TRUST_PROXY_HOPS`: vacío o 0 por defecto; no aceptar IP reenviada hasta verificar el número de saltos y que el backend no admita acceso por rutas alternativas. Las cuotas en memoria están diseñadas para una réplica.

Para conservar usuarios y sesiones entre despliegues, monta un volumen de Railway. La aplicación usa automáticamente `RAILWAY_VOLUME_MOUNT_PATH`; también se puede definir `DATABASE_PATH` de forma explícita, por ejemplo `/data/faceapp.sqlite`.

Si faltan credenciales administrativas válidas o la clave de CompreFace, el proceso puede mantenerse activo y la funcionalidad afectada responde con `503`.

El backend separa las comprobaciones (sin autenticación, sin datos personales ni secretos y sin caché):

| Ruta | HTTP 200 | HTTP 503 |
| --- | --- | --- |
| `/api/health/live` | El proceso Express responde | No se usa para evaluar dependencias |
| `/api/health/ready` | BD accesible y administrador configurado y habilitado | La BD no responde o la administración está deshabilitada |
| `/api/health/recognition` | El motor facial autenticado responde | Motor no configurado o no disponible |
| `/api/health` | Los tres componentes responden y la administración está habilitada | Al menos una dependencia está degradada |

Railway utiliza `/api/health/ready` en el healthcheck de despliegue definido en `railway.toml`, con timeout de 60 segundos. Antes de cambiar el healthcheck, verificar que el backend de ensayo devuelve 200 en readiness después de inicializar esquema y administrador. El timeout acotado de la consulta PostgreSQL evita que una verificación de BD quede esperando indefinidamente. El motor facial **no** es requisito de readiness: si falla, el panel y el fichaje manual pueden seguir funcionando, y la degradación aparece en `/api/health/recognition` y `/api/health`. Usar esas rutas para monitorización independiente; no configurar el estado global o la galería como healthcheck de despliegue. Si el proveedor impone un override en el panel de Railway, verificar que coincide con la ruta versionada. Un fallo de readiness debe bloquear el nuevo despliegue, no convertir una caída aislada del motor facial en una caída de la administración.

El frontend usa el mismo origen por defecto (Vite reenvía al backend local en desarrollo). Si se sirve desde otro host, configurar `VITE_API_URL` en la compilación, por ejemplo en `FrontEnd/faceApp/.env`:

```env
VITE_API_URL=http://localhost:3000
```

Para instalar el motor local, copiá `CompreFaceDok/.env.example` a `CompreFaceDok/.env` y configurá un `postgres_password` exclusivo. Consultá la [guía del motor](CompreFaceDok/README.md) para los builds alternativos. No subas valores reales a Git.

### 3️⃣ Comprobar CompreFace

El despliegue principal usa el CompreFace del VPS configurado arriba. Para ejecutar un stack local alternativo:

```bash
cd CompreFaceDok
docker compose up -d
```

> ⏳ Primera ejecución puede tardar varios minutos descargando imágenes (>5GB)

### 4️⃣ Instalar y ejecutar backend

```bash
npm install
npm run dev
```

### 5️⃣ Instalar y ejecutar frontend

```bash
cd FrontEnd/faceApp
npm install
npm run dev
```

### 6️⃣ Acceder a la aplicación

<div align="center">

**🎉 ¡Listo! La aplicación estará corriendo en `http://localhost:5173`**

</div>

---

## 📝 Uso de la aplicación

1. **Permitir acceso a la cámara** cuando el navegador lo solicite
2. **Modo Nuevo**: Captura y registra rostros nuevos con nombre
3. **Modo Reconocer**: Identifica rostros previamente registrados
4. **Resultados**: Visualiza similitud, probabilidad y metadatos

---

<div align="center">

## 🚀 Roadmap - Próximas Mejoras

</div>

<table>
<tr>
<td align="center" width="33%">

### 🔔 Notificaciones
- Push notifications
- Alertas en tiempo real
- Integración con apps móviles

</td>
<td align="center" width="33%">

### 🗂️ Perfiles avanzados
- Metadatos externos
- Historial de reconocimientos
- Exportación de datos

</td>
<td align="center" width="33%">

### 🧪 Tests y QA
- Tests e2e para UI
- Cobertura de backend
- Validaciones automáticas

</td>
</tr>
<tr>
<td align="center">

### 🖼️ Mejoras de UI
- WebGL para filtros
- Animaciones fluidas
- Mejoras de accesibilidad

</td>
<td align="center">

### ⚡ Rendimiento
- Optimización de inferencias
- Caching inteligente
- Soporte GPU

</td>
<td align="center">

### 🌐 Despliegue
- Deploy one-click
- Plantillas Docker
- Integración CI/CD

</td>
</tr>
</table>

---

<div align="center">

## 🤝 Contribuciones

<img src="https://img.shields.io/badge/Contribuciones-Bienvenidas-10B981?style=for-the-badge" alt="Contribuciones"/>

</div>

¿Quieres colaborar? ¡Genial! Sigue estos pasos:

<table>
<tr>
<td align="center" width="20%">

### 1️⃣
**Fork**  
🍴 Haz fork del proyecto

</td>
<td align="center" width="20%">

### 2️⃣
**Branch**  
🌿 Crea tu rama  
`feature/NuevaFeature`

</td>
<td align="center" width="20%">

### 3️⃣
**Commit**  
💾 Guarda cambios  
`git commit -m 'Add: nueva feature'`

</td>
<td align="center" width="20%">

### 4️⃣
**Push**  
🚀 Sube tu rama  
`git push origin feature/NuevaFeature`

</td>
<td align="center" width="20%">

### 5️⃣
**PR**  
📬 Abre Pull Request

</td>
</tr>
</table>

---

## 📄 Licencia

Este proyecto está bajo licencia MIT.  
Puedes usarlo, modificarlo y distribuirlo libremente.

---

<div align="center">

## 📧 Contacto

<p align="center">
  <a href="https://github.com/SchneiderSeba" target="_blank">
    <img src="https://img.shields.io/badge/GitHub-SchneiderSeba-181717?style=for-the-badge&logo=github" alt="GitHub"/>
  </a>
  <a href="https://github.com/SchneiderSeba/FaceApp" target="_blank">
    <img src="https://img.shields.io/badge/Repositorio-FaceApp-10B981?style=for-the-badge&logo=github" alt="Repo"/>
  </a>
</p>

**Desarrollador**: Schneider Sebastian

</div>

---

<div align="center">

### 💚 Gracias por utilizar **FaceApp**

*Hecha con dedicación para facilitar la integración de IA en proyectos reales* 🧠

<br/>

**⭐ Si te gusta el proyecto, no olvides dejar una estrella en GitHub!**

<br/>

[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

</div>

---

### Recuperación de operaciones entre la base y CompreFace

El alta y el reemplazo reservan primero una operación por administrador, tipo y
`Idempotency-Key` (16 a 128 caracteres); el cliente debe conservarla al repetir
el mismo envío. Cada carga recibe un sujeto opaco nuevo. Confirmar el empleado,
su referencia y el registro de auditoría es una sola transacción local. Las
llamadas a CompreFace quedan fuera de esa transacción. No se guarda la foto en
`face_operations`, que tiene acceso administrativo y conserva el estado, las
referencias, el actor, los intentos y el último error operativo.

- **Diagnóstico → Verificar** comprueba el par exacto en el motor sin descargar la
  foto. «Registrado localmente» no equivale a «Verificado». «Pendiente» significa
  que falta una referencia; «Desincronizado», que el motor no confirmó el par.
- **Reconciliar** busca la referencia del envío original en el motor sin volver a
  subir una foto. Si no se conoce el resultado, no se acepta otra carga para el
  mismo legajo o empleado mientras esté pendiente. Tras un minuto y una consulta
  sin imágenes, un admin puede descartar ese envío y empezar otro. El envío
  descartado nunca se vincula: si aparece posteriormente, se limpia desde el
  mismo diagnóstico. Una respuesta ambigua requiere revisión operativa.
- Al reemplazar o retirar un vínculo, primero se cambia la ficha local. Si falla
  el borrado en el motor, queda una limpieza pendiente que se puede reintentar
  desde el panel. El reintento solo apunta a la referencia retirada y trata una
  respuesta de inexistencia como éxito. Nunca borra la imagen recién confirmada.
- Cambiar manualmente el sujeto sin ID elimina el vínculo local, no una imagen
  remota. Solo un par verificado permite fichar; la reasignación queda auditada.
- **Referencias faciales históricas:** cada desplazamiento manual conserva sujeto/ID y empleado anterior en un inventario paginado, administrado desde Diagnóstico. La revisión consulta únicamente metadatos del motor, comprueba los vínculos modernos, heredados y operaciones pendientes, y registra resultado/actor/fecha en auditoría. Una ausencia bajo un sujeto no demuestra borrado global. No hay borrado automático de referencias inventariadas o vinculadas a usuarios heredados; la limpieza queda bloqueada para revisión humana. La tabla aditiva se crea en SQLite y PostgreSQL sin alterar los vínculos existentes. El importador SQLite → PostgreSQL se detiene si detecta un inventario histórico para evitar perderlo separándolo de su auditoría.
- Los fichajes con cámara mantienen su clave por terminal e intención; la
  marcación manual la mantiene por administrador, empleado y motivo. Repetir
  por pérdida de respuesta no genera otra asistencia; una marcación nueva usa
  una clave nueva. El reintento autorizado confirma un evento existente aunque
  el empleado haya sido desactivado; una clave nueva sigue requiriendo un
  empleado activo. El endpoint `POST /admin/checkins/manual/recoverable`
  exige que `actorId` coincida con el administrador de la sesión, sin reutilizar
  una intención de otra cuenta. Se conserva el endpoint anterior para clientes
  existentes. No cambia la política laboral para ingresos repetidos.

### Reportes de asistencia

En **Administración → Reportes**, elegí Hoy, Últimos 7 días, Últimos 30 días o un
rango de hasta 366 días corridos y, si querés, un empleado. Al aplicar los filtros
se reinicia la página. El panel muestra el rango, la zona de la sede y el corte
real; las páginas y el CSV conservan ese corte hasta volver a aplicar.

- `REPORT_TIME_ZONE` acepta una zona IANA y por defecto es `UTC`. Para una sede en
  Dublín configurá `Europe/Dublin`; para otra sede, confirmá su zona antes de
  desplegar. `GET /api/operational-time-zone` devuelve esa misma zona sin
  datos de empleados y sin caché. El directorio, fichas, auditoría, terminales
  y bienvenida muestran los instantes en la zona de sede, con su desplazamiento
  UTC; si no se puede confirmar la configuración, se indica UTC provisional.
  El reporte usa la zona confirmada de su propio corte. La base sigue guardando
  instantes UTC. El rango empieza en la
  medianoche local inicial y termina antes de la medianoche posterior al
  último día elegido, acotado también por el corte.
- `WORKDAY_START` (por defecto `09:00`) es solo una referencia: se compara con el
  primer fichaje de cada persona y día local, no con marcaciones posteriores.
  «Sin marcación» cuenta fichas actualmente activas creadas antes del fin
  observado, dentro del filtro. Sin calendario, turnos ni historial de
  contratación, estos indicadores **no prueban tardanzas ni ausencias**.
- `GET /api/admin/reports`, `GET /api/admin/check-ins` y `GET /api/admin/reports/daily.csv`
  comparten período y empleado. El CSV conserva el orden por fecha e ID y todas
  las filas, incluso si el detalle está en otra página. Incluye la fecha UTC
  (`fecha`), la fecha local (`fecha_sede`), la zona y el método.
  `X-Report-Row-Count` indica el total contrastado. Una exportación toma una
  instantánea de lectura, escribe en un archivo temporal privado y desvinculado,
  y solo inicia la descarga si coincide el total. No conserva archivos de reporte.

## Integridad de datos y auditoría

- En **Reportes → Detalle de marcaciones → Anular**, un administrador deja un motivo de 1–240
  caracteres. Se agrega un ajuste con fecha y autor; no se modifica ni se borra la marcación original.
  Los cortes anteriores siguen viendo el original; a partir del ajuste, detalle, indicadores y CSV
  lo excluyen. La ficha muestra el conteo vigente. No se crean retroactivamente nuevas marcaciones
  ni se reasigna una marcación a otra persona mediante esta acción.
- En **Empleados → ficha → Ver historial de cambios** se muestran fecha, actor cuando existe,
  cambios de vigencia, operaciones faciales y anulaciones con motivo y hora del original. El nombre
  del actor se resuelve desde su cuenta actual; no se guardan duplicados del nombre ni fotos en el historial.
- Las sesiones administrativas guardan el hash y plazos de inactividad/absoluto en milisegundos
  desde Unix epoch (en SQLite, el campo heredado de inactividad se lee como número). La
  unicidad de la cuenta y la búsqueda usan la misma transformación `LOWER()` del motor.
- El alta CSV no crea un sujeto ficticio. La referencia facial es opcional, de un solo rostro;
  los sujetos heredados no se renombran y los diagnósticos distinguen fichas pendientes de las
  vinculadas. El fichaje facial conserva terminal y versión de la regla; los campos que no
  existían en registros antiguos permanecen nulos. Las puntuaciones nuevas deben estar entre 0
  y 1. El servidor asigna la hora. Los puntajes heredados no se reescriben.
- Una baja lógica conserva ID, legajo e historial. La fecha de creación de la ficha no es la fecha
  de contratación. Las referencias de DB impiden borrar en cascada. No hay un botón de purga:
  antes de habilitar uno, acordar plazos, exportación, auditoría y prueba de restauración.

### Verificación de migración antes de desplegar

La versión PostgreSQL `schema_v9_data_integrity` se ejecuta una vez con exclusión mutua al arrancar.
Ensayar con una copia de producción y un respaldo probado, comprobando nombres de usuario que solo
difieren en mayúsculas y referencias perdidas. Si se detectan nombres equivalentes, no se elige una
cuenta automáticamente. Revisar `migration_history.details` para el conteo agregado de cuentas
heredadas que coinciden con la ficha y las que requieren revisión; no se eliminan cuentas, columnas
ni referencias heredadas hasta confirmar la reconciliación.

`legacy_sqlite_v2` aplica solo a fuentes aún no importadas. Conserva bajas, evita asignar
marcaciones cuando ID, legajo y sujeto dan resultados incompatibles y registra conteos separados
de insertadas, omitidas y ambiguas. No repite `legacy_sqlite_v1` ni arregla asignaciones previas
automáticamente. Una fuente SQLite con ajustes de asistencia requiere un procedimiento explícito
que traslade también la auditoría; no se importa automáticamente para no reactivar marcaciones anuladas.
La migración SQLite local reconstruye las dos tablas dentro de una transacción con chequeo de
claves foráneas. Al desplegar sobre tablas grandes, revisar el tiempo de bloqueo de la validación
de la FK y la creación de índices; evitar mezclar escritores de versiones distintas.

## Código y rendimiento (punto 5)

- **Reconocimiento:** `faceRecognice.js` traduce al formato que consume la regla pura
  `src/attendance-rule.js`; `attendanceDecision.js` verifica y registra el mejor candidato
  mediante puertos de persistencia. Los umbrales, el rechazo por ambigüedad, la verificación
  del vínculo y la deduplicación se mantienen. En respuestas de una terminal autenticada,
  `Server-Timing` muestra milisegundos de imagen, reconocimiento, consulta del vínculo
  local, verificación remota y persistencia. No incluye datos de empleados.
- **Validación y sesiones:** alta, edición y diagnóstico reciben datos ya normalizados.
  Los IDs de ruta son enteros positivos completos. El login deriva la contraseña con
  scrypt asíncrono, compatible con los hashes existentes; antes de emitir la sesión vuelve
  a comprobar que la credencial validada siga vigente.
- **Bases:** `NODE_ENV=production` exige `DATABASE_URL`; no se abre SQLite en silencio.
  SQLite sigue disponible para demos y tests. Los módulos de migración se encuentran en
  `src/postgres-migrations.js` y `src/sqlite-migrations.js`. Ejecutar `npm ci`, `npm run check`
  y `npm test`. Para probar PostgreSQL usar bases **de prueba** separadas con
  `CF_TEST_API_DATABASE_URL`, `ATTENDANCE_TEST_DATABASE_URL` y `CF_TEST_MIGRATION_DATABASE_URL`;
  la última debe iniciar vacía.
- **Importación CSV:** mantiene límites de tamaño y cantidad de filas. Aplica una importación
  a la vez por proceso, en orden, cediendo el bucle cada 25 escrituras; reporta el resultado por fila.
  El documento no se conserva. No usar CSV reales como carga de prueba.
- **Medición en tablet:** medir mediana y p95 con la carga esperada, separando cámara/captura,
  envío, tiempos de servidor y render de la bienvenida. Comparar con
  `VITE_UI_PARTICLES=false` en la tablet más lenta; no reducir dimensiones de la captura sin probar
  la calidad. Registrar solo tiempos agregados, sin imágenes ni nombres.

### Presupuesto de autenticación administrativa

El login ejecuta una derivación scrypt también si el usuario no existe o su hash no es válido; no puede autenticar contra la referencia ficticia. La respuesta de credenciales inválidas no distingue cuentas. Los presupuestos por combinación IP/identidad (5/15 min), IP compartida (40/15 min), identidad normalizada (20/15 min), proceso (120/min) y 4 verificaciones simultáneas son independientes del resultado; los contadores son acotados, efímeros y se identifican mediante HMAC sin escribir credenciales o identidades en logs. Un login exitoso limpia únicamente su combinación e identidad; no reinicia IP/global. Una solicitud rechazada recibe Retry-After. En despliegues con varias réplicas estas cuotas son por proceso; usar límites globales en el proxy o almacenamiento compartido antes de escalar. No configures TRUST_PROXY_HOPS si no conocés exactamente el número de proxies confiables.

### Límites del CSV de asistencia

Las exportaciones conservan una instantánea coherente y usan escritura asíncrona a un archivo temporal privado y desvinculado; no se devuelve un CSV parcial exitoso si se supera el presupuesto. Límite: 20.000 filas, 16 MiB de CSV, 30 segundos de preparación (comprobados entre consultas/escrituras), dos exportaciones simultáneas. PostgreSQL mantiene una instantánea repeatable read y timeout por consulta; SQLite de archivo abre una conexión separada de solo lectura (WAL) para no retener la transacción de escritura compartida. SQLite en memoria (desarrollo/pruebas) materializa una instantánea acotada antes de escribir. Si se supera el límite, reducir el rango de fechas o filtrar por empleado; no se cambia el histórico ni se ocultan filas de un CSV exitoso. No se guarda ningún archivo de exportación con nombre al finalizar.

## Monitoreo operativo opcional (MyAdmin Cloud)

El backend puede exponer un endpoint de lectura independiente y autenticado para que MyAdmin Cloud consulte métricas agregadas y tiempos de respuesta sin datos biométricos ni personales. Deshabilitado por defecto; no publica el motor ni ejecuta consultas extra. Ver [configuración, seguridad y contrato](src/MYADMIN_TELEMETRY.md).
