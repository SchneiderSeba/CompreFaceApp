import assert from 'node:assert/strict';
import test from 'node:test';
import { fillReportDays, prepareReport, reportConfiguration } from '../src/report-period.js';

const zone = 'Europe/Dublin';
const clock = (at='2026-12-20T12:00:00Z') => ({now:new Date(at),timeZone:zone,workdayStart:'09:00'});
const period = (day) => prepareReport({from:day,to:day},clock());

test('Dublin report bounds use a 23-hour spring day and 25-hour autumn day',()=>{
  const spring = period('2026-03-29');
  const autumn = period('2026-10-25');
  assert.equal(spring.start,'2026-03-29T00:00:00.000Z');
  assert.equal(spring.end,'2026-03-29T23:00:00.000Z');
  assert.equal(autumn.start,'2026-10-24T23:00:00.000Z');
  assert.equal(autumn.end,'2026-10-26T00:00:00.000Z');
});

test('relative dates, cutoffs and empty days use the site date and the same bounds',()=>{
  const result=prepareReport({period:'week'},clock('2026-06-08T23:15:00Z'));
  assert.equal(result.from,'2026-06-03');
  assert.equal(result.to,'2026-06-09');
  assert.equal(result.start,'2026-06-02T23:00:00.000Z');
  assert.equal(result.end,'2026-06-08T23:15:00.000Z');
  assert.equal(fillReportDays(result,[]).length,7);
  const old=prepareReport({period:'day',asOf:'2026-06-08T22:59:59.999Z'},clock('2026-06-08T23:15:00Z'));
  assert.equal(old.to,'2026-06-08');
  const month=prepareReport({period:'month'},clock('2026-06-08T23:15:00Z'));
  assert.equal(month.days,30);
});

test('invalid civil days, reversed bounds, overlong ranges and malformed filters are rejected',()=>{
  for (const filters of [
    {from:'2026-02-29',to:'2026-03-01'}, {from:'2026-03-05',to:'2026-03-04'},
    {from:'2024-01-01',to:'2026-01-01'}, {period:'range'}, {period:'none'}, {employeeId:'1anything'},
    {asOf:'2026-12-21T00:00:00.000Z'}, {from:['2026-06-01'],to:'2026-06-01'},
    {page:'9007199254740999'}, {pageSize:'0'}
  ]) assert.throws(()=>prepareReport(filters,clock()),{status:400});
  assert.throws(()=>reportConfiguration({REPORT_TIME_ZONE:'Mars/Base'}),/IANA/);
  assert.throws(()=>reportConfiguration({WORKDAY_START:'24:00'}),/HH:mm/);
});

test('a calendar day skipped by a site transition does not become an extra day of attendance',()=>{
  const result=prepareReport({from:'2011-12-30',to:'2011-12-30'},{...clock(),timeZone:'Pacific/Apia'});
  assert.equal(result.start,result.end);
  assert.deepEqual(fillReportDays(result,[]),[{day:'2011-12-30',count:0}]);
});
