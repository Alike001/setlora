export const MAX_INVOICES = 10; // deployed V1 contract
export const MAX_INVOICES_V2 = 50;
export const UINT256_MAX = (1n << 256n) - 1n;

export function parseUnitsExact(value, decimals = 6) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('Enter a positive decimal amount');
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > decimals) throw new Error(`Only ${decimals} decimal places are supported`);
  const n = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction || '').padEnd(decimals, '0') || '0');
  if (n <= 0n || n > UINT256_MAX) throw new Error('Amount must be positive and within token limits');
  return n;
}

// "acme-2026-007" -> series "ACME-2026-" + number 7. Letter case and leading zeros
// are ignored on purpose, so retyping one bill differently cannot pay it twice.
export function parseReference(value) {
  const text = String(value ?? '').trim().toUpperCase();
  const match = /^((?:[A-Z0-9._/#-]*[A-Z._/#-])?)(\d{1,78})$/.exec(text);
  if (!match) throw new Error('use letters, digits and . _ / # - only, ending in a number (e.g. ACME-2026-001)');
  const [, series, digits] = match;
  if (series.length > 31) throw new Error('the part before the final number must be 31 characters or fewer');
  const number = BigInt(digits);
  if (number < 1n || number > UINT256_MAX) throw new Error('the final number must be 1 or more');
  return { series, number, id: series + number.toString() };
}

export function validateInvoices(rows, isAddress, decimals = 6, { protocol = 1, scale = 1n } = {}) {
  const max = protocol === 2 ? MAX_INVOICES_V2 : MAX_INVOICES;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > max) {
    throw new Error(`Add between 1 and ${max} invoices`);
  }
  const seen = new Set();
  const clean = rows.map((row, idx) => {
    const id = String(row.invoice ?? '').trim();
    let reference = null;
    if (protocol === 2) {
      try { reference = parseReference(id); }
      catch (error) { throw new Error(`Invoice row ${idx + 1}: ${error.message}.`); }
    } else if (!/^\d+$/.test(id) || BigInt(id) < 1n || BigInt(id) > UINT256_MAX) {
      throw new Error(`Invoice row ${idx + 1}: enter a whole-number invoice ID using digits only (e.g. 4004). Check for an unused blank recipient row.`);
    }
    const canonicalId = reference ? reference.id : BigInt(id).toString();
    if (seen.has(canonicalId)) throw new Error(`Invoice ${idx + 1}: repeated invoice number ${id}`);
    seen.add(canonicalId);
    const recipient = String(row.recipient ?? '').trim();
    if (!isAddress(recipient) || /^0x0{40}$/i.test(recipient)) {
      throw new Error(`Invoice ${idx + 1}: invalid recipient address`);
    }
    let amount;
    try { amount = parseUnitsExact(row.amount, decimals) * scale; }
    catch (error) { throw new Error(`Invoice ${idx + 1}: ${error.message}`); }
    return { invoice: reference ? reference.id : BigInt(id), recipient, amount, note: String(row.note || '').slice(0, 100) };
  });
  return { items: clean, total: clean.reduce((a, b) => a + b.amount, 0n) };
}

export function matchesSettlementEvents(events, payer, items) {
  if (events.length !== items.length) return false;
  const expected = new Map(items.map(x => [String(x.invoice), x]));
  if (expected.size !== items.length) return false;
  for (const e of events) {
    if (String(e.payer).toLowerCase() !== payer.toLowerCase()) return false;
    const item = expected.get(String(e.invoice));
    if (!item || String(e.recipient).toLowerCase() !== item.recipient.toLowerCase() || BigInt(e.amount) !== item.amount) return false;
    expected.delete(String(e.invoice));
  }
  return expected.size === 0;
}
