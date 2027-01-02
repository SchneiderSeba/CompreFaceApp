import 'dotenv/config';
import { verifyPassword } from './src/admin-password.js';
export { verifyPassword };

if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL?.trim()) {
  throw new Error('DATABASE_URL es obligatoria en producción; SQLite es solo para desarrollo y pruebas.');
}
const database = await import(process.env.DATABASE_URL?.trim()
  ? './database-postgres.js'
  : './database.js');

export const databaseDriver = database.databaseDriver;
export const adminConfiguration = database.adminConfiguration;
export const findAdminByUsername = (...args) => Promise.resolve(database.findAdminByUsername(...args));
export const createSession = (...args) => Promise.resolve(database.createSession(...args));
export const getUserBySession = (...args) => Promise.resolve(database.getUserBySession(...args));
export const refreshSession = (...args) => Promise.resolve(database.refreshSession(...args));
export const deleteSession = (...args) => Promise.resolve(database.deleteSession(...args));
export const createEmployee = (...args) => Promise.resolve(database.createEmployee(...args));
export const createEmployeeWithIdempotency = (...args) => Promise.resolve(database.createEmployeeWithIdempotency(...args));
export const listEmployees = (...args) => Promise.resolve(database.listEmployees(...args));
export const listEmployeesPage = (...args) => Promise.resolve(database.listEmployeesPage(...args));
export const setEmployeeActive = (...args) => Promise.resolve(database.setEmployeeActive(...args));
export const listAuditLogPage = (...args) => Promise.resolve(database.listAuditLogPage(...args));
export const listAuditLog = (...args) => Promise.resolve(database.listAuditLog(...args));
export const getEmployeeBySubject = (...args) => Promise.resolve(database.getEmployeeBySubject(...args));
export const getFaceDiagnostics = (...args) => Promise.resolve(database.getFaceDiagnostics(...args));
export const getEmployeeById = (...args) => Promise.resolve(database.getEmployeeById(...args));
export const updateEmployee = (...args) => Promise.resolve(database.updateEmployee(...args));
export const createCheckIn = (...args) => Promise.resolve(database.createCheckIn(...args));
export const findAttendanceCandidate = (...args) => Promise.resolve(database.findAttendanceCandidate(...args));
export const recordVerifiedCheckIn = (...args) => Promise.resolve(database.recordVerifiedCheckIn(...args));
export const createManualCheckIn = (...args) => Promise.resolve(database.createManualCheckIn(...args));
export const getDashboardStats = (...args) => Promise.resolve(database.attendanceReports.summary(...args));
export const getDashboardReport = getDashboardStats;
export const listCheckIns = (...args) => Promise.resolve(database.attendanceReports.list(...args));
export const exportCheckIns = (...args) => Promise.resolve(database.attendanceReports.export(...args));
export const checkDatabaseConnection = (...args) => Promise.resolve(database.checkDatabaseConnection(...args));
export const closeDatabase = (...args) => Promise.resolve(database.closeDatabase(...args));

export const kioskStore = database.kioskStore;
export const faceOperationStore = database.faceOperationStore;

export const voidCheckIn = (...args) => Promise.resolve(database.voidCheckIn(...args));
