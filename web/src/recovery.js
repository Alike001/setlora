import { UINT256_MAX } from './invoice.js';
import { PROTOCOLS } from './protocol.js';

const HASH = /^0x[0-9a-fA-F]{64}$/;
export function validRecoveryHash(value) {
  return HASH.test(String(value ?? '').trim());
}

// Choose one safe read-only recovery action; this keeps the button state and
// click handler in sync even after restoring a previous verified payment.
export function recoveryActionState({ inputHash, record, ownsRecord, connected, busy, unresolved }) {
  const hash = String(inputHash ?? '').trim();
  const valid = validRecoveryHash(hash);
  const hashlessPending = unresolved && ownsRecord && !record?.hash;
  const matchesVerified = valid && ownsRecord && record?.status === 'confirmed'
    && String(record?.hash ?? '').toLowerCase() === hash.toLowerCase();
  const mode = hashlessPending ? 'attach' : matchesVerified ? 'recheck' : 'historical';
  return {
    disabled: Boolean(busy || !connected || !valid || (unresolved && !hashlessPending)),
    mode,
    label: mode === 'attach' ? 'Attach hash and verify'
      : mode === 'recheck' ? 'Recheck verified payment'
      : 'Verify previous payment'
  };
}

// Reconstruct only a REAL, matching settle transaction. A pasted hash is not
// itself a verification snapshot, and it must never authorize a payment.
// The strict calldata equality is checked against ABI-reencoded inputs by caller.
export function recoverySnapshot({ hash, transaction, parsed, encodedData,
  payer, contract, chainId, isAddress, version = 1, token = null, native = false }) {
  const cleanHash = String(hash ?? '').trim();
  if (!validRecoveryHash(cleanHash)) throw new Error('Enter a valid 0x-prefixed transaction hash (64 hex characters).');
  if (!transaction || typeof transaction.data !== 'string') {
    throw new Error('Cannot retrieve the transaction calldata. Try a different Portaldot RPC or your original browser; no payment was sent.');
  }
  if (String(transaction.hash || '').toLowerCase() !== cleanHash.toLowerCase()) {
    throw new Error('The transaction hash returned by the provider does not match.');
  }
  if (String(transaction.from || '').toLowerCase() !== payer.toLowerCase()) {
    throw new Error('This payment was sent by a different wallet. Connect the original payer wallet.');
  }
  if (String(transaction.to || '').toLowerCase() !== contract.toLowerCase()) {
    throw new Error('This transaction was not sent to the configured Setlora contract.');
  }
  if (transaction.chainId == null || BigInt(transaction.chainId) !== BigInt(chainId)) {
    throw new Error('This transaction belongs to a different or unverified network.');
  }
  const protocol = PROTOCOLS[version];
  if (parsed?.signature !== protocol.iface.getFunction('settle').format('sighash')) {
    throw new Error('This transaction did not call Setlora batch settlement.');
  }
  if (typeof encodedData !== 'string' || transaction.data.toLowerCase() !== encodedData.toLowerCase()) {
    throw new Error('Transaction calldata cannot be validated against the Setlora batch ABI.');
  }
  let call;
  try { call = protocol.decodeCall(parsed.args || []); }
  catch (error) { throw new Error(`The transaction has an invalid batch size or mismatched invoice arrays. ${error.message}`); }
  if (call.items.length < 1 || call.items.length > protocol.max) {
    throw new Error('The transaction has an invalid batch size.');
  }
  if (token != null && String(call.token ?? '').toLowerCase() !== token.toLowerCase()) {
    throw new Error('This transaction paid with a different token than the one Setlora trusts.');
  }
  const seen = new Set();
  const items = call.items.map(item => {
    if (BigInt(item.invoice.match(/\d+$/)[0]) <= 0n || seen.has(item.invoice)) {
      throw new Error('Invalid or duplicate invoice number in historical transaction.');
    }
    seen.add(item.invoice);
    if (item.amount <= 0n || item.amount > UINT256_MAX || !isAddress(item.recipient)
        || /^0x0{40}$/i.test(item.recipient)) {
      throw new Error('Invalid recipient or amount in historical transaction.');
    }
    return { invoice: item.invoice, recipient: item.recipient, amount: item.amount.toString() };
  });
  if (BigInt(transaction.value ?? 0n) !== protocol.value(items, native)) {
    throw new Error('This transaction transferred native tokens that do not match a Setlora batch.');
  }
  return {
    hash: cleanHash, chainId: String(chainId), contract, payer,
    items, status: 'unknown',
    message: 'Historical batch found. Checking the receipt, exact invoice events and settlement flags.'
  };
}
