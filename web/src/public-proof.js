import { ethers } from 'ethers';
import { PROTOCOLS } from './protocol.js';
import { validRecoveryHash } from './recovery.js';

// Recover expected invoice instructions ONLY from logs emitted by the configured
// Setlora contract. Nothing on this path can request a wallet or submit payment.
export function extractBatchFromReceipt(receipt, contract, iface, { version = 1, token = null } = {}) {
  const protocol = PROTOCOLS[version];
  const trusted = value => token == null || String(value ?? '').toLowerCase() === token.toLowerCase();
  if (!receipt || !ethers.isAddress(contract) ||
      String(receipt.to ?? '').toLowerCase() !== contract.toLowerCase() ||
      !ethers.isAddress(String(receipt.from ?? ''))) {
    throw new Error('Receipt is not from the configured Setlora contract.');
  }
  const payer = ethers.getAddress(receipt.from);
  const invoices = [];
  const batches = [];
  const seen = new Set();
  for (const log of receipt.logs || []) {
    if (String(log.address ?? '').toLowerCase() !== contract.toLowerCase()) continue;
    let event;
    try { event = iface.parseLog({ topics: log.topics, data: log.data }); }
    catch { throw new Error('An unrecognized Setlora contract event was encountered.'); }
    if (!event) throw new Error('An unrecognized Setlora contract event was encountered.');
    if (event.name === 'InvoiceSettled') {
      const item = protocol.invoice(event.args);
      if (!trusted(item.token)) throw new Error('This payment used a token that Setlora does not recognize.');
      if (BigInt(item.invoice.match(/\d+$/)[0]) <= 0n || item.amount <= 0n || !ethers.isAddress(item.recipient) ||
          item.recipient.toLowerCase() === ethers.ZeroAddress.toLowerCase() ||
          item.payer.toLowerCase() !== payer.toLowerCase() ||
          seen.has(item.invoice)) throw new Error('Invalid or repeated invoice event.');
      seen.add(item.invoice);
      invoices.push({ invoice: item.invoice, recipient: item.recipient, amount: item.amount });
    } else if (event.name === 'BatchSettled') {
      batches.push(event);
    } else {
      throw new Error('Unexpected Setlora contract event.');
    }
  }
  if (invoices.length < 1 || invoices.length > protocol.max || batches.length !== 1) {
    throw new Error(`Receipt does not contain exactly one valid batch with 1–${protocol.max} invoices.`);
  }
  const batch = batches[0];
  const total = invoices.reduce((sum, item) => sum + item.amount, 0n);
  if (!trusted(protocol.batch(batch.args).token)) throw new Error('This payment used a token that Setlora does not recognize.');
  if (String(batch.args.payer).toLowerCase() !== payer.toLowerCase() ||
      BigInt(batch.args.count) !== BigInt(invoices.length) ||
      BigInt(batch.args.total) !== total) {
    throw new Error('Batch event does not match the invoice events or payer.');
  }
  return { payer, items: invoices, total };
}

export async function verifyPublicPayment(value) {
  const hash = String(value ?? '').trim();
  if (!validRecoveryHash(hash)) throw new Error('Enter a complete 0x-prefixed transaction hash.');

  // Dynamic import keeps the pure evidence parser unit-testable in Node without
  // requiring Vite's import.meta.env at test time.
  const [{ read, assertDeployment, deploymentFor, verifySettlement }, config] = await Promise.all([
    import('./chain.js'), import('./config.js')
  ]);
  const currentChain = await read.send('eth_chainId', []);
  if (BigInt(currentChain) !== config.CHAIN_ID) throw new Error('RPC returned the wrong network.');
  const receipt = await read.getTransactionReceipt(hash);
  if (!receipt) throw new Error('Transaction receipt is unavailable. Nothing has been verified. Retry later.');
  if (String(receipt.hash || '').toLowerCase() !== hash.toLowerCase()) {
    throw new Error('The RPC returned a different transaction hash.');
  }
  // Only the configured contract or the published V1 testnet contract is accepted.
  const deployment = deploymentFor(receipt.to);
  if (!deployment) throw new Error('This transaction was not sent to a known Setlora contract.');
  await assertDeployment(deployment);
  if (receipt.status !== 1 && receipt.status !== 1n) {
    throw new Error('No successful Setlora settlement receipt was found for this transaction.');
  }
  const intent = extractBatchFromReceipt(receipt, deployment.address, deployment.protocol.iface,
    { version: deployment.protocol.version, token: deployment.eventToken });
  // REUSE the same checks as the payment workspace: finality + receipt + exact
  // event match + canonical block + settlement flags.
  const verification = await verifySettlement(hash, intent.payer, intent.items, null, deployment);
  return {
    hash, contract: deployment.address, asset: deployment.asset,
    blockNumber: receipt.blockNumber,
    payer: intent.payer, items: intent.items, total: intent.total,
    status: verification.status, reason: verification.reason
  };
}
