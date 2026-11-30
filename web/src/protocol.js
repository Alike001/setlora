// The only module that knows how each SetloraBatch version encodes a batch.
import { ethers } from 'ethers';
import { MAX_INVOICES, MAX_INVOICES_V2, parseReference } from './invoice.js';

const V1_ABI = [
  'function settle(uint256[] invoiceNumbers,address[] recipients,uint256[] amounts) external',
  'function isSettled(address payer,uint256 invoiceNumber) view returns (bool)',
  'function token() view returns (address)',
  'event InvoiceSettled(address indexed payer,uint256 indexed invoiceNumber,address indexed recipient,uint256 amount)',
  'event BatchSettled(address indexed payer,uint256 count,uint256 total)'
];
const V2_ABI = [
  'function settle(address token,(bytes32 series,uint256 number,address recipient,uint256 amount)[] payments) payable',
  'function isSettled(address payer,bytes32 series,uint256 number) view returns (bool)',
  'function VERSION() view returns (uint256)',
  'event InvoiceSettled(address indexed payer,address indexed recipient,address indexed token,bytes32 series,uint256 number,uint256 amount)',
  'event BatchSettled(address indexed payer,address indexed token,uint256 count,uint256 total)'
];
const encodeSeries = series => ethers.encodeBytes32String(series);
// Non-canonical on-chain IDs are rejected: displaying them could make two
// different invoices look identical.
function decodeReference(series, number) {
  const raw = ethers.decodeBytes32String(series) + number.toString();
  const reference = parseReference(raw);
  if (reference.id !== raw || encodeSeries(reference.series) !== series || reference.number !== number) {
    throw new Error('Non-canonical invoice ID in on-chain data.');
  }
  return reference.id;
}

export const PROTOCOLS = {
  1: {
    version: 1, max: MAX_INVOICES, iface: new ethers.Interface(V1_ABI), abi: V1_ABI,
    args: items => [items.map(x => BigInt(x.invoice)), items.map(x => x.recipient), items.map(x => x.amount)],
    value: () => 0n,
    flagArgs: (payer, item) => [payer, BigInt(item.invoice)],
    decodeCall(args) {
      const [numbers, recipients, amounts] = args;
      if (numbers.length !== recipients.length || numbers.length !== amounts.length) throw new Error('Mismatched invoice arrays.');
      return { token: null, items: numbers.map((n, i) => ({ invoice: BigInt(n).toString(), recipient: recipients[i], amount: BigInt(amounts[i]) })) };
    },
    invoice: a => ({ payer: a.payer, invoice: a.invoiceNumber.toString(), recipient: a.recipient, amount: a.amount, token: null }),
    batch: a => ({ payer: a.payer, count: a.count, total: a.total, token: null }),
  },
  2: {
    version: 2, max: MAX_INVOICES_V2, iface: new ethers.Interface(V2_ABI), abi: V2_ABI,
    args: (items, token) => [token, items.map(x => {
      const { series, number } = parseReference(x.invoice);
      return { series: encodeSeries(series), number, recipient: x.recipient, amount: x.amount };
    })],
    value: (items, native) => native ? items.reduce((sum, x) => sum + BigInt(x.amount), 0n) : 0n,
    flagArgs(payer, item) {
      const { series, number } = parseReference(item.invoice);
      return [payer, encodeSeries(series), number];
    },
    decodeCall: ([token, payments]) => ({ token, items: payments.map(p => ({
      invoice: decodeReference(p.series, p.number), recipient: p.recipient, amount: p.amount })) }),
    invoice: a => ({ payer: a.payer, invoice: decodeReference(a.series, a.number), recipient: a.recipient, amount: a.amount, token: a.token }),
    batch: a => ({ payer: a.payer, count: a.count, total: a.total, token: a.token }),
  },
};
