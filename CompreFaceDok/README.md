# CompreFace: configuración local y privada

El motor y su base de rostros son independientes de la aplicación de asistencia. El motor solo debe ser accesible desde el backend autorizado y desde una red de administración restringida. No publicar el puerto 8000 en Internet ni distribuir la clave del motor al navegador.

1. Elegir este directorio (motor por defecto) o una variante de [custom-builds](custom-builds/README.md).
2. Copiar `.env.example` a `.env` en ese directorio. Completar `postgres_password` con un valor único y mantener el archivo fuera de Git y con permisos limitados (por ejemplo `chmod 600 .env` en Linux). Mantener correo deshabilitado si no hace falta.
3. Ejecutar `docker compose config --quiet` y luego `docker compose up -d`. Evitar imprimir el resultado expandido de `docker compose config`, que incluye la contraseña.
4. Por defecto, la interfaz escucha en `127.0.0.1:8000`. Si otro host necesita llegar al motor, usar red privada o proxy con control de acceso; configurar `compreface_bind_host` solo en una interfaz privada y validar el firewall. Las conexiones entre hosts deben protegerse en tránsito.

En el [motor 1.2.0](https://github.com/exadel-inc/CompreFace/releases/tag/v1.2.0), `save_images_to_db=false` deshabilita el guardado de fotos de referencia en la configuración del proveedor. **No elimina datos históricos ni impide que se guarden las representaciones biométricas** necesarias para reconocer. El [contrato de la API](https://github.com/exadel-inc/CompreFace/blob/v1.2.0/docs/Rest-API-description.md#add-an-example-of-a-subject) distingue la foto de la referencia que se calcula a partir de ella. Comprobar el valor efectivo y la retención del motor en un entorno desechable y después en el VPS antes de usar datos reales.

La contraseña de `.env` inicializa volúmenes recién creados; sobre un volumen existente, editar el archivo **no rota** la contraseña de su usuario. Proceder con un cambio coordinado y una prueba de conectividad, sin borrar el volumen. Ver [operación y privacidad del piloto](../PRIVACIDAD_PILOTO.md).

Se retiró la variante solo Dockerfile que incorporaba credenciales al build y guardaba fotos por defecto. Si se utilizó esa imagen, también hay que revisar sus tags, capas, cachés y registros de imágenes; usar Compose para instalaciones nuevas.
