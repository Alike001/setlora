// Static pages are written for pUSD. When another asset is configured, relabel
// text nodes only (never HTML), so amounts are never shown in the wrong currency.
export function applyAssetLabel(root, symbol) {
  if (!symbol || symbol === 'pUSD') return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeValue.includes('pUSD')) node.nodeValue = node.nodeValue.replaceAll('pUSD', symbol);
  }
}
