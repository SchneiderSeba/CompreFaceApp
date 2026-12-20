import { AppError } from './http-errors.js';

// Optional local facial link. Old provider subjects are preserved; generated CSV
// placeholders aren't treated as provider links for new employees.
export const attendanceRuleVersion = 'facial-unambiguous-v1';
export const assertAttendanceScores = (...scores) => {
  if (scores.some(value => value != null && (!Number.isFinite(value) || value < 0 || value > 1))) {
    throw new AppError('INVALID_ATTENDANCE_SCORE', 'Probabilidad de marcación inválida.', 400);
  }
};

export function auditView(row, createdAt) {
  return {
    id: Number(row.id), action: row.action, entityType: row.entity_type,
    entityId: row.entity_id == null ? null : Number(row.entity_id),
    actor: row.actor_user_id == null ? null : {
      id: Number(row.actor_user_id), displayName: row.actor_name ?? null
    },
    details: typeof row.details === 'string' ? JSON.parse(row.details) : (row.details ?? {}),
    createdAt
  };
}

export const validAdjustmentReason = reason => typeof reason === 'string' &&
  reason.length > 0 && reason.length <= 240 && !/[\p{C}]/u.test(reason);
