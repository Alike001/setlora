import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { parsePastedRows, fieldProblem, likelyDuplicates, addressHue, sampleRows } from '../src/ux.js';

const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
const opts = { protocol: 2, decimals: 6, isAddress: ethers.isAddress };

test('spreadsheet rows paste as invoices; ordinary pastes are left alone', () => {
  const rows = parsePastedRows(`Invoice\tRecipient\tAmount\tNote\r\nACME-1\t${A}\t12.50\tDesign, phase 2\nACME-2\t${B}\t3\t\n`);
  assert.deepEqual(rows, [
    { invoice: 'ACME-1', recipient: A, amount: '12.50', note: 'Design, phase 2' },
    { invoice: 'ACME-2', recipient: B, amount: '3', note: '' },
  ]);
  assert.equal(parsePastedRows(`ACME-1,${A},5\nACME-2,${B},6`).length, 2);
  for (const plain of ['', A, '12.50', 'hello world', 'one\ntwo', 'a\tb']) assert.equal(parsePastedRows(plain), null, plain);
  assert.equal(parsePastedRows('invoice\trecipient\tamount'), null);
  assert.throws(() => parsePastedRows(Array.from({ length: 51 }, (_, i) => `X-${i}\t${A}\t1`).join('\n'), 50), /at most 50/);
  assert.equal(parsePastedRows(`X-1\t${A}\t1\t${'n'.repeat(300)}`)[0].note.length, 100);
});

test('field problems are specific and empty fields wait for review', () => {
  for (const key of ['invoice', 'recipient', 'amount', 'note']) assert.equal(fieldProblem(key, '', opts), '');
  assert.equal(fieldProblem('invoice', 'ACME-7', opts), '');
  assert.match(fieldProblem('invoice', 'no number', opts), /Invoice ID/);
  assert.match(fieldProblem('invoice', 'ACME-7', { ...opts, protocol: 1 }), /whole number/);
  assert.equal(fieldProblem('invoice', '4004', { ...opts, protocol: 1 }), '');
  assert.match(fieldProblem('recipient', '0x123', opts), /40 more/);
  assert.match(fieldProblem('recipient', '0x' + '0'.repeat(40), opts), /zero address/);
  const good = ethers.getAddress('0x' + 'ab'.repeat(20));
  assert.equal(fieldProblem('recipient', good, opts), '');
  const broken = good.slice(0, 2) + (good[2] === good[2].toUpperCase() ? good[2].toLowerCase() : good[2].toUpperCase()) + good.slice(3);
  if (broken !== good && /[a-f]/i.test(good[2])) assert.match(fieldProblem('recipient', broken, opts), /typing mistake/);
  assert.equal(fieldProblem('amount', '1.25', opts), '');
  assert.match(fieldProblem('amount', '1.0000001', opts), /decimal/);
  assert.match(fieldProblem('amount', 'abc', opts), /positive/);
});

test('likely duplicates: same wallet and amount under different IDs', () => {
  const items = [{ invoice: 'A-1', recipient: A, amount: 5n }, { invoice: 'A-2', recipient: A.toUpperCase().replace('0X', '0x'), amount: 5n },
    { invoice: 'A-3', recipient: A, amount: 6n }, { invoice: 'B-1', recipient: B, amount: 5n }];
  const pairs = likelyDuplicates(items);
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].map(i => i.invoice), ['A-1', 'A-2']);
});

test('address colours are stable and spread out', () => {
  assert.equal(addressHue(A), addressHue(A.toUpperCase().replace('0X', '0x')));
  const hues = new Set(Array.from({ length: 50 }, () => addressHue(ethers.Wallet.createRandom().address)));
  assert.ok(hues.size > 30);
  for (const h of hues) assert.ok(h >= 0 && h < 360);
});

test('sample rows are labelled and valid for each protocol', () => {
  const rows2 = sampleRows(2, () => A), rows1 = sampleRows(1, () => A);
  assert.deepEqual(rows2.map(r => r.invoice), ['SAMPLE-1', 'SAMPLE-2', 'SAMPLE-3']);
  assert.ok(rows1.every(r => /^\d+$/.test(r.invoice)));
  assert.ok(rows2.every(r => r.note.startsWith('Sample:') && fieldProblem('amount', r.amount, opts) === ''));
});
