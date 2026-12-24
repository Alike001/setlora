// Every environment-dependent value lives here. Live has NO fallbacks: a missing
// RPC or contract must disable payment, never silently reuse testnet values.
const env = import.meta.env ?? {};
const NETWORKS = {
  testnet: {
    name: 'Portaldot V3 Testnet', chainId: 420420777n,
    rpc: 'https://test-evm-rpc-v3.portaldot.dev',
    token: '0x00001E6100000000000000000000000000010000', symbol: 'pUSD', decimals: 6, testnet: true,
    // From Portaldot's KVM guide (network parameters table). The symbol is for wallet display only.
    wallet: { chainName: 'PortaldotV3 Testnet', currency: { name: 'tPOTv3', symbol: 'tPOTv3', decimals: 18 } },
  },
  live: {
    name: 'Portaldot V3 Live', chainId: 780780777n,
    rpc: '', token: '', symbol: '', decimals: 0, testnet: false,
    // Chain ID and RPC confirmed by the Portaldot team on 2026-12-24; EVM values use 18 decimals.
    wallet: { chainName: 'PortaldotV3 Live', currency: { name: 'POT', symbol: 'POT', decimals: 18 } },
  },
};
const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

export function resolveConfig(values) {
  const id = values.VITE_SETLORA_NETWORK || 'testnet';
  const network = Object.hasOwn(NETWORKS, id) ? NETWORKS[id] : null;
  if (!network) throw new Error(`Unknown VITE_SETLORA_NETWORK "${id}". Use testnet or live.`);
  const protocol = Number(values.VITE_SETLORA_PROTOCOL || (network.testnet ? 1 : 2));
  if (protocol !== 1 && protocol !== 2) throw new Error('VITE_SETLORA_PROTOCOL must be 1 or 2.');
  if (!network.testnet && protocol !== 2) throw new Error('The live network supports protocol 2 only.');
  const native = values.VITE_SETLORA_ASSET === 'native';
  if (native && protocol !== 2) throw new Error('Native POT payments require protocol 2.');
  const asset = native
    ? { native, address: NATIVE_TOKEN, symbol: network.testnet ? 'tPOT' : 'POT', decimals: 18, inputDecimals: 14 }
    : { native, address: values.VITE_PUSD_ADDRESS || network.token,
        symbol: values.VITE_TOKEN_SYMBOL || network.symbol,
        decimals: Number(values.VITE_TOKEN_DECIMALS || network.decimals) };
  if (!native) asset.inputDecimals = asset.decimals;
  return { ...network, id, protocol, asset, rpc: values.VITE_RPC_URL || network.rpc,
    contract: values.VITE_SETLORA_CONTRACT_ADDRESS || '', maxTotal: values.VITE_MAX_BATCH_TOTAL || '' };
}

// Optional launch limit, in whole asset units. It guards honest mistakes in this app
// only: the contract does not enforce it. A malformed limit must stop payments.
export function batchCap({ maxTotal, asset }) {
  if (maxTotal === '') return null;
  const match = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(maxTotal);
  const fraction = match?.[2] ?? '';
  if (!match || fraction.length > asset.decimals) throw new Error('VITE_MAX_BATCH_TOTAL is invalid. Payment is disabled.');
  const cap = BigInt(match[1] + fraction.padEnd(asset.decimals, '0'));
  if (cap <= 0n) throw new Error('VITE_MAX_BATCH_TOTAL is invalid. Payment is disabled.');
  return cap;
}
export function assertBatchCap(total, config) {
  const cap = batchCap(config);
  if (cap !== null && total > cap) throw new Error(`This batch is over the current limit of ${config.maxTotal} ${config.asset.symbol}. Split it into smaller batches.`);
}

// Exactly what an explicit "Add network" click asks the wallet to store. No block
// explorer: Portaldot publishes none for its EVM side (its scanner is for native data).
export function addChainParams(config) {
  return { chainId: '0x' + config.chainId.toString(16), chainName: config.wallet.chainName,
    nativeCurrency: { ...config.wallet.currency }, rpcUrls: [config.rpc] };
}

// Reasons a live build must be refused (used by vite.config.js and unit tests).
export function liveConfigProblems(config) {
  if (config.testnet) return [];
  const address = /^0x[0-9a-fA-F]{40}$/;
  const problems = [];
  if (!/^https:\/\//.test(config.rpc)) problems.push('VITE_RPC_URL must be an https:// EVM RPC.');
  if (/test/i.test(config.rpc)) problems.push('VITE_RPC_URL looks like a testnet endpoint.');
  if (!address.test(config.contract)) problems.push('VITE_SETLORA_CONTRACT_ADDRESS is missing or invalid.');
  if (config.contract.toLowerCase() === LEGACY_V1_CONTRACT) problems.push('The contract is the V1 testnet deployment.');
  try { if (batchCap(config) === null) problems.push('VITE_MAX_BATCH_TOTAL is required.'); }
  catch (error) { problems.push(error.message); }
  if (!config.asset.native && (!address.test(config.asset.address) || !config.asset.symbol
    || !Number.isInteger(config.asset.decimals) || config.asset.decimals < 1 || config.asset.decimals > 18)) {
    problems.push('Set VITE_SETLORA_ASSET=native, or the official token address, symbol and decimals.');
  }
  return problems;
}

// Already-published V1 testnet receipts must stay verifiable after V2 ships.
export const LEGACY_V1_CONTRACT = '0x2d17199920251f7eec8a555043c8387194ff5d1b';
export const CONFIG = resolveConfig(env);
export const NETWORK_NAME = CONFIG.name;
export const IS_TESTNET = CONFIG.testnet;
export const PROTOCOL = CONFIG.protocol;
export const ASSET = CONFIG.asset;
export const CHAIN_ID = CONFIG.chainId;
export const CHAIN_ID_HEX = '0x' + CHAIN_ID.toString(16);
export const RPC = CONFIG.rpc;
export const TOKEN = ASSET.address;
export const CONTRACT_ADDRESS = CONFIG.contract;
export const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)'
];
