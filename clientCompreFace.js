import 'dotenv/config';

function configuredEndpoint() {
  const configuredUrl = process.env.COMPREFACE_URL?.trim()
    || (process.env.NODE_ENV === 'production' ? '' : 'http://127.0.0.1');
  if (!configuredUrl) return null;
  let parsedUrl;
  try { parsedUrl = new URL(configuredUrl); }
  catch { throw new Error('COMPREFACE_URL debe ser una URL válida'); }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password ||
      parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash) {
    throw new Error('COMPREFACE_URL debe indicar el origen del motor, sin credenciales ni ruta');
  }
  const port = Number(process.env.COMPREFACE_PORT || parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 8000));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMPREFACE_PORT debe ser un puerto válido');
  return `${parsedUrl.protocol}//${parsedUrl.hostname}:${port}`;
}

export const compreFaceBaseUrl = configuredEndpoint();
