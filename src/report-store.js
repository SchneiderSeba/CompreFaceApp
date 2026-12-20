import { fillReportDays, prepareReport } from './report-period.js';

const utcIso = value => {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  const normalized = value.replace(' ','T');
  return new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : normalized+'Z').toISOString();
};

const rowView = row => ({
  id:Number(row.id), employeeId:Number(row.employee_id), displayName:row.display_name,
  employeeCode:row.employee_code, checkedInAt:utcIso(row.checked_in_at),
  similarity:row.similarity, detectionProbability:row.detection_probability, method:row.method ?? null
});

export function createReportStore(run, engine) {
  const pg = engine === 'postgres';
  const time = pg ? 'c.checked_in_at' : 'CAST(ROUND((julianday(c.checked_in_at)-2440587.5)*86400000) AS INTEGER)';
  const employeeCreated = pg ? 'e.created_at' : 'CAST(ROUND((julianday(e.created_at)-2440587.5)*86400000) AS INTEGER)';
  const voidTime = pg ? 'v.created_at' : 'CAST(ROUND((julianday(v.created_at)-2440587.5)*86400000) AS INTEGER)';
  const active = pg ? 'e.activo IS TRUE' : 'e.activo=1';
  const point = iso => pg ? iso : Date.parse(iso);
  const localDay = pg ? "TO_CHAR(timezone(?, ts), 'YYYY-MM-DD')" : 'report_local_day(ts, ?)';
  const localTime = pg ? 'CAST(CAST(timezone(?, first_ts) AS time) AS text)' : 'report_local_time(first_ts, ?)';
  const projection = `c.id,c.checked_in_at,c.similarity,c.detection_probability,c.method,
    e.id AS employee_id,e.nombre_completo AS display_name,e.legajo AS employee_code,${pg ? 'CAST(c.checked_in_at AS text)' : time} AS cursor_time`;
  const join = 'FROM check_ins c JOIN empleados e ON e.id=c.empleado_id';
  const stmt = (sql, ...args) => ({sql,args});
  const scope = f => ({
    sql: `${time}>=? AND ${time}<? AND NOT EXISTS (SELECT 1 FROM attendance_voids v WHERE v.check_in_id=c.id AND ${voidTime}<=?)${f.employeeId == null ? '' : ' AND c.empleado_id=?'}`,
    args: [point(f.start), point(f.end), point(f.asOf), ...(f.employeeId == null ? [] : [f.employeeId])]
  });
  const metadata = f => ({
    from:f.from,to:f.to,type:f.type,timeZone:f.timeZone,asOf:f.asOf,
    startInclusive:f.start,endExclusive:f.end
  });

  function* page(f, predicate, total) {
    const last = Math.max(1,Math.ceil(total / f.pageSize));
    const page = Math.min(f.page,last);
    const rows = yield stmt(`SELECT ${projection} ${join} WHERE ${predicate.sql}
      ORDER BY ${time} DESC,c.id DESC LIMIT ? OFFSET ?`,...predicate.args,f.pageSize,(page-1)*f.pageSize);
    return {page,pageSize:f.pageSize,total,period:metadata(f),items:rows.map(rowView)};
  }

  return {
    list(input) {
      const f=prepareReport(input);
      const predicate=scope(f);
      return run(function* () {
        const [count] = yield stmt(`SELECT COUNT(*) AS n FROM check_ins c WHERE ${predicate.sql}`,...predicate.args);
        return yield* page(f,predicate,Number(count.n));
      });
    },
    summary(input) {
      const f=prepareReport(input);
      const predicate=scope(f);
      return run(function* () {
        const matches = `SELECT c.empleado_id,${time} AS ts FROM check_ins c WHERE ${predicate.sql}`;
        const [metrics] = yield stmt(`
          WITH matched AS (${matches}), localized AS (SELECT empleado_id,ts,${localDay} AS day FROM matched),
          firsts AS (SELECT MIN(ts) AS first_ts FROM localized GROUP BY empleado_id,day)
          SELECT (SELECT COUNT(*) FROM matched) AS marks,
            (SELECT COUNT(DISTINCT empleado_id) FROM matched) AS people,
            (SELECT COUNT(*) FROM firsts) AS firsts,
            (SELECT COUNT(DISTINCT empleado_id) FROM localized WHERE day=?) AS today_people,
            (SELECT COUNT(*) FROM firsts WHERE ${localTime} > ?) AS after_start
        `,...predicate.args,f.timeZone,f.today,f.timeZone,f.workdayStart+':00');

        // Define the headcount as currently active records created before the selected cutoff.
        // Old marks of now-inactive employees still belong in the attendance records.
        const [participation] = yield stmt(`
          WITH matched AS (${matches})
          SELECT COUNT(*) AS registered,
            COUNT(*) FILTER (WHERE ${active} AND ${employeeCreated}<? AND ?=1) AS eligible,
            COUNT(*) FILTER (WHERE ${active} AND ${employeeCreated}<? AND ?=1
              AND NOT EXISTS (SELECT 1 FROM matched m WHERE m.empleado_id=e.id)) AS without_mark
          FROM empleados e ${f.employeeId == null ? '' : 'WHERE e.id=?'}
        `,...predicate.args,point(f.end),f.start<f.end ? 1 : 0,point(f.end),f.start<f.end ? 1 : 0,
          ...(f.employeeId == null ? [] : [f.employeeId]));
        const rows = yield stmt(`
          WITH matched AS (${matches}) SELECT ${localDay} AS day,COUNT(*) AS count
          FROM matched GROUP BY day ORDER BY day
        `,...predicate.args,f.timeZone);
        const bands = yield stmt(`
          SELECT e.id AS employee_id,e.nombre_completo AS display_name,e.legajo AS employee_code,
            COUNT(*) AS n,MAX(${time}) AS last_seen
          ${join} WHERE ${predicate.sql} GROUP BY e.id,e.nombre_completo,e.legajo
          ORDER BY n DESC,LOWER(e.nombre_completo),e.id LIMIT 50
        `,...predicate.args);
        const recent = yield stmt(`SELECT ${projection} ${join} WHERE ${predicate.sql}
          ORDER BY ${time} DESC,c.id DESC LIMIT 10`,...predicate.args);
        const chart=fillReportDays(f,rows);
        const total=Number(metrics.marks), withCheckIn=Number(metrics.people), eligibleEmployees=Number(participation.eligible);
        return {
          totals:{ employees:Number(participation.registered), checkIns:total, todayCheckIns:chart.find(row=>row.day===f.today)?.count ?? 0,todayEmployees:Number(metrics.today_people) },
          dailyCheckIns:chart,
          employeeActivity:bands.map(row => ({employeeId:Number(row.employee_id),displayName:row.display_name,
            employeeCode:row.employee_code,count:Number(row.n),lastCheckInAt:utcIso(row.last_seen)})),
          recentCheckIns:recent.map(rowView),
          report:{ checkIns:total,withCheckIn,eligibleEmployees,withoutCheckIn:Number(participation.without_mark),
            firstEntries:Number(metrics.firsts),lateCheckIns:Number(metrics.after_start),workdayStart:f.workdayStart,
            period:metadata(f),chart },
          checkIns:yield* page(f,predicate,total)
        };
      });
    },
    export(input, writePage, signal) {
      const f=prepareReport(input);
      const predicate=scope(f);
      return run(function* () {
        const [count] = yield stmt(`SELECT COUNT(*) AS n FROM check_ins c WHERE ${predicate.sql}`,...predicate.args);
        const expected = Number(count.n);
        let cursor = null, written = 0;
        while (written < expected) {
          signal?.throwIfAborted();
          const after = cursor ? ` AND (${time} < ? OR (${time} = ? AND c.id < ?))` : '';
          const rows = yield stmt(`SELECT ${projection} ${join} WHERE ${predicate.sql}${after}
            ORDER BY ${time} DESC,c.id DESC LIMIT 250`,...predicate.args,
            ...(cursor ? [cursor.cursor_time,cursor.cursor_time,cursor.id] : []));
          if (!rows.length) break;
          writePage(rows.map(rowView));
          written += rows.length;
          cursor = rows.at(-1);
        }
        if (written !== expected) throw new Error('REPORT_EXPORT_COUNT_MISMATCH');
        return {total:written,period:metadata(f)};
      });
    }
  };
}
