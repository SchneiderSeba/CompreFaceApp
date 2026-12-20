import axios from 'axios';

// Vite development always calls its local proxy, even if a stale env file names production.
export const API_URL = import.meta.env.DEV || import.meta.env.VITE_API_SAME_ORIGIN === 'true'
  ? '' : (import.meta.env.VITE_API_URL || '');
export const apiPath = (path: `/${string}`) => API_URL+path;
export const api = axios.create({ baseURL: API_URL, withCredentials: true, allowAbsoluteUrls: false, timeout: 20_000 });
export const isApiError = axios.isAxiosError;
let csrfRequest: Promise<string> | null = null;

api.interceptors.request.use(async (request) => {
  if (!['get', 'head', 'options'].includes(request.method?.toLowerCase() || 'get')) {
    if (!csrfRequest) {
      csrfRequest = api.get<{ csrfToken: string }>('/csrf-token')
        .then(({ data }) => {
          if (typeof data.csrfToken !== 'string' || !data.csrfToken) {
            throw new Error('No se pudo verificar la solicitud.');
          }
          return data.csrfToken;
        })
        .finally(() => { csrfRequest = null; });
    }
    request.headers.set('X-CSRF-Token', await csrfRequest);
  }
  return request;
});

export function apiErrorMessage(error:unknown,onUnauthorized:()=>void,fallback='No se pudo completar la operación.') {
  if (!isApiError(error)) return fallback;
  if (error.response?.status===401) onUnauthorized();
  if (error.response?.status===429) return 'Demasiadas solicitudes. Reintentá más tarde.';
  if (error.response?.status && error.response.status<500 && typeof error.response.data?.error==='string') {
    return error.response.data.error;
  }
  return fallback;
}
