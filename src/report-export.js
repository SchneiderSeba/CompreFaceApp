import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { exportCheckIns } from '../database-provider.js';
import { formatCheckinsCsv } from './employee-csv.js';
import { reportConfiguration } from './report-period.js';
import { AppError } from './http-errors.js';

// Build a private, unlinked CSV before sending HTTP 200: a failed snapshot/count
// never yields a successful partial report, and there is no named export to retain.
let active = 0;
export async function sendReportCsv(res, filters) {
  if (active >= 2) throw new AppError('REPORT_EXPORT_BUSY','Hay exportaciones en curso. Reintentá en unos segundos.',429);
  active++;
  let fd;
  const abort = new AbortController();
  const closed = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close',closed);
  try {
    const temp = mkdtempSync(join(tmpdir(),'face-report-'));
    const file = join(temp,'snapshot');
    try {
      fd=openSync(file,'wx+',0o600);
      unlinkSync(file);
    } finally { rmSync(temp,{recursive:true,force:true}); }
    const {timeZone}=reportConfiguration();
    const write = data => {
      const buffer=Buffer.from(data+'\r\n');
      for (let offset=0; offset<buffer.length;) {
        const n=writeSync(fd,buffer,offset,buffer.length-offset);
        if (!n) throw new Error('REPORT_EXPORT_WRITE_FAILED');
        offset+=n;
      }
    };
    write(formatCheckinsCsv([],{timeZone}));
    const {total}=await exportCheckIns(filters, rows=>write(formatCheckinsCsv(rows,{timeZone,includeHeader:false})),abort.signal);
    abort.signal.throwIfAborted();
    res.type('text/csv').set('Content-Disposition','attachment; filename="check-ins.csv"')
      .set('Cache-Control','private, no-store').set('X-Report-Row-Count',String(total));
    const stream=createReadStream(null,{fd,start:0,autoClose:true});
    fd=undefined;
    await pipeline(stream,res,{signal:abort.signal});
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
    active--;
    res.off('close',closed);
  }
}
