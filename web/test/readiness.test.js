import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRecipientReadiness, explainRecipientFailure } from '../src/readiness.js';
const items = [
  {invoice:1001n,recipient:'0x'+'a'.repeat(40),amount:100000n},
  {invoice:1002n,recipient:'0x'+'b'.repeat(40),amount:150000n},
  {invoice:1003n,recipient:'0x'+'c'.repeat(40),amount:200000n} ];
test('all successful read-only simulations show ready',async()=>{
  const result=await checkRecipientReadiness(items,async()=>true);
  assert.equal(result.ready,true); assert.equal(result.checks.length,3);
  assert.ok(result.checks.every(r=>r.status==='ready'));
});
test('one CannotCreate blocks the batch and gives native-account guidance',async()=>{
  const result=await checkRecipientReadiness(items,async item=>{if(item.invoice===1002n) throw new Error('Token(CannotCreate)'); return true;});
  assert.equal(result.ready,false); assert.equal(result.checks[1].status,'blocked');
  assert.match(result.checks[1].message,/native account/);
  assert.equal(result.checks[2].status,'ready');
});
test('an RPC outage fails closed rather than being treated as ready',async()=>{
  const result=await checkRecipientReadiness(items,async()=>{throw new Error('network timeout');});
  assert.equal(result.ready,false); assert.equal(result.checks.length,3);
  assert.match(result.checks[0].message,/network/);
});
test('simulation returning false blocks payment',async()=>{
  const result=await checkRecipientReadiness(items,async()=>false);
  assert.equal(result.ready,false);
});
test('a zero native balance alone never determines readiness',async()=>{
  const result=await checkRecipientReadiness(items,async()=>true);
  assert.equal(result.ready,true); // No balance-based heuristic.
});
test('invalid input is refused',async()=>{
  await assert.rejects(()=>checkRecipientReadiness([],async()=>true),/valid invoice/);
});
test('token min-balance and unknown errors are actionable, not guaranteed causes',()=>{
  assert.match(explainRecipientFailure('BelowMinimum'),/minimum/);
  assert.match(explainRecipientFailure('unrecognized error'),/could not simulate/);
});

test('identical checks run once, in parallel, and every invoice keeps its own result in order',async()=>{
  const r=i=>'0x'+String(i).repeat(40);let calls=0,live=0,peak=0;
  const items=Array.from({length:50},(_,i)=>({invoice:`T-${i}`,recipient:r(i%3),amount:10000n}));
  items.push({invoice:'T-x',recipient:r(1),amount:5n});
  const result=await checkRecipientReadiness(items,async item=>{calls++;peak=Math.max(peak,++live);await new Promise(d=>setTimeout(d,5));live--;if(item.amount===5n)throw new Error('BalanceLow');return true;},()=>{});
  assert.equal(calls,4);assert.ok(peak>1&&peak<=8);
  assert.deepEqual(result.checks.map(c=>c.invoice),items.map(i=>i.invoice));
  assert.equal(result.checks.at(-1).status,'blocked');assert.equal(result.checks[1].status,'ready');assert.equal(result.ready,false);
  const many=Array.from({length:40},(_,i)=>({invoice:String(i),recipient:'0x'+i.toString(16).padStart(40,'0'),amount:1n}));
  let p2=0,l2=0;await checkRecipientReadiness(many,async()=>{p2=Math.max(p2,++l2);await new Promise(d=>setTimeout(d,3));l2--;return true;});
  assert.ok(p2<=8,'never more than 8 at once');
});
