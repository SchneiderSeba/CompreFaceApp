import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const bytes = await derive(password,salt,64);
  return salt.toString('hex')+':'+bytes.toString('hex');
}
export async function verifyPassword(password, hash) {
  if (typeof password !== 'string' || typeof hash !== 'string') return false;
  const [saltHex,hashHex,extra] = hash.split(':');
  if (extra !== undefined || !/^[0-9a-f]{32}$/.test(saltHex || '') || !/^[0-9a-f]{128}$/.test(hashHex || '')) return false;
  const expected=Buffer.from(hashHex,'hex');
  const actual=await derive(password,Buffer.from(saltHex,'hex'),expected.length);
  return timingSafeEqual(expected,actual);
}
