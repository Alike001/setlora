import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { resolveConfig, liveConfigProblems } from './src/config.js';

const pages = ['index', 'app', 'native', 'proof', 'invoice'];
// A mainnet build must never ship with missing settings or testnet wording.
// The checks run on `vite build` only, and the live network is always opt-in.
function assertLiveBuild(mode) {
  const config = resolveConfig(loadEnv(mode, import.meta.dirname, 'VITE_'));
  if (config.testnet) return;
  const problems = liveConfigProblems(config);
  for (const file of [...pages.map(p => `${p}.html`), 'src/product-shell.js', 'src/native-rpc.js']) {
    const text = readFileSync(resolve(import.meta.dirname, file), 'utf8');
    if (/testnet|test-node|tPOT/i.test(text)) problems.push(`${file} still contains testnet wording or endpoints.`);
  }
  if (problems.length) throw new Error('Live build refused:\n- ' + problems.join('\n- '));
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') assertLiveBuild(mode);
  return { build: { rollupOptions: { input: {
    landing: resolve(import.meta.dirname, 'index.html'),
    ...Object.fromEntries(pages.slice(1).map(p => [p, resolve(import.meta.dirname, `${p}.html`)])),
  } } } };
});
