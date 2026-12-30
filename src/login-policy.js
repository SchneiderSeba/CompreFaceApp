import { createHmac, randomBytes } from 'node:crypto';
import { boundedCounters } from './request-security.js';
import { verifyPassword } from './admin-password.js';

// A valid, process-local dummy hash has the same scrypt cost as stored hashes.
// Never authenticate against this value, and never persist counter identities.
const dummyHash = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
const validHash = /^[a-f0-9]{32}:[a-f0-9]{128}$/;
export async function verifyAdminCredential(password, admin, verify = verifyPassword) {
  const real = typeof admin?.password_hash === 'string' && validHash.test(admin.password_hash);
  const matches = await verify(password, real ? admin.password_hash : dummyHash);
  return Boolean(real && matches);
}

export function createLoginPolicy({ now = Date.now, concurrency = 4 } = {}) {
  const key = randomBytes(32);
  const digest = value => createHmac('sha256',key).update(JSON.stringify(value)).digest('hex');
  const pair = boundedCounters({limit:5,windowMs:15*60_000,now});
  // Shared office networks must tolerate several administrators; a single IP
  // cannot exhaust the full budget of another account with one identity.
  const ip = boundedCounters({limit:40,windowMs:15*60_000,now});
  const identity = boundedCounters({limit:20,windowMs:15*60_000,now});
  const global = boundedCounters({limit:120,windowMs:60_000,capacity:1,now});
  let active=0;
  const keys=(address,username)=>({
    pair:digest([address,username.normalize('NFKC').toLowerCase()]),
    ip:digest(address),identity:digest(username.normalize('NFKC').toLowerCase())
  });
  return {
    begin(address,username) {
      if(active>=concurrency) return {retryAfter:1};
      const k=keys(address,username);
      // Reject exhausted narrow budgets before consuming wider budgets. All
      // admitted requests are charged before I/O, independent of account existence.
      const retryAfter=pair.take(k.pair)||ip.take(k.ip)||identity.take(k.identity)||global.take('all');
      if(retryAfter) return {retryAfter};
      active++;
      let released=false;
      return {release(){if(!released){released=true;active--;}}};
    },
    success(address,username) {
      const k=keys(address,username);
      pair.clear(k.pair);
      // Do not clear the aggregate IP/global attempt count on a valid login.
      identity.clear(k.identity);
    }
  };
}
