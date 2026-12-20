import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import pg from 'pg';

function start(databasePath, url='') {
  return new Promise((resolve,reject) => {
    const child=spawn(process.execPath,['--input-type=module','-e',
      "const db=await import('./database-provider.js'); await db.closeDatabase();"], {
      env:{...process.env,DATABASE_PATH:databasePath,DATABASE_URL:url,ADMIN_USERNAME:'Test-Admin',
        ADMIN_PASSWORD:'synthetic-admin-credential',NODE_USE_ENV_PROXY:'0'}
    });
    let logs='';
    child.stdout.on('data', x=>{ logs+=x; });
    child.stderr.on('data', x=>{ logs+=x; });
    child.on('error',reject);
    child.on('exit',code=>code===0 ? resolve(logs) : reject(new Error(logs)));
  });
}

function legacy(path) {
  const db=new DatabaseSync(path);
  db.exec(`CREATE TABLE empleados (id INTEGER PRIMARY KEY AUTOINCREMENT,nombre_completo TEXT NOT NULL,legajo TEXT NOT NULL UNIQUE,
    compreface_subject TEXT NOT NULL UNIQUE,compreface_image_id TEXT,activo INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE check_ins (id INTEGER PRIMARY KEY AUTOINCREMENT,empleado_id INTEGER NOT NULL REFERENCES empleados(id) ON DELETE CASCADE,
      similarity REAL,detection_probability REAL,checked_in_at TEXT NOT NULL);
    INSERT INTO empleados VALUES (7,'Synthetic Former','T-07','old_link','fixture-image',0,'2026-01-01','2026-04-04');
    INSERT INTO check_ins VALUES (12,7,0.9,0.99,'2026-02-01');
    INSERT INTO check_ins VALUES (45,7,0.9,0.99,'2026-02-01');
    DELETE FROM check_ins WHERE id=45;`);
  db.close();
}

test('SQLite upgrades an inactive legacy employee without relinking, preserves sequence and prevents cascade', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cf-model-sqlite-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'old.sqlite');
  legacy(path);
  await Promise.all([start(path),start(path)]);
  const db=new DatabaseSync(path);
  t.after(()=>db.close());
  const staff=db.prepare('SELECT * FROM empleados WHERE id=7').get();
  assert.equal(staff.activo,0);
  assert.equal(staff.deactivated_at,'2026-04-04');
  assert.equal(staff.compreface_subject,'old_link');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM check_ins').get().n,1);
  assert.throws(()=>db.exec('DELETE FROM empleados WHERE id=7'),/FOREIGN KEY/i);
  assert.throws(()=>db.exec('UPDATE empleados SET activo=1 WHERE id=7'),/CHECK/i);
  assert.throws(()=>db.exec('UPDATE check_ins SET similarity=2 WHERE id=12'),/invalid attendance score/);
  const added=db.prepare("INSERT INTO check_ins(empleado_id,checked_in_at) VALUES (7,'2026-05-01')").run();
  assert.equal(added.lastInsertRowid,46);
  assert.throws(()=>db.exec("INSERT INTO users(username,password_hash,display_name,role) VALUES ('TEST-ADMIN','unused','Duplicate','admin')"),/UNIQUE/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM migration_history WHERE migration_key='schema_v9_data_integrity'").get().n,1);
});

const pgUrl=process.env.CF_TEST_MIGRATION_DATABASE_URL;
test('PostgreSQL serializes runners and makes a one-time reconciled SQLite import', {skip:!pgUrl}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cf-model-pg-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'legacy.sqlite');
  legacy(path);
  const db=new pg.Client({connectionString:pgUrl});
  await db.connect();
  t.after(()=>db.end());
  // Populate PostgreSQL without a SQLite file, then stage two incompatible identities.
  await Promise.all([start(join(dir,'not-there.sqlite'),pgUrl),start(join(dir,'not-there.sqlite'),pgUrl)]);
  await db.query("INSERT INTO empleados(nombre_completo,legajo,compreface_subject) VALUES ('Code clash','CLASH','subject-other'),('Subject clash','OTHER','subject-incoming')");
  const source=new DatabaseSync(path);
  source.exec(`INSERT INTO empleados VALUES (15,'Ambiguous input','CLASH','subject-incoming',NULL,1,'2026-01-01','2026-01-01');
    INSERT INTO check_ins VALUES (42,15,0.90,0.99,'2026-02-01');`);
  source.close();
  await Promise.all([start(path,pgUrl),start(path,pgUrl)]);
  const {rows:[counts]}=await db.query("SELECT details FROM migration_history WHERE migration_key='legacy_sqlite_v2'");
  assert.deepEqual(counts.details,{employees:{inserted:1,skipped:0,ambiguous:1},checkIns:{inserted:1,skipped:0,ambiguous:1}});
  assert.equal((await db.query('SELECT activo FROM empleados WHERE id=7')).rows[0].activo,false);
  assert.equal((await db.query('SELECT COUNT(*) FROM check_ins')).rows[0].count,'1');
  await assert.rejects(db.query('DELETE FROM empleados WHERE id=7'),e=>['23503','23001'].includes(e.code));
  await assert.rejects(db.query('UPDATE check_ins SET detection_probability=1.5 WHERE id=12'),{code:'23514'});
  await assert.rejects(db.query("INSERT INTO users(username,password_hash,display_name,role) VALUES ('TEST-ADMIN','unused','Collision','admin')"),{code:'23505'});
  const {rows:[index]}=await db.query("SELECT indexdef FROM pg_indexes WHERE indexname='idx_check_ins_report_employee'");
  assert.match(index.indexdef,/empleado_id, checked_in_at DESC, id DESC/);
  assert.equal((await db.query("SELECT COUNT(*) FROM migration_history WHERE migration_key='schema_v9_data_integrity'")).rows[0].count,'1');
});
