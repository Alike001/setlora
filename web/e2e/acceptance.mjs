// Runs scripts/acceptance-*.browser.js (synthetic wallets, no chain writes) in Chrome.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const web = resolve(import.meta.dirname, '..');
const server = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', '5174', '--strictPort'], { cwd: web, detached: true, stdio: 'ignore',
  env: { ...process.env, VITE_SETLORA_NETWORK: 'testnet', VITE_SETLORA_PROTOCOL: '1', VITE_SETLORA_CONTRACT_ADDRESS: '0x2d17199920251f7eec8a555043c8387194ff5d1b' } });
let browser, failed = 0, total = 0;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch('http://127.0.0.1:5174/app.html')).ok) break; } catch { /* Starting. */ }
    if (i > 100) throw new Error('App server did not start');
    await new Promise(r => setTimeout(r, 500));
  }
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' });
  for (const file of readdirSync(resolve(web, 'scripts')).filter(f => f.endsWith('.browser.js'))) {
    const source = readFileSync(resolve(web, 'scripts', file), 'utf8');
    const suite = (0, eval)(`(${source.slice(source.indexOf('async (page)')).replace(/;\s*$/, '')})`);
    const context = await browser.newContext();
    try {
      const count = (JSON.stringify(await suite(await context.newPage())).match(/"PASS"/g) ?? []).length;
      if (!count) throw new Error('no assertions reported');
      total += count; console.log(`✓ ${file}: ${count}`);
    } catch (error) { failed++; console.error(`✗ ${file}: ${error.message}`); }
    await context.close();
  }
  console.log(`${total} assertions passed, ${failed} suites failed`);
} catch (error) { failed++; console.error(error.message); }
await browser?.close();
try { process.kill(-server.pid); } catch { /* Already stopped. */ }
process.exit(failed ? 1 : 0);
