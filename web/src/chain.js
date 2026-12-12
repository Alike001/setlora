import { ethers } from 'ethers';
import { RPC, CHAIN_ID, CONTRACT_ADDRESS, ERC20_ABI, PROTOCOL, ASSET, IS_TESTNET, LEGACY_V1_CONTRACT } from './config.js';
import { PROTOCOLS } from './protocol.js';
import { assessSettlementProof, matchesTransactionIntent } from './status.js';
import { recoverySnapshot, validRecoveryHash } from './recovery.js';
import { checkRecipientReadiness } from './readiness.js';
import { walletState, verifiedWallet, verifiedSigner } from './wallet-network.js';

// Live builds without an RPC get an unreachable placeholder, never testnet.
export const read = new ethers.JsonRpcProvider(RPC || 'http://127.0.0.1:1', Number(CHAIN_ID), { staticNetwork: true });
const PROTO = PROTOCOLS[PROTOCOL];
function makeDeployment(address, protocol, asset) {
  return { address, protocol, asset, eventToken: protocol.version === 2 ? asset.address : null,
    contract: new ethers.Contract(address, protocol.abi, read),
    token: asset.native ? null : new ethers.Contract(asset.address, ERC20_ABI, read) };
}
const usable = Boolean(RPC) && ethers.isAddress(CONTRACT_ADDRESS) && ethers.isAddress(ASSET.address);
export const deployment = usable ? makeDeployment(CONTRACT_ADDRESS, PROTO, ASSET) : null;
export const batchRead = deployment?.contract ?? null;
export function deploymentFor(address) {
  const target = String(address ?? '').toLowerCase();
  if (deployment && target === deployment.address.toLowerCase()) return deployment;
  if (IS_TESTNET && target === LEGACY_V1_CONTRACT) {
    return makeDeployment(LEGACY_V1_CONTRACT, PROTOCOLS[1],
      { native: false, address: '0x00001E6100000000000000000000000000010000', symbol: 'pUSD', decimals: 6 });
  }
  return null;
}
export async function assertDeployment(d) {
  if (await read.getCode(d.address) === '0x') throw new Error('No contract bytecode at the configured address. Settlement is disabled.');
  const [identity, decimals] = await Promise.all([
    d.protocol.version === 1 ? d.contract.token() : d.contract.VERSION(),
    d.token ? d.token.decimals() : BigInt(d.asset.decimals),
  ]);
  if (d.protocol.version === 1) {
    if (identity.toLowerCase() !== d.asset.address.toLowerCase()) throw new Error('Configured payment token does not match contract.token().');
  } else if (BigInt(identity) !== 2n) throw new Error('The configured contract is not Setlora V2. Settlement is disabled.');
  if (Number(decimals) !== d.asset.decimals) throw new Error(`Unexpected token decimals (${decimals}); settlement is disabled.`);
}

export async function connect(injectedProvider) {
  // Observe changes before opening the explicit account-access prompt.
  const state = walletState(injectedProvider);
  await injectedProvider.request({ method: 'eth_requestAccounts' });
  return verifiedWallet(injectedProvider, CHAIN_ID, null, state);
}

export async function restoreWallet(injectedProvider, expectedAddress) {
  return verifiedWallet(injectedProvider, CHAIN_ID, expectedAddress);
}

// Fresh raw identity checks and an event revision guard, independent of ethers'
// previous-network return value. No permission prompt or network switch here.
export async function assertActiveWallet(wallet, expectedAddress, injectedProvider) {
  return verifiedSigner(wallet, expectedAddress, injectedProvider, CHAIN_ID);
}

export async function readWallet(address) {
  if (!batchRead) return { configured: false };
  // Validate code, version/token identity and decimals before enabling anything.
  // Any failed read fails the entire operation.
  const [, balance, allowance] = await Promise.all([
    assertDeployment(deployment),
    ASSET.native ? read.getBalance(address) : deployment.token.balanceOf(address),
    // Native POT travels with the settlement itself, so no approval step exists.
    ASSET.native ? ethers.MaxUint256 : deployment.token.allowance(address, CONTRACT_ADDRESS),
  ]);
  return { configured: true, decimals: ASSET.decimals, balance, allowance };
}

export async function checkAlreadySettled(address, items, d = deployment) {
  if (!d) throw new Error('Setlora contract has not been configured.');
  const status = await Promise.all(items.map(x => d.contract.isSettled(...d.protocol.flagArgs(address, x))));
  return items.filter((_, i) => status[i]).map(x => x.invoice.toString());
}

// Simulate each transfer from the payer without signing or using allowance.
// This detects Token(CannotCreate) on the V3 asset precompile before approval.
// Passing individual checks does not guarantee an entire batch will settle.
const transferInterface = new ethers.Interface(['function transfer(address,uint256) returns (bool)']);
export async function preflightRecipients(payer, items, onProgress) {
  if (!ethers.isAddress(payer)) throw new Error('Connect the correct paying wallet first.');
  return checkRecipientReadiness(items, async item => {
    if (ASSET.native) { // eth_call with value: nothing is signed or sent.
      await read.call({ to: item.recipient, from: payer, value: item.amount });
      return true;
    }
    const data = transferInterface.encodeFunctionData('transfer', [item.recipient, item.amount]);
    const result = await read.call({ to: ASSET.address, from: payer, data });
    const decoded = transferInterface.decodeFunctionResult('transfer', result);
    return decoded[0] === true;
  }, onProgress);
}

// V1 is nonpayable: ethers rejects any value override, even zero.
const valueOverride = items => PROTO.version === 2 ? { value: PROTO.value(items, ASSET.native) } : {};
export async function preflightWholeBatch(payer, items) {
  if (!batchRead) throw new Error('Setlora contract is not configured.');
  // This is eth_estimateGas only. The wallet is NOT asked to sign or broadcast.
  // It tests the actual delegated, atomic settlement path with current allowance.
  return batchRead.settle.estimateGas(...PROTO.args(items, ASSET.address),
    { from: payer, ...valueOverride(items) });
}

export async function approveExactAmount(wallet, total, expectedAddress, injectedProvider) {
  if (ASSET.native) throw new Error('Native POT payments do not need token approval.');
  const signer = await assertActiveWallet(wallet, expectedAddress, injectedProvider);
  return await (new ethers.Contract(ASSET.address, ERC20_ABI, signer)).approve(CONTRACT_ADDRESS, total);
}

export async function sendBatch(wallet, items, expectedAddress, injectedProvider) {
  const signer = await assertActiveWallet(wallet, expectedAddress, injectedProvider);
  const batch = new ethers.Contract(CONTRACT_ADDRESS, PROTO.abi, signer);
  return await batch.settle(...PROTO.args(items, ASSET.address), valueOverride(items));
}

// Verify an already-submitted payment using only public chain data.
// Never request accounts, send transactions, sign, or set allowances here.
export async function recoverHistoricalSettlement(hash, payer, injectedProvider = null) {
  if (!batchRead) throw new Error('Setlora contract is not configured.');
  if (!validRecoveryHash(hash)) throw new Error('Enter a complete transaction hash.');
  const sources = [read];
  if (injectedProvider?.request) {
    try {
      const walletChain = await injectedProvider.request({ method: 'eth_chainId' });
      if (BigInt(walletChain) === CHAIN_ID) sources.push(new ethers.BrowserProvider(injectedProvider, 'any'));
    } catch { /* Wallet may be unavailable; configured RPC is the primary source. */ }
  }
  let tx = null;
  for (const source of sources) {
    try { tx = await source.getTransaction(hash); } catch { /* Try next read-only source. */ }
    if (tx) break;
  }
  if (!tx) throw new Error('Transaction details are unavailable from the current RPCs. No payment was sent. Try the original browser or retry later.');
  let parsed = null;
  try { parsed = batchRead.interface.parseTransaction({ data: tx.data, value: tx.value }); }
  catch { /* recoverySnapshot will reject unrelated or unparseable calldata. */ }
  let encodedData = null;
  if (parsed?.name === 'settle') {
    try { encodedData = batchRead.interface.encodeFunctionData('settle', [...parsed.args]); }
    catch { /* recoverySnapshot will reject malformed calldata. */ }
  }
  return recoverySnapshot({ hash, transaction: tx, parsed, encodedData,
    payer, contract: CONTRACT_ADDRESS, chainId: CHAIN_ID, isAddress: ethers.isAddress,
    version: PROTOCOL, token: deployment.eventToken, native: ASSET.native });
}

export async function verifySettlement(hash, payer, items, injectedProvider = null, d = deployment) {
  if (!d) throw new Error('No verified Setlora contract configured.');
  const expectedData = d.protocol.iface.encodeFunctionData('settle', d.protocol.args(items, d.asset.address));

  // The RPC may return a receipt even when eth_getTransactionByHash is null.
  // Query both independently, and optionally try the selected wallet's V3 RPC.
  // No blockchain write or wallet signing is performed here.
  const sources = [read];
  if (injectedProvider?.request) {
    try {
      const walletChain = await injectedProvider.request({ method: 'eth_chainId' });
      if (BigInt(walletChain) === CHAIN_ID) sources.push(new ethers.BrowserProvider(injectedProvider, 'any'));
    } catch { /* Never trust an unavailable or wrong-chain fallback. */ }
  }
  let receipt = null; let transaction = null; let receiptSource = null;
  const readErrors = [];
  for (const source of sources) {
    const [txResult, receiptResult] = await Promise.allSettled([
      source.getTransaction(hash), source.getTransactionReceipt(hash)
    ]);
    if (txResult.status === 'fulfilled' && txResult.value) transaction ||= txResult.value;
    if (txResult.status === 'rejected') readErrors.push(txResult.reason?.message || 'transaction lookup failed');
    if (receiptResult.status === 'rejected') readErrors.push(receiptResult.reason?.message || 'receipt lookup failed');
    if (receiptResult.status === 'fulfilled' && receiptResult.value) {
      receipt = receiptResult.value; receiptSource = source; break;
    }
  }
  if (transaction && !matchesTransactionIntent(transaction, payer, d.address, expectedData, CHAIN_ID)) {
    return { status: 'mismatch', reason: 'Transaction sender, contract, chain or calldata differs from the saved batch.' };
  }
  if (!receipt) {
    // Useful diagnosis, NOT a substitute for a receipt or proof of amounts.
    let flags = '';
    try {
      const paid = await checkAlreadySettled(payer, items, d);
      flags = ` On-chain invoice flags: ${paid.length}/${items.length} settled.`;
    } catch { flags = ' Invoice flags could not be checked.'; }
    return { status: 'unknown', reason:
      `Receipt unavailable from checked providers.${flags} Do not resend. Use transaction recovery or retry verification later.${readErrors.length ? ' A provider lookup failed.' : ''}` };
  }

  // Read the finalized height FIRST, then the block at the receipt's height, so
  // the canonical-hash comparison is made against an already-final chain.
  let block = null, finalized = null;
  try {
    finalized = (await receiptSource.getBlock('finalized'))?.number ?? null;
    block = await receiptSource.getBlock(receipt.blockNumber);
  } catch { /* Keep unknown rather than bypassing canonical-block check. */ }
  const invoiceEvents = []; let batchEvent = null;
  for (const log of receipt.logs || []) {
    if (!log.address || log.address.toLowerCase() !== d.address.toLowerCase()) continue;
    try {
      const parsed = d.protocol.iface.parseLog(log);
      if (parsed?.name === 'InvoiceSettled') {
        invoiceEvents.push(d.protocol.invoice(parsed.args));
      }
      if (parsed?.name === 'BatchSettled') {
        batchEvent = d.protocol.batch(parsed.args);
      }
    } catch { /* Ignore irrelevant event logs from the same contract. */ }
  }
  // Never mark confirmed if this state query fails: we need all three pieces
  // of evidence (successful receipt, exact events, paid state).
  let settled = [];
  if (receipt.status === 1 || receipt.status === 1n) {
    try { settled = await checkAlreadySettled(payer, items, d); }
    catch { return { status: 'unknown', reason: 'Receipt available, but settled invoice flags could not be checked.' }; }
  }
  const proof = assessSettlementProof({ receipt, transaction, hash, payer, contract: d.address,
    expectedData, chainId: CHAIN_ID, block, invoiceEvents, batchEvent, items, settled,
    finalized, token: d.eventToken });
  return { ...proof, receipt };
}
