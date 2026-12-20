import axios from 'axios';

export const API_URL = import.meta.env.VITE_API_SAME_ORIGIN === 'true' ? '' : (import.meta.env.VITE_API_URL || '');
export const api = axios.create({ baseURL: API_URL, withCredentials: true, timeout: 20_000 });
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

export function fileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error());
    reader.onerror = reader.onabort = () => reject(new Error());
    reader.readAsDataURL(file);
  });
}
