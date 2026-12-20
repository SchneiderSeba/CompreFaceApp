# Privacidad e identidad: condiciones para el piloto supervisado

Este repositorio cambia los controles de aplicación y los valores iniciales de Compose. No modifica instalaciones, vuelve a emitir credenciales, depura el historial de Git ni afirma que se hayan eliminado datos de ningún sistema. No usar la app para nómina, sanciones o acceso físico hasta validar su exactitud, sus procedimientos y sus obligaciones con responsables y asesoría de la jurisdicción aplicable.

## Responsables y acceso

Antes del piloto, definir con la organización por escrito la finalidad y alcance, quién administra terminales y credenciales, quién revisa y rectifica marcaciones, quién aprueba altas y bajas biométricas, quién autoriza borrados y quién custodia copias. Informar al personal con lenguaje claro: uso, conservación, personas con acceso, solicitud de corrección o borrado, canal de consultas y registro alternativo sin biometría. Establecer qué autorización corresponde y documentar su revisión; no suponer que un consentimiento es siempre suficiente en el contexto laboral.

El operador supervisa la sesión de captura. La autorización del dispositivo no prueba presencia ni identidad; no habilitar autoservicio no supervisado sin evaluación independiente de detección de presentación y una vía alternativa. Un empleado puede pedir una marcación supervisada sin foto; un administrador contrasta su identidad con el registro de referencia autorizado, anota un motivo no sensible y verifica el evento. Ante desacuerdo se deriva a revisión humana sin adjudicar una marca biométrica por inferencia. Usar cuentas individuales de administración, restringir el acceso al motor, deshabilitar terminales perdidos y no dejar una sesión de administración abierta en el kiosco.

## Retención por dato y entorno

| Dato | Regla y verificación |
| --- | --- |
| Captura para una marcación | Procesar para decidir, no conservar en el navegador, logs, URLs ni ficheros permanentes. Revisar proxy, aplicación, motor, temporales y telemetría usando solo material sintético en el ensayo. |
| Fotos y referencias de alta | Guardado de fotos desactivado por defecto en Compose; las referencias biométricas siguen siendo datos sensibles. Autorizar únicamente altas necesarias en una colección separada por entorno. Ante baja o retiro, revocar uso en la app, eliminar las referencias correspondientes en el motor y comprobar que ya no pueden consultarse. |
| Marcación y revisión laboral | Conservar el evento mínimo para el fin aprobado. No equiparar su plazo al de una foto. Restringir acceso y exportaciones a personas autorizadas. Separar registro histórico laboral de referencias faciales al gestionar una baja. |
| Copias, exportaciones y cachés | Definir plazo máximo, acceso, cifrado y expiración por sistema antes de incorporar datos reales. Verificar que una restauración no reactive personas dadas de baja; reaplicar los borrados autorizados antes de restablecer acceso. |

No iniciar el piloto real sin plazos aprobados por categoría y un procedimiento de borrado practicado. Inventariar dónde viven los datos en ambos sistemas, volúmenes, restauraciones, registros y copias externas; no asumir que el limpiador de `TempImage` los alcance. Para acreditar un borrado, identificar referencias de forma restringida **antes** de hacer el cambio, verificar ausencia en el motor y aplicación después, revisar imágenes guardadas previamente y exportaciones, registrar fecha, responsable, alcance y resultado sin adjuntar fotos. Si una copia inmutable no permite eliminaciones individuales, restringir su acceso, registrar la fecha de expiración y verificar el procedimiento de restauración. Probar primero con un sujeto ficticio; no ejecutar borrados masivos como ensayo.

## Configuración e historial del repositorio

Se retiraron seis archivos de entorno y dos JPG sin procedencia ni uso validado. Para pruebas usar imágenes sintéticas sin personas identificables y fixtures ficticios, fuera del repositorio si no es necesario versionarlos. Los archivos retirados siguen accesibles en historial, clones, bifurcaciones o copias. Revisar dónde se usaron los valores antiguos y rotar o revocar los que se hayan desplegado, incluidos motor, base, correo y credenciales relacionadas, por sus responsables. Confirmar que los valores anteriores ya no otorgan acceso, revisar el historial de accesos y custodiar la evidencia. No asumir que ignorar un archivo o reescribir Git revoca un secreto. La decisión de purgar historial o copias se coordina aparte; no reescribir ramas compartidas unilateralmente.

## Validación antes de usar capturas reales

1. En un entorno separado, probar autorización y revocación del kiosco, rechazo de capturas sin decisión, baja concurrente, discrepancias del vínculo y registro alternativo; cotejar el evento guardado con la decisión presentada. Comprobar que refrescar, volver o esperar no recupera datos del empleado anterior.
2. Fijar metas de aceptación incorrecta y rechazo legítimo por separado antes de calibrar. Usar capturas representativas de tablets autorizadas, iluminación y turno, con las autorizaciones y condiciones del piloto. Conservar registro agregado, no un banco informal de fotos. Separar muestras usadas para ajustar el umbral de las usadas para validarlo; documentar volumen, tipo de error, condiciones y límites sin datos identificatorios.
3. Probar retención y borrado en aplicación, motor y copia restaurada; medir latencia y comprobar que el piloto tiene siempre un método alternativo operativo. Mantener el uso supervisado hasta revisar resultados con los responsables. La [referencia técnica del NIST sobre biometría](https://pages.nist.gov/800-63-4/sp800-63b.html#biometrics) no sustituye la evaluación del dispositivo ni la revisión laboral y de privacidad.
