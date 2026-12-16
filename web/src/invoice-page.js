import { ethers } from 'ethers';
import { ASSET, CHAIN_ID, CONTRACT_ADDRESS, NETWORK_NAME, PROTOCOL } from './config.js';
import { formatAmount } from './format.js';
import { parseUnitsExact } from './invoice.js';
import { connect, assertActiveWallet, deployment } from './chain.js';
import { startWalletDiscovery, requestWalletDiscovery, walletChoices } from './wallets.js';
import { INVOICE_TYPES, INBOX_KEY, invoiceDomain, normalizeInvoice, verifyInvoice, encodeInvoice, decodeInvoice } from './signed-invoice.js';

const $ = id => document.getElementById(id);
const context = { chainId: CHAIN_ID, contract: CONTRACT_ADDRESS, protocol: PROTOCOL, asset: ASSET };
const day = seconds => new Date(Number(seconds) * 1000).toLocaleDateString(undefined, { dateStyle: 'long' });
const say = (id, text, kind = '') => { $(id).textContent = text; $(id).className = `notice ${kind}`; };
let current = null; // verified invoice and its link

document.querySelectorAll('[data-symbol]').forEach(el => { el.textContent = ASSET.symbol; });
$('f-id').placeholder = PROTOCOL === 2 ? 'ACME-2026-001' : '4001';
$('f-id-help').textContent = PROTOCOL === 2
  ? 'Start with your own prefix, so it cannot clash with another supplier.'
  : 'A whole number, digits only. Your client cannot pay the same number twice.';

function draftInvoice(supplier) {
  const due = $('f-due').value;
  const dueAt = due ? Math.floor(new Date(`${due}T23:59:59`).getTime() / 1000) : 0;
  const scale = 10n ** BigInt(ASSET.decimals - ASSET.inputDecimals);
  return normalizeInvoice({
    supplier, supplierName: $('f-name').value, payer: $('f-payer').value.trim() || ethers.ZeroAddress,
    invoice: $('f-id').value, token: ASSET.address,
    amount: (parseUnitsExact($('f-amount').value, ASSET.inputDecimals) * scale).toString(),
    issuedAt: String(Math.floor(Date.now() / 1000)), dueAt: String(dueAt), description: $('f-desc').value,
  }, context);
}
async function sign(choice) {
  $('wallet-list').hidden = true; $('sign-btn').disabled = true; $('link-panel').hidden = true;
  say('create-status', 'Confirm the connection, then the signature, in your wallet. No payment is requested.');
  try {
    const session = await connect(choice.provider);
    const invoice = draftInvoice(session.address);
    const signer = await assertActiveWallet(session.wallet, session.address, session.provider);
    const signature = await signer.signTypedData(invoiceDomain(context), INVOICE_TYPES, invoice);
    verifyInvoice(invoice, signature, context); // Never publish a link that would not verify.
    const url = new URL('/invoice.html', location.origin);
    url.hash = 'i=' + encodeInvoice(invoice, signature); // Fragments are not sent to the server.
    $('link-out').value = url.href; $('link-panel').hidden = false; $('copy-link').textContent = 'Copy link';
    say('create-status', `Signed. Invoice ${invoice.invoice} for ${formatAmount(invoice.amount, ASSET.decimals)} ${ASSET.symbol}, paid to ${invoice.supplier}.`, 'success');
    $('link-panel').scrollIntoView({ block: 'center' });
  } catch (error) {
    const rejected = [error?.code, error?.info?.error?.code].some(c => c === 4001 || c === 'ACTION_REJECTED');
    say('create-status', rejected ? 'Signature cancelled. No link was created.' : error?.shortMessage || error?.message || 'Signing failed.', 'warn');
  } finally { $('sign-btn').disabled = false; }
}
function showWallets() {
  const list = $('wallet-list'); list.replaceChildren();
  const choices = walletChoices();
  if (!choices.length) { list.hidden = true; say('create-status', 'No EVM wallet was found in this browser. Install one, then try again.', 'warn'); return; }
  say('create-status', 'Choose the wallet you want to be paid into.');
  for (const choice of choices) {
    const button = document.createElement('button'); button.type = 'button';
    button.textContent = choice.name; // Untrusted extension metadata: text only.
    button.addEventListener('click', () => sign(choice));
    list.append(button);
  }
  list.hidden = false;
}
$('invoice-form').addEventListener('submit', event => {
  event.preventDefault(); $('link-panel').hidden = true;
  if (!deployment) { say('create-status', 'Setlora is not configured on this site yet. Signing is disabled.', 'warn'); return; }
  // Check the form before opening any wallet prompt.
  try { draftInvoice('0x0000000000000000000000000000000000000001'); }
  catch (error) { $('wallet-list').hidden = true; say('create-status', error.message, 'warn'); return; }
  requestWalletDiscovery(); showWallets();
});
// Editing after signing must not leave a link that looks like the edited form.
$('invoice-form').addEventListener('input', () => { $('link-panel').hidden = true; $('wallet-list').hidden = true; });
$('copy-link').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('link-out').value); $('copy-link').textContent = 'Link copied'; }
  catch { $('link-out').select(); $('copy-link').textContent = 'Press Ctrl+C'; }
});
$('p-confirm').addEventListener('change', () => { $('add-btn').disabled = !current || !$('p-confirm').checked; });
$('add-btn').addEventListener('click', () => {
  if (!current || !$('p-confirm').checked) return;
  try { sessionStorage.setItem(INBOX_KEY, current.link); location.href = '/app.html#pay'; }
  catch { say('pay-status', 'This browser blocks site storage, so the invoice cannot be added. Enter it manually.', 'warn'); }
});
function route() {
  const link = /^#i=(.*)$/.exec(location.hash)?.[1];
  current = null; $('p-confirm').checked = false; $('add-btn').disabled = true; $('pay-details').hidden = true;
  $('create-view').hidden = link !== undefined; $('pay-view').hidden = link === undefined;
  if (link === undefined) return;
  try {
    if (!deployment) throw new Error('Setlora is not configured on this site, so this invoice cannot be checked.');
    const { invoice } = decodeInvoice(link, context);
    current = { invoice, link };
    const anyone = invoice.payer === ethers.ZeroAddress;
    const overdue = invoice.dueAt !== '0' && Date.now() / 1000 > Number(invoice.dueAt);
    for (const [id, text] of Object.entries({
      'pay-title': 'Invoice ' + invoice.invoice, 'p-amount': `${formatAmount(invoice.amount, ASSET.decimals)} ${ASSET.symbol}`,
      'p-id': invoice.invoice, 'p-name': invoice.supplierName, 'p-network': NETWORK_NAME,
      'p-issued': day(invoice.issuedAt) + ' (supplier’s clock)',
      'p-due': invoice.dueAt === '0' ? 'No due date' : day(invoice.dueAt) + (overdue ? ' (overdue)' : ''),
      'p-supplier': invoice.supplier, 'p-payer': anyone ? 'Anyone with this link' : invoice.payer, 'p-desc': invoice.description,
    })) $(id).textContent = text;
    $('p-desc-box').hidden = !invoice.description;
    $('pay-details').hidden = false;
    say('pay-status', 'The details are exactly what the payout wallet signed. This does not prove who owns that wallet.', 'success');
  } catch (error) {
    $('pay-title').textContent = 'This invoice could not be verified';
    say('pay-status', error.message, 'warn');
  }
}
startWalletDiscovery(() => { if (!$('wallet-list').hidden) showWallets(); });
addEventListener('hashchange', route);
route();
