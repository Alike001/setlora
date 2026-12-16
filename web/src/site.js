// Shared behaviour for the public pages: network labels and the mobile menu.
import { NETWORK_NAME, IS_TESTNET } from './config.js';

document.querySelectorAll('[data-network-name]').forEach(el => { el.textContent = NETWORK_NAME; });
document.querySelectorAll('[data-network-note]').forEach(el => {
  el.textContent = IS_TESTNET ? 'Test network · Not audited · No real funds' : 'Not audited';
});
document.querySelectorAll('[data-test-network-only]').forEach(el => { el.hidden = !IS_TESTNET; });

const menu = document.querySelector('.menu');
if (menu) {
  menu.querySelectorAll('a').forEach(link => link.addEventListener('click', () => { menu.open = false; }));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); }
  });
  document.addEventListener('click', event => { if (menu.open && !menu.contains(event.target)) menu.open = false; });
}
