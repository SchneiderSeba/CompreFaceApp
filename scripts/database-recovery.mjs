import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const fail = (message) => { throw new Error(message); };

export function parseDatabaseUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { fail(`${label}: URL PostgreSQL requerida.`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      !url.username || !url.password || url.hash) fail(`${label}: URL PostgreSQL inválida.`);
  const decode = (part) => {
    try { return decodeURIComponent(part); } catch { fail(`${label}: codificación inválida.`); }
  };
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const database = decode(url.pathname.slice(1));
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(database) ||
      !/^[a-zA-Z0-9.:-]+$/.test(host)) fail(`${label}: host o base no admitidos.`);
  // Disallow libpq connection overrides (hostaddr, service, options, dbname, etc.).
  if ([...url.searchParams.keys()].some(key => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1) fail(`${label}: parámetros de conexión no admitidos.`);
  const sslmode = url.searchParams.get('sslmode') || 'require';
  if (!['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'].includes(sslmode))
    fail(`${label}: sslmode inválido.`);
  return { host, port: url.port || '5432', database, user: decode(url.username),
    password: decode(url.password), sslmode };
}

function pgEnv(connection, env) {
  // Avoid inherited PG* overrides and never put passwords in the command arguments.
  const result = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('PG')));
  return { ...result, PGHOST: connection.host, PGPORT: connection.port,
    PGDATABASE: connection.database, PGUSER: connection.user, PGPASSWORD: connection.password,
    PGSSLMODE: connection.sslmode, PGCONNECT_TIMEOUT: '10' };
}

function command(program, args, connection, env, options = {}) {
  const result = spawnSync(program, args, { env: pgEnv(connection, env), encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'], ...options });
  if (result.error || result.status !== 0) fail(`${program} falló; revise la conexión y permisos localmente.`);
  return result.stdout?.trim();
}

export function checkedTarget(env) {
  const source = parseDatabaseUrl(env.BACKUP_SOURCE_DATABASE_URL, 'BACKUP_SOURCE_DATABASE_URL');
  const target = parseDatabaseUrl(env.RESTORE_TARGET_DATABASE_URL, 'RESTORE_TARGET_DATABASE_URL');
  // Conservative: identical DB names are rejected even across different servers.
  // Local-only target and reserved rehearsal name; no DNS aliases, private/prod hostnames or URL overrides.
  if (source.database.toLowerCase() === target.database.toLowerCase())
    fail('Origen y destino deben tener nombres de base distintos.');
  if (!['127.0.0.1', '::1'].includes(target.host) || !/^faceapp_restore_[a-z0-9_]+$/.test(target.database))
    fail('Destino solo permitido en loopback con nombre faceapp_restore_<ensayo>.');
  if (env.RESTORE_CONFIRM_DATABASE !== target.database)
    fail('Confirme explícitamente el nombre exacto de la base destino en RESTORE_CONFIRM_DATABASE.');
  return target;
}

// Read-only checks on the target: exact DB identity and emptiness. No clean, create, or drop.
const emptyProbe = `SELECT current_database() || '|' ||
  CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND nspname NOT LIKE 'pg_%')
    OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public')
  THEN 'nonempty' ELSE 'empty' END`;

export function main(args = process.argv.slice(2), env = process.env) {
  const [action, file, ...extra] = args;
  if (extra.length || !file || !['backup', 'restore'].includes(action) || !file.endsWith('.dump'))
    fail('Uso: node scripts/database-recovery.mjs backup|restore <archivo.dump>');
  if (action === 'backup') {
    const source = parseDatabaseUrl(env.BACKUP_SOURCE_DATABASE_URL, 'BACKUP_SOURCE_DATABASE_URL');
    // Exclusive create: never overwrite previous dumps, private permissions on POSIX.
    let fd;
    try { fd = openSync(file, 'wx', 0o600); }
    catch { fail('No se pudo crear un archivo .dump nuevo; no se sobrescribió ninguno.'); }
    try { command('pg_dump', ['--format=custom', '--no-password'], source, env,
      { stdio: ['ignore', fd, 'ignore'] }); }
    catch { fail('Backup fallido. El archivo parcial debe tratarse como inválido y eliminarse de forma segura.'); }
    finally { closeSync(fd); }
    console.log('Backup generado. Custodie el archivo cifrado y privado.');
    return;
  }
  const target = checkedTarget(env);
  if (!existsSync(file) || !statSync(file).isFile() || !statSync(file).size)
    fail('Archivo .dump ausente o vacío.');
  const result = command('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '--no-password', '-c', emptyProbe],
    target, env);
  if (result !== `${target.database}|empty`) fail('Destino no confirmado o no vacío; restore cancelado.');
  command('pg_restore', ['--exit-on-error', '--single-transaction', '--no-owner', '--no-acl', '--no-password',
    '--dbname', target.database, '--', file], target, env, { stdio: 'ignore' });
  console.log('Restauración finalizada en base de ensayo.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
