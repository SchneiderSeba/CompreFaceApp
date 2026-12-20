import { useCallback, useEffect, useRef, useState } from 'react';
import {api,apiErrorMessage,isApiError} from '../api';
import {readLocalFile} from '../localFiles';
import './AddManually.css';
import type { CaptureResponse, Employee } from '../types';

interface AddManuallyProps {
  onUnauthorized: () => void;
  onEmployeeCreated?: (employee: Employee) => void;
  showEmployeeList?: boolean;
}

export const AddManually: React.FC<AddManuallyProps> = ({
  onUnauthorized,
  onEmployeeCreated,
  showEmployeeList = true
}) => {
  const [name, setName] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [image, setImage] = useState('');
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [result, setResult] = useState<CaptureResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const attempt = useRef<string | null>(null);
  const reading=useRef(0);
  const [readingFile,setReadingFile]=useState(false);
  const [loading, setLoading] = useState(false);

  const handleApiError=useCallback((error:unknown)=>apiErrorMessage(error,onUnauthorized),[onUnauthorized]);

  const loadEmployees = useCallback(async () => {
    try {
      const response = await api.get<{ employees: Employee[] }>(`/api/employees`, {
        withCredentials: true
      });
      setEmployees(response.data.employees);
    } catch (unknownError) {
      setError(handleApiError(unknownError));
    }
  }, [handleApiError]);

  useEffect(() => {
    if (showEmployeeList) void loadEmployees();
  }, [loadEmployees, showEmployeeList]);

  const handleFile = async (file?: File) => {
    attempt.current = null;
    setResult(null);
    setError(null);
    setImage('');
    const seq=++reading.current;
    setReadingFile(Boolean(file));
    if (!file) return;
    try {
      const encoded=await readLocalFile(file,'image');
      if (reading.current===seq) setImage(encoded);
    } catch (error) {
      if (reading.current===seq) setError(error instanceof Error ? error.message : 'No se pudo leer la imagen.');
    } finally { if (reading.current===seq) setReadingFile(false); }
  };

  const submitEmployee = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy.current || readingFile || !image) return;
    busy.current = true;
    attempt.current ??= crypto.randomUUID();
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const response = await api.post<CaptureResponse>(`/api/employees`, {
        name,
        employeeCode,
        image
      }, { headers: { 'Idempotency-Key': attempt.current } });
      attempt.current = null;
      setResult(response.data);
      setName('');
      setEmployeeCode('');
      setImage('');
      if (response.data.employee) onEmployeeCreated?.(response.data.employee);
      if (showEmployeeList) await loadEmployees();
    } catch (unknownError) {
      setError(isApiError(unknownError) && unknownError.response?.status === 409
        ? 'Revisá el legajo y Diagnóstico facial antes de volver a enviar.' : handleApiError(unknownError));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  };

  return (
    <section className="manual-section" aria-labelledby="manual-title">
      <div className="manual-heading">
        <div>
          <p className="eyebrow">Administración</p>
          <h2 id="manual-title">Agregar persona manualmente</h2>
        </div>
        <span className="admin-badge">Solo admin</span>
      </div>

      <div className="manual-grid">
        <form className="employee-form" onSubmit={submitEmployee}>
          <label>
            Nombre completo
            <input value={name} disabled={loading} onChange={(event) => { attempt.current = null; setName(event.target.value); }} required maxLength={120} />
          </label>
          <label>
            Legajo
            <input
              value={employeeCode}
              disabled={loading} onChange={(event) => { attempt.current = null; setEmployeeCode(event.target.value.toUpperCase()); }}
              placeholder="EMP-001"
              pattern={"[A-Za-z0-9_\\-]{2,32}"}
              required
            />
          </label>
          <label className="file-field">
            Foto de referencia
            <input
              type="file"
              disabled={loading}
              accept="image/jpeg,image/png"
              onChange={(event) => void handleFile(event.target.files?.[0])}
              required={!image}
            />
          </label>

          {image && <img className="manual-preview" src={image} alt="Vista previa de la persona" />}
          {error && <p className="form-message form-message--error">{error}</p>}
          {result && (
            <p className="form-message form-message--success">
              {result.name} ({result.employeeCode}) fue agregado correctamente.
            </p>
          )}

          <button className="primary-action" disabled={loading || readingFile || !name.trim() || !employeeCode.trim() || !image}>
            {loading ? 'Guardando…' : 'Agregar empleado'}
          </button>
        </form>

        {showEmployeeList && <div className="employee-list-panel">
          <div className="employee-list-heading">
            <h3>Empleados registrados</h3>
            <span>{employees.length}</span>
          </div>
          {employees.length === 0 ? (
            <p className="empty-employees">Todavía no hay empleados registrados en esta base.</p>
          ) : (
            <ul className="employee-list">
              {employees.map((employee) => (
                <li key={employee.id}>
                  <span className="employee-avatar">{employee.displayName.charAt(0).toUpperCase()}</span>
                  <span>
                    <strong>{employee.displayName}</strong>
                    <small>{employee.employeeCode}</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>}
      </div>
    </section>
  );
};
