import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoginPolicy, verifyAdminCredential } from '../src/login-policy.js';
import { hashPassword } from '../src/admin-password.js';

test('unknown and malformed stored hashes run exactly one comparable derivation', async()=>{
  const calls=[];
  const verify=async (password,hash)=>{calls.push({password,hash});return true;};
  const hash=await hashPassword('fixture-password');
  assert.equal(await verifyAdminCredential('fixture-password', {password_hash:hash},verify),true);
  assert.equal(await verifyAdminCredential('fixture-password', null,verify),false);
  assert.equal(await verifyAdminCredential('fixture-password', {password_hash:'bad'},verify),false);
  assert.equal(calls.length,3);
  assert.ok(calls.every(({hash})=>/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash)));
  assert.equal(await verifyAdminCredential('incorrect',{password_hash:hash}),false);
});
test('case variants share the pair budget, while other accounts on one IP remain usable',()=>{
  let time=0; const policy=createLoginPolicy({now:()=>time});
  for(let i=0;i<5;i++)policy.begin('office','Admin').release();
  assert.ok(policy.begin('office','ADMIN').retryAfter);
  policy.begin('office','OtherAdmin').release();
  policy.begin('another','admin').release();
  time+=15*60_000;policy.begin('office','admin').release();
});
test('distributed identity, IP, concurrency and global admission have bounded budgets',()=>{
  const policy=createLoginPolicy();
  for(let i=0;i<20;i++)policy.begin(`ip-${i}`,'same').release();
  assert.ok(policy.begin('ip-x','same').retryAfter);
  for(let i=0;i<40;i++)policy.begin('shared',`user${i}`).release();
  assert.ok(policy.begin('shared','extra').retryAfter);
  const slots=Array.from({length:4},(_,i)=>policy.begin('limited',`slot${i}`));
  assert.ok(policy.begin('limited','extra').retryAfter);
  for(const slot of slots){slot.release();slot.release();}
  // Reset a successful narrow budget, not the global limiter.
  const busy=createLoginPolicy();
  for(let i=0;i<120;i++){busy.begin(`ip${i}`,`u${i}`).release();busy.success(`ip${i}`,`u${i}`);}
  assert.ok(busy.begin('last','last').retryAfter);
});
