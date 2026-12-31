import assert from 'node:assert/strict';
import {test} from 'node:test';
import express from 'express';
import {request} from 'node:http';
import {createMyAdminTelemetry,TELEMETRY_ROUTES} from '../src/myadmin-telemetry.js';

const token='synthetic-read-token-'+'x'.repeat(32);
const auth={Authorization:'Bearer '+token};
async function fixture(t,env,clock) {
 const telemetry=createMyAdminTelemetry({env,now:()=>clock.at,wall:()=>new Date(1760000000000+clock.at),uptime:()=>20,memory:()=>4096});
 const app=express();app.all('/internal/telemetry',telemetry.handler);app.use(telemetry.middleware);
 app.get('/api/health',(_req,res)=>{clock.at+=20;telemetry.dependency('db','up');res.json({ok:true})});
 app.post('/recognize-face',(_req,res)=>{clock.at+=300;telemetry.recognitionAttempt(true,270);res.json({firstName:'sensitive-fixture'})});
 app.get('/private/:id',(_req,res)=>res.status(500).end());
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const base='http://127.0.0.1:'+server.address().port;
 const get=async(headers=auth)=>{const res=await fetch(base+'/internal/telemetry',{headers});return {res,data:await res.json()}};
 return {base,get,telemetry,server};
}
test('default disabled, short token and invalid window do not expose telemetry or affect app',async(t)=>{
 for(const env of [{},{MYADMIN_TELEMETRY_READ_TOKEN:'short'},{MYADMIN_TELEMETRY_READ_TOKEN:token,MYADMIN_TELEMETRY_WINDOW_SECONDS:'0'}]){
  const clock={at:0};const app=await fixture(t,env,clock);
  assert.equal((await app.get()).res.status,404);
  assert.equal((await fetch(app.base+'/api/health')).status,200);
 }
});
test('token only, exact GET, no query or cookie, duplicate authorization rejected',async(t)=>{
 const clock={at:0}; const app=await fixture(t,{MYADMIN_TELEMETRY_READ_TOKEN:token},clock);
 assert.equal((await app.get({cookie:'synthetic-admin-session'})).res.status,401);
 assert.equal((await app.get({Authorization:'Bearer wrong-token'})).res.status,401);
 for(const suffix of ['?x=raw-secret','/']) assert.equal((await fetch(app.base+'/internal/telemetry'+suffix,{headers:auth})).status,404);
 assert.equal((await fetch(app.base+'/internal/telemetry',{method:'POST',headers:auth})).status,404);
 const duplicate=await new Promise((resolve,reject)=>{
  const req=request(app.base+'/internal/telemetry',{headers:['Host',new URL(app.base).host,'Authorization','Bearer '+token,'Authorization','Bearer '+token]},r=>{r.resume();r.on('end',()=>resolve(r.statusCode))});
  req.on('error',reject);req.end();
 });
 assert([400,401].includes(duplicate),'duplicate Authorization must fail closed even if HTTP parser rejects it first');
 const direct=createMyAdminTelemetry({env:{MYADMIN_TELEMETRY_READ_TOKEN:token}});
 let code=0;const resMock={set(){return this},status(v){code=v;return this},json(){return this}};
 direct.handler({originalUrl:'/internal/telemetry',method:'GET',rawHeaders:['Authorization','Bearer '+token,'Authorization','Bearer '+token],get:()=> 'Bearer '+token},resMock);
 assert.equal(code,401);
 const {res,data}=await app.get();
 assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');assert.equal(res.headers.get('set-cookie'),null);
 assert.equal(data.metrics.requests_total,0);
 assert.equal(data.application,'comprefaceapp');assert.equal(data.service,'backend');assert.equal(data.environment,'production');
 assert.equal(data.counter_mode,'cumulative');assert.match(data.instance_id,/^[a-f0-9-]{36}$/);
 assert.match(data.captured_at,/\.\d{3}Z$/);
});
test('cumulative snapshots preserve counters/instance and expose only fixed labels, rolling latency and observed deps',async(t)=>{
 const clock={at:0};const app=await fixture(t,{MYADMIN_TELEMETRY_READ_TOKEN:token,MYADMIN_TELEMETRY_WINDOW_SECONDS:'30',RAILWAY_GIT_COMMIT_SHA:'abcdeff'},clock);
 const first=(await app.get()).data;
 assert.equal(first.dependencies.db,'unknown');
 assert.equal(first.dependencies.recognition,'unknown');
 assert.equal((await fetch(app.base+'/api/health?email=private-recipient')).status,200);
 assert.equal((await fetch(app.base+'/recognize-face',{method:'POST',body:'synthetic-photo'})).status,200);
 assert.equal((await fetch(app.base+'/private/employee-987?subject=PRIVATE')).status,500);
 app.telemetry.recognitionAttempt(false,410);
 app.telemetry.dependency('recognition','down');
 const second=(await app.get()).data;
 assert.equal(second.instance_id,first.instance_id);assert.notEqual(second.batch_id,first.batch_id);
 assert.equal(second.metrics.requests_total,3);assert.equal(second.metrics.errors_total,1);
 assert.equal(second.metrics.requests_5xx,1);assert.equal(second.metrics.requests_4xx,0);
 assert.equal(second.metrics.recognition_successes,1);assert.equal(second.metrics.recognition_failures,1);
 assert.equal(second.metrics.recognition_latency_ms,500);
 assert.equal(second.dependencies.db,'up');assert.equal(second.dependencies.recognition,'down');
 assert.deepEqual(second.routes.map(r=>r.route),['GET /api/health','POST /recognize']);
 assert(second.routes.every(r=>TELEMETRY_ROUTES.includes(r.route)));
 assert.equal(second.routes[1].requests,1);
 for(const marker of ['private-recipient','synthetic-photo','employee-987','PRIVATE','sensitive-fixture',token]) assert(!JSON.stringify(second).includes(marker));
 clock.at+=31_000;
 const expired=(await app.get()).data;
 assert.equal(expired.metrics.requests_total,3);assert.equal(expired.metrics.recognition_successes,1);
 assert.equal(expired.metrics.recognition_latency_ms,undefined);assert.equal(expired.metrics.latency_p95_ms,undefined);
 assert.equal(expired.routes.length,0);assert.equal(expired.dependencies.db,'unknown');
});
test('authorized polling is bounded without changing counters or blocking regular requests',async(t)=>{
 const clock={at:0};const app=await fixture(t,{MYADMIN_TELEMETRY_READ_TOKEN:token},clock);
 for(let i=0;i<10;i++) assert.equal((await app.get()).res.status,200);
 assert.equal((await app.get()).res.status,429);
 assert.equal((await fetch(app.base+'/api/health')).status,200);
 clock.at+=6000;
 const next=await app.get();assert.equal(next.res.status,200);assert.equal(next.data.metrics.requests_total,1);
});
