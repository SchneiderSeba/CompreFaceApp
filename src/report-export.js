import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { exportCheckIns } from '../database-provider.js';
import { formatCheckinsCsv } from './employee-csv.js';
import { reportConfiguration } from './report-period.js';
import { MAX_EXPORT_BYTES, MAX_EXPORT_MS, exportTooLarge, checkExportDeadline } from './report-store.js';
import { AppError } from './http-errors.js';

// Build a bounded private, unlinked CSV before sending HTTP 200: a failed
// snapshot/count/budget never produces a successful partial report.
let active = 0;
export async function sendReportCsv(res, filters) {
  if (active >= 2) throw new AppError('REPORT_EXPORT_BUSY','Hay exportaciones en curso. Reintentá en unos segundos.',429);
  active++;
  let handle;
  const deadline=performance.now()+MAX_EXPORT_MS;
  const abort = new AbortController();
  const closed = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close',closed);
  try {
    const temp = await mkdtemp(join(tmpdir(),'face-report-'));
    const file = join(temp,'snapshot');
    try {
      handle=await open(file,'wx+',0o600);
      await unlink(file);
    } finally { await rm(temp,{recursive:true,force:true}); }
    const {timeZone}=reportConfiguration();
    let bytes=0;
    const write = async data => {
      abort.signal.throwIfAborted();checkExportDeadline(deadline);
      const buffer=Buffer.from(data+'\r\n');
      if(bytes+buffer.length>MAX_EXPORT_BYTES)throw exportTooLarge();
      for (let offset=0; offset<buffer.length;) {
        const {bytesWritten}=await handle.write(buffer,offset,buffer.length-offset,null);
        if (!bytesWritten) throw new Error('REPORT_EXPORT_WRITE_FAILED');
        offset+=bytesWritten;
      }
      bytes+=buffer.length;
    };
    await write(formatCheckinsCsv([],{timeZone}));
    const {total}=await exportCheckIns(filters, rows=>write(formatCheckinsCsv(rows,{timeZone,includeHeader:false})),abort.signal,deadline);
    abort.signal.throwIfAborted();checkExportDeadline(deadline);
    res.type('text/csv').set('Content-Disposition','attachment; filename="check-ins.csv"')
      .set('Cache-Control','private, no-store').set('X-Report-Row-Count',String(total));
    const stream=handle.createReadStream({start:0,autoClose:true});
    handle=undefined;
    await pipeline(stream,res,{signal:abort.signal});
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    try {if(handle)await handle.close();} finally {active--;res.off('close',closed);}
  }
}
