import './product-shell.js';
import { ethers } from 'ethers';
import { CONFIG, addChainParams, assertBatchCap, RPC, CONTRACT_ADDRESS, CHAIN_ID, CHAIN_ID_HEX, NETWORK_NAME, IS_TESTNET, PROTOCOL, ASSET } from './config.js';
import { validateInvoices, parseReference } from './invoice.js';
import { PROTOCOLS } from './protocol.js';
import { INBOX_KEY, decodeInvoice, assertPayable, addInvoiceRow, signedState, suspectedRenames, readSigned, saveSigned, dropSigned } from './signed-invoice.js';
import { formatAmount } from './format.js';
import { parsePastedRows, fieldProblem, likelyDuplicates, addressHue, sampleRows } from './ux.js';
import { applyAssetLabel } from './asset-label.js';
import { parseCsv } from './csv.js';
import { connect, restoreWallet, assertActiveWallet, batchRead, deploymentFor, readWallet, checkAlreadySettled, approveExactAmount, sendBatch, verifySettlement, recoverHistoricalSettlement, preflightRecipients, preflightWholeBatch } from './chain.js';
import { isUnresolved, makeVerifiedReceipt, isWalletRejection, attachRecoveredHash } from './status.js';
import { recoveryActionState } from './recovery.js';
import { draftStorageKey, loadDraft, saveDraft, hasDraftContent, EMPTY_ROW } from './draft.js';
import { startWalletDiscovery, requestWalletDiscovery, walletChoices } from './wallets.js';
import { rememberWallet, forgetWallet, rememberedWallet, findWalletChoice, readRememberedWalletIdentity, isWalletStillAuthorized, requestAccountReselection } from './wallet-session.js';
import { readHistory, addVerifiedHistory, totalHistoryAmount } from './history.js';
import { walletState, releaseWalletState } from './wallet-network.js';
import { switchWalletNetwork, explainNetworkSwitchError } from './wallet-network-switch.js';

const $ = id => document.getElementById(id);
const MAX_INVOICES = PROTOCOLS[PROTOCOL].max;
// Amounts are entered at the ledger's precision (POT has 14 decimals), then
// scaled to the EVM's base units (18).
const checkBatch = input => {
  const batch = validateInvoices(input, ethers.isAddress, ASSET.inputDecimals,
    { protocol: PROTOCOL, scale: 10n ** BigInt(ASSET.decimals - ASSET.inputDecimals) });
  assertBatchCap(batch.total, CONFIG);
  return batch;
};
const invoiceContext = { chainId: CHAIN_ID, contract: CONTRACT_ADDRESS, protocol: PROTOCOL, asset: ASSET };
const receiptOptions = { testnet: IS_TESTNET, protocol: PROTOCOL, asset: ASSET };
let rows = [{ ...EMPTY_ROW }];
let session = null;
let review = null;
let allowance = 0n;
let tokenBalance = 0n;
let busy = false;
let last = null;
let sessionVersion = 0;
let sessionReady = false;
let connecting = false;
let connectionVersion = null;
let connectedProvider = null;
let stopWalletObservation = null;
let networkChoice = null; // Selection retained when the wallet is on another chain.
let networkCanSwitch = false;
let networkChainMissing = false;
let switchingNetwork = false;
let connectedChoice = null; // Exact wallet provider selected by the user.
const STORAGE_KEY = 'setlora:pending:v2';
const PREVIOUS_STORAGE_KEY = 'setlora:pending:v1';
let attemptingRestore = false;
let historicalVerified = null;
let awaitingVerification = false; // A broadcast receipt is waiting for finality. // only verified by fresh read-only RPC during this session

function shorten(s) { return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '—'; }
function amountText(amount) { return formatAmount(amount, ASSET.decimals); }
function currentDraftKey() {
  if (!session || !sessionReady || !ethers.isAddress(CONTRACT_ADDRESS)) return null;
  return draftStorageKey(CHAIN_ID, CONTRACT_ADDRESS, session.address);
}
function draftStatus(message) { $('draft-status').textContent = message; }
function persistDraft() {
  const key = currentDraftKey();
  if (!key) { draftStatus('Connect wallet to save drafts.'); return; }
  try {
    const saved = saveDraft(localStorage, key, rows, MAX_INVOICES);
    draftStatus(saved ? 'Draft saved on this browser.' : 'No draft saved.');
  } catch {
    draftStatus('Draft could not be saved. Export a CSV backup.');
  }
}
function restoreDraftForWallet() {
  const key = currentDraftKey();
  if (!key) return;
  const stored = loadDraft(localStorage, key, MAX_INVOICES);
  if (stored && hasDraftContent(stored) && !hasDraftContent(rows)) {
    rows = stored;
    renderRows();
    review = null;
    renderReviewItems(null); renderRecipientChecks(null);
    draftStatus('Your saved draft was restored. Review it again before paying.');
    return;
  }
  if (stored && hasDraftContent(rows)) {
    // Don't overwrite either the old saved draft or values typed before connecting.
    draftStatus('Existing draft is saved. Editing these entries will replace it.');
    return;
  }
  persistDraft();
}

// An invoice opened from a link waits here until its payer has connected and their
// saved draft is restored, so it can never overwrite that draft. The link is verified again.
function consumeInvoiceInbox() {
  let link = null;
  try { link = sessionStorage.getItem(INBOX_KEY); } catch { return; }
  if (!link || !session || !sessionReady) return;
  let invoice;
  try { ({ invoice } = decodeInvoice(link, invoiceContext)); }
  catch (error) { sessionStorage.removeItem(INBOX_KEY); showError(error); return; }
  // Kept for later: the user may simply have connected the wrong wallet.
  try { assertPayable(invoice, session.address); }
  catch (error) { showError(error); return; }
  sessionStorage.removeItem(INBOX_KEY);
  try {
    const next = addInvoiceRow(rows, invoice, ASSET, MAX_INVOICES);
    saveSigned(localStorage, invoiceContext, session.address, link);
    rows = next; renderRows(); resetReview(); persistDraft();
    setMessage($('review-status'), `Added signed invoice ${invoice.invoice} from ${shorten(invoice.supplier)}. Review the batch before paying.`, 'good');
  } catch (error) { showError(error); }
}
function announceInvoiceInbox() {
  try {
    if (sessionStorage.getItem(INBOX_KEY)) setMessage($('review-status'), 'Connect your paying wallet to add the invoice you opened.', 'warn');
  } catch { /* Storage unavailable: nothing is waiting. */ }
}
function signedInvoices() {
  return session && sessionReady ? readSigned(localStorage, invoiceContext, session.address) : [];
}
// Only a deliberate removal of the row forgets the supplier's signed terms, also
// when the row's ID was edited first (otherwise it could block that supplier forever).
function forgetSigned(row) {
  if (!session || !sessionReady) return;
  const drop = id => { try { dropSigned(localStorage, invoiceContext, session.address, id); } catch { /* Storage unavailable. */ } };
  try { drop(parseReference(row.invoice).id); } catch { /* Not a valid invoice ID. */ }
  try {
    const { items } = checkBatch([row]);
    suspectedRenames(items, signedInvoices()).forEach(({ original }) => {
      if (!rows.some(other => { try { return parseReference(other.invoice).id === original.invoice; } catch { return false; } })) drop(original.invoice);
    });
  } catch { /* Incomplete row. */ }
}
function assertSignedTerms(batch) {
  const signed = signedInvoices();
  for (const item of batch.items) {
    const { state, invoice } = signedState(item, signed);
    if (state === 'changed') throw new Error(`Invoice ${item.invoice} no longer matches what the supplier signed: ${amountText(invoice.amount)} ${ASSET.symbol} to ${invoice.supplier}. Restore those details, or remove the row and enter it again.`);
  }
}
function checkProgress(done, total) {
  if (total > 1) setMessage($('review-status'), `Checking recipients… ${done} of ${total}`);
}
// A draft whose every invoice was just paid would otherwise be restored and look unpaid.
function clearPaidDraft(record) {
  const paid = new Set(record.items.map(item => String(item.invoice)));
  const idOf = row => { try { return PROTOCOL === 2 ? parseReference(row.invoice).id : BigInt(String(row.invoice).trim()).toString(); } catch { return null; } };
  const filled = rows.filter(row => String(row.invoice ?? '').trim());
  if (!filled.length || !filled.every(row => paid.has(idOf(row)))) return;
  rows = [{ ...EMPTY_ROW }]; renderRows(); persistDraft();
  draftStatus('The paid invoices were cleared from your draft.');
}
function setMessage(el, message, level = 'muted') {
  el.className = `message ${level}`;
  el.textContent = message;
  if (el.id === 'review-status') {
    const mirror = document.getElementById('prepare-feedback');
    if (mirror) { mirror.className = `message ${level}`; mirror.textContent = message; }
  }
}
function ownsSavedTransaction() {
  return Boolean(session && typeof last?.payer === 'string' && last.payer.toLowerCase() === session.address.toLowerCase());
}
function activeSession(snapshot, version) {
  return Boolean(snapshot && sessionReady && session === snapshot && sessionVersion === version);
}
function assertSession(snapshot, version) {
  if (!activeSession(snapshot, version)) throw new Error('Wallet changed during this operation. Reconnect and review again.');
}
function resetWalletState(message = 'Wallet disconnected. Connect to review account balances or make payments.', level = 'muted', clearForm = false, keepProvider = false) {
  // Invalidate the local wallet session before any wallet request completes.
  // Never erase the persisted settlement evidence or clear an unknown broadcast.
  ++sessionVersion;
  forgetWallet(localStorage);
  if (!keepProvider) unlistenWallet();
  networkCanSwitch = false; networkChainMissing = false;
  $('network-setup').hidden = true;
  $('add-network').setAttribute('aria-expanded', 'false');
  session = null; sessionReady = false; review = null; connectedChoice = null;
  historicalVerified = null;
  tokenBalance = 0n; allowance = 0n;
  $('balance').textContent = '—';
  $('allowance').textContent = '—';
  $('connect').textContent = 'Connect wallet';
  $('connect').hidden = false;
  $('wallet-menu').hidden = true;
  $('wallet-menu').open = false;
  renderReviewItems(null); renderRecipientChecks(null);
  if (clearForm) { rows = [{ ...EMPTY_ROW }]; renderRows(); }
  draftStatus('Connect wallet to restore saved drafts.');
  setMessage($('network-status'), message, level);
  setMessage($('review-status'), 'Connect and review this batch before approving or settling.');
  updateTxBox(); buttons(); renderHistory();
  if (window.location.hash === '#review') window.location.hash = '#pay';
}
function showConnectedWallet(address) {
  $('connect').hidden = true;
  $('wallet-menu').hidden = false;
  $('wallet-menu').open = false;
  $('wallet-address').textContent = `${shorten(address)} ▾`;
  $('wallet-address').title = address;
}
function buttons() {
  $('network-actions').hidden = !networkChoice || (!networkCanSwitch && !networkChainMissing);
  $('switch-network').hidden = !networkCanSwitch;
  $('switch-network').disabled = busy || switchingNetwork;
  $('add-network').hidden = !networkChainMissing;
  $('add-network').disabled = busy || switchingNetwork;
  $('add').disabled = busy || rows.length >= MAX_INVOICES;
  $('review').disabled = busy;
  $('approve').disabled = busy || !review || !sessionReady || !session || allowance >= review.total || tokenBalance < review.total || isUnresolved(last);
  $('settle').disabled = busy || !review || !sessionReady || !session || allowance < review.total || tokenBalance < review.total || isUnresolved(last);
  $('approve').textContent = review && allowance >= review.total
    ? (ASSET.native ? 'No approval needed for ' + ASSET.symbol : 'Token approval already sufficient ✓')
    : '1. Approve exact token amount';
  $('settle').textContent = review && allowance >= review.total
    ? 'Confirm batch payment'
    : '2. Confirm batch settlement';
  $('check-tx').disabled = busy || !ownsSavedTransaction() || !last?.hash;
  $('export-receipt').disabled = busy || !ownsSavedTransaction() || !last?.hash || last?.status !== 'confirmed';
  const recovery = recoveryActionState({
    inputHash: $('manual-hash').value,
    record: last,
    ownsRecord: ownsSavedTransaction(),
    connected: Boolean(sessionReady && session),
    busy,
    unresolved: isUnresolved(last)
  });
  // A verified hash can always be rechecked read-only, instead of looking broken.
  // An unresolved broadcast with a hash remains protected against replacement.
  $('restore-hash').disabled = recovery.disabled;
  $('restore-hash').textContent = recovery.label;
  $('connect').disabled = busy;
  $('copy-wallet').disabled = busy;
  $('switch-wallet').disabled = busy;
  $('disconnect-wallet').disabled = busy;
}
function updateSummary() {
  $('count').textContent = String(rows.length);
  $('bar-count').textContent = `${rows.length} invoice${rows.length === 1 ? '' : 's'}`;
  try {
    const validated = checkBatch(rows);
    $('total').innerHTML = `${amountText(validated.total)} <small>${ASSET.symbol}</small>`;
    $('bar-total').textContent = `${amountText(validated.total)} ${ASSET.symbol}`;
  } catch {
    $('total').innerHTML = `— <small>${ASSET.symbol}</small>`;
    $('bar-total').textContent = `— ${ASSET.symbol}`;
  }
}
function resetReview() {
  review = null;
  renderReviewItems(null); renderRecipientChecks(null);
  setMessage($('review-status'), 'Invoice details changed. Review this batch again before approval or settlement.');
  updateSummary(); buttons();
  // Any modification to the invoices invalidates the old review.
  if (window.location.hash === '#review') window.location.hash = '#pay';
}
function renderRecipientChecks(result) {
  const panel = $('recipient-readiness');
  panel.replaceChildren();
  if (!result) return;
  const blocked = result.checks.filter(c => c.status !== 'ready').length;
  const summary = document.createElement('div');
  summary.className = `readiness-summary${blocked ? ' blocked' : ''}`;
  const badge = document.createElement('span'); badge.className = 'badge'; badge.setAttribute('aria-hidden', 'true');
  badge.textContent = blocked ? '!' : '✓';
  const text = document.createElement('span');
  text.textContent = blocked
    ? `${blocked} of ${result.checks.length} need attention before you can pay`
    : `All ${result.checks.length} recipients can receive ${ASSET.symbol}`;
  summary.append(badge, text);
  panel.append(summary);
  const readyList = document.createElement('details');
  readyList.className = 'ready-list';
  const readyTitle = document.createElement('summary');
  readyTitle.textContent = `Show ${result.checks.length - blocked} ready recipient${result.checks.length - blocked === 1 ? '' : 's'}`;
  readyList.append(readyTitle);
  for (const check of result.checks) {
    const row = document.createElement('div');
    row.className = `readiness-row ${check.status}`;
    const title = document.createElement('strong');
    title.textContent = `Invoice #${check.invoice} · ${shorten(check.recipient)}`;
    const description = document.createElement('span');
    description.textContent = check.status === 'ready'
      ? `Recipient can receive this simulated ${ASSET.symbol} transfer.` : check.message;
    row.append(title, description);
    if (check.status === 'blocked' || check.status === 'ready') {
      const actions = document.createElement('div');
      actions.className = 'readiness-actions';

      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'button subtle';
      edit.textContent = 'Edit invoice';
      edit.addEventListener('click', () => {
        if (busy) return;
        const index = rows.findIndex(item => {
          try {
            return PROTOCOL === 2 ? parseReference(item.invoice).id === check.invoice
              : BigInt(String(item.invoice).trim()) === BigInt(check.invoice);
          } catch {
            return false;
          }
        });
        if (index < 0) return;
        const invoiceRow = $('invoice-rows').querySelectorAll('tr')[index];
        const field = /minimum|funds/i.test(check.message || '')
          ? 'input[aria-label*=" amount for row"]'
          : 'input[aria-label^="Recipient wallet"]';
        const target = invoiceRow?.querySelector(field);
        // The invoice editor now lives on a separate preparation screen.
        if (window.location.hash === '#review') window.location.hash = '#pay';
        requestAnimationFrame(() => {
          target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target?.focus();
        });
      });
      actions.append(edit);

      if (/native account/i.test(check.message || '')) {
        const link = document.createElement('a');
        link.href = '/native.html?address=' +
          encodeURIComponent(check.recipient);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Check native account';
        actions.append(link);
      }
      row.append(actions);
    }
    (check.status === 'ready' ? readyList : panel).append(row);
  }
  if (readyList.children.length > 1) panel.append(readyList);
  if (!result.ready) {
    const help = document.createElement('p');
    help.className = 'readiness-help';
    help.textContent = `Check the affected recipient on ${NETWORK_NAME}. Non-sufficient assets may require a native account, but do not send gas tokens solely because a displayed balance is zero. After resolving the issue, click Review batch again.`;
    const link = document.createElement('a');
    link.href = 'https://node-console.portaldot.dev/#/runtime';
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = 'Open Portaldot account tools';
    panel.append(help, link);
  }
}
function renderReviewItems(batch) {
  const container = $('review-items');
  container.replaceChildren();
  const warning = $('duplicate-warning');
  warning.replaceChildren(); warning.hidden = true;
  if (!batch) return;
  const pairs = likelyDuplicates(batch.items);
  if (pairs.length) {
    warning.hidden = false;
    warning.textContent = `Possible duplicate: ${pairs.map(([a, b]) => `${a.invoice} and ${b.invoice}`).join(', ')} pay the same amount to the same wallet. Check they are different bills before paying.`;
  }
  const signed = signedInvoices();
  for (const item of batch.items) {
    const entry = document.createElement('div'); entry.className = 'review-item';
    const dot = document.createElement('span'); dot.className = 'addr-dot'; dot.setAttribute('aria-hidden', 'true');
    dot.style.setProperty('--hue', addressHue(item.recipient));
    entry.append(dot);
    const id = document.createElement('span');
    const head = document.createElement('strong'); head.className = 'review-payee';
    head.textContent = item.note || `Invoice ${item.invoice}`;
    const sub = document.createElement('small');
    sub.textContent = `${item.note ? `#${item.invoice} · ` : ''}${shorten(item.recipient)}${signedState(item, signed).state === 'signed' ? ' · ✓ signed by this wallet' : ''}`;
    id.append(head, sub);
    const amount = document.createElement('strong'); amount.textContent = `${amountText(item.amount)} ${ASSET.symbol}`;
    entry.append(id, amount); container.append(entry);
  }
}
function clearFieldProblem(input) {
  input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby');
  input.parentElement.querySelector('.field-error')?.remove();
}
function showFieldProblem(input, problem) {
  clearFieldProblem(input);
  if (!problem) return;
  const note = document.createElement('span');
  note.className = 'field-error'; note.id = `${input.id}-error`; note.textContent = problem;
  input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', note.id);
  input.after(note);
}
const blankRow = row => !['invoice', 'recipient', 'amount', 'note'].some(f => String(row[f] ?? '').trim());
function pasteRows(event, index) {
  if (busy) return;
  let pasted;
  try { pasted = parsePastedRows(event.clipboardData?.getData('text'), MAX_INVOICES); }
  catch (error) { event.preventDefault(); showError(error); return; }
  if (!pasted) return;
  event.preventDefault();
  const before = rows.slice(0, index).concat(blankRow(rows[index]) ? [] : [rows[index]]);
  const after = rows.slice(index + 1).filter(row => !blankRow(row));
  const next = [...before, ...pasted, ...after];
  if (next.length > MAX_INVOICES) { showError(new Error(`That would make ${next.length} invoices; a batch holds at most ${MAX_INVOICES}.`)); return; }
  rows = next; renderRows(); resetReview(); persistDraft();
  setMessage($('review-status'), `Pasted ${pasted.length} invoice${pasted.length === 1 ? '' : 's'}. Check them, then review the batch.`, 'good');
}
function updateSampleButton() {
  $('try-sample').hidden = rows.some(row => !blankRow(row));
}
function renderRows() {
  const tbody = $('invoice-rows'); tbody.replaceChildren();
  rows.forEach((item, idx) => {
    const tr = document.createElement('tr');
    const schema = [
      ['invoice', PROTOCOL === 2 ? 'ACME-2026-001' : '1', PROTOCOL === 2 ? 'text' : 'numeric', 'Invoice number'],
      ['recipient', '0x…', 'text', 'Recipient wallet'],
      ['amount', '0.00', 'decimal', `${ASSET.symbol} amount`],
      ['note', 'Optional note', 'text', 'Optional description']
    ];
    for (const [key, placeholder, inputMode, title] of schema) {
      const td = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'text'; input.placeholder = placeholder; input.value = item[key] || '';
      input.inputMode = inputMode; input.setAttribute('aria-label', `${title} for row ${idx + 1}`);
      input.maxLength = key === 'note' ? 100 : 128;
      input.addEventListener('input', () => { clearFieldProblem(input); rows[idx][key] = input.value; resetReview(); persistDraft(); });
      // Say what is wrong with a field as soon as the payer leaves it.
      input.addEventListener('blur', () => showFieldProblem(input, fieldProblem(key, input.value,
        { protocol: PROTOCOL, decimals: ASSET.inputDecimals, isAddress: ethers.isAddress })));
      // Rows copied from a spreadsheet fill the table instead of landing in one box.
      input.addEventListener('paste', event => pasteRows(event, idx));
      td.className = `invoice-field invoice-field--${key}`;

      const label = document.createElement('label');
      label.className = 'invoice-field-label';
      label.htmlFor = `setlora-${key}-${idx}`;
      label.textContent = {
        invoice: 'Invoice number',
        recipient: 'Recipient wallet address',
        amount: `Amount (${ASSET.symbol})`,
        note: 'Payment reference (optional)'
      }[key];

      input.id = label.htmlFor;
      td.append(label, input); tr.append(td);
    }
    const del = document.createElement('td');
    const button = document.createElement('button'); button.type = 'button'; button.className = 'delete'; button.textContent = 'Remove';
    button.setAttribute('aria-label', `Remove invoice ${idx + 1}`); button.disabled = busy;
    button.addEventListener('click', () => { forgetSigned(rows[idx]); rows.splice(idx, 1); if (!rows.length) rows.push({ ...EMPTY_ROW }); renderRows(); resetReview(); persistDraft(); });
    del.append(button); tr.append(del); tbody.append(tr);
  });
  updateSummary(); buttons(); updateSampleButton();
}
function setBusy(value) {
  busy = value; buttons();
  document.querySelectorAll('#history-list button').forEach(el=>{ el.disabled=value; });
  document.querySelectorAll('#invoice-rows input, #invoice-rows button.delete, #csvfile, #import-csv, #download-template').forEach(el => { el.disabled = value; });
}
function showError(e, el = $('review-status')) {
  const message = e?.shortMessage || e?.reason || e?.message || String(e);
  setMessage(el, message, 'danger');
}
function historyForWallet() {
  if (!sessionReady || !session || !ethers.isAddress(CONTRACT_ADDRESS)) return [];
  return readHistory(localStorage, CHAIN_ID, CONTRACT_ADDRESS, session.address);
}
function clearHistoricalDetail() {
  historicalVerified = null;
  $('history-detail').replaceChildren();
  $('history-export').disabled = true;
}
function renderHistoryDetail(record = null, message = '') {
  const panel = $('history-detail');
  panel.replaceChildren();
  if (!record) {
    const note=document.createElement('p'); note.className='small-note';
    note.textContent=message || 'Choose a saved payment to check its receipt again on-chain.';
    panel.append(note); return;
  }
  const heading=document.createElement('h3'); heading.textContent='Payment completed'; panel.append(heading);
  const overview=document.createElement('p'); overview.className='history-overview';
  overview.textContent=`${record.items.length} recipient(s) · ${amountText(totalHistoryAmount(record))} ${ASSET.symbol}`;
  panel.append(overview);
  for (const item of record.items) {
    const line=document.createElement('div'); line.className='history-invoice';
    const invoice=document.createElement('span'); invoice.textContent=`Invoice #${item.invoice} · ${shorten(item.recipient)}`;
    const amount=document.createElement('strong'); amount.textContent=`${amountText(item.amount)} ${ASSET.symbol}`;
    line.append(invoice,amount); panel.append(line);
  }
  const hash=document.createElement('code'); hash.className='history-fullhash'; hash.textContent=record.hash;
  panel.append(hash);
  const status=document.createElement('p'); status.className='small-note';
  status.textContent='Reverified against on-chain receipt, exact events, batch total, and invoice flags.';
  panel.append(status);
  $('history-export').disabled=false;
}
function renderHistory() {
  const listing=$('history-list');
  listing.replaceChildren();
  if (!sessionReady || !session) {
    const info=document.createElement('p'); info.className='small-note';
    info.textContent='Connect the paying wallet to view its saved payments on this device.';
    listing.append(info);
    clearHistoricalDetail();
    return;
  }
  const records=historyForWallet();
  if (!records.length) {
    const empty=document.createElement('div'); empty.className='history-empty';
    const heading=document.createElement('h3');
    heading.textContent='No saved payments on this site';
    const explanation=document.createElement('p');
    explanation.textContent='This wallet has no payment records saved at this website address. Earlier payments may be stored in another browser or local development port. Their blockchain settlement can still be checked by transaction hash.';
    empty.append(heading, explanation);
    listing.append(empty);
  }
  for (const record of records) {
    const entry=document.createElement('div'); entry.className='history-entry';
    const info=document.createElement('div');
    const label=document.createElement('strong'); label.textContent=`${amountText(totalHistoryAmount(record))} ${ASSET.symbol} · ${record.items.length} recipients`;
    const subtitle=document.createElement('span'); subtitle.className='small-note';
    subtitle.textContent=`${shorten(record.hash)} · saved on this browser`;
    info.append(label,subtitle);
    const action=document.createElement('button'); action.type='button'; action.className='button subtle';
    action.textContent='Recheck payment'; action.disabled=busy;
    action.addEventListener('click',()=>recheckHistory(record.hash));
    entry.append(info,action); listing.append(entry);
  }
  if (historicalVerified && !records.some(r=>r.hash.toLowerCase()===historicalVerified.hash.toLowerCase())) {
    clearHistoricalDetail();
  }
}
async function recheckHistory(hash) {
  if (busy || !session || !sessionReady) return;
  const record=historyForWallet().find(r=>r.hash.toLowerCase()===String(hash).toLowerCase());
  if (!record) return;
  const snapshot=session, version=sessionVersion;
  historicalVerified=null; $('history-export').disabled=true;
  renderHistoryDetail(null,'Rechecking this payment on Portaldot V3. Nothing will be sent.');
  setBusy(true);
  try {
    const items=record.items.map(x=>({invoice:String(x.invoice),recipient:x.recipient,amount:BigInt(x.amount)}));
    const result=await verifySettlement(record.hash, record.payer, items, snapshot.provider);
    assertSession(snapshot,version);
    if (result.status !== 'confirmed') throw new Error(`Payment cannot be verified right now: ${result.reason}`);
    const confirmed={...record,status:'confirmed',checkedAt:new Date().toISOString(),message:result.reason};
    addVerifiedHistory(localStorage, CHAIN_ID, CONTRACT_ADDRESS, snapshot.address, confirmed);
    historicalVerified=confirmed;
    renderHistoryDetail(confirmed);
    setMessage($('history-status'), 'Payment reverified. Receipt and all invoice events match the blockchain.', 'good');
  } catch (e) {
    if (activeSession(snapshot,version)) {
      historicalVerified=null;
      renderHistoryDetail(null,'Verification incomplete; no new payment was sent.');
      setMessage($('history-status'), e?.shortMessage || e?.message || String(e), 'warn');
    }
  } finally { setBusy(false); renderHistory(); }
}
function exportHistoryReceipt() {
  if (!historicalVerified || !sessionReady || !session || historicalVerified.payer.toLowerCase()!==session.address.toLowerCase()) return;
  try {
    const receipt=makeVerifiedReceipt(historicalVerified, CHAIN_ID, CONTRACT_ADDRESS, receiptOptions);
    const url=URL.createObjectURL(new Blob([JSON.stringify(receipt,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download=`setlora-receipt-${historicalVerified.hash.slice(2,10)}.json`;
    document.body.append(link);link.click();link.remove();URL.revokeObjectURL(url);
  } catch(e) { showError(e,$('history-status')); }
}
function savedTx() {
  try {
    const current = localStorage.getItem(STORAGE_KEY);
    if (current) return JSON.parse(current);
    const old = localStorage.getItem(PREVIOUS_STORAGE_KEY);
    if (!old) return null;
    const recovered = JSON.parse(old);
    if (recovered) localStorage.setItem(STORAGE_KEY, JSON.stringify(recovered));
    return recovered;
  } catch { return null; }
}
function saveTx(record) {
  last = record;
  if (record) localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  else localStorage.removeItem(STORAGE_KEY);
  if (record?.status === 'confirmed' && sessionReady && session
      && record.payer?.toLowerCase()===session.address.toLowerCase()) {
    addVerifiedHistory(localStorage, CHAIN_ID, CONTRACT_ADDRESS, session.address, record);
  }
  updateTxBox(); buttons(); renderHistory();
}
// A plain-language headline for the saved payment. The evidence below it stays the
// source of truth; this only ever shows success for a fully verified record.
function renderTxHero() {
  const hero = $('tx-hero');
  hero.replaceChildren(); hero.className = 'tx-hero';
  if (!last || !ownsSavedTransaction()) return;
  const status = last.status || 'unknown';
  const total = (last.items || []).reduce((sum, item) => { try { return sum + BigInt(item.amount); } catch { return sum; } }, 0n);
  const count = last.items?.length || 0;
  const confirming = status === 'unknown' && last.hash && (awaitingVerification || /finali[sz]e|Broadcast submitted/i.test(last.message || ''));
  const view = status === 'confirmed' ? ['success', '✓', 'Payment complete', `${count} invoice${count === 1 ? '' : 's'} paid in one transaction. Verified on-chain.`]
    : status === 'signing' ? ['pending', '', 'Confirm in your wallet', 'Approve the payment in your wallet. If this page closes, check your wallet activity before paying again.']
    : confirming ? ['pending', '', 'Confirming your payment', 'This usually takes under a minute. Do not pay again while it confirms.']
    : status === 'failed' ? ['problem', '✕', 'Payment failed', 'The transaction reverted, so no invoice in it was paid. Review the batch before trying again.']
    : status === 'mismatch' ? ['attention', '!', 'This payment needs attention', 'The transaction does not match the saved batch. Do not pay again; check the evidence below.']
    : ['attention', '?', 'Status not confirmed yet', 'Setlora could not confirm this payment yet. Do not pay again; recheck it below.'];
  hero.classList.add(view[0]);
  const icon = document.createElement('div'); icon.className = 'tx-icon'; icon.setAttribute('aria-hidden', 'true'); icon.textContent = view[1];
  const title = document.createElement('h2'); title.textContent = view[2];
  hero.append(icon, title);
  if (count) {
    const amount = document.createElement('div'); amount.className = 'tx-amount';
    amount.textContent = `${amountText(total)} ${ASSET.symbol}`;
    hero.append(amount);
  }
  const text = document.createElement('p'); text.textContent = view[3];
  hero.append(text);
  if (status !== 'confirmed') return;
  const actions = document.createElement('div'); actions.className = 'tx-actions';
  const share = document.createElement('button'); share.type = 'button'; share.className = 'btn btn-primary';
  share.textContent = 'Copy proof link';
  share.addEventListener('click', async () => {
    const url = new URL('/proof.html', location.origin); url.searchParams.set('tx', last.hash);
    try { await navigator.clipboard.writeText(url.href); share.textContent = 'Link copied'; }
    catch { share.textContent = 'Copy unavailable'; }
  });
  const receipt = document.createElement('button'); receipt.type = 'button'; receipt.className = 'btn btn-secondary';
  receipt.textContent = 'Download receipt';
  receipt.addEventListener('click', () => $('export-receipt').click());
  const again = document.createElement('a'); again.href = '#pay'; again.className = 'btn btn-secondary'; again.textContent = 'New payment';
  actions.append(share, receipt, again);
  hero.append(actions);
}
function updateTxBox() {
  // Retain saved recovery evidence, but never show a previous payer's receipt
  // or hash to another connected account (or on a disconnected screen).
  if (last && !ownsSavedTransaction()) {
    const message = !session
      ? 'Saved payment evidence remains in this browser. Reconnect the payer wallet to view or recover it.'
      : 'A different wallet has locally saved payment evidence. Reconnect its payer wallet before reviewing that transaction.';
    setMessage($('transaction-status'), message, 'warn');
    $('evidence').replaceChildren();
    renderTxHero();
    return;
  }
  if (!last) { setMessage($('transaction-status'), 'No payment loaded in this browser. Paste an existing transaction hash below to verify it on-chain.'); $('evidence').replaceChildren(); renderTxHero(); return; }
  const status = last.status || 'unknown';
  const level = status === 'confirmed' ? 'good' : status === 'failed' || status === 'mismatch' ? 'danger' : 'warn';
  const label = { confirmed: 'Paid', signing: 'Waiting for wallet', failed: 'Failed', mismatch: 'Does not match' }[status] || 'Pending';
  setMessage($('transaction-status'), `${label}: ${last.message || 'Check the transaction before doing anything else.'}`, level);
  renderTxHero();
  const evidence = $('evidence'); evidence.replaceChildren();
  if (last.hash) {
    const item = document.createElement('div'); item.className = 'evidence-item';
    const label = document.createElement('span'); label.textContent = 'Transaction hash';
    const value = document.createElement('code'); value.textContent = last.hash;
    const copy = document.createElement('button'); copy.className = 'button subtle'; copy.textContent = 'Copy'; copy.onclick = () => navigator.clipboard.writeText(last.hash);
    item.append(label, value, copy); evidence.append(item);
  }
  if (isUnresolved(last) && !last.hash) {
    const help = document.createElement('p'); help.className = 'small-note';
    help.textContent = 'Wallet request may have been broadcast without a returned hash. Check MetaMask Activity first; never resend blindly. If you find the exact transaction hash, paste it below.';
    evidence.append(help);
  }
  if (last.payer) {
    const p = document.createElement('p'); p.className = 'small-note'; p.textContent = `Payer ${shorten(last.payer)} · ${last.items?.length || 0} expected invoice(s)`;
    evidence.append(p);
  }
  if (last.checkedAt) {
    const checked = document.createElement('p'); checked.className = 'small-note';
    const time = new Date(last.checkedAt);
    if (Number.isFinite(time.getTime())) {
      checked.textContent = `Last checked on this device: ${time.toLocaleString()}. This check is read-only.`;
      evidence.append(checked);
    }
  }
}
function hasWrongWalletNetwork(error) {
  return error?.code === 'WALLET_WRONG_NETWORK'
    || (error?.code === 'WALLET_ACCOUNT_UNAUTHORIZED' && error.chainId != null && error.chainId !== CHAIN_ID);
}
async function assertPaymentWallet(snapshot, version) {
  try {
    await assertActiveWallet(snapshot.wallet, snapshot.address, snapshot.provider);
    assertSession(snapshot, version);
  } catch (error) {
    if (activeSession(snapshot, version)) {
      resetWalletState(hasWrongWalletNetwork(error) ? 'Wrong network detected. Switch to Portaldot V3, then reconnect.' : error?.message || 'Wallet network is unverified. Reconnect before paying.', 'warn', true, true);
      networkCanSwitch = hasWrongWalletNetwork(error);
      $('connect').textContent = 'Reconnect wallet';
    }
    throw error;
  }
}
async function loadBalances(snapshot = session, version = sessionVersion) {
  if (!snapshot) throw new Error('No wallet connected.');
  const data = await readWallet(snapshot.address);
  // A slow RPC response must never restore balances from an old account.
  if (session !== snapshot || sessionVersion !== version) throw new Error('Wallet changed while reading balances.');
  tokenBalance = data.balance ?? 0n;
  allowance = data.allowance ?? 0n;
  $('balance').textContent = data.configured ? `${amountText(tokenBalance)} ${ASSET.symbol}` : 'Unconfigured';
  $('allowance').textContent = data.configured ? `${amountText(allowance)} ${ASSET.symbol}` : 'Unconfigured';
  buttons();
  return data;
}

// Listen ONLY to the chosen wallet; another installed wallet must not
// invalidate Setlora's current account when its own account changes.
function onWalletIdentityChanged() {
  if (switchingNetwork) {
    sessionReady = false; review = null;
    renderReviewItems(null); renderRecipientChecks(null); buttons();
    setMessage($('network-status'), 'Wallet state changed. Waiting for wallet confirmation or fresh network verification. Payment is disabled.', 'warn');
    return;
  }
  // The observer has already invalidated in-flight raw reads. During the
  // permission prompt, connection will read the new identity after it resolves.
  if (connecting && !session && sessionVersion === connectionVersion) {
    sessionReady = false; review = null;
    renderReviewItems(null); renderRecipientChecks(null); buttons();
    setMessage($('network-status'), 'Wallet changed. Checking the latest account and network…', 'warn');
    return;
  }
  const provider = connectedProvider;
  resetWalletState('Wallet changed. Checking the latest account and network. Payment is disabled.', 'warn', true, true);
  $('connect').textContent = 'Reconnect wallet';
  const version = sessionVersion;
  // Read-only feedback only: returning to V3 never restores an old review,
  // requests permission, switches a chain, or sends a transaction.
  void walletState(provider).read().then(identity => {
    if (sessionVersion !== version || connectedProvider !== provider) return;
    networkCanSwitch = identity.chainId !== CHAIN_ID;
    networkChainMissing = false;
    buttons();
    setMessage($('network-status'), identity.chainId === CHAIN_ID
      ? 'Portaldot V3 detected. Reconnect your wallet and review before paying.'
      : `Wrong network detected. Switch to ${NETWORK_NAME}, then reconnect.`, 'warn');
  }).catch(error => {
    if (sessionVersion === version && connectedProvider === provider && error.code !== 'WALLET_STATE_CHANGED') {
      networkCanSwitch = hasWrongWalletNetwork(error);
      buttons();
      setMessage($('network-status'), networkCanSwitch
        ? 'Wrong network detected. Switch to Portaldot V3, then reconnect to grant account access.'
        : 'Wallet network is unverified. Reconnect before paying.', 'warn');
    }
  });
}
function onProviderDisconnect() {
  resetWalletState('Wallet disconnected. Connect wallet to continue.', 'muted', true);
}
function unlistenWallet() {
  stopWalletObservation?.(); stopWalletObservation = null;
  if (connectedProvider) releaseWalletState(connectedProvider);
  connectedProvider = null; networkChoice = null;
}
function listenWallet(choice) {
  const provider = choice.provider;
  unlistenWallet();
  connectedProvider = provider; networkChoice = choice;
  stopWalletObservation = walletState(provider).subscribe(event => {
    if (event === 'disconnect') onProviderDisconnect();
    else onWalletIdentityChanged();
  });
}
function renderWalletChoices() {
  const list = $('wallet-choices');
  list.replaceChildren();
  const choices = walletChoices();
  if (!choices.length) {
    const text = document.createElement('p');
    text.className = 'wallet-empty';
    text.textContent = 'No EVM wallet detected. Install a browser wallet to connect.';
    list.append(text);
    return;
  }
  for (const wallet of choices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wallet-choice';
    // Wallet names are untrusted extension metadata: never insert as HTML.
    button.textContent = wallet.name;
    button.addEventListener('click', () => {
      $('wallet-picker').close();
      return connectClick(wallet);
    });
    list.append(button);
  }
}
function showWalletPicker() {
  if (busy) return;
  requestWalletDiscovery();
  renderWalletChoices();
  if (!$('wallet-picker').open) $('wallet-picker').showModal();
}

async function connectClick(choice, { selectAccount = false, previousAddress = null } = {}) {
  if (busy) return;
  resetWalletState('Confirm your wallet connection if prompted.');
  // Respond immediately; wallet permission prompts and testnet RPC reads may take time.
  // This is a visual loading state, NOT an indication that payments are enabled.
  $('connect').textContent = 'Connecting…';
  const version = sessionVersion;
  connecting = true;
  connectionVersion = version;
  setBusy(true);
  try {
    listenWallet(choice);
    // Only a direct Switch account click requests a new account selection.
    // Selecting a wallet provider normally does not re-prompt permissions.
    if (selectAccount) await requestAccountReselection(choice.provider);
    const next = await connect(choice.provider);
    // MetaMask may emit a chain/account event while a connection prompt opens.
    // Verify CURRENT permissions and chain before accepting its result.
    if (sessionVersion !== version) return;
    setMessage($('network-status'), 'Checking wallet and network…');
    await assertActiveWallet(next.wallet, next.address, next.provider);
    if (sessionVersion !== version) return;
    session = next;
    connectedChoice = choice;
    setMessage($('network-status'), `Loading your ${ASSET.symbol} balance…`);
    const status = await loadBalances(next, version);
    await assertActiveWallet(next.wallet, next.address, next.provider);
    if (sessionVersion !== version || session !== next) return;
    sessionReady = Boolean(status.configured);
    if (sessionReady) rememberWallet(localStorage, choice, next.address, CHAIN_ID, CONTRACT_ADDRESS);
    restoreDraftForWallet();
    showConnectedWallet(next.address);
    if (ownsSavedTransaction() && last?.status === 'confirmed') {
      addVerifiedHistory(localStorage, CHAIN_ID, CONTRACT_ADDRESS, next.address, last);
    }
    updateTxBox(); renderHistory();
    if (status.configured && selectAccount && previousAddress?.toLowerCase() === next.address.toLowerCase()) {
      setMessage($('network-status'), `Still using ${shorten(next.address)}. Select a different account in your wallet to change it.`, 'warn');
    } else if (status.configured) setMessage($('network-status'), `Connected ${shorten(next.address)} · Portaldot V3 · contract ${shorten(CONTRACT_ADDRESS)}`, 'good');
    else setMessage($('network-status'), 'Contract not configured. Payment actions are disabled.', 'warn');
    setMessage($('review-status'), 'Wallet connected. Review invoices again to verify payment readiness.');
    consumeInvoiceInbox();
    if (ownsSavedTransaction() && last?.hash) await checkTxClick();
  } catch (error) {
    if (sessionVersion === version) {
      const wrongNetwork = hasWrongWalletNetwork(error);
      resetWalletState('Connection unsuccessful. No payment can be submitted.', 'warn', false, wrongNetwork);
      networkCanSwitch = wrongNetwork;
      if (wrongNetwork) {
        setMessage($('network-status'), error.code === 'WALLET_ACCOUNT_UNAUTHORIZED'
          ? 'Wrong network detected. Switch to Portaldot V3, then reconnect to grant account access.'
          : `Wrong network detected. Switch to ${NETWORK_NAME}, then reconnect.`, 'warn');
      } else showError(error, $('network-status'));
    }
  } finally {
    connecting = false;
    // Never leave the button stuck showing a loading label after cancellation.
    if (!$('connect').hidden && $('connect').textContent === 'Connecting…') {
      $('connect').textContent = 'Connect wallet';
    }
    setBusy(false);
  }
}
async function switchAccountClick() {
  if (busy) return;
  // Keep the same provider (MetaMask, Rabby, etc.) but ask it to reselect an account.
  // Never sign or switch accounts by guessing an address; the wallet authorizes it.
  const choice = connectedChoice;
  const previousAddress = session?.address;
  if (!choice) {
    setMessage($('network-status'), 'Choose an account in your wallet, then reconnect.', 'muted');
    showWalletPicker();
    return;
  }
  await connectClick(choice, { selectAccount: true, previousAddress });
}
function changeWalletClick() {
  if (busy) return;
  resetWalletState('Choose a different wallet to connect.', 'muted', true);
  $('connect').textContent = 'Reconnect wallet';
  showWalletPicker();
}
async function reviewClick() {
  renderRecipientChecks(null);
  review = null; renderReviewItems(null);
  setBusy(true);
  try {
    const batch = checkBatch(rows);
    if (!session) {
      review = null;
      renderReviewItems(batch);
      setMessage($('review-status'), 'Invoice preview is valid. Choose a wallet to check the payment on-chain.', 'warn');
      if (!connecting && !attemptingRestore) {
        setBusy(false);
        showWalletPicker();
      }
      return;
    }
    if (!sessionReady) {
      review = null;
      renderReviewItems(batch);
      setMessage($('review-status'), 'Wallet connection is not ready. Check the network status before paying.', 'warn');
      return;
    }
    assertSignedTerms(batch);
    if (PROTOCOL === 2) {
      const refused = [session.address, CONTRACT_ADDRESS, ASSET.address].map(x => x.toLowerCase());
      const own = batch.items.find(x => refused.includes(x.recipient.toLowerCase()));
      if (own) throw new Error(`Invoice ${own.invoice}: you cannot pay your own wallet, the Setlora contract or the token contract.`);
    }
    if (isUnresolved(last)) throw new Error('The last settlement is unresolved or mismatched. Recheck its transaction evidence before making another payment.');
    if (!batchRead) { review = null; renderReviewItems(batch); setMessage($('review-status'), 'Invoice values are valid, but the Setlora contract is not deployed/configured. PREVIEW ONLY — no settlement possible.', 'warn'); return; }
    const snapshot = session, version = sessionVersion;
    setMessage($('review-status'), 'Checking the current wallet account and network…');
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);
    const data = await loadBalances(snapshot, version);
    assertSession(snapshot, version);
    if (!data.configured) throw new Error('Contract is not configured.');
    const renames = suspectedRenames(batch.items, signedInvoices());
    if (renames.length) {
      // A signed invoice that is already paid is no obstacle to a similar new bill.
      const paid = await checkAlreadySettled(snapshot.address, renames.map(r => r.original));
      assertSession(snapshot, version);
      const open = renames.find(r => !paid.includes(r.original.invoice));
      if (open) throw new Error(`Invoice ${open.item.invoice} pays the same amount to the same wallet as signed invoice ${open.original.invoice}, which is unpaid. Restore that ID. If this really is a different bill, remove the row and enter it again.`);
    }
    const already = await checkAlreadySettled(snapshot.address, batch.items);
    assertSession(snapshot, version);
    if (already.length) throw new Error(`Already settled for this payer: invoice ${already.join(', ')}. No payment submitted.`);
    setMessage($('review-status'), `Checking whether each recipient can receive ${ASSET.symbol}…`);
    const readiness = await preflightRecipients(snapshot.address, batch.items, checkProgress);
    assertSession(snapshot, version);
    renderRecipientChecks(readiness);
    if (!readiness.ready) {
      review = null;
      renderReviewItems(batch);
      setMessage($('review-status'), `Payment not ready: ${readiness.checks.filter(c=>c.status==='blocked').length} recipient(s) need attention. No approval or payment requested.`, 'warn');
      window.location.hash = '#review';
      return;
    }
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);
    review = batch;
    renderReviewItems(batch);
    if (tokenBalance < batch.total) {
      setMessage($('review-status'), `Ready for review, but ${ASSET.symbol} balance is insufficient: need ${amountText(batch.total)}, have ${amountText(tokenBalance)}. No wallet action is available.`, 'warn');
    } else if (allowance < batch.total) {
      setMessage($('review-status'), `Recipient checks passed. Approve exactly ${amountText(batch.total)} ${ASSET.symbol} in your wallet, then confirm the payment. Approval alone does not pay recipients.`, 'good');
    } else setMessage($('review-status'), `Ready for explicit settlement approval: ${batch.items.length} invoices, ${amountText(batch.total)} ${ASSET.symbol}.`, 'good');
    window.location.hash = '#review';
  } catch (e) {
    review = null;
    showError(e);
    // The validation error names the ROW position, not the invoice ID.
    // Help users find blank or malformed invoice numbers without weakening validation.
    const match = /^Invoice row (\d+):/.exec(String(e?.message ?? ''));
    if (match) {
      const rowIndex = Number(match[1]) - 1;
      const field = $('invoice-rows').querySelectorAll('tr')[rowIndex]
        ?.querySelector('input[aria-label^="Invoice number"]');
      if (field) {
        field.setAttribute('aria-invalid', 'true');
        if (window.location.hash !== '#pay') window.location.hash = '#pay';
        requestAnimationFrame(() => {
          field.scrollIntoView({ block: 'center' });
          field.focus({ preventScroll: true });
        });
      }
    }
  }
  finally { setBusy(false); }
}
async function approveClick() {
  if (!review || !session || !sessionReady || busy || isUnresolved(last)) return;
  const snapshot = session, version = sessionVersion, batch = review;
  setBusy(true);
  try {
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);
    assertSignedTerms(batch);
    if (await checkAlreadySettled(snapshot.address, batch.items).then(x => x.length)) throw new Error('One or more invoices are already settled; review again.');
    assertSession(snapshot, version);
    const readiness = await preflightRecipients(snapshot.address, batch.items, checkProgress);
    assertSession(snapshot, version);
    renderRecipientChecks(readiness);
    if (!readiness.ready) throw new Error('A recipient is not ready to receive this asset. Resolve the issue and review the batch again. No approval submitted.');
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);
    const tx = await approveExactAmount(snapshot.wallet, batch.total, snapshot.address, snapshot.provider);
    if (activeSession(snapshot, version)) setMessage($('review-status'), `Approval submitted: ${tx.hash}. Check wallet activity before any retry.`, 'warn');
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1) throw new Error('Approval did not receive a successful receipt.');
    if (!activeSession(snapshot, version)) return;
    await loadBalances(snapshot, version);
    if (activeSession(snapshot, version)) setMessage($('review-status'), 'Approval confirmed. Settlement still requires a separate wallet confirmation.', 'good');
  } catch (e) {
    // Don't overwrite the disconnected or newly connected account's status.
    if (activeSession(snapshot, version)) { review = null; showError(e); }
  } finally { setBusy(false); }
}
async function settleClick() {
  if (!review || !session || !sessionReady || busy || isUnresolved(last)) return;
  const snapshot = session, version = sessionVersion, batch = review;
  setBusy(true);
  let hash = null;
  let openedWallet = false;
  const previousRecord = last;
  try {
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);
    await loadBalances(snapshot, version);
    assertSession(snapshot, version);
    if (tokenBalance < batch.total || allowance < batch.total) throw new Error('Insufficient balance or allowance. Review again.');
    assertSignedTerms(batch);
    const already = await checkAlreadySettled(snapshot.address, batch.items);
    assertSession(snapshot, version);
    if (already.length) throw new Error(`Already settled: ${already.join(', ')}. Do not retry.`);
    // Recheck recipient eligibility and the atomic delegated path immediately
    // before the wallet is asked to sign. Both checks are read-only.
    const readiness = await preflightRecipients(snapshot.address, batch.items, checkProgress);
    assertSession(snapshot, version);
    renderRecipientChecks(readiness);
    if (!readiness.ready) throw new Error('A recipient is no longer ready. Review the affected recipient before settlement.');
    await preflightWholeBatch(snapshot.address, batch.items);
    assertSession(snapshot, version);
    await assertPaymentWallet(snapshot, version);
    assertSession(snapshot, version);

    // Persist BEFORE asking MetaMask to sign. A reload or provider failure must
    // not erase evidence of a possibly broadcast financial operation.
    const attempt = {
      hash: null, chainId: String(CHAIN_ID), contract: CONTRACT_ADDRESS, payer: snapshot.address,
      items: batch.items.map(x => ({ invoice: String(x.invoice), recipient: x.recipient, amount: String(x.amount) })),
      status: 'signing', message: 'Wallet confirmation requested. If the page closes, check wallet activity before retrying.'
    };
    saveTx(attempt);
    setMessage($('review-status'), 'Confirm the payment in your wallet.', 'warn');
    openedWallet = true;
    const tx = await sendBatch(snapshot.wallet, batch.items, snapshot.address, snapshot.provider);
    hash = tx.hash;
    saveTx({ ...attempt, hash, status: 'unknown', message: 'Broadcast submitted. Verify receipt before any retry.' });
    // Progress is tracked in the evidence pane; take the payer there instead of
    // leaving the review pane showing the earlier approval message.
    setMessage($('review-status'), 'Payment submitted. Follow its confirmation under Settlement evidence.', 'good');
    if (activeSession(snapshot, version)) window.location.hash = '#details';
    await checkTxClick();
    // Background only: payment stays blocked by the unresolved record, but the
    // rest of the workspace must not freeze while the block is finalized.
    void followSettlement(snapshot, version);
  } catch (e) {
    if (!openedWallet || (openedWallet && !hash && isWalletRejection(e))) {
      // The request never reached the wallet, or was explicitly rejected.
      // Retain any previous record rather than inventing a pending payment.
      saveTx(previousRecord);
      if (activeSession(snapshot, version)) {
        review = null;
        setMessage($('transaction-status'), `No settlement broadcast was confirmed: ${e.shortMessage || e.message}.`, 'warn');
        setMessage($('review-status'), `Settlement precheck did not complete: ${e.shortMessage || e.message}. Review the batch again.`, 'warn');
      }
    } else {
      // With an ambiguous outcome, NEVER silently unlock another payment.
      saveTx({ ...last, hash: hash || last?.hash || null, status: 'unknown',
        message: `Transaction status uncertain: ${e.shortMessage || e.message}. Reconcile wallet activity and chain evidence before any retry.` });
    }
  } finally { setBusy(false); }
}
// After broadcasting, keep checking (read-only) until the block is finalized.
async function followSettlement(snapshot, version) {
  for (let attempt = 0; attempt < 30; ++attempt) {
    if (last?.status !== 'unknown' || !awaitingVerification || !activeSession(snapshot, version)) return;
    await new Promise(resolve => setTimeout(resolve, 3000));
    if (last?.status !== 'unknown' || !activeSession(snapshot, version)) return;
    await checkTxClick();
  }
}
async function checkTxClick() {
  awaitingVerification = false;
  last = last || savedTx();
  if (!last?.hash || !ownsSavedTransaction()) return;
  const record = last;
  try {
    if (!last.payer || !last.items?.length) throw new Error('Missing verification snapshot; inspect transaction manually.');
    const deployment = deploymentFor(last.contract || CONTRACT_ADDRESS);
    if ((last.chainId && last.chainId !== String(CHAIN_ID)) || !deployment) throw new Error('Saved transaction was created for a different chain or contract.');
    const items = last.items.map(x=>({invoice:String(x.invoice),recipient:x.recipient,amount:BigInt(x.amount)}));
    const result = await verifySettlement(last.hash, last.payer, items, session?.provider, deployment);
    awaitingVerification = !result.receipt || Boolean(result.awaitingFinality);
    if (last !== record) return; // An intervening operation replaced this record.
    saveTx({...record, status:result.status, message:result.reason, checkedAt:new Date().toISOString()});
    if (session && result.status === 'confirmed' && ownsSavedTransaction()) {
      const snapshot = session, version = sessionVersion;
      review = null; renderReviewItems(null);
      // Only when it first becomes confirmed: rechecking an old payment must never
      // wipe rows typed since (the review would then warn they are already paid).
      if (record.status !== 'confirmed') clearPaidDraft(record);
      try { await loadBalances(snapshot, version); } catch { /* Account changed; balances stay cleared. */ }
    }
  } catch (e) {
    if (last === record) saveTx({...record, status:'unknown', message:`Verification unavailable: ${e.shortMessage || e.message}. Do not resend blindly.`, checkedAt:new Date().toISOString()});
  }
}

// Recover only a wallet that this browser previously connected explicitly.
// No permission request, network switch, token approval, or signing on reload.
async function tryRestoreWallet() {
  if (busy || connecting || attemptingRestore || session || $('wallet-picker').open) return;
  const remembered = rememberedWallet(localStorage, CHAIN_ID, CONTRACT_ADDRESS);
  if (!remembered) return;
  const choice = findWalletChoice(walletChoices(), remembered);
  if (!choice) return; // Ambiguous/missing wallet: let the user select it.
  attemptingRestore = true;
  connecting = true;
  const version = sessionVersion;
  connectionVersion = version;
  $('connect').textContent = 'Restoring wallet…';
  setMessage($('network-status'), 'Checking your previously connected wallet…');
  setBusy(true);
  try {
    // Discovery/remembered metadata is not authorization. Observe identity
    // without selecting the provider or exposing network actions first.
    const identity = await readRememberedWalletIdentity(choice.provider, remembered);
    if (sessionVersion !== version) return;
    if (!identity) {
      resetWalletState('Connect a wallet to continue. Previous account access could not be verified.', 'muted');
      return;
    }
    walletState(choice.provider).assertRevision(identity.revision);
    listenWallet(choice);
    if (identity.chainId !== CHAIN_ID) {
      networkCanSwitch = true;
      $('connect').textContent = 'Reconnect wallet';
      setMessage($('network-status'), 'Wrong network detected for your previously authorized wallet. Switch to Portaldot V3, then reconnect and review.', 'warn');
      return;
    }
    if (sessionVersion !== version) return;
    const next = await restoreWallet(choice.provider, remembered.address);
    if (sessionVersion !== version) return;
    session = next;
    connectedChoice = choice;
    const status = await loadBalances(next, version);
    if (sessionVersion !== version || session !== next) return;
    if (!(await isWalletStillAuthorized(choice.provider, remembered, CHAIN_ID))) {
      resetWalletState('Wallet access changed. Connect again to continue.', 'warn', true);
      return;
    }
    if (sessionVersion !== version || session !== next) return;
    sessionReady = Boolean(status.configured);
    restoreDraftForWallet();
    showConnectedWallet(next.address);
    if (ownsSavedTransaction() && last?.status === 'confirmed') {
      addVerifiedHistory(localStorage, CHAIN_ID, CONTRACT_ADDRESS, next.address, last);
    }
    updateTxBox(); renderHistory();
    if (status.configured) {
      setMessage($('network-status'), `Connected ${shorten(next.address)} · Portaldot V3 · contract ${shorten(CONTRACT_ADDRESS)}`, 'good');
    } else {
      forgetWallet(localStorage);
      setMessage($('network-status'), 'Contract configuration needs attention. Payment actions are disabled.', 'warn');
    }
    setMessage($('review-status'), 'Wallet restored. Review your invoices again before approving or settling.');
    consumeInvoiceInbox();
    if (window.location.hash === '#review') window.location.hash = '#pay';
    // Receipt recovery uses read-only RPC queries and never authorizes payment.
    if (ownsSavedTransaction() && last?.hash) await checkTxClick();
  } catch {
    if (sessionVersion === version) resetWalletState('Could not restore your wallet. Choose Connect wallet to try again.', 'warn');
  } finally {
    if (connectedProvider !== choice.provider) releaseWalletState(choice.provider);
    connecting = false;
    attemptingRestore = false;
    if (!$('connect').hidden && $('connect').textContent === 'Restoring wallet…') $('connect').textContent = 'Connect wallet';
    setBusy(false);
  }
}
async function switchNetworkClick() {
  if (busy || switchingNetwork || !networkCanSwitch || !networkChoice) return;
  const choice = networkChoice, provider = choice.provider;
  resetWalletState('Checking the selected wallet network. Payment is disabled.', 'warn', false, true);
  networkCanSwitch = true;
  const version = sessionVersion;
  switchingNetwork = true; setBusy(true);
  try {
    const result = await switchWalletNetwork(provider, CHAIN_ID_HEX, { onPhase(phase) {
      if (sessionVersion !== version || networkChoice !== choice || connectedProvider !== provider) return;
      setMessage($('network-status'), phase === 'waiting'
        ? 'Waiting for wallet confirmation. Open your selected wallet if needed. Payment is disabled.'
        : phase === 'verifying'
          ? 'Verifying the current wallet account and Portaldot V3 network. Payment is disabled.'
          : 'Checking the selected wallet network. Payment is disabled.', 'warn');
    } });
    if (sessionVersion !== version || networkChoice !== choice || connectedProvider !== provider) return;
    walletState(provider).assertRevision(result.revision);
    networkCanSwitch = false;
    setMessage($('network-status'), result.status === 'needs-account'
      ? 'Portaldot V3 is selected, but no account is authorized. Reconnect your wallet to grant account access, then review again.'
      : 'Portaldot V3 detected. Reconnect your wallet to continue, then review your batch again before paying.', result.status === 'needs-account' ? 'warn' : 'good');
    $('connect').textContent = 'Reconnect wallet';
  } catch (error) {
    if (sessionVersion !== version || networkChoice !== choice || connectedProvider !== provider) return;
    const feedback = explainNetworkSwitchError(error);
    networkCanSwitch = feedback.kind !== 'disconnected';
    networkChainMissing = feedback.kind === 'unknown-chain';
    setMessage($('network-status'), feedback.message, 'warn');
  } finally {
    switchingNetwork = false; setBusy(false);
  }
}
$('switch-network').addEventListener('click', switchNetworkClick);
function showManualNetworkSetup() {
  $('network-setup').hidden = false;
  $('add-network').setAttribute('aria-expanded', 'true');
  $('network-setup').focus();
}
// Only this click asks the wallet to store the network, with Portaldot's published
// values. Adding never approves or pays anything; the wallet still asks the user.
$('add-network').addEventListener('click', async () => {
  if (busy || switchingNetwork || !networkChoice || !networkChainMissing) return;
  const choice = networkChoice;
  setBusy(true);
  setMessage($('network-status'), 'Confirm adding the network in your wallet. This does not approve or pay anything.', 'warn');
  let added = false;
  try {
    await choice.provider.request({ method: 'wallet_addEthereumChain', params: [addChainParams(CONFIG)] });
    added = true;
  } catch (error) {
    const rejected = [error?.code, error?.info?.error?.code].some(c => c === 4001 || c === 'ACTION_REJECTED');
    setMessage($('network-status'), rejected
      ? 'Adding the network was cancelled. You can add it manually with the values below.'
      : 'Your wallet could not add the network automatically. Add it manually with the values below.', 'warn');
    showManualNetworkSetup();
  } finally { setBusy(false); }
  if (!added || networkChoice !== choice) return;
  networkChainMissing = false; $('network-setup').hidden = true;
  await switchNetworkClick();
});
$('network-setup-chain').textContent = `${CHAIN_ID} (${CHAIN_ID_HEX})`;
$('network-setup-rpc').textContent = RPC;
$('network-setup-currency').textContent = `${CONFIG.wallet.currency.symbol} (${CONFIG.wallet.currency.decimals} decimals)`;
$('network-setup-name').textContent = CONFIG.wallet.chainName;
$('add-network').textContent = 'Add network to wallet';
$('connect').addEventListener('click', showWalletPicker);
$('close-wallet-picker').addEventListener('click', () => $('wallet-picker').close());
startWalletDiscovery(() => {
  if ($('wallet-picker').open) renderWalletChoices();
  void tryRestoreWallet();
});
// Also cover wallets that expose only window.ethereum instead of EIP-6963.
void tryRestoreWallet();
// A deliberate disconnect also requests revocation of this origin's MetaMask
// eth_accounts permission. Local app state is invalidated FIRST, so pending
// balance responses or future clicks cannot revive an old wallet session.
async function disconnectWalletClick() {
  if (busy) return;
  const provider = session?.provider;
  resetWalletState('Disconnecting wallet…', 'muted', true);
  setBusy(true);
  try {
    if (!provider?.request) throw new Error('The selected wallet is unavailable.');
    await provider.request({
      method: 'wallet_revokePermissions',
      params: [{ eth_accounts: {} }]
    });
    // A successful RPC response alone is not sufficient to promise that this
    // site no longer has access; check the actual authorized account list.
    let accounts;
    try {
      accounts = await provider.request({ method: 'eth_accounts', params: [] });
    } catch (error) {
      if (error?.code === 4100) accounts = [];
      else throw new Error('The wallet responded to revocation, but account access could not be verified.');
    }
    if (Array.isArray(accounts) && accounts.length === 0) {
      setMessage($('network-status'),
        'Wallet disconnected. Connect wallet to continue.', 'muted');
    } else {
      setMessage($('network-status'),
        'Wallet disconnected. Connect wallet to continue. You can remove site access in your wallet settings.', 'muted');
    }
  } catch (error) {
    // Do not claim successful revocation if a wallet lacks the method,
    // rejects the request, or fails to respond. The local logout still works.
    setMessage($('network-status'),
      'Wallet disconnected. Connect wallet to continue. You can remove site access in your wallet settings.', 'muted');
  } finally {
    $('connect').textContent = 'Connect wallet';
    setBusy(false);
  }
}
$('disconnect-wallet').addEventListener('click', disconnectWalletClick);
$('switch-wallet').addEventListener('click', switchAccountClick);
$('change-wallet').addEventListener('click', changeWalletClick);
$('copy-wallet').addEventListener('click', async () => {
  if (!session || busy) return;
  try {
    await navigator.clipboard.writeText(session.address);
    setMessage($('network-status'), `Copied wallet address ${shorten(session.address)}.`, 'good');
  } catch (e) { showError(e, $('network-status')); }
  $('wallet-menu').open = false;
});
$('download-template').addEventListener('click', () => {
  const csv = 'invoice,recipient,amount,note\n' + (PROTOCOL === 2 ? 'ACME-2026-001' : '1') + ',0xREPLACE_WITH_RECIPIENT,1.00,Optional note\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = 'setlora-invoices-template.csv'; document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
});
$('history-export').addEventListener('click', exportHistoryReceipt);
$('export-receipt').addEventListener('click', () => {
  try {
    const receipt = makeVerifiedReceipt(last, CHAIN_ID, CONTRACT_ADDRESS, receiptOptions);
    const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `setlora-receipt-${last.hash.slice(2,10)}.json`; document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  } catch (e) { showError(e, $('transaction-status')); }
});
const draftDialog = $('clear-draft-dialog');
$('clear-draft').addEventListener('click', () => {
  if (busy || draftDialog.open) return;
  draftDialog.showModal();
});
$('cancel-clear-draft').addEventListener('click', () => draftDialog.close('cancel'));
$('confirm-clear-draft').addEventListener('click', () => {
  if (busy) return;
  draftDialog.close('confirmed');
  const key = currentDraftKey();
  if (key) { try { localStorage.removeItem(key); } catch { /* No write access */ } }
  rows.forEach(forgetSigned);
  rows = [{ ...EMPTY_ROW }]; renderRows(); resetReview();
  draftStatus(key ? 'Draft cleared from this browser.' : 'Entries cleared. Connect to save drafts.');
  $('clear-draft').focus();
});
$('try-sample').addEventListener('click', () => {
  if (busy) return;
  rows = sampleRows(PROTOCOL, () => ethers.getAddress(ethers.hexlify(ethers.randomBytes(20))));
  renderRows(); resetReview(); persistDraft();
  setMessage($('review-status'), 'Sample invoices added to random addresses. Explore the review freely; replace them with real invoices before paying anyone.', 'warn');
});
$('add').addEventListener('click', () => { if (rows.length < MAX_INVOICES) { rows.push({ ...EMPTY_ROW }); renderRows(); resetReview(); persistDraft(); } });
$('import-csv').addEventListener('click', () => {
  if (!busy) $('csvfile').click();
});
$('csvfile').addEventListener('change', async e => {
  try { const file=e.target.files?.[0]; if (!file) return; if (file.size > 150000) throw new Error('CSV must be smaller than 150 KB');
    rows = parseCsv(await file.text(), MAX_INVOICES); renderRows(); resetReview(); persistDraft(); }
  catch(err) { showError(err); } finally { e.target.value=''; }
});
$('review').addEventListener('click', reviewClick);
$('approve').addEventListener('click', approveClick);
$('settle').addEventListener('click', settleClick);
$('check-tx').addEventListener('click', checkTxClick);
$('manual-hash').addEventListener('input', buttons);
$('restore-hash').addEventListener('click', async () => {
  if (busy || !session || !sessionReady) return;
  const hash = $('manual-hash').value.trim();
  const action = recoveryActionState({
    inputHash: hash,
    record: last,
    ownsRecord: ownsSavedTransaction(),
    connected: Boolean(sessionReady && session),
    busy,
    unresolved: isUnresolved(last)
  });
  if (action.disabled) return;
  const snapshot = session, version = sessionVersion;
  // The exact same confirmed hash is already attached. Recheck its existing
  // snapshot rather than trying to import or broadcast it again.
  if (action.mode === 'recheck') {
    setBusy(true);
    try { await checkTxClick(); }
    finally { setBusy(false); }
    return;
  }
  const hashlessPending = action.mode === 'attach';
  setBusy(true);
  try {
    let recovered;
    if (hashlessPending) recovered = attachRecoveredHash(last, hash);
    else recovered = await recoverHistoricalSettlement(hash, snapshot.address, snapshot.provider);
    assertSession(snapshot, version);
    saveTx(recovered);
    $('manual-hash').value = '';
    await checkTxClick();
  } catch (e) {
    if (activeSession(snapshot, version)) showError(e, $('transaction-status'));
  } finally { setBusy(false); }
});

applyAssetLabel(document.body, ASSET.symbol);
document.querySelectorAll('[data-network-name]').forEach(el => { el.textContent = NETWORK_NAME; });
$('switch-network').textContent = `Switch to ${NETWORK_NAME}`;
$('foot-note').textContent = IS_TESTNET ? 'Test network · Not audited · No real funds' : 'Not audited';
$('max-invoices').textContent = String(MAX_INVOICES);
last=savedTx(); renderRows(); renderHistory(); draftStatus('Connect wallet to restore saved drafts.'); renderReviewItems(null); updateTxBox(); buttons();
if (!CONTRACT_ADDRESS) setMessage($('network-status'),'PREVIEW MODE — Setlora contract address has not been configured. No transactions can be signed.', 'warn');
else if (!ethers.isAddress(CONTRACT_ADDRESS)) setMessage($('network-status'),'Invalid contract address in environment configuration. Settlement disabled.', 'danger');
else setMessage($('network-status'),`Contract configured: ${shorten(CONTRACT_ADDRESS)}. Connect a wallet to verify it on Portaldot V3.`, 'muted');
announceInvoiceInbox();
