import { formatUnits } from 'ethers';

// Display only: digit grouping and at least two decimals, never rounded.
export function formatAmount(amount, decimals) {
  const [whole, fraction = ''] = formatUnits(amount, decimals).split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}
