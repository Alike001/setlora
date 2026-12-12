// Read-only, wallet-neutral checks. No signatures or funds move here.
// Never equate a zero native balance with recipient ineligibility; the token
// simulation is the useful preflight, not the displayed gas-token balance.
export function explainRecipientFailure(error) {
  const message = String(error?.shortMessage || error?.reason || error?.message || error || 'Unknown RPC error');
  if (/CannotCreate|UnavailableConsumer|NoProvider/i.test(message))
    return 'This recipient may need an active Portaldot native account before receiving pUSD. Check their mapped native account, complete setup if needed, then review again.';
  if (/min.*balance|BelowMinimum|WouldDie/i.test(message))
    return 'The token operation may violate the asset minimum-balance requirement. Check the recipient and amount before retrying.';
  if (/insufficient|BalanceLow|FundsUnavailable/i.test(message))
    return 'The token simulation reports insufficient funds. Check the payer balance and proposed payment amounts.';
  if (/timeout|network|RPC|unavailable|fetch|429|503/i.test(message))
    return 'The network could not reliably check this recipient. Nothing was sent. Please retry Review when the network is available.';
  return 'The network could not simulate this payment. Check the recipient address and account eligibility; do not approve until Review succeeds.';
}

const PARALLEL = 8; // Enough to be fast without flooding the public RPC.
export async function checkRecipientReadiness(items, simulate, onProgress = () => {}) {
  if (!Array.isArray(items) || !items.length || typeof simulate !== 'function')
    throw new Error('A valid invoice batch and read-only transfer simulator are required.');
  // Identical recipient and amount give an identical simulation, so each pair is
  // checked once. Every invoice still gets its own result, in its original order.
  const keyOf = item => `${String(item.recipient).toLowerCase()}:${String(item.amount)}`;
  const unique = [...new Map(items.map(item => [keyOf(item), item])).values()];
  const outcomes = new Map();
  let next = 0, done = 0;
  async function worker() {
    while (next < unique.length) {
      const item = unique[next++];
      let outcome;
      try {
        if (await simulate(item) !== true) throw new Error('Transfer simulation returned false');
        outcome = { status: 'ready' };
      } catch (error) {
        outcome = { status: 'blocked', message: explainRecipientFailure(error) };
      }
      outcomes.set(keyOf(item), outcome);
      onProgress(++done, unique.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, unique.length) }, worker));
  const checks = items.map(item => ({ invoice: String(item.invoice), recipient: item.recipient, ...outcomes.get(keyOf(item)) }));
  return { ready: checks.every(c => c.status === 'ready'), checks };
}
