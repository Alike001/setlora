// Small, pure helpers for the invoice editor. No wallet or network access.
import { parseReference, parseUnitsExact } from './invoice.js';

const FIELDS = ['invoice', 'recipient', 'amount', 'note'];

// Rows copied from a spreadsheet arrive as tab-separated lines. Returns null for
// an ordinary single-value paste, so normal typing and pasting are unaffected.
export function parsePastedRows(text, max = 50) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(Boolean);
  if (!lines.length) return null;
  const tabbed = lines.some(l => l.includes('\t'));
  if (lines.length === 1 && !tabbed) return null;
  const split = line => (tabbed ? line.split('\t') : line.split(',')).map(c => c.trim().replace(/^"(.*)"$/s, '$1'));
  let cells = lines.map(split);
  if (cells.some(c => c.length < 3)) return null; // Not invoice rows; let the browser paste as text.
  const header = cells[0].map(c => c.toLowerCase());
  if (header.includes('invoice') || header.includes('recipient') || header.includes('amount')) cells = cells.slice(1);
  if (!cells.length) return null;
  if (cells.length > max) throw new Error(`That paste has ${cells.length} rows; a batch holds at most ${max}.`);
  return cells.map(c => Object.fromEntries(FIELDS.map((f, i) => [f, (c[i] ?? '').slice(0, f === 'note' ? 100 : 128)])));
}

// A plain-language problem with one field, or '' when it looks fine. Empty fields
// are left alone until review, so a half-filled row is not shouted at.
export function fieldProblem(key, value, { protocol = 1, decimals = 6, isAddress }) {
  const text = String(value ?? '').trim();
  if (!text || key === 'note') return '';
  if (key === 'invoice') {
    if (protocol === 2) {
      try { parseReference(text); return ''; } catch (error) { return `Invoice ID: ${error.message}.`; }
    }
    return /^\d+$/.test(text) && BigInt(text) > 0n ? '' : 'Use a whole number, digits only (e.g. 4004).';
  }
  if (key === 'recipient') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(text)) return 'A wallet address starts with 0x and has 40 more characters.';
    if (/^0x0{40}$/i.test(text)) return 'This is the zero address; nobody can receive funds there.';
    return isAddress(text) ? '' : 'This address has a typing mistake (its capital letters do not match). Copy it again from the recipient.';
  }
  if (key === 'amount') {
    try { parseUnitsExact(text, decimals); return ''; } catch (error) { return error.message + '.'; }
  }
  return '';
}

// Same wallet and same amount under different IDs is often one bill entered twice.
export function likelyDuplicates(items) {
  const seen = new Map(), found = [];
  for (const item of items) {
    const key = `${String(item.recipient).toLowerCase()}:${String(item.amount)}`;
    if (seen.has(key)) found.push([seen.get(key), item]);
    else seen.set(key, item);
  }
  return found;
}

// A stable colour per address, so a changed address is easy to spot by eye.
export function addressHue(address) {
  const hex = String(address ?? '').replace(/^0x/i, '').toLowerCase();
  let hash = 0;
  for (const ch of hex) hash = (hash * 31 + parseInt(ch, 16)) % 360;
  return hash;
}

// Three clearly labelled sample rows for exploring the flow without real invoices.
export function sampleRows(protocol, randomAddress) {
  return [['1,250.00', 'Design work'], ['480.00', 'Hosting'], ['2,000.00', 'Consulting']].map(([amount, note], i) => ({
    invoice: protocol === 2 ? `SAMPLE-${i + 1}` : String(900001 + i),
    recipient: randomAddress(),
    amount: amount.replace(/,/g, ''),
    note: `Sample: ${note}`,
  }));
}
