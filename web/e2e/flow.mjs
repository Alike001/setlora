// Drives the real app in Chrome against a throwaway local chain (anvil) that uses the
// testnet chain ID. The wallet is simulated; nothing here can reach a public network.
// Needs Foundry and Chrome (CHROME_PATH). Run: npm run test:e2e
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { ethers } from 'ethers';
import { chromium } from 'playwright-core';

const web = resolve(import.meta.dirname, '..'), contracts = resolve(web, '../contracts');
const RPC = 'http://127.0.0.1:8599';
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil's public test key
const temp = mkdtempSync(join(tmpdir(), 'setlora-e2e-'));
const children = [];
const start = (cmd, args, options = {}) => { const c = spawn(cmd, args, { detached: true, stdio: 'ignore', ...options }); children.push(c); return c; };
const stop = c => { try { process.kill(-c.pid); } catch { /* Already stopped. */ } };
const pause = ms => new Promise(done => setTimeout(done, ms));
async function until(probe, label) {
  for (let i = 0; i < 120; i++) { try { if (await probe()) return; } catch { /* Not ready. */ } await pause(500); }
  throw new Error(`Timed out: ${label}`);
}
const provider = new ethers.JsonRpcProvider(RPC, 420420777, { staticNetwork: true });
const deploy = target => execFileSync('forge', ['create', target, '--root', contracts, '--out', join(temp, 'out'),
  '--cache-path', join(temp, 'cache'), '--rpc-url', RPC, '--private-key', KEY, '--broadcast'], { encoding: 'utf8' }).match(/Deployed to: (\S+)/)[1];
let passed = 0;
const ok = name => { passed++; console.log(`  ✓ ${name}`); };
let browser, port = 5280;
const errors = [];

async function app(env, run) {
  const base = `http://127.0.0.1:${++port}`;
  const server = start('npx', ['vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: web, env: { ...process.env, VITE_SETLORA_NETWORK: 'testnet', VITE_SETLORA_PROTOCOL: '2', VITE_RPC_URL: RPC, VITE_SETLORA_ASSET: '', VITE_MAX_BATCH_TOTAL: '', ...env } });
  try { await until(async () => (await fetch(`${base}/app.html`)).ok, 'app server'); await run(base); } finally { stop(server); }
}
async function user(account, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const state = { account, calls: [], reject: false };
  await context.exposeFunction('__rpc', async (method, params) => {
    state.calls.push(method);
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return { result: [state.account] };
    if (state.reject && /sign/i.test(method)) return { error: { code: 4001, message: 'rejected' } };
    try { return { result: await provider.send(method, params ?? []) }; }
    catch (e) { return { error: { code: e.error?.code ?? -32000, message: e.error?.message ?? e.message } }; }
  });
  await context.addInitScript(() => { window.ethereum = { isMetaMask: true, on() {}, removeListener() {}, request: async ({ method, params }) => {
    const { result, error } = await window.__rpc(method, params);
    if (error) throw Object.assign(new Error(error.message), error);
    return result;
  } }; });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const text = id => page.locator('#' + id).textContent();
  const see = (id, pattern) => page.waitForFunction(([i, p]) => new RegExp(p).test(document.getElementById(i)?.textContent ?? ''), [id, pattern], { timeout: 45000 })
    .catch(async () => { throw new Error(`#${id}: expected /${pattern}/, got "${await text(id)}"`); });
  return { page, state, text, see, context,
    connected: () => page.waitForFunction(() => !document.getElementById('wallet-menu').hidden, null, { timeout: 45000 }),
    async connect() { await page.click('#connect'); await page.locator('.wallet-choice').first().click(); },
    async csv(rows, expected = rows.length) {
      const body = 'invoice,recipient,amount\n' + rows.map(r => r.join(',')).join('\n');
      await page.setInputFiles('#csvfile', { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(body) });
      if (expected) await page.waitForFunction(([n, id]) => document.querySelectorAll('#invoice-rows tr').length === n && document.getElementById('setlora-invoice-0').value === id, [expected, rows[0][0]]);
    },
    edit: async () => { await page.evaluate(() => { location.hash = '#pay'; }); await page.locator('#setlora-invoice-0').waitFor({ state: 'visible' }); },
    async settle() {
      await page.click('#settle');
      await see('transaction-status', 'Included in block');
      assert.equal(await page.evaluate(() => location.hash), '#details');
      assert(await page.locator('#transaction-status').isVisible(), 'payment progress is on screen');
      assert.equal(await page.locator('#export-receipt').isDisabled(), true);
      await provider.send('anvil_mine', ['0x20']);
      await see('transaction-status', '^Paid');
    } };
}
const balance = async (token, who) => BigInt(await provider.call({ to: token, data: ethers.id('balanceOf(address)').slice(0, 10) + who.slice(2).padStart(64, '0') }));

async function batches(accounts, native) {
  const contract = deploy('src/SetloraBatchV2.sol:SetloraBatchV2'), token = deploy('../web/e2e/TestToken.sol:TestToken');
  const env = { VITE_SETLORA_CONTRACT_ADDRESS: contract, VITE_PUSD_ADDRESS: token, VITE_MAX_BATCH_TOTAL: native ? '1' : '100', ...(native ? { VITE_SETLORA_ASSET: 'native' } : {}) };
  const amount = native ? '0.00000000000001' : '1.5', units = native ? 10000n : 1500000n;
  const recipients = Array.from({ length: 50 }, () => ethers.Wallet.createRandom().address);
  const rows = n => Array.from({ length: n }, (_, i) => [`acme-2026-${String(i + 1).padStart(3, '0')}`, recipients[i % 50], amount]);
  await app(env, async base => {
    const u = await user(accounts[0]);
    await u.page.goto(`${base}/app.html#pay`); await u.connect(); await u.connected();
    await u.csv(rows(51), 0); await u.see('review-status', 'Maximum 50'); ok('51 invoices refused');
    if (!native) {
      await u.page.reload(); await u.connected();
      await u.page.waitForFunction(() => !document.getElementById('try-sample').hidden);
      await u.page.click('#try-sample'); assert.equal(await u.page.locator('#invoice-rows tr').count(), 3);
      assert.match(await u.page.inputValue('#setlora-invoice-0'), /SAMPLE-1/); assert(await u.page.locator('#try-sample').isHidden()); ok('sample invoices fill the table, then the button hides');
      await u.page.fill('#setlora-recipient-0', '0x123'); await u.page.locator('#setlora-recipient-0').blur();
      await u.see('invoice-rows', '40 more characters'); assert.equal(await u.page.getAttribute('#setlora-recipient-0', 'aria-invalid'), 'true');
      await u.page.fill('#setlora-recipient-0', recipients[0]); assert.equal(await u.page.locator('.field-error').count(), 0); ok('field errors appear on leaving a field and clear on fixing it');
      const tsv = [['Invoice', 'Recipient', 'Amount'], ['PASTE-1', recipients[1], amount], ['PASTE-2', recipients[1], amount], ['PASTE-3', recipients[2], amount]].map(r => r.join('\t')).join('\n');
      await u.page.evaluate(() => { location.hash = '#pay'; });
      await u.page.locator('#setlora-invoice-1').evaluate((el, text) => { const d = new DataTransfer(); d.setData('text/plain', text); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); }, tsv);
      await u.see('review-status', 'Pasted 3 invoices'); assert.equal(await u.page.locator('#invoice-rows tr').count(), 6);
      assert.equal(await u.page.inputValue('#setlora-invoice-1'), 'SAMPLE-2'); assert.equal(await u.page.inputValue('#setlora-invoice-2'), 'PASTE-1');
      assert.equal(await u.page.inputValue('#setlora-invoice-5'), 'SAMPLE-3'); ok('spreadsheet rows paste after the row, never overwriting it');
      for (const i of [0, 2]) await u.page.locator('#invoice-rows button.delete').first().click();
      await u.page.locator('#invoice-rows button.delete').last().click();
      await u.page.click('#review'); await u.see('review-status', 'Approve exactly|Ready for explicit');
      await u.see('duplicate-warning', 'PASTE-1 and PASTE-2'); ok('same wallet and amount under two IDs is flagged before paying');
      await u.edit();
    }
    await u.csv([['BIG-1', recipients[0], '101']]); await u.page.click('#review'); await u.see('review-status', 'over the current limit');
    assert.equal(await u.page.locator('#settle').isDisabled(), true); ok('batch over the launch limit refused');
    await u.csv(rows(50)); await u.page.click('#review'); await u.see('review-status', 'Approve exactly|Ready for explicit');
    if (!native) { await u.page.click('#approve'); await u.page.waitForFunction(() => !document.getElementById('settle').disabled, null, { timeout: 45000 }); }
    await u.settle();
    for (const r of recipients) assert.equal(native ? await provider.getBalance(r) : await balance(token, r), units);
    ok('50 invoices paid exactly, confirmed only after finality');
    await u.page.reload(); await u.connected();
    assert.equal(await u.page.inputValue('#setlora-invoice-0'), ''); ok('paid invoices are cleared from the draft');
    const hash = await u.page.locator('#evidence code').first().textContent();
    await u.page.goto(`${base}/proof.html?tx=${hash}`); await u.see('result-state', '^Verified$'); ok('public verifier confirms it');
    await u.page.goto(`${base}/app.html#pay`); await u.connected();
    await u.csv([['ACME-2026-1', recipients[5], amount]]); await u.page.click('#review'); await u.see('review-status', 'Already settled'); ok('retyped invoice ID cannot be paid again');
    await u.edit(); await u.csv([['SELF-1', accounts[0], amount]]); await u.page.click('#review'); await u.see('review-status', 'own wallet'); ok('self-payment refused');
    await u.context.close();
  });
}

async function invoices(accounts) {
  const contract = deploy('src/SetloraBatchV2.sol:SetloraBatchV2'), token = deploy('../web/e2e/TestToken.sol:TestToken');
  const [payer, supplier, third, , , attacker] = accounts.map(a => ethers.getAddress(a));
  await app({ VITE_SETLORA_CONTRACT_ADDRESS: contract, VITE_PUSD_ADDRESS: token }, async base => {
    const s = await user(supplier), sp = s.page;
    await sp.goto(`${base}/invoice.html`);
    const sign = async (id, amount) => {
      await sp.fill('#f-name', 'Acme <b>Studio</b>'); await sp.fill('#f-id', id); await sp.fill('#f-amount', amount);
      await sp.click('#sign-btn'); await sp.locator('#wallet-list button').first().click();
    };
    await sp.fill('#f-name', 'Acme'); await sp.fill('#f-id', 'nonumber'); await sp.fill('#f-amount', '1'); await sp.click('#sign-btn');
    await s.see('create-status', 'Invoice ID'); assert(!s.state.calls.some(m => /request|sign/i.test(m))); ok('invalid form never opens the wallet');
    s.state.reject = true; await sign('acme-2026-007', '12.5'); await s.see('create-status', 'cancelled'); assert(await sp.locator('#link-panel').isHidden()); ok('rejected signature creates no link');
    s.state.reject = false; await sign('acme-2026-007', '12.5'); await s.see('create-status', '^Signed'); const link = await sp.inputValue('#link-out');
    assert(!s.state.calls.some(m => /send/i.test(m))); ok('signing requests no transaction');
    await sp.fill('#f-amount', '99'); assert(await sp.locator('#link-panel').isHidden()); ok('editing after signing hides the link');

    const u = await user(payer), p = u.page, sent = [];
    p.on('request', r => sent.push(r.url()));
    const raw = link.split('#i=')[1], data = JSON.parse(Buffer.from(raw, 'base64url'));
    for (const [label, index, value] of [['payout wallet', 1, attacker], ['invoice ID', 4, 'ACME-2026-8'], ['amount', 6, '99000000']]) {
      const copy = [...data]; copy[index] = value;
      await p.goto('about:blank'); await p.goto(`${base}/invoice.html#i=${Buffer.from(JSON.stringify(copy)).toString('base64url')}`);
      await u.see('pay-status', 'does not match'); assert(await p.locator('#pay-details').isHidden()); ok(`tampered ${label} refused`);
    }
    const open = async x => { await x.page.goto('about:blank'); await x.page.goto(link); await x.see('pay-status', 'exactly what'); await x.page.check('#p-confirm'); await x.page.click('#add-btn'); };
    await p.goto(`${base}/app.html#pay`); await u.connect(); await u.connected();
    await p.fill('#setlora-invoice-0', 'OLD-1'); await p.fill('#setlora-recipient-0', third); await p.fill('#setlora-amount-0', '1'); await u.see('draft-status', 'saved');
    await p.goto(link); await u.see('pay-status', 'exactly what'); assert.equal(await u.text('p-name'), 'Acme <b>Studio</b>'); assert(await p.locator('#add-btn').isDisabled()); ok('details shown as text; adding needs confirmation');
    await open(u); await u.see('review-status', 'Added signed invoice');
    const values = await p.$$eval('#invoice-rows input', list => list.map(i => i.value));
    assert.equal(values[0], 'OLD-1'); assert.deepEqual(values.slice(4, 7), ['ACME-2026-7', supplier, '12.5']); ok('existing draft kept; row added exactly');
    assert(!sent.some(url => url.split('#')[0].includes(raw.slice(0, 40)))); ok('invoice never sent to the server');
    await open(u); await u.see('review-status', 'already contains'); ok('same invoice cannot be added twice');
    for (const [field, bad, good, message] of [['amount', '99', '12.5', 'no longer matches'], ['recipient', attacker, supplier, 'no longer matches'], ['invoice', 'ACME-2026-8', 'ACME-2026-7', 'signed invoice ACME-2026-7, which is unpaid']]) {
      await p.fill(`#setlora-${field}-1`, bad); await p.click('#review'); await u.see('review-status', message);
      assert(await p.locator('#settle').isDisabled() && await p.locator('#approve').isDisabled());
      await p.fill(`#setlora-${field}-1`, good); ok(`edited ${field} blocks payment`);
    }
    await p.reload(); await u.connected(); await p.fill('#setlora-invoice-1', 'ACME-2026-9'); await p.click('#review'); await u.see('review-status', 'which is unpaid'); ok('protection survives a reload');
    await p.locator('button.delete').nth(1).click(); await p.click('#add');
    for (const [f, v] of [['invoice', 'ACME-2026-9'], ['recipient', supplier], ['amount', '12.5']]) await p.fill(`#setlora-${f}-1`, v);
    await p.click('#review'); await u.see('review-status', 'Recipient checks passed'); ok('removing the row unblocks a genuinely different bill');
    await u.edit(); await p.locator('button.delete').nth(1).click(); await open(u); await u.see('review-status', 'Added signed invoice');
    await p.click('#review'); await u.see('review-status', 'Recipient checks passed');
    assert.equal(((await u.text('review-items')).match(/signed by this wallet/g) ?? []).length, 1); ok('only the signed row is marked signed');
    await p.click('#approve'); await p.waitForFunction(() => !document.getElementById('settle').disabled, null, { timeout: 45000 }); await u.settle();
    assert.equal(await balance(token, supplier), 12500000n); assert.equal(await balance(token, third), 1000000n); ok('paid and confirmed with exact balances');
    await u.edit(); await u.csv([['NEXT-1', supplier, '12.5']]); await p.click('#review'); await u.see('review-status', 'Recipient checks passed'); ok('next bill for the same amount is allowed once the first is paid');
    await u.edit(); await p.locator('button.delete').first().click(); await open(u); await u.see('review-status', 'Added signed'); await p.click('#review'); await u.see('review-status', 'Already settled'); ok('paid invoice link cannot be paid again');
    const own = await user(supplier); await open(own); await own.see('review-status', 'Connect your paying wallet'); await own.connect(); await own.see('review-status', 'issued by your own wallet'); ok('supplier cannot pay their own invoice');
    own.state.account = third; await own.page.reload(); await own.see('network-status', 'could not be verified|Choose|Contract configured'); await own.connect(); await own.see('review-status', 'Added signed'); ok('invoice waits for the right wallet');
    for (const width of [390, 768]) for (const url of [`${base}/invoice.html`, link]) {
      const m = await user(payer, { width, height: 840 }); await m.page.goto(url); await m.page.waitForTimeout(800);
      assert(await m.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await m.context.close();
    }
    ok('no horizontal overflow at 390 and 768 pixels');
  });
}

try {
  start('anvil', ['--chain-id', '420420777', '--port', '8599', '--slots-in-an-epoch', '2', '--silent']);
  await until(async () => (await provider.send('web3_clientVersion', [])).includes('anvil'), 'anvil');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' });
  const accounts = await provider.send('eth_accounts', []);
  console.log('ERC-20 batch'); await batches(accounts, false);
  console.log('Native batch'); await batches(accounts, true);
  console.log('Signed invoices'); await invoices(accounts);
  assert.deepEqual(errors, [], 'page errors'); ok('no page errors');
  console.log(`\n${passed} end-to-end checks passed`);
} catch (error) {
  console.error(`\nFAILED after ${passed} checks:`, error.message, errors); process.exitCode = 1;
} finally {
  await browser?.close(); children.forEach(stop); provider.destroy(); rmSync(temp, { recursive: true, force: true });
  setTimeout(() => process.exit(), 500);
}
