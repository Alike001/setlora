import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import * as S from '../src/signed-invoice.js';
const wallet = new ethers.Wallet('0x' + '1'.repeat(64)), other = new ethers.Wallet('0x' + '2'.repeat(64));
const T = '0x00001E6100000000000000000000000000010000', P = '0x' + 'b'.repeat(40);
const ctx = { chainId: 420420777n, contract: '0x' + 'c'.repeat(40), protocol: 2, asset: { address: T, symbol: 'pUSD', decimals: 6, inputDecimals: 6 } };
const base = { supplier: wallet.address, supplierName: 'Acme Ltd', payer: ethers.ZeroAddress, invoice: 'acme-007', token: T, amount: '1500000', issuedAt: '1796000000', dueAt: '0', description: 'Diseño web' };
const make = async (patch = {}, c = ctx, w = wallet) => {
  const invoice = S.normalizeInvoice({ ...base, ...patch }, c);
  const signature = await w.signTypedData(S.invoiceDomain(c), S.INVOICE_TYPES, invoice);
  return { invoice, signature, link: S.encodeInvoice(invoice, signature) };
};
const store = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), m }; };

test('signed invoice round-trips through its link in canonical form', async () => {
  const { link } = await make();
  assert.match(link, /^[A-Za-z0-9_-]+$/);
  const { invoice } = S.decodeInvoice(link, ctx);
  assert.equal(invoice.invoice, 'ACME-7'); assert.equal(invoice.description, 'Diseño web');
});
test('changing ANY signed field invalidates the invoice', async () => {
  const { invoice, signature } = await make();
  const changes = { supplier: other.address, supplierName: 'Evil', payer: ethers.getAddress(P), invoice: 'ACME-8', amount: '1500001',
    issuedAt: '1796000001', dueAt: '1796000002', description: 'x', token: P };
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(base).sort());
  for (const [field, value] of Object.entries(changes))
    assert.throws(() => S.verifyInvoice({ ...invoice, [field]: value }, signature, ctx), undefined, field);
  assert.throws(() => S.decodeInvoice(S.encodeInvoice({ ...invoice, amount: '9' }, signature), ctx), /does not match/);
});
test('signatures do not carry over to another signer, network, contract or token', async () => {
  const { invoice, signature, link } = await make();
  await assert.rejects(async () => S.verifyInvoice(invoice, (await make({}, ctx, other)).signature, ctx), /does not match/);
  assert.throws(() => S.decodeInvoice(link, { ...ctx, chainId: 780780777n }), /does not match/);
  assert.throws(() => S.decodeInvoice(link, { ...ctx, contract: P }), /does not match/);
  assert.throws(() => S.decodeInvoice(link, { ...ctx, asset: { ...ctx.asset, address: P } }), /different token/);
  // High-s twin of a valid signature must not verify.
  const s = ethers.Signature.from(signature);
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const twin = s.r + (n - BigInt(s.s)).toString(16).padStart(64, '0') + (s.v === 27 ? '1c' : '1b');
  assert.throws(() => S.verifyInvoice(invoice, twin, ctx), /invalid/);
});
test('damaged, oversized and malformed links are refused', async () => {
  const { link } = await make();
  const pack = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  for (const bad of ['', '%%%', link.slice(0, -9), 'A'.repeat(4097), '<script>', pack(null), pack({}), pack([1]), pack([2, ...Array(10).fill('')]), pack([1, ...Array(10).fill(5)])])
    assert.throws(() => S.decodeInvoice(bad, ctx), undefined, bad.slice(0, 20));
});
test('validly signed but non-canonical data is refused', async () => {
  for (const patch of [{ invoice: 'acme-007' }, { supplierName: ' Acme ' }]) {
    const raw = { ...base, invoice: 'ACME-7', ...patch };
    const signature = await wallet.signTypedData(S.invoiceDomain(ctx), S.INVOICE_TYPES, raw);
    assert.throws(() => S.verifyInvoice(raw, signature, ctx), /canonical/);
  }
});
test('unsafe or nonsensical fields are refused before signing', () => {
  for (const patch of [{ supplierName: '' }, { supplierName: 'A'.repeat(61) }, { supplierName: 'a\u202eb' }, { description: 'a\u200bb' }, { description: 'a\nb' },
    { amount: '0' }, { amount: '-1' }, { amount: '1.5' }, { amount: 5 }, { amount: (1n << 256n).toString() }, { payer: 'bob' }, { payer: wallet.address },
    { supplier: ethers.ZeroAddress }, { invoice: 'no-number' }, { issuedAt: '0' }, { dueAt: '5' }, { dueAt: 'NaN' }])
    assert.throws(() => S.normalizeInvoice({ ...base, ...patch }, ctx), undefined, JSON.stringify(patch));
  assert.throws(() => S.normalizeInvoice(base, { ...ctx, protocol: 1 }), /digits only/);
  assert.equal(S.normalizeInvoice({ ...base, invoice: '0042' }, { ...ctx, protocol: 1 }).invoice, '42');
  const pot = { ...ctx, asset: { address: ethers.ZeroAddress, symbol: 'POT', decimals: 18, inputDecimals: 14 } };
  assert.throws(() => S.normalizeInvoice({ ...base, token: ethers.ZeroAddress, amount: '10001' }, pot), /amount/);
});
test('payer restriction and self-payment are enforced', async () => {
  const { invoice } = await make({ payer: P });
  S.assertPayable(invoice, P.toUpperCase().replace('0X', '0x'));
  assert.throws(() => S.assertPayable(invoice, other.address), /addressed to/);
  assert.throws(() => S.assertPayable(invoice, wallet.address), /own wallet/);
});
test('adding a row never overwrites, duplicates or exceeds the batch', async () => {
  const { invoice } = await make();
  const blank = { invoice: '', recipient: '', amount: '', note: '' }, row = i => ({ invoice: `X-${i}`, recipient: P, amount: '1', note: '' });
  assert.deepEqual(S.addInvoiceRow([blank], invoice, ctx.asset, 50), [{ invoice: 'ACME-7', recipient: wallet.address, amount: '1.5', note: 'Acme Ltd: Diseño web' }]);
  assert.equal(S.addInvoiceRow([row(1), { ...blank, amount: '2' }], invoice, ctx.asset, 50).length, 3);
  assert.throws(() => S.addInvoiceRow([{ ...row(1), invoice: 'acme-0007' }], invoice, ctx.asset, 50), /already contains/);
  assert.throws(() => S.addInvoiceRow([row(1), row(2)], invoice, ctx.asset, 2), /full/);
});
test('edited rows are detected as changed', async () => {
  const { invoice } = await make(), item = { invoice: 'ACME-7', recipient: wallet.address.toLowerCase(), amount: 1500000n };
  assert.equal(S.signedState(item, [invoice]).state, 'signed');
  assert.equal(S.signedState({ ...item, amount: 1n }, [invoice]).state, 'changed');
  assert.equal(S.signedState({ ...item, recipient: P }, [invoice]).state, 'changed');
  assert.equal(S.signedState({ ...item, invoice: 'ACME-8' }, [invoice]).state, 'unsigned');
});
test('stored copies are scoped, re-verified and removable', async () => {
  const s = store(), a = await make(), b = await make({ invoice: 'B-1' });
  S.saveSigned(s, ctx, P, a.link); S.saveSigned(s, ctx, P, b.link); S.saveSigned(s, ctx, P, a.link);
  assert.equal(S.readSigned(s, ctx, P).length, 2);
  assert.equal(S.readSigned(s, ctx, other.address).length, 0);
  S.dropSigned(s, ctx, P, 'ACME-7');
  assert.deepEqual(S.readSigned(s, ctx, P).map(x => x.invoice), ['B-1']);
  s.setItem(S.signedKey(ctx, P), JSON.stringify([b.link.slice(0, -3), 'x', 5, null, a.link]));
  assert.deepEqual(S.readSigned(s, ctx, P).map(x => x.invoice), ['ACME-7']);
  assert.throws(() => S.saveSigned({ ...s, setItem() { throw new Error('blocked'); } }, ctx, P, b.link), /blocked/);
});
test('renaming a signed row is suspected; unrelated bills are not', async () => {
  const { invoice } = await make(), item = { invoice: 'ACME-8', recipient: wallet.address.toLowerCase(), amount: 1500000n };
  assert.equal(S.suspectedRenames([item], [invoice])[0].original.invoice, 'ACME-7');
  assert.equal(S.suspectedRenames([{ ...item, amount: 1n }], [invoice]).length, 0);
  assert.equal(S.suspectedRenames([{ ...item, recipient: P }], [invoice]).length, 0);
  assert.equal(S.suspectedRenames([item, { ...item, invoice: 'ACME-7' }], [invoice]).length, 0);
  assert.equal(S.suspectedRenames([item], []).length, 0);
});
