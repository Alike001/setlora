import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { parseReference, validateInvoices } from '../src/invoice.js';
import { PROTOCOLS } from '../src/protocol.js';
import { resolveConfig, liveConfigProblems, assertBatchCap, addChainParams } from '../src/config.js';
import { parseCsv } from '../src/csv.js';
import { recoverySnapshot } from '../src/recovery.js';
import { extractBatchFromReceipt } from '../src/public-proof.js';
import { validHistoryEntry } from '../src/history.js';
const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40), T = '0x' + 'd'.repeat(40), H = '0x' + 'e'.repeat(64);
const v2 = PROTOCOLS[2];
const rows = n => Array.from({ length: n }, (_, i) => ({ invoice: `ACME-${i + 1}`, recipient: A, amount: '1' }));

test('references ignore case, spacing and leading zeros, but keep distinct IDs distinct', () => {
  for (const same of ['ACME-2026-7', ' acme-2026-007 ', 'Acme-2026-07']) assert.equal(parseReference(same).id, 'ACME-2026-7');
  assert.notEqual(parseReference('A-1-2').id, parseReference('A-12').id);
  assert.deepEqual(parseReference('1001'), { series: '', number: 1001n, id: '1001' });
  for (const bad of ['', 'ACME-', '0', 'A-000', 'A B-1', 'É-1', 'A'.repeat(32) + '1', '<b>1', '1'.repeat(79), (1n << 256n).toString()])
    assert.throws(() => parseReference(bad), undefined, bad);
});
test('V2 accepts 50 invoices, refuses 51 and catches retyped duplicates', () => {
  const run = r => validateInvoices(r, ethers.isAddress, 6, { protocol: 2 });
  assert.equal(run(rows(50)).items.length, 50);
  assert.throws(() => run(rows(51)), /between 1 and 50/);
  assert.throws(() => run([{ ...rows(1)[0], invoice: 'INV-7' }, { ...rows(1)[0], invoice: 'inv-007' }]), /repeated/);
  assert.throws(() => run([{ ...rows(1)[0], invoice: 'no number' }]), /^Error: Invoice row 1:/);
  const csv = n => 'invoice,recipient,amount\n' + rows(n).map(r => `${r.invoice},${A},1`).join('\n');
  assert.equal(parseCsv(csv(50), 50).length, 50);
  assert.throws(() => parseCsv(csv(51), 50), /Maximum 50/);
});
test('POT amounts keep 14-decimal precision and scale to 18', () => {
  const run = amount => validateInvoices([{ ...rows(1)[0], amount }], ethers.isAddress, 14, { protocol: 2, scale: 10000n });
  assert.equal(run('0.00000000000001').total, 10000n);
  assert.equal(run('1').total, 10n ** 18n);
  assert.throws(() => run('0.000000000000001'), /14 decimal/);
});
const items = [{ invoice: 'ACME-2026-7', recipient: A, amount: 10000n }, { invoice: '1001', recipient: B, amount: 20000n }];
test('V2 calldata round-trips exactly; native value equals the total', () => {
  const data = v2.iface.encodeFunctionData('settle', v2.args(items, T));
  const decoded = v2.decodeCall(v2.iface.parseTransaction({ data }).args);
  assert.deepEqual(decoded.items.map(x => [x.invoice, x.recipient.toLowerCase(), x.amount]), items.map(x => [x.invoice, x.recipient, x.amount]));
  assert.equal(v2.value(items, true), 30000n); assert.equal(v2.value(items, false), 0n);
});
test('V2 recovery rejects wrong tokens, wrong value and non-canonical IDs', () => {
  const recover = ({ token = T, native = false, value = 0n, list = v2.args(items, token), trusted = token } = {}) => {
    const data = v2.iface.encodeFunctionData('settle', list);
    return recoverySnapshot({ hash: H, transaction: { hash: H, from: A, to: C, chainId: 1n, value, data },
      parsed: v2.iface.parseTransaction({ data }), encodedData: data, payer: A, contract: C, chainId: 1n,
      isAddress: ethers.isAddress, version: 2, token: trusted, native });
  };
  assert.deepEqual(recover().items.map(x => x.invoice), ['ACME-2026-7', '1001']);
  assert.throws(() => recover({ trusted: B }), /different token/);
  assert.throws(() => recover({ value: 1n }), /native tokens/);
  assert.equal(recover({ token: ethers.ZeroAddress, native: true, value: 30000n }).items.length, 2);
  assert.throws(() => recover({ token: ethers.ZeroAddress, native: true, value: 29999n }), /native tokens/);
  const raw = series => [T, [{ series: ethers.encodeBytes32String(series), number: 7n, recipient: A, amount: 1n }]];
  for (const series of ['acme-', 'ACME-0', 'ACME 1']) assert.throws(() => recover({ list: raw(series) }));
});
test('public proof refuses a settlement made with a worthless look-alike token', () => {
  const log = (name, args) => ({ address: C, ...v2.iface.encodeEventLog(name, args) });
  const receipt = (token, batchToken = token) => ({ from: A, to: C, logs: [
    log('InvoiceSettled', [A, B, token, ethers.encodeBytes32String('ACME-'), 7n, 5n]), log('BatchSettled', [A, batchToken, 1n, 5n])] });
  const run = (...tokens) => extractBatchFromReceipt(receipt(...tokens), C, v2.iface, { version: 2, token: T });
  assert.equal(run(T).items[0].invoice, 'ACME-7');
  assert.throws(() => run(B), /does not recognize/);
  assert.throws(() => run(B, T), /does not recognize/);
  assert.throws(() => run(T, B), /does not recognize/);
});
test('history accepts canonical V2 records only', () => {
  const rec = invoice => ({ status: 'confirmed', hash: H, contract: C, payer: A, chainId: '1', items: [{ invoice, recipient: B, amount: '5' }] });
  assert.equal(validHistoryEntry(rec('ACME-7'), 1n, C, A), true);
  assert.equal(validHistoryEntry(rec('acme-007'), 1n, C, A), false);
});
test('testnet stays the default; live has no testnet fallback', () => {
  const t = resolveConfig({});
  assert.equal(t.chainId, 420420777n); assert.equal(t.protocol, 1); assert.equal(t.asset.symbol, 'pUSD');
  const live = resolveConfig({ VITE_SETLORA_NETWORK: 'live' });
  assert.deepEqual([live.chainId, live.rpc, live.contract, live.asset.address, live.protocol], [780780777n, '', '', '', 2]);
  assert.ok(liveConfigProblems(live).length >= 3);
  const ok = { VITE_SETLORA_NETWORK: 'live', VITE_RPC_URL: 'https://rpc.example', VITE_SETLORA_CONTRACT_ADDRESS: C, VITE_SETLORA_ASSET: 'native', VITE_MAX_BATCH_TOTAL: '25' };
  assert.deepEqual(liveConfigProblems(resolveConfig(ok)), []);
  for (const bad of [{ VITE_RPC_URL: 'https://test-evm-rpc-v3.portaldot.dev' }, { VITE_RPC_URL: 'http://rpc.example' },
    { VITE_SETLORA_CONTRACT_ADDRESS: '0x2d17199920251f7eec8a555043c8387194ff5d1b' }, { VITE_SETLORA_ASSET: '' }, { VITE_MAX_BATCH_TOTAL: '' }, { VITE_MAX_BATCH_TOTAL: 'lots' }, { VITE_MAX_BATCH_TOTAL: '0' }])
    assert.ok(liveConfigProblems(resolveConfig({ ...ok, ...bad })).length, JSON.stringify(bad));
  assert.throws(() => resolveConfig({ VITE_SETLORA_NETWORK: 'live', VITE_SETLORA_PROTOCOL: '1' }));
  assert.throws(() => resolveConfig({ VITE_SETLORA_NETWORK: 'toString' }), /Unknown/);
  assert.throws(() => resolveConfig({ VITE_SETLORA_ASSET: 'native' }), /protocol 2/);
});
test('batch limit is exact, optional on testnet, and fails closed when malformed', () => {
  const run = (max, total, extra = {}) => assertBatchCap(total, resolveConfig({ VITE_MAX_BATCH_TOTAL: max, ...extra }));
  run('', 1n << 200n); run('1.5', 1500000n);
  assert.throws(() => run('1.5', 1500001n), /over the current limit of 1.5 pUSD/);
  const pot = { VITE_SETLORA_ASSET: 'native', VITE_SETLORA_PROTOCOL: '2' };
  run('25', 25n * 10n ** 18n, pot);
  assert.throws(() => run('25', 25n * 10n ** 18n + 1n, pot), /limit/);
  for (const bad of ['abc', '-1', '1e3', '0', '0.0', '1.0000001', ' 5']) assert.throws(() => run(bad, 1n), /invalid/, bad);
});
test('display amounts are grouped and never rounded', async () => {
  const { formatAmount } = await import('../src/format.js');
  assert.equal(formatAmount(1850000000n, 6), '1,850.00');
  assert.equal(formatAmount(1n, 6), '0.000001');
  assert.equal(formatAmount(1234567890123n, 6), '1,234,567.890123');
  assert.equal(formatAmount(10000n, 18), '0.00000000000001');
  assert.equal(formatAmount(0n, 6), '0.00');
});
test('add-network values are the published ones for each network', () => {
  assert.deepEqual(addChainParams(resolveConfig({})), { chainId: '0x190f1ca9', chainName: 'PortaldotV3 Testnet',
    nativeCurrency: { name: 'tPOTv3', symbol: 'tPOTv3', decimals: 18 }, rpcUrls: ['https://test-evm-rpc-v3.portaldot.dev'] });
  const live = addChainParams(resolveConfig({ VITE_SETLORA_NETWORK: 'live', VITE_RPC_URL: 'https://live-evm-rpc-v3.portaldot.dev' }));
  assert.deepEqual(live, { chainId: '0x2e89c4e9', chainName: 'PortaldotV3 Live', nativeCurrency: { name: 'POT', symbol: 'POT', decimals: 18 }, rpcUrls: ['https://live-evm-rpc-v3.portaldot.dev'] });
});
