// Passive, bounded and opt-in MyAdmin Cloud snapshot. Nothing biometric or identifying is retained.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import pkg from '../package.json' with {type:'json'};

const PATH = '/internal/telemetry';
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const COMMIT = /^[a-f0-9]{7,64}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const LIMIT = Number.MAX_SAFE_INTEGER;
const BINS = [1,5,10,25,50,100,250,500,1000,2500,5000,10000,30000,60000,120000,300000,600000];
export const TELEMETRY_ROUTES = Object.freeze([
  'GET /api/health', 'GET /api/health/live', 'GET /api/health/ready',
  'GET /api/health/recognition', 'POST /api/auth/login', 'POST /recognize'
]);
const ROUTES = new Set(TELEMETRY_ROUTES);
const digest = value => createHash('sha256').update(value, 'utf8').digest();
const inc = n => Math.min(LIMIT, n + 1);
const validToken = value => typeof value === 'string' && !/[\r\n]/.test(value) && TOKEN.test(value);

function routeLabel(method, path) {
  // Both legacy recognition entry points use one fixed canonical label. No raw path
  // or request/route parameters leave this function; all other paths are unlabelled.
  if (method === 'POST' && path === '/recognize-face') return 'POST /recognize';
  const label = method + ' ' + path;
  return ROUTES.has(label) ? label : null;
}

function histogram(windowSeconds) {
  // Fixed ring of per-second buckets. No growing arrays, no per-client/request labels.
  const slots = new Array(windowSeconds);
  return {
    add(ms, now) {
      if (!Number.isFinite(ms) || ms < 0 || ms > BINS.at(-1)) return;
      const second = Math.floor(now / 1000), index = second % slots.length;
      let slot = slots[index];
      if (!slot || slot.second !== second) {
        slot = { second, counts: new Float64Array(BINS.length) };
        slots[index] = slot;
      }
      const bin = BINS.findIndex(max => ms <= max);
      slot.counts[bin] = inc(slot.counts[bin]);
    },
    quantiles(now) {
      const current = Math.floor(now / 1000), counts = new Float64Array(BINS.length);
      for (const slot of slots) {
        if (!slot || slot.second > current || current - slot.second >= windowSeconds) continue;
        for (let i=0;i<counts.length;i++) counts[i] += slot.counts[i];
      }
      const total = counts.reduce((a,b)=>a+b,0);
      if (!total) return null;
      const p = q => {
        let n=0; const rank=Math.ceil(total*q);
        for (let i=0;i<counts.length;i++) { n+=counts[i]; if(n>=rank) return BINS[i]; }
        return BINS.at(-1);
      };
      return {p50_ms:p(.5),p95_ms:p(.95),p99_ms:p(.99)};
    }
  };
}

export function createMyAdminTelemetry({
  env = process.env,
  now = () => performance.now(),
  wall = () => new Date(),
  uptime = () => process.uptime(),
  memory = () => process.memoryUsage.rss()
} = {}) {
  const token = env.MYADMIN_TELEMETRY_READ_TOKEN;
  const requestedWindow = Number(env.MYADMIN_TELEMETRY_WINDOW_SECONDS ?? '60');
  const enabled = validToken(token) && Number.isInteger(requestedWindow) && requestedWindow>=30 && requestedWindow<=3600;
  // Misconfiguration disables telemetry only, never blocks normal application startup.
  const windowSeconds = enabled ? requestedWindow : 60;
  const key = enabled ? digest(token) : null;
  const instance = randomUUID();
  const version = typeof pkg.version === 'string' && !/[\r\n]/.test(pkg.version) && VERSION.test(pkg.version) ? pkg.version : 'unknown';
  const commit = typeof env.RAILWAY_GIT_COMMIT_SHA === 'string' && !/[\r\n]/.test(env.RAILWAY_GIT_COMMIT_SHA) &&
    COMMIT.test(env.RAILWAY_GIT_COMMIT_SHA) ? env.RAILWAY_GIT_COMMIT_SHA : 'unknown';
  const totals = {requests_total:0,errors_total:0,requests_4xx:0,requests_5xx:0,login_failures:0,rate_limit_hits:0,
    recognition_successes:0,recognition_failures:0};
  const all = histogram(windowSeconds), recognition = histogram(windowSeconds);
  const routes = new Map(TELEMETRY_ROUTES.map(route=>[route,{requests:0,errors:0,latency:histogram(windowSeconds)}]));
  const deps = {db:null,recognition:null};
  let tokens=10, lastRefill=now();

  function requestFinished(route, status, duration, time) {
    if (!enabled) return;
    totals.requests_total=inc(totals.requests_total);
    const failed=status>=400&&status<=599;
    if (failed) totals.errors_total=inc(totals.errors_total);
    if(status>=400&&status<500) totals.requests_4xx=inc(totals.requests_4xx);
    if(status>=500&&status<600) totals.requests_5xx=inc(totals.requests_5xx);
    if(status===429) totals.rate_limit_hits=inc(totals.rate_limit_hits);
    if(route==='POST /api/auth/login'&&status===401) totals.login_failures=inc(totals.login_failures);
    all.add(duration,time);
    const row=routes.get(route);
    if(row) {
      row.requests=inc(row.requests);
      if(failed) row.errors=inc(row.errors);
      row.latency.add(duration,time);
    }
  }

  function middleware(req,res,next) {
    if (!enabled) return next();
    try {
      const started=now(), route=routeLabel(req.method,req.path);
      // Finish only: incomplete disconnects are not fabricated as HTTP status codes.
      res.once('finish',()=>{
        try { const at=now(); requestFinished(route,res.statusCode,at-started,at); } catch { /* telemetry cannot affect HTTP */ }
      });
    } catch { /* passive telemetry cannot affect application traffic */ }
    next();
  }

  function recognitionAttempt(accepted, latencyMs) {
    if(!enabled || typeof accepted!=='boolean' || !Number.isFinite(latencyMs) || latencyMs<0) return;
    try {
      const k=accepted?'recognition_successes':'recognition_failures';
      totals[k]=inc(totals[k]); recognition.add(latencyMs,now());
    } catch { /* never influence the recognition/attendance decision */ }
  }

  function dependency(name,state) {
    if(!enabled || !Object.hasOwn(deps,name) || !['up','down','unknown'].includes(state)) return;
    try { deps[name]={state,at:now()}; } catch { /* no side effects on health */ }
  }

  function snapshot() {
    const at=now(), metrics={...totals};
    const seconds=uptime(), bytes=memory();
    if(Number.isFinite(seconds)&&seconds>=0&&seconds<=LIMIT) metrics.uptime_seconds=seconds;
    if(Number.isSafeInteger(bytes)&&bytes>=0) metrics.memory_bytes=bytes;
    const q=all.quantiles(at), rq=recognition.quantiles(at);
    if(q) Object.assign(metrics,{latency_p50_ms:q.p50_ms,latency_p95_ms:q.p95_ms,latency_p99_ms:q.p99_ms});
    if(rq) metrics.recognition_latency_ms=rq.p95_ms;
    const dependencies=Object.fromEntries(Object.entries(deps).map(([name,value])=>[
      name,value&&at-value.at<=windowSeconds*1000 ? value.state : 'unknown'
    ]));
    const routeResults=[];
    for(const [route,row] of routes){
      const lat=row.latency.quantiles(at);
      // A cumulative count is useful only with recent observed latency here, since
      // protocol v1 requires numeric route quantiles. The global counters remain.
      if(lat) routeResults.push({route,requests:row.requests,errors:row.errors,...lat});
    }
    return {schema_version:1,batch_id:randomUUID(),captured_at:wall().toISOString(),
      application:'comprefaceapp',service:'backend',environment:'production',version,commit,
      interval_seconds:windowSeconds,counter_mode:'cumulative',instance_id:instance,
      metrics,dependencies,routes:routeResults,events:[]};
  }

  function handler(req,res) {
    // Exact read-only route, no cookies/session/body/query accepted or disclosed.
    res.set('Cache-Control','no-store').set('X-Content-Type-Options','nosniff');
    if(!enabled || req.originalUrl!==PATH || req.method!=='GET') return res.status(404).json({error:'not_found'});
    const headers=req.rawHeaders ?? [];
    let authHeaders=0;
    for(let i=0;i<headers.length;i+=2) if(headers[i].toLowerCase()==='authorization') authHeaders++;
    const supplied=req.get('Authorization') ?? '';
    if(authHeaders!==1 || !supplied.startsWith('Bearer ') || !validToken(supplied.slice(7)) ||
       !timingSafeEqual(digest(supplied.slice(7)),key)) return res.status(401).json({error:'unauthorized'});
    const at=now();
    tokens=Math.min(10,tokens+Math.max(0,at-lastRefill)*10/60000);
    lastRefill=at;
    if(tokens<1) return res.set('Retry-After','6').status(429).json({error:'rate_limited'});
    tokens-=1;
    try { return res.json(snapshot()); }
    catch { return res.status(503).json({error:'telemetry_unavailable'}); }
  }
  return { middleware, handler, recognitionAttempt, dependency };
}
