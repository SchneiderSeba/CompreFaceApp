
interface FaceItem {
  name: string
  image_id: string
  subject: string | null
  image: string
}

export interface CaptureResponse {
  name: string
  employeeCode: string
  image_id: string
  employee?: Employee
}

export interface RecognitionSubject {
  subject: string
  similarity?: number
  displayName?: string
  employeeCode?: string
}

export interface AuthUser {
  id: number
  username: string | null
  displayName: string
  role: 'admin' | 'employee'
}

export interface Employee {
  id: number
  displayName: string
  employeeCode: string
  role: 'employee'
  active?: boolean
  comprefaceSubject: string | null
  comprefaceImageId: string | null
  createdAt: string
  updatedAt: string
  checkInCount: number
  lastCheckInAt: string | null
}

export interface FaceDiagnostic {
  employee: Employee
  subject: string
  imageId: string | null
  synchronization: 'registered' | 'pending' | 'verified' | 'desynchronized'
}

export interface AttendanceReport {
  employeeActivity: Array<{
    employeeId: number
    displayName: string
    employeeCode: string
    count: number
    lastCheckInAt: string | null
  }>
  report: {
    firstEntries: number
    lateCheckIns: number
    withCheckIn: number
    withoutCheckIn: number
    eligibleEmployees: number
    checkIns: number
    workdayStart: string
    period: { from: string; to: string; type: 'day' | 'week' | 'month' | 'range'; timeZone: string; asOf: string }
    chart: Array<{ day: string; count: number }>
  }
  checkIns: CheckInPage
}

export interface CheckInPage {
  page: number
  pageSize: number
  total: number
  items: Array<{
    id: number
    checkedInAt: string
    similarity: number | null
    detectionProbability: number | null
    method?: 'face' | 'manual' | null
    employeeId: number
    displayName: string
    employeeCode: string
  }>
}

export interface CheckIn {
  id: number
  employeeId: number
  similarity: number | null
  detectionProbability: number | null
  checkedInAt: string
}

export interface RecognitionResponse {
  status: 'accepted'
  firstName?: string | null
  occurredAt: string
  eventRef: string | number
}

export type { FaceItem }

export interface FaceOperation {
  id: string
  employeeId: number | null
  kind: 'enroll' | 'replace' | 'remove'
  status: 'uploading' | 'uncertain' | 'cleanup_pending' | 'orphan_watch' | 'complete' | 'failed'
  attempts: number
  updatedAt: string
  errorCode: string | null
}
