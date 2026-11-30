// Supplier-signed invoices (EIP-712). Signing is free and moves no funds. Everything
// in a link is untrusted until verifyInvoice() recovers the payout wallet's signature.
// It proves the payout wallet approved these exact terms, NOT who owns that wallet.
import { ethers } from 'ethers';
import { parseReference, UINT256_MAX } from './invoice.js';

export const INVOICE_TYPES = { Invoice: [
  { name: 'supplier', type: 'address' }, { name: 'supplierName', type: 'string' },
  { name: 'payer', type: 'address' }, { name: 'invoice', type: 'string' },
  { name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' },
  { name: 'issuedAt', type: 'uint64' }, { name: 'dueAt', type: 'uint64' },
  { name: 'description', type: 'string' },
] };
const FIELDS = INVOICE_TYPES.Invoice.map(f => f.name);
const MAX_LINK = 4096;
export const SIGNED_LIMIT = 100;
// Control, zero-width and bidirectional characters can disguise what is shown.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const SECONDS = /^(0|[1-9]\d{0,10})$/;
const lower = value => String(value ?? '').toLowerCase();

export function invoiceDomain({ chainId, contract }) {
  return { name: 'Setlora Invoice', version: '1', chainId, verifyingContract: contract };
}
// context: { chainId, contract, protocol, asset }
export function normalizeInvoice(input, context) {
  const value = {};
  for (const field of FIELDS) {
    if (typeof input?.[field] !== 'string') throw new Error(`Invoice field "${field}" is missing or invalid.`);
    value[field] = input[field];
  }
  for (const [field, max, label] of [['supplierName', 60, 'Business name'], ['description', 140, 'Description']]) {
    value[field] = value[field].trim();
    if (value[field].length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
    if (UNSAFE_TEXT.test(value[field])) throw new Error(`${label} contains unsupported hidden characters.`);
  }
  if (!value.supplierName) throw new Error('Enter your name or business name.');
  for (const field of ['supplier', 'payer', 'token']) {
    if (!/^0x/.test(value[field]) || !ethers.isAddress(value[field])) throw new Error(`The ${field} address is invalid.`);
    value[field] = ethers.getAddress(value[field]);
  }
  if (value.supplier === ethers.ZeroAddress) throw new Error('The supplier address is invalid.');
  if (value.payer === value.supplier) throw new Error('The payer and supplier must be different wallets.');
  if (lower(value.token) !== lower(context.asset.address)) throw new Error('This invoice asks for a different token than Setlora uses on this site.');
  let reference;
  try { reference = parseReference(value.invoice); }
  catch (error) { throw new Error(`Invoice ID: ${error.message}.`); }
  if (context.protocol === 1 && reference.series) throw new Error('Invoice ID: use a whole number, digits only (e.g. 4004).');
  value.invoice = reference.id;
  const scale = 10n ** BigInt(context.asset.decimals - context.asset.inputDecimals);
  if (!/^[1-9]\d{0,77}$/.test(value.amount) || BigInt(value.amount) > UINT256_MAX || BigInt(value.amount) % scale !== 0n) {
    throw new Error('The invoice amount is invalid.');
  }
  if (!SECONDS.test(value.issuedAt) || value.issuedAt === '0' || !SECONDS.test(value.dueAt)) throw new Error('The invoice dates are invalid.');
  if (value.dueAt !== '0' && BigInt(value.dueAt) < BigInt(value.issuedAt)) throw new Error('The due date must not be before the issue date.');
  return value;
}
export function verifyInvoice(input, signature, context) {
  const invoice = normalizeInvoice(input, context);
  // Re-encoding must not change a signed field, or the display could differ from it.
  for (const field of FIELDS) {
    if (lower(invoice[field]) !== lower(input[field]) || (field === 'invoice' && invoice[field] !== input[field])) {
      throw new Error('This invoice is not in its canonical signed form.');
    }
  }
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(signature))) throw new Error('The supplier signature is missing or invalid.');
  let signer;
  try { signer = ethers.verifyTypedData(invoiceDomain(context), INVOICE_TYPES, invoice, signature); }
  catch { throw new Error('The supplier signature is missing or invalid.'); }
  if (signer !== invoice.supplier) throw new Error('The signature does not match this invoice. It may have been altered, or made for another network or Setlora contract. Do not pay it.');
  return invoice;
}
export function encodeInvoice(invoice, signature) {
  const json = JSON.stringify([1, ...FIELDS.map(f => invoice[f]), signature]);
  return ethers.encodeBase64(ethers.toUtf8Bytes(json)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeInvoice(text, context) {
  const raw = String(text ?? '');
  if (!raw || raw.length > MAX_LINK || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('This invoice link is incomplete or damaged.');
  let parts;
  try {
    const base64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    parts = JSON.parse(ethers.toUtf8String(ethers.decodeBase64(base64 + '='.repeat((4 - base64.length % 4) % 4))));
  } catch { throw new Error('This invoice link is incomplete or damaged.'); }
  if (!Array.isArray(parts) || parts[0] !== 1 || parts.length !== FIELDS.length + 2) throw new Error('This invoice link uses an unsupported format.');
  const input = Object.fromEntries(FIELDS.map((f, i) => [f, parts[i + 1]]));
  const signature = parts.at(-1);
  return { invoice: verifyInvoice(input, signature, context), signature };
}
export function amountInput(invoice, asset) {
  return ethers.formatUnits(invoice.amount, asset.decimals).replace(/\.0$/, '');
}
export function assertPayable(invoice, payer) {
  if (lower(invoice.supplier) === lower(payer)) throw new Error('This invoice was issued by your own wallet. Connect the paying wallet.');
  if (invoice.payer !== ethers.ZeroAddress && lower(invoice.payer) !== lower(payer)) {
    throw new Error(`This invoice is addressed to ${invoice.payer}. Connect that wallet to pay it.`);
  }
}
// Adds a verified invoice as a new payment row. Never replaces existing entries.
export function addInvoiceRow(rows, invoice, asset, max) {
  const idOf = row => { try { return parseReference(row.invoice).id; } catch { return null; } };
  if (rows.some(row => idOf(row) === invoice.invoice)) {
    throw new Error(`Your batch already contains invoice ${invoice.invoice}. Remove that row first if you want the signed version.`);
  }
  const blank = row => !['invoice', 'recipient', 'amount', 'note'].some(f => String(row[f] ?? '').trim());
  const kept = rows.filter(row => !blank(row));
  if (kept.length >= max) throw new Error(`Your batch is full (${max} invoices). Pay or remove one first.`);
  return [...kept, { invoice: invoice.invoice, recipient: invoice.supplier, amount: amountInput(invoice, asset),
    note: `${invoice.supplierName}${invoice.description ? ': ' + invoice.description : ''}`.slice(0, 100) }];
}
// Compares a validated payment item with the supplier's signed terms.
export function signedState(item, signed) {
  const match = signed.find(s => s.invoice === String(item.invoice));
  if (!match) return { state: 'unsigned' };
  const same = lower(match.supplier) === lower(item.recipient) && BigInt(match.amount) === BigInt(item.amount);
  return { state: same ? 'signed' : 'changed', invoice: match };
}

// Changing a signed row's ID would otherwise turn one bill into a new, payable one:
// same supplier and amount, while the signed ID is missing from the batch.
export function suspectedRenames(items, signed) {
  const ids = new Set(items.map(item => String(item.invoice)));
  return items.flatMap(item => {
    if (signed.some(s => s.invoice === String(item.invoice))) return [];
    const original = signed.find(s => !ids.has(s.invoice)
      && lower(s.supplier) === lower(item.recipient) && BigInt(s.amount) === BigInt(item.amount));
    return original ? [{ item, original }] : [];
  });
}

// Browser-local copies, scoped like drafts. Signatures are re-verified on every read.
export function signedKey({ chainId, contract }, payer) {
  return `setlora:signed:v1:${chainId}:${lower(contract)}:${lower(payer)}`;
}
export function readSigned(storage, context, payer) {
  let list;
  try { list = JSON.parse(storage.getItem(signedKey(context, payer)) || '[]'); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.slice(0, SIGNED_LIMIT).flatMap(link => {
    try { const { invoice } = decodeInvoice(link, context); assertPayable(invoice, payer); return [{ ...invoice, link }]; }
    catch { return []; }
  });
}
// Throws when storage is unavailable: callers must not add a row they cannot protect.
export function saveSigned(storage, context, payer, link) {
  const { invoice } = decodeInvoice(link, context);
  const others = readSigned(storage, context, payer).filter(s => s.invoice !== invoice.invoice).map(s => s.link);
  storage.setItem(signedKey(context, payer), JSON.stringify([link, ...others].slice(0, SIGNED_LIMIT)));
}
export function dropSigned(storage, context, payer, id) {
  const left = readSigned(storage, context, payer).filter(s => s.invoice !== id).map(s => s.link);
  storage.setItem(signedKey(context, payer), JSON.stringify(left));
}
export const INBOX_KEY = 'setlora:invoice-inbox:v1';
