import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { faceOperationSchema, legacyReferenceSchema } from './face-operation-store.js';

export async function migratePostgres(client, legacyDatabasePath) {
  await client.query('SELECT pg_advisory_xact_lock(1178682181, 1802072180)');
  await createSchema(client);
  await applySchemaMigrations(client);
  await migrateLegacySqlite(client,legacyDatabasePath);
}

async function createSchema(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT UNIQUE,
      password_hash TEXT,
      display_name TEXT NOT NULL,
      employee_code TEXT UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
      compreface_subject TEXT UNIQUE,
      compreface_image_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (
        (role = 'admin' AND username IS NOT NULL AND password_hash IS NOT NULL)
        OR (role = 'employee' AND password_hash IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS empleados (
      id BIGSERIAL PRIMARY KEY,
      nombre_completo TEXT NOT NULL,
      legajo TEXT NOT NULL UNIQUE,
      compreface_subject TEXT NOT NULL UNIQUE,
      compreface_image_id TEXT,
      idempotency_key TEXT UNIQUE,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      created_by BIGINT REFERENCES users(id),
      updated_by BIGINT REFERENCES users(id),
      deactivated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS check_ins (
      id BIGSERIAL PRIMARY KEY,
      empleado_id BIGINT NOT NULL REFERENCES empleados(id) ON DELETE CASCADE,
      similarity DOUBLE PRECISION,
      detection_probability DOUBLE PRECISION,
      idempotency_key TEXT UNIQUE,
      checked_in_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS migration_history (
      migration_key TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      details JSONB
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id BIGINT REFERENCES users(id),
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id BIGINT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_check_ins_empleado_id ON check_ins(empleado_id);
    CREATE INDEX IF NOT EXISTS idx_check_ins_checked_in_at ON check_ins(checked_in_at);
  `);
}

async function applySchemaMigrations(client) {
  const migrations = [
    ['schema_v2_idempotency', async (client) => {
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS idempotency_key TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS idempotency_key TEXT');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_empleados_idempotency_key ON empleados(idempotency_key) WHERE idempotency_key IS NOT NULL');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_idempotency_key ON check_ins(idempotency_key) WHERE idempotency_key IS NOT NULL');
    }],
    ['schema_v3_subject_diagnostics', async (client) => {
      await client.query('CREATE INDEX IF NOT EXISTS idx_empleados_compreface_subject ON empleados(compreface_subject)');
    }],
    ['schema_v4_employee_lifecycle_audit', async (client) => {
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS activo BOOLEAN NOT NULL DEFAULT TRUE');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS created_by BIGINT REFERENCES users(id)');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS updated_by BIGINT REFERENCES users(id)');
      await client.query('ALTER TABLE empleados ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ');
      await client.query('CREATE TABLE IF NOT EXISTS audit_log (id BIGSERIAL PRIMARY KEY, actor_user_id BIGINT REFERENCES users(id), action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id BIGINT, details JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at)');
    }],
    ['schema_v6_admin_session_deadlines', async (client) => {
      await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS absolute_expires_at BIGINT');
      await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_id TEXT');
      await client.query('DELETE FROM sessions WHERE absolute_expires_at IS NULL OR session_id IS NULL');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id)');
      await client.query(`
        CREATE TABLE IF NOT EXISTS retired_admin_tokens (
          token_hash TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS idx_retired_admin_tokens_session ON retired_admin_tokens(session_id)');
    }],
    ['schema_v8_report_order', async (client) => {
      await client.query('CREATE INDEX IF NOT EXISTS idx_check_ins_report_order ON check_ins(checked_in_at DESC,id DESC)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_check_ins_report_employee ON check_ins(empleado_id,checked_in_at DESC,id DESC)');
    }],
    ['schema_v7_face_operations', async (client) => {
      await client.query(faceOperationSchema);
    }],
    ['schema_v5_attendance_identity', async (client) => {
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS method TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS manual_reason TEXT');
      await client.query('ALTER TABLE check_ins ADD COLUMN IF NOT EXISTS event_ref TEXT');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_check_ins_event_ref ON check_ins(event_ref) WHERE event_ref IS NOT NULL');
    }],
    ['schema_v9_data_integrity', async (client) => {
      // A collision isn't proof that either credential is safe to remove.
      const duplicateNames = await client.query(`SELECT 1 FROM users WHERE username IS NOT NULL
        GROUP BY LOWER(username) HAVING COUNT(*)>1 LIMIT 1`);
      if (duplicateNames.rowCount) throw new Error('Migración detenida: hay usuarios con nombres equivalentes. Revisá las cuentas existentes.');
      await client.query("CREATE UNIQUE INDEX users_username_folded ON users (LOWER(username)) WHERE username IS NOT NULL");
      await client.query(`
        ALTER TABLE empleados ALTER COLUMN compreface_subject DROP NOT NULL;
        UPDATE empleados SET deactivated_at=NULL WHERE activo AND deactivated_at IS NOT NULL;
        UPDATE empleados SET deactivated_at=updated_at WHERE NOT activo AND deactivated_at IS NULL;
        ALTER TABLE empleados ADD CONSTRAINT employee_active_timestamp
          CHECK (activo = (deactivated_at IS NULL));
        ALTER TABLE empleados ADD CONSTRAINT employee_face_pair
          CHECK (compreface_image_id IS NULL OR NULLIF(compreface_subject,'') IS NOT NULL) NOT VALID;
        ALTER TABLE check_ins DROP CONSTRAINT check_ins_empleado_id_fkey;
        ALTER TABLE check_ins ADD CONSTRAINT check_ins_empleado_id_fkey FOREIGN KEY(empleado_id) REFERENCES empleados(id) ON DELETE RESTRICT;
        ALTER TABLE check_ins ADD COLUMN kiosk_id TEXT, ADD COLUMN rule_version TEXT;
        ALTER TABLE check_ins ADD CONSTRAINT check_ins_scores_range CHECK (
          (similarity IS NULL OR similarity BETWEEN 0 AND 1) AND
          (detection_probability IS NULL OR detection_probability BETWEEN 0 AND 1)) NOT VALID;
        CREATE TABLE attendance_voids (
          check_in_id BIGINT PRIMARY KEY REFERENCES check_ins(id) ON DELETE RESTRICT,
          actor_user_id BIGINT NOT NULL REFERENCES users(id),
          reason TEXT NOT NULL CHECK (LENGTH(reason) BETWEEN 1 AND 240),
          created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp())
        );
        CREATE INDEX idx_audit_log_entity_recent ON audit_log(entity_type,entity_id,created_at DESC,id DESC);
        DROP INDEX IF EXISTS idx_empleados_compreface_subject;
      `);
      // Old installations may only have the partial index. Drop only the named
      // migration index when an independent full UNIQUE constraint exists.
      for (const table of ['empleados','check_ins']) {
        const {rowCount} = await client.query(`SELECT 1 FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND c.conkey=ARRAY[a.attnum]
          WHERE c.conrelid=$1::regclass AND c.contype='u' AND a.attname='idempotency_key'`,[table]);
        if (rowCount) await client.query(`DROP INDEX IF EXISTS idx_${table}_idempotency_key`);
      }
      const {rows:[legacyUsers]} = await client.query(`
        SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM empleados e WHERE e.legajo=u.employee_code
            AND e.compreface_subject IS NOT DISTINCT FROM u.compreface_subject
            AND e.compreface_image_id IS NOT DISTINCT FROM u.compreface_image_id))::int AS matching
        FROM users u WHERE role='employee'
      `);
      return {legacyUsers:{matching:legacyUsers.matching,requiresReview:legacyUsers.total-legacyUsers.matching}};
    }],
    ['schema_v10_legacy_face_review', async client=>{await client.query(legacyReferenceSchema); }]
  ];
  for (const [migrationKey, apply] of migrations) {
    const existing = await client.query('SELECT 1 FROM migration_history WHERE migration_key = $1 LIMIT 1', [migrationKey]);
    if (existing.rowCount) continue;
    const details = await apply(client);
    await client.query('INSERT INTO migration_history (migration_key, details) VALUES ($1, $2)', [migrationKey, JSON.stringify({version:migrationKey,...details})]);
  }
}

function sqliteTableExists(legacy, tableName) {
  return Boolean(legacy.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1
  `).get(tableName));
}

async function migrateLegacySqlite(client, legacyDatabasePath) {
  if (legacyDatabasePath === ':memory:' || !fs.existsSync(legacyDatabasePath)) return;
  const migrated = await client.query(
    "SELECT 1 FROM migration_history WHERE migration_key IN ('legacy_sqlite_v1','legacy_sqlite_v2')"
  );
  if (migrated.rowCount) return;

  await client.query('LOCK TABLE empleados,check_ins IN SHARE ROW EXCLUSIVE MODE');
  const legacy = new DatabaseSync(legacyDatabasePath, { readOnly: true });
  const counts = { employees: {inserted:0, skipped:0, ambiguous:0}, checkIns: {inserted:0, skipped:0, ambiguous:0} };
  try {
    legacy.exec('BEGIN');
    if (sqliteTableExists(legacy,'attendance_voids') && legacy.prepare('SELECT 1 FROM attendance_voids LIMIT 1').get()) {
      throw new Error('La fuente SQLite contiene ajustes de asistencia. Deben migrarse junto con la auditoría mediante un procedimiento validado.');
    }
    if (sqliteTableExists(legacy,'legacy_face_references') && legacy.prepare('SELECT 1 FROM legacy_face_references LIMIT 1').get()) {
      throw new Error('La fuente SQLite contiene referencias faciales históricas. Deben migrarse junto con la auditoría mediante un procedimiento validado.');
    }
    const employees = sqliteTableExists(legacy,'empleados') ? legacy.prepare('SELECT * FROM empleados ORDER BY id').all() : [];
    const marks = sqliteTableExists(legacy,'check_ins') ? legacy.prepare('SELECT * FROM check_ins ORDER BY id').all() : [];
    const employeeIdMap = new Map();
    const ambiguous = new Set();
    for (const employee of employees) {
      const {id, nombre_completo:name, legajo:code, compreface_subject:subject, compreface_image_id:image} = employee;
      if (!name || !code || (!subject && image)) { counts.employees.ambiguous++; ambiguous.add(id); continue; }
      const active = employee.activo !== 0;
      const {rows: matches} = await client.query(
        'SELECT id,legajo,compreface_subject,compreface_image_id,activo FROM empleados WHERE id=$1 OR legajo=$2 OR compreface_subject=$3',
        [id,code,subject]);
      if (matches.length) {
        const [match] = matches;
        if (matches.length === 1 && match.legajo === code && match.compreface_subject === subject && match.compreface_image_id === image && match.activo === active &&
            (subject != null || Number(match.id) === id)) {
          employeeIdMap.set(id,match.id);
          counts.employees.skipped++;
        } else { ambiguous.add(id); counts.employees.ambiguous++; }
        continue;
      }
      const updated = employee.updated_at || employee.created_at;
      await client.query(`INSERT INTO empleados(id,nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,activo,deactivated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,name,code,subject,image,employee.created_at,updated,active,
        active ? null : employee.deactivated_at || updated]);
      employeeIdMap.set(id,id);
      counts.employees.inserted++;
    }
    for (const mark of marks) {
      const employeeId = employeeIdMap.get(mark.empleado_id);
      if (!employeeId) { counts.checkIns[ambiguous.has(mark.empleado_id) ? 'ambiguous' : 'skipped']++; continue; }
      const {id,similarity,detection_probability:probability,checked_in_at:instant,
        method=null, manual_reason=null,event_ref=null,idempotency_key=null,kiosk_id=null,rule_version=null} = mark;
      if ([similarity,probability].some(value => value!=null && (!Number.isFinite(value) || value<0 || value>1))) {
        counts.checkIns.ambiguous++; continue;
      }
      const {rowCount} = await client.query(`INSERT INTO check_ins
        (id,empleado_id,similarity,detection_probability,checked_in_at,method,manual_reason,event_ref,idempotency_key,kiosk_id,rule_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [id,employeeId,similarity,probability,instant,method,manual_reason,event_ref,idempotency_key,kiosk_id,rule_version]);
      if (rowCount) counts.checkIns.inserted++;
      else {
        const exact = await client.query(`SELECT 1 FROM check_ins WHERE id=$1 AND empleado_id=$2 AND checked_in_at=$3
          AND similarity IS NOT DISTINCT FROM $4 AND detection_probability IS NOT DISTINCT FROM $5
          AND method IS NOT DISTINCT FROM $6 AND event_ref IS NOT DISTINCT FROM $7 AND idempotency_key IS NOT DISTINCT FROM $8
          AND manual_reason IS NOT DISTINCT FROM $9 AND kiosk_id IS NOT DISTINCT FROM $10 AND rule_version IS NOT DISTINCT FROM $11`,
          [id,employeeId,instant,similarity,probability,method,event_ref,idempotency_key,manual_reason,kiosk_id,rule_version]);
        counts.checkIns[exact.rowCount ? 'skipped' : 'ambiguous']++;
      }
    }

    for (const table of ['empleados','check_ins']) {
      if (!counts[table==='empleados' ? 'employees' : 'checkIns'].inserted) continue;
      await client.query(`SELECT setval(pg_get_serial_sequence('${table}','id'),
        GREATEST((SELECT last_value FROM ${table}_id_seq),(SELECT MAX(id) FROM ${table})))`);
    }
    await client.query('INSERT INTO migration_history(migration_key,details) VALUES ($1,$2)',
      ['legacy_sqlite_v2', JSON.stringify(counts)]);
    console.log('Migración SQLite → PostgreSQL:',JSON.stringify(counts));
  } finally { legacy.close(); }
}

