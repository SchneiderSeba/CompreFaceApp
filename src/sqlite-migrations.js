export function migrateSqlite(database, configuredPath) {
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
  if (configuredPath !== ':memory:') {
    database.exec('PRAGMA journal_mode = WAL');
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      password_hash TEXT,
      display_name TEXT NOT NULL,
      employee_code TEXT UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
      compreface_subject TEXT UNIQUE,
      compreface_image_id TEXT,
      activo INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER,
      updated_by INTEGER,
      deactivated_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (
        (role = 'admin' AND username IS NOT NULL AND password_hash IS NOT NULL)
        OR
        (role = 'employee' AND password_hash IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS empleados (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre_completo TEXT NOT NULL,
      legajo TEXT NOT NULL UNIQUE,
      compreface_subject TEXT NOT NULL UNIQUE,
      compreface_image_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS check_ins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      empleado_id INTEGER NOT NULL REFERENCES empleados(id) ON DELETE CASCADE,
      similarity REAL,
      detection_probability REAL,
      checked_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_check_ins_empleado_id ON check_ins(empleado_id);
    CREATE INDEX IF NOT EXISTS idx_check_ins_checked_in_at ON check_ins(checked_in_at);
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id INTEGER,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // The previous schema had no evidence of an absolute issuance deadline.
  database.exec('BEGIN IMMEDIATE');
  try {
    const sessionColumns = database.prepare('PRAGMA table_info(sessions)').all();
    if (!sessionColumns.some(({ name }) => name === 'absolute_expires_at')) {
      database.exec('ALTER TABLE sessions ADD COLUMN absolute_expires_at INTEGER');
      database.exec('DELETE FROM sessions');
    }
    if (!sessionColumns.some(({ name }) => name === 'session_id')) {
      database.exec('ALTER TABLE sessions ADD COLUMN session_id TEXT');
    }
    database.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
      CREATE TABLE IF NOT EXISTS retired_admin_tokens (
        token_hash TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_retired_admin_tokens_session ON retired_admin_tokens(session_id);
    `);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }

  // A rebuild changes SQLite foreign keys and nullability without deleting data.
  database.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    const columns = table => new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
    const addMissing = (table, desired) => {
      const present = columns(table);
      for (const [name,type] of desired) if (!present.has(name)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    addMissing('users',[['activo','INTEGER NOT NULL DEFAULT 1'],['deactivated_at','TEXT']]);
    addMissing('empleados',[['activo','INTEGER NOT NULL DEFAULT 1'],['created_by','INTEGER'],['updated_by','INTEGER'],
      ['deactivated_at','TEXT'],['idempotency_key','TEXT']]);
    addMissing('check_ins',['idempotency_key','method','manual_reason','event_ref','kiosk_id','rule_version'].map(name=>[name,'TEXT']));
    database.exec('CREATE TABLE IF NOT EXISTS migration_history(migration_key TEXT PRIMARY KEY, details TEXT NOT NULL)');
    const version = database.prepare('SELECT 1 FROM migration_history WHERE migration_key=?');
    const applied = database.prepare('INSERT INTO migration_history(migration_key,details) VALUES (?,?)');
    if (!version.get('schema_v9_data_integrity')) {
      const staff=['id','nombre_completo','legajo','compreface_subject','compreface_image_id','created_at','updated_at','activo',
        'created_by','updated_by','deactivated_at','idempotency_key'];
      const marks=['id','empleado_id','similarity','detection_probability','checked_in_at','idempotency_key',
        'method','manual_reason','event_ref','kiosk_id','rule_version'];
      for (const [table, expected] of [['empleados',staff],['check_ins',marks]]) {
        if ([...columns(table)].some(name=>!expected.includes(name))) throw new Error('SQLite: esquema heredado no reconocido; migración cancelada.');
      }
      const sequences = database.prepare("SELECT name,seq FROM sqlite_sequence WHERE name IN ('empleados','check_ins')").all();
      database.exec(`
        CREATE UNIQUE INDEX users_username_folded ON users(LOWER(username)) WHERE username IS NOT NULL;
        CREATE TABLE empleados_v9 (
          id INTEGER PRIMARY KEY AUTOINCREMENT, nombre_completo TEXT NOT NULL, legajo TEXT NOT NULL UNIQUE,
          compreface_subject TEXT UNIQUE, compreface_image_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          activo INTEGER NOT NULL DEFAULT 1,created_by INTEGER,updated_by INTEGER,deactivated_at TEXT,
          idempotency_key TEXT UNIQUE,
          CHECK(activo IN (0,1) AND activo=(deactivated_at IS NULL))
        );
        INSERT INTO empleados_v9(${staff.join(',')})
          SELECT id,nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,
            CASE WHEN activo=0 THEN 0 ELSE 1 END,created_by,updated_by,
            CASE WHEN activo=0 THEN COALESCE(deactivated_at,updated_at) ELSE NULL END,idempotency_key FROM empleados;
        CREATE TABLE check_ins_v9 (
          id INTEGER PRIMARY KEY AUTOINCREMENT, empleado_id INTEGER NOT NULL REFERENCES empleados(id) ON DELETE RESTRICT,
          similarity REAL,detection_probability REAL,checked_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          idempotency_key TEXT UNIQUE,method TEXT,manual_reason TEXT,event_ref TEXT UNIQUE,kiosk_id TEXT,rule_version TEXT
        );
        INSERT INTO check_ins_v9(${marks.join(',')}) SELECT ${marks.join(',')} FROM check_ins;
        DROP TABLE check_ins;
        DROP TABLE empleados;
        ALTER TABLE empleados_v9 RENAME TO empleados;
        ALTER TABLE check_ins_v9 RENAME TO check_ins;
        CREATE TABLE attendance_voids (
          check_in_id INTEGER PRIMARY KEY REFERENCES check_ins(id) ON DELETE RESTRICT,
          actor_user_id INTEGER NOT NULL REFERENCES users(id),
          reason TEXT NOT NULL CHECK (LENGTH(reason) BETWEEN 1 AND 240),
          created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_audit_log_entity_recent ON audit_log(entity_type,entity_id,created_at DESC,id DESC);
      `);
      for (const row of sequences) {
        const updated=database.prepare('UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name=?').run(row.seq,row.name);
        if (!updated.changes) database.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(row.name,row.seq);
      }
      // Historical scores are kept as evidence; validate new writes and score edits.
      for (const event of ['INSERT','UPDATE OF similarity,detection_probability']) database.exec(`
        CREATE TRIGGER check_in_score_${event.split(' ')[0].toLowerCase()} BEFORE ${event} ON check_ins
        WHEN (NEW.similarity IS NOT NULL AND NEW.similarity NOT BETWEEN 0 AND 1) OR
             (NEW.detection_probability IS NOT NULL AND NEW.detection_probability NOT BETWEEN 0 AND 1)
        BEGIN SELECT RAISE(ABORT,'invalid attendance score'); END;
      `);
      for (const event of ['INSERT','UPDATE OF compreface_subject,compreface_image_id']) database.exec(`
        CREATE TRIGGER employee_face_${event.split(' ')[0].toLowerCase()} BEFORE ${event} ON empleados
        WHEN NEW.compreface_image_id IS NOT NULL AND NULLIF(NEW.compreface_subject,'') IS NULL
        BEGIN SELECT RAISE(ABORT,'invalid facial reference'); END;
      `);
      applied.run('schema_v9_data_integrity','{}');
    }
    if (!version.get('legacy_users_v2')) {
      const counts={inserted:0,skipped:0,ambiguous:0};
      for (const row of database.prepare("SELECT * FROM users WHERE role='employee' ORDER BY id").all()) {
        if (!row.employee_code || (!row.compreface_subject && row.compreface_image_id)) { counts.ambiguous++; continue; }
        const matches=database.prepare('SELECT legajo,compreface_subject FROM empleados WHERE legajo=? OR compreface_subject=?')
          .all(row.employee_code,row.compreface_subject);
        if (matches.length) {
          counts[matches.length===1 && matches[0].legajo===row.employee_code &&
            matches[0].compreface_subject===row.compreface_subject ? 'skipped' : 'ambiguous']++;
          continue;
        }
        database.prepare(`INSERT INTO empleados(nombre_completo,legajo,compreface_subject,compreface_image_id,created_at,updated_at,activo,deactivated_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(row.display_name,row.employee_code,row.compreface_subject,row.compreface_image_id,row.created_at,row.created_at,
          row.activo === 0 ? 0 : 1,row.activo === 0 ? row.deactivated_at || row.created_at : null);
        counts.inserted++;
      }
      applied.run('legacy_users_v2',JSON.stringify(counts));
    }
    if (database.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite: existen referencias huérfanas; migración cancelada.');
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally { database.exec('PRAGMA foreign_keys=ON'); }

}
