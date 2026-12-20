# FaceApp · Revisión técnica y de negocio del MVP

**20 de diciembre de 2026** · [Código revisado en main, bb04e21](https://github.com/SchneiderSeba/CompreFaceApp/tree/bb04e215aa05283d657b00ac1c032be18f71c408)

## Decisión para el piloto

**Seguir con una prueba supervisada y registros de referencia independientes.** Antes de confiar en las marcaciones para pagar horas, aplicar sanciones o abrir puertas, hay que demostrar que se identifica a la persona correcta, que una baja se respeta y que cada evento aparece una sola vez en el informe. El código actual permite incumplir las tres condiciones.

El análisis supone una empresa, una sede, tablets compartidas y un administrador. La primera inversión debería ir a la integridad del registro. Mantendría React, la API de Node, PostgreSQL y CompreFace. Una segunda base de datos de asistencia, microservicios o un modelo propio aumentarían el trabajo operativo sin resolver los fallos observados.

| Decisión | Motivo | Condición para avanzar |
|---|---|---|
| P0 · Antes de registrar asistencia real | Pueden fichar inactivos o quedar fichajes asociados al candidato equivocado | La API rechaza candidatos dudosos, bajas y dispositivos sin autorización. Cada confirmación corresponde al mismo empleado que la marca guardada. |
| P0 · Antes de cargar datos reales | Configuración sensible versionada, retención y exposición de datos sin verificar | Revisar credenciales, permisos, conservación y borrado en los dos sistemas. Habilitar un método alternativo de registro. |
| P1 · Antes de usar reportes operativamente | CSV incompleto, períodos y ausencias inconsistentes | Reconciliar cada informe contra un conjunto conocido y el registro de referencia del piloto. |
| P2 · Con evidencia del piloto | Escalado, IA adicional y nuevas sedes | Medir demoras, errores y trabajo manual antes de cambiar la infraestructura. |

P0, P1 y P2 indican prioridad de producto. La gravedad de un aviso de dependencia se evalúa por separado. Las referencias de línea corresponden al commit indicado. En lo que sigue, los componentes React se encuentran en `FrontEnd/faceApp/src/components/`.

## 1. Riesgos para la identidad y la privacidad

### Implementación en la rama de revisión

- ✅ La API decide una sola asistencia, exige terminal revocable, una captura y coincidencia inequívoca, valida el vínculo con el motor y revalida terminal, estado y vínculo en la transacción de escritura.
- ✅ La tablet solo recibe confirmación mínima y temporal. Hay marcación manual, con revisión humana y auditoría, sin datos biométricos.
- ✅ Fotografías de ejemplo y configuraciones con valores locales salen del árbol actual; las plantillas no guardan fotos por defecto. [Procedimiento operativo y de conservación](PRIVACIDAD_PILOTO.md).
- ✅ Se aplican límites previos al parseo, tamaño y formato de imagen verificados, cuotas, vencimientos y revocación de sesiones, origen y CSRF, registros sin datos personales, CSV acotado y dependencias de ejecución revisadas.
- ⏳ Antes de piloto real: verificar la configuración efectiva del motor y del proxy, rotar cualquier credencial histórica usada, verificar eliminación y restauraciones, acordar política de retención y calibrar las tablets con autorización. No habilitar autoservicio sin evaluar detección de presentación; la rama no despliega ni manipula producción.

### Hallazgos del análisis original

### P0 · El candidato devuelto por CompreFace se convierte en una asistencia

[Reconocimiento](index.js#L389) · [Petición al motor](faceRecognice.js#L168) · [Consulta por sujeto](database-postgres.js#L412) · [Pantalla de captura](FrontEnd/faceApp/src/components/WebCaptureV2.tsx#L125)

La detección estima si hay una cara en la imagen. La similitud compara esa cara con una referencia. El servidor envía un umbral de detección y toma el primer sujeto para el que encuentra un empleado. Guarda la similitud sin exigir un mínimo ni comparar candidatos ambiguos. El 85 % de la vista cambia la presentación. La redirección depende de que existan empleado y registro.

La consulta por sujeto omite `activo` tanto en PostgreSQL como en [SQLite](database.js#L297). [La inserción](database-postgres.js#L485) tampoco comprueba el estado. En una prueba local, la búsqueda devolvió al empleado desactivado. Además, si el primer candidato carece de vínculo y un candidato posterior lo tiene, la pantalla muestra el porcentaje del primero y el servidor puede registrar al segundo.

**Cambio mínimo.** Crear una única decisión de asistencia en el servidor. Exigir una captura válida, un candidato inequívoco con similitud finita y suficiente, vínculo verificado y empleado activo. Rechazar si el mejor candidato carece de vínculo. Evaluar la separación con el segundo cuando el motor lo permita. Para exigir una sola cara, pedir resultados suficientes para detectar más de una. Con el límite actual de uno no se puede demostrar que no haya otra. Calibrar el umbral con capturas autorizadas y representativas de las tablets. Medir aceptaciones incorrectas y rechazos legítimos por separado.

Antes de insertar, volver a validar el vínculo y el estado dentro de una transacción corta que serialice la operación con la baja. Devolver una sola decisión y mostrar los datos de esa decisión. Una respuesta incierta debe permitir repetir o pedir asistencia sin generar un ingreso.

### P0 · Identificación pública y privacidad en el dispositivo compartido

[API](index.js#L389) · [Campos del empleado](database-postgres.js#L61) · [Persistencia en la pestaña](FrontEnd/faceApp/src/App.tsx#L84) · [Bienvenida](FrontEnd/faceApp/src/components/Welcome.tsx#L23)

El reconocimiento admite imágenes sin una sesión de terminal y devuelve el resultado del proveedor, los candidatos enriquecidos, la ficha del empleado y el check-in. La ficha incluye identificadores faciales, cantidad de ingresos y último ingreso. El navegador registra la respuesta en la consola y guarda el objeto completo en `sessionStorage`. La limpieza depende del botón para registrar otro ingreso. La captura por sí sola tampoco acredita presencia física.

- Vincular cada tablet con una sesión de kiosco revocable, independiente de la sesión administrativa. Mantener el fichaje sin contraseña para empleados. Evitar claves estáticas en el paquete web. Una tablet habilitada prueba el origen del registro, no la presencia de la persona.
- Responder con estado, nombre de pila si procede, hora y referencia del evento. Reservar diagnóstico, legajo e historial para el panel. Limpiar al vencer la bienvenida, volver atrás, cerrar sesión o comenzar otra captura. Comprobar que recargar la página no recupere al empleado anterior.
- En el piloto supervisar la captura. Antes del autoservicio sin supervisión, evaluar detección de presentación y una vía alternativa con revisión humana. [NIST SP 800-63B, apartado de biometría](https://pages.nist.gov/800-63-4/sp800-63b.html#biometrics) sirve de referencia técnica para evaluar errores y presencia. No acredita cumplimiento de normativa laboral.

### P0 · Revisar qué se conserva y quién tiene acceso

Git sigue seis archivos de entorno de CompreFace pese a [.gitignore](.gitignore#L1). El principal contiene un valor de contraseña y activa el guardado de imágenes, opción que [Compose pasa al servicio](CompreFaceDok/docker-compose.yml#L49). También hay dos JPG de la aplicación bajo control de versiones. No se comprobó su contenido personal, la vigencia de las credenciales ni la configuración efectiva del VPS.

Revisar procedencia y permisos de las imágenes, sustituir ejemplos por datos sintéticos, usar plantillas de entorno sin secretos y rotar cualquier valor versionado que se haya utilizado. Dejar de seguir un archivo no borra el historial. Revisar también copias y accesos anteriores. El limpiador de `TempImage` solo opera en ese directorio local. No gestiona la retención del motor facial.

Definir con la empresa finalidad, información a empleados, alternativa no biométrica, responsables, plazos y cómo acreditar la eliminación en el motor, la aplicación y las copias. Validar las obligaciones de la jurisdicción antes del piloto con personas reales. Distinguir la conservación del historial laboral de la conservación de fotos y referencias faciales.

### P1 · Seguridad de la API y las dependencias

| Evidencia | Impacto y acción prioritaria |
|---|---|
| [Límites globales](index.js#L85) y [decodificación](faceRecognice.js#L41) | Los cuerpos de hasta 60 MB se procesan antes de autorizar. El formato declarado y una cadena Base64 no garantizan una imagen válida. Limitar tamaño por ruta antes del parseo, bytes decodificados, dimensiones y concurrencia. Validar formato real. Aplicar cuota por terminal e IP y tiempos máximos medidos. [Criterios de OWASP para archivos](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html). |
| [Inicio y renovación](index.js#L103) y [sesiones](database-postgres.js#L335) | Hay protección de login por IP, limitada a memoria del proceso, sin limpieza general. La renovación extiende el mismo token. Fijar expiración absoluta e inactividad, limpiar contadores y probar revocación. En producción hay cookies HttpOnly, Secure y SameSite=None. La lista CORS rechaza orígenes ajenos declarados y permite solicitudes sin Origin. Restringir orígenes por entorno y proteger escrituras con verificación de origen y token CSRF. [Guía OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html). |
| [Configuración del administrador](database-postgres.js#L283) y [permisos](auth.js#L17) | Deshabilitar el login por configuración incompleta no invalida por sí solo las sesiones ya existentes. Definir qué significa deshabilitar administración y comprobarlo en cada ruta, incluida renovación. Para equipos compartidos, confirmar la revocación en servidor antes de anunciar que se cerró sesión. [El cliente actual borra el estado incluso al fallar la solicitud](FrontEnd/faceApp/src/App.tsx#L67). |
| [Errores del motor](faceRecognice.js#L117), [captura](FrontEnd/faceApp/src/components/WebCaptureV2.tsx#L95), [respuesta de error](index.js#L417) | Se registran fragmentos del proveedor, respuestas completas en la consola y errores de cliente potencialmente acompañados por la solicitud. Se devuelven mensajes internos. Registrar solo código, duración e identificador de solicitud. Excluir fotos, cuerpos, nombres, sesiones y secretos. [Guía OWASP de registros](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html). |
| [Importación](index.js#L183) y [CSV](index.js#L229) | El administrador puede recibir archivos de terceros. Limitar filas y tamaño descomprimido, validar antes de insertar, separar creados, omitidos y errores. Escapar comillas protege la estructura CSV pero algunos programas interpretan fórmulas. Exportar campos de usuario como texto y probar con la planilla de destino. [OWASP sobre CSV](https://owasp.org/www-community/attacks/CSV_Injection). |

**Dependencias de ejecución, 20/12/2026.** La consulta `npm audit --omit=dev` informó 9 entradas en backend (1 crítica, 6 altas, 2 moderadas) y 3 en frontend (2 altas, 1 moderada). Incluyen dependencias transitivas. El conteo puede variar al actualizarse los avisos.

- [proxy-addr 2.0.7](package-lock.json#L1212) aparece como crítico. [El aviso y la corrección en 2.0.8](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) se refieren a una configuración concreta de subredes. [Express confía en un salto](index.js#L83). La condición descrita no se observa en este código. Actualizar y verificar el número de saltos real antes de depender de la IP para cuotas.
- [xlsx 0.18.5](package-lock.json#L1591) sí participa en la lectura de archivos. Está en los intervalos afectados por [CVE-2023-30533](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6) y [CVE-2024-22363](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9). Priorizar el reemplazo con un lector mantenido. Si el piloto acepta CSV, usar un lector de CSV dedicado y retirar el procesamiento Excel hasta validarlo. Hoy incluso CSV pasa por ese paquete.
- Revisar Axios de [frontend](FrontEnd/faceApp/package-lock.json#L1346) y [backend](package-lock.json#L89), incluyendo la [copia antigua del SDK](package-lock.json#L38). El transporte actual del motor usa `fetch`. Verificar y retirar dependencias sin consumidores, regenerar los archivos de bloqueo y repetir pruebas y auditoría. Evitar actualizaciones forzadas indiscriminadas.

## 2. Integridad entre PostgreSQL y CompreFace

### Implementación

- ✅ Reserva antes de enviar y confirmación de empleado, vínculo y auditoría en una sola transacción. La misma solicitud no vuelve a subir la captura.
- ✅ El reemplazo conserva la referencia nueva si falla el borrado anterior. La limpieza queda visible y permite reintentos.
- ✅ La reasignación requiere un par verificado o invalida la imagen anterior; registra al administrador y distingue estado local, verificado, pendiente y desincronizado.
- ✅ Marcación manual y facial con claves acotadas por operador o terminal; se comprueba la intención y se reutiliza el mismo evento tras una pérdida de respuesta.
- ⏳ Validar con el motor y las tablets reales antes de un piloto. Las pruebas automatizadas simulan fallos del motor sin utilizar datos biométricos reales.

**P0 · La operación debe poder recuperarse ante un fallo parcial.** Hay migraciones transaccionales y un intento de compensación en el alta. Las escrituras habituales de empleado y auditoría utilizan consultas independientes. La corrección depende del momento en que falla cada operación.

| Operación y evidencia | Resultado posible | Cambio y prueba de aceptación |
|---|---|---|
| [Alta](index.js#L345) y [persistencia](database-postgres.js#L373) | Se registra la cara antes de comprobar la clave. En un reintento puede quedar una imagen adicional. Si falla la auditoría después de insertar, se intenta borrar la imagen aunque la fila siga guardada. | Reservar la operación antes de llamar al motor. Confirmar empleado, vínculo y auditoría en una transacción local. Repetir dos veces la misma solicitud debe producir un empleado y una referencia. |
| [Reemplazo](index.js#L277) | Tras guardar el nuevo ID, si falla el borrado anterior, el bloque de error intenta borrar la nueva referencia ya confirmada. | Una vez confirmado el cambio, conservar la nueva referencia y dejar pendiente solo la limpieza de la anterior. Simular ambos fallos de borrado y comprobar el diagnóstico. |
| [Reasignación](database-postgres.js#L421) y [panel](FrontEnd/faceApp/src/components/AdminDashboard.tsx#L104) | El panel envía solo el sujeto. Al cambiarlo se puede conservar el ID de la imagen anterior. El diagnóstico declara vínculo por tener dos campos completos sin consultar al motor. | Verificar el par sujeto e imagen, o invalidar el ID y dejar la ficha pendiente. Auditar quién reasignó. Distinguir registrado localmente, verificado, pendiente y desincronizado. |
| [Check-in](database-postgres.js#L485) | Una clave repetida devuelve el evento anterior sin comprobar que pertenece al empleado actual. Dos operaciones concurrentes pueden pasar la lectura inicial y competir por el índice único. | Validar ámbito, longitud y operación. Resolver el conflicto de forma atómica. Devolver el mismo evento solo para la misma intención y rechazar la reutilización incompatible. Probar concurrencia y pérdida de respuesta. |

**Implementación acotada.** Una tabla de operaciones con clave única por tipo y terminal o administrador, empleado, estado, referencia externa, intentos, fecha y último código de error alcanza para empezar. Mantener las llamadas HTTP fuera de la transacción SQL. Si se desconoce el resultado remoto, reconciliar antes de repetir. Mostrar pendientes en el diagnóstico y permitir reintentos controlados. Evitar guardar la foto en esa tabla.

El [cliente de cámara](FrontEnd/faceApp/src/components/WebCaptureV2.tsx#L73) genera un UUID por envío y el [alta manual](FrontEnd/faceApp/src/components/AddManually.tsx#L80) omite la clave. Conservarla durante los reintentos de una misma captura. Bloquear el botón hasta completar la transición a bienvenida. Tratar una segunda marcación genuina según la política de asistencia, separada del reintento de red.

## 3. Reportes y reglas del negocio

### Implementación

- ✅ Resumen, gráficos, detalle y CSV comparten el período de la sede, el instante de corte y el filtro de empleado. El detalle vuelve a la página 1 al aplicar filtros.
- ✅ El CSV lee el conjunto completo en una instantánea con paginación estable por fecha e ID; contrasta cantidad total y no envía una descarga parcial como correcta.
- ✅ Se evalúa el primer ingreso de cada persona y día local. El panel muestra la hora de referencia y «sin marcación» para la población filtrada, sin inferir ausencias ni turnos.
- ✅ Pruebas sobre PostgreSQL y SQLite con más de 500 marcas, cruce de medianoche local, transición de verano/invierno, fechas inválidas, ausencia de datos y claves de orden repetidas.
- ⏳ Antes de publicar el punto 3, confirmar la zona IANA y la hora de referencia operativa de la sede. El valor base sigue siendo UTC y 09:00; no se cambia la configuración de producción desde la rama.

**P1 · Una marcación indica que se registró un evento.** Para concluir que alguien llegó tarde o faltó se necesita conocer cuándo se esperaba su presencia.

| Hallazgo | Evidencia y decisión |
|---|---|
| CSV incompleto | [La descarga](index.js#L229) solicita solo la primera página de 100. Con 101 filas ficticias, la API devolvió total 101 y el CSV contenía 100, con HTTP 200. Exportar todas las páginas con orden estable y límite temporal fijo para evitar duplicados si llegan nuevas marcas. Contrastar el total final. |
| Períodos distintos | [En PostgreSQL](database-postgres.js#L600) el período relativo se aplica al gráfico, pero no a los indicadores, listado o CSV. Con solo empleado y sin fechas se concatena `AND` después de `FROM check_ins` sin `WHERE` para las métricas. Es un defecto visible en la construcción del SQL, pendiente de ejecución en PostgreSQL. Construir un único conjunto de predicados y parámetros para las cuatro salidas. |
| Primer ingreso y tardanza | Se toma el menor ID histórico por empleado y se cuentan todas las marcas posteriores a la hora configurada en UTC. A las 08:55 y 13:00 de una misma jornada puede aparecer una tardanza aunque el primer ingreso haya sido puntual. Usar el menor instante por empleado y jornada local. Mostrar la hora configurada y el período real en [el panel](FrontEnd/faceApp/src/components/AdminDashboard.tsx#L255). |
| Ausencia sobredimensionada | Se resta la cantidad de personas con eventos de toda la plantilla, incluso al filtrar a una sola persona. Incluye inactivos y gente que quizá aún no estaba contratada. Hasta modelar calendario y vigencia, mostrar «sin marcación» para el conjunto filtrado. |
| SQLite difiere | [El resumen local](database.js#L458) calcula métricas con las primeras 100 filas y conserva el gráfico semanal. Con 101 eventos de hoy y un rango vacío de 2000, el total filtrado fue 0 y el gráfico sumó 101. Probar los reportes con el motor de producción en un entorno desechable. |

Definir una zona horaria de sede, conservar instantes en UTC y calcular el inicio local y el siguiente inicio local. Consultar el intervalo con inicio inclusivo y fin exclusivo. Cubrir cambio de día, horario de verano, fecha inválida, inicio posterior al fin, cero resultados y más de 100 filas. Restablecer la primera página al cambiar filtros.

## 4. Modelo de datos y consultas

La [estructura PostgreSQL](database-postgres.js#L85) distingue credenciales, empleados y eventos. Las claves foráneas, el legajo único, los parámetros SQL, las marcas con zona horaria y el almacenamiento del hash de sesión son una base razonable. La relación principal es un empleado con muchas marcaciones. Un administrador puede tener muchas sesiones y originar numerosas acciones de auditoría.

| Entidad | Simplificación o mejora propuesta |
|---|---|
| `users` y `sessions` | El modelo de usuarios conserva rol de empleado, legajo y referencias biométricas que también viven en `empleados`. Revisar filas heredadas y quitar duplicación una vez reconciliadas. Mantener el login exclusivamente para cuentas autorizadas. Alinear unicidad de usuario con la búsqueda sin distinción de mayúsculas. Documentar las unidades de expiración o unificarlas con `TIMESTAMPTZ`. |
| `empleados` | Mantener ID interno estable, legajo editable y único, nombre, vigencia y autores. La fecha de creación de una ficha no siempre es el alta laboral. Comprobar coherencia entre `activo` y `deactivated_at`. Registrar cambios de estado si hay que reconstruir la plantilla histórica. |
| Vínculo facial | Hoy el sujeto es obligatorio, el alta lo deriva del legajo y la importación inventa un sujeto pendiente. Un cambio de legajo deja ocupado el identificador anterior. Usar una referencia opaca estable y estado explícito. Para una foto basta un vínculo opcional en el empleado. Si habrá varias, separar sujeto y referencias en una relación uno a muchos con ID remoto único. Migrar los sujetos existentes sin renombrarlos a ciegas. |
| `check_ins` | Mantener hora del servidor, empleado, fuente, terminal y referencia de operación. Acotar las probabilidades a 0–1 cuando estén presentes. Guardar la versión de la regla si se necesita reproducir decisiones. Revisar el borrado en cascada desde empleados para evitar la pérdida accidental del historial. Favorecer baja lógica y un proceso explícito de purga. |
| `audit_log` | [La lectura](database-postgres.js#L475) omite el actor que se guardó. Registrar actor, entidad, acción diferenciada para alta, reemplazo, borrado o reasignación y cambios mínimos. Mostrar el actor al administrador autorizado. Las correcciones de asistencia deben conservar el evento original y explicar el ajuste. |
| `migration_history` | [La migración heredada](database-postgres.js#L222) omite el estado activo, ignora conflictos y puede elegir por legajo o sujeto aunque apunten a personas distintas. Informa cantidades leídas. Antes de repetirla, conciliar identificadores, preservar bajas y contar filas insertadas, omitidas y ambiguas. Ejecutar migraciones una vez por versión con exclusión mutua al desplegar varias instancias. |

**Índices y costo.** El esquema nuevo declara unicidad de sujeto y claves de idempotencia. [Las migraciones](database-postgres.js#L156) agregan otro índice por sujeto y otros parciales para esas claves. Inspeccionar índices efectivos en bases nuevas y migradas antes de retirar redundancias. Mantener la garantía de unicidad en ambas.

[El filtro por fecha](database-postgres.js#L570) transforma la columna por fila. Comparar directamente `checked_in_at` con los límites calculados. Medir con `EXPLAIN (ANALYZE, BUFFERS)` en datos representativos de prueba si aporta un índice por `(empleado_id, checked_in_at DESC, id DESC)`. Para auditoría por empleado, evaluar `(entity_type, entity_id, created_at DESC)`. Evitar agregados persistentes o particiones hasta observar un problema real.


**Implementación del punto 4.** La ficha conserva un ID estable, registra cambios de vigencia con
autor y admite un vínculo facial nulo. Se agregó la anulación auditada de marcaciones, sin editar el
original, y la protección contra borrado en cascada. El reporte, el detalle y el CSV respetan el mismo
corte para excluir anulaciones. Las migraciones toman un bloqueo transaccional, conservan las bajas y
registran conteos de filas insertadas, omitidas y ambiguas. Ver [operación y límites](README.md#integridad-de-datos-y-auditoría).

Medición local con `EXPLAIN (ANALYZE, BUFFERS)`, 125.000 marcaciones y 40.000 eventos
de auditoría sintéticos. Con los índices compuestos, una página filtrada por empleado pasó de
0,58 ms a 0,08 ms y el historial de ese empleado de 3,08 ms a 0,05 ms en una ejecución con caché
caliente. Son resultados de la base desechable, no de producción.

**Pendiente de operación:** reconciliar las cuentas heredadas antes de retirar datos duplicados,
ensayar el cambio con una copia de producción antes de fusionar y definir una política de purga y
archivo. La fecha de creación de una ficha no equivale al alta laboral.

## 5. Código, dependencias y rendimiento

### Separar decisiones de negocio de transporte y almacenamiento

1. **Extraer la decisión de check-in.** [index.js](index.js#L389) interpreta la respuesta remota, busca empleados, modifica candidatos, escribe y arma la respuesta. Separar una función pura que elija o rechace el candidato, un servicio que gestione persistencia y un adaptador que traduzca CompreFace. Probar la regla sin cámara ni red.
2. **Reutilizar validación y errores.** [Edición](index.js#L239), [diagnóstico](index.js#L307) y [alta](index.js#L325) repiten reglas de [validators.js](src/validators.js#L14). Consumir directamente los datos normalizados, exigir IDs enteros completos y unificar `status`, `statusCode` y respuestas. Hoy una entrada inválida de alta puede terminar en 500 aunque el validador declare 400.
3. **Reducir divergencia de bases.** [El proveedor](database-provider.js#L1) selecciona SQLite al faltar la URL y ofrece alternativas silenciosas para operaciones ausentes. En producción, exigir explícitamente PostgreSQL y detener el arranque si falta la configuración. Mantener SQLite solo si aporta valor para demos. Compartir validadores, sesiones y reglas de negocio. Mover migraciones fuera del código de consultas.
4. **Dividir el panel por tareas.** [AdminDashboard](FrontEnd/faceApp/src/components/AdminDashboard.tsx#L62) reúne informes, edición, carga de archivos, filtros y diagnóstico. Separar las vistas y sus consultas. Usar un cliente de API común que gestione entorno, errores y sesión. Hoy varias vistas apuntan a producción cuando falta configuración local. Evitar envíos accidentales desde desarrollo.
5. **Reducir mantenimiento.** Unificar lectura de archivos. [Importación y reemplazo](FrontEnd/faceApp/src/components/AdminDashboard.tsx#L134) expanden cada byte en argumentos antes del bloque de manejo de errores. Usar lectura asíncrona con límites y mensajes por fila. Revisar el componente antiguo `WebCapture.tsx` y [la función manual con nombre fijo](faceRecognice.js#L194) antes de retirarlos. Git aún sigue 1.168 archivos de `node_modules`. Limpiarlos en un cambio independiente tras verificar instalación reproducible.

### Qué medir antes de escalar

- **Reconocimiento.** [Cada candidato](index.js#L398) genera una consulta secuencial con recuento y última marca de todo su historial. Consultar solo identificadores, vínculo y estado en una operación. Separar tiempos de cámara, envío, CompreFace, SQL y animación. Medir mediana y percentil 95 con una tablet y con el pico esperado. Reducir el tamaño de captura solo si se mantiene la calidad.
- **Panel.** Cada cambio de filtro o página dispara [cuatro solicitudes](FrontEnd/faceApp/src/components/AdminDashboard.tsx#L66), incluidas plantilla y diagnóstico completos. El servidor recalcula [estadísticas globales](database-postgres.js#L508). La vista de empleados filtra y ordena localmente pese a existir paginación en la API. Pedir solo los datos de la vista activa, paginar empleados, cancelar respuestas obsoletas y aislar errores por sección. Comprobar que pasar de página solo recarga el historial.
- **Servidor y tablets.** La importación analiza todo el libro de forma síncrona y escribe fila por fila. El login también usa derivación de contraseña síncrona. Acotar lotes, medir la demora de otras peticiones durante una importación y usar trabajo asíncrono si afecta al check-in. Comparar consumo y fluidez con [partículas WebGL](FrontEnd/faceApp/src/components/ParticlesBackground.tsx#L208) activas y desactivadas en la tablet más lenta.


**Implementación del punto 5.** Regla de reconocimiento pura separada del adaptador, validación
centralizada, PostgreSQL obligatorio en producción, migraciones separadas y derivación asíncrona
de contraseñas. El directorio y Diagnóstico paginan en el servidor; Reportes recupera solo el detalle
al avanzar, y el selector consulta a demanda. La importación CSV cede el bucle por lotes y el fondo
WebGL se puede apagar. En la revisión actual no quedan `node_modules` versionados, ni el componente
`WebCapture.tsx` ni el alta con nombre fijo citados en el análisis histórico: no se repitió esa limpieza.
En Chromium local, paginar reportes emitió una sola solicitud al historial y ninguna adicional al
resumen o al directorio. Un CSV sintético con 1.000 filas en SQLite demoró 261 ms; se atendieron
36 solicitudes de salud mientras se importaba. En esa corrida el p95 de salud pasó de 7 a 14,2 ms.
No es una medición de producción ni de concurrencia real con el motor facial.
Falta medir con una tablet real y el pico de carga esperado, sin ajustar umbrales ni resolución.

## 6. Producto, IA e infraestructura

### Piloto recomendado

Empezar con una sede y un responsable que contraste las marcas con una lista independiente durante dos semanas. Ofrecer un registro alternativo cuando falle la cámara o la conexión. Registrar el motivo y la resolución sin conservar imágenes de incidentes por defecto. Medir tiempo hasta confirmación, éxito al primer intento, correcciones por 100 ingresos y minutos diarios de conciliación. Investigar toda atribución errónea antes de ampliar el piloto. Una muestra pequeña sin errores no demuestra precisión biométrica general.

| Necesidad que confirme el cliente | Siguiente entrega | Cómo decidir si aporta valor |
|---|---|---|
| El encargado corrige fichajes fuera de la app | Bandeja de incidencias y corrección auditada con motivo | Menos tiempo de conciliación y trazabilidad de cada ajuste |
| RR. HH. necesita horas trabajadas | Entrada, salida, pausas, turnos y excepciones. Validar exportación con su sistema | Cuadrar un período completo en paralelo antes de usarlo para nómina |
| La conectividad interrumpe el ingreso | Indicador de disponibilidad y registro manual supervisado. Evaluar sincronización posterior de eventos mínimos | Medir interrupciones, pendientes y duplicados. Evitar fotos persistentes en el navegador |
| Una segunda empresa contrata el servicio | Aislar organización, permisos, referencias faciales, informes y copias. Probar separación antes de compartir infraestructura | Demostrar aislamiento entre clientes y medir costo por sede |

### IA con un objetivo verificable

CompreFace ya aporta la identificación biométrica. El principal margen de mejora está en la calidad de la captura y la decisión posterior.

1. **Primero, asistencia de captura local.** Medir iluminación, encuadre y desenfoque antes de enviar. Probar reglas sencillas y luego un detector local ligero si siguen los reintentos. Comparar éxito al primer intento, latencia y batería con el mismo dispositivo.
2. **Antes de operar sin supervisión, evaluar presencia.** Comparar un componente especializado de detección de presentación con el proceso supervisado. Validar en las cámaras reales, medir errores, documentar limitaciones y conservar una alternativa humana. Un porcentaje de similitud alto no demuestra presencia.
3. **Después, ayuda al administrador.** Detectar incidencias con reglas verificables, por ejemplo una salida faltante cuando ya existan turnos. Si hay volumen, probar un resumen de métricas agregadas con referencias al reporte y revisión humana. Medir tiempo ahorrado y errores. Excluir rostros, vectores, legajos y decisiones disciplinarias automáticas. Un modelo generativo no necesita intervenir en el fichaje.

### Operación mínima

- Mantener una API modular con PostgreSQL como fuente de asistencia y CompreFace como servicio especializado. Restringir la comunicación al motor y el acceso administrativo del VPS. Comprobar en el entorno real la red, TLS, permisos y alcance de las copias.
- El [backend](railway.toml#L6) comprueba que el proceso responde. Añadir una comprobación separada de disponibilidad de base y motor con tiempos acotados, sin consultar todo el catálogo en cada sondeo. Permitir consultar el historial durante una caída del motor y mostrar al kiosco que el fichaje quedó sin confirmar.
- El [frontend](FrontEnd/faceApp/railway.toml#L6) inicia el servidor de vista previa y [permite cualquier host](FrontEnd/faceApp/vite.config.ts#L11). Servir el compilado estático desde un origen controlado y comprobar cabeceras en el documento real. Considerar un mismo origen para UI y API para simplificar cookies y CORS.
- [El README](README.md#L3) documenta copias de PostgreSQL. Ensayar una restauración aislada de aplicación y motor, comprobar vínculos y contar eventos recuperados. Acordar cuántos registros se pueden perder y cuánto tiempo puede durar una interrupción. Medir ambos valores en el ensayo.

## 7. Verificación y orden de trabajo

**Comprobado localmente.** Node 24.11.1. `npm run check` validó ocho archivos. Las 24 pruebas de API, reconocimiento y arranque sin administrador pasaron. También pasó `npm --prefix FrontEnd/faceApp run lint`. Se consultaron las dependencias de ejecución de ambos proyectos. Las pruebas adicionales utilizaron SQLite en memoria, un empleado ficticio y 101 eventos. El CSV se descargó mediante la API local con sesión de prueba. Se verificaron también la búsqueda de la ficha inactiva y el gráfico del rango vacío.

**Límites.** Revisión de código y pruebas locales. Sin acceso a registros reales, pruebas de intrusión, medición de carga, verificación de la cámara, ejecución sobre PostgreSQL o cambios en producción. Las [pruebas opcionales](tests/integration.production.test.js#L4) solo consultan salud y disponibilidad. Las [pruebas del motor](tests/face-recognition.test.js#L23) simulan respuestas. Los resultados locales no demuestran el comportamiento del despliegue.

**Reabrir en la planificación** las garantías de [compensación e idempotencia](TODO.md#L23), [paginación de empleados](TODO.md#L44) y [cobertura de pruebas](TODO.md#L94). También faltan en [OpenAPI](openapi.yaml#L9) operaciones de informes, gestión de fotos, auditoría y estados. Una casilla marcada necesita una prueba que cubra el resultado esperado.

| Orden | Entrega concreta | Verificación de cierre |
|---|---|---|
| 1 | Política de reconocimiento, bajas, privacidad y sesión de kiosco | Con motor simulado, candidato débil, ambiguo, sin vínculo o inactivo produce cero marcas. Una coincidencia válida produce exactamente una y la pantalla muestra a la misma persona. |
| 2 | Consistencia de altas, cambios faciales y reintentos | Con PostgreSQL desechable y motor simulado, probar reintentos concurrentes, fallo de auditoría, borrado pendiente y recuperación. Revisar la vigencia y revocación de sesiones. |
| 3 | Reportes y exportación coherentes | Comparar empleado sin fechas, rango vacío, jornada con dos ingresos y exportación de 101 filas. Validar métricas con el responsable de asistencia. |
| 4 | Preparación operativa | Ejecutar pruebas de navegador, carga y restauración en entorno aislado. Registrar tiempos, errores y resultado de conciliación antes de ampliar el piloto. |
