// Workspace navigation only. No signing or payment logic.
const names = {
  overview: 'Overview',
  pay: 'New payment',
  review: 'Review payment',
  details: 'Payment status',
  history: 'Payment history',
};

function showView() {
  const hash = location.hash.slice(1);
  const view = Object.hasOwn(names, hash) ? hash : 'overview';
  document.querySelectorAll('[data-pane]').forEach(pane => { pane.hidden = pane.dataset.pane !== view; });
  document.querySelectorAll('a[data-view]').forEach(link => {
    const active = link.dataset.view === view || (view === 'review' && link.dataset.view === 'pay');
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.title = `${names[view]} · Setlora`;
}

document.addEventListener('click', event => {
  const link = event.target.closest('a[data-view]');
  if (!link) return;
  if (location.hash === '#' + link.dataset.view) showView();
  window.scrollTo(0, 0);
});
window.addEventListener('hashchange', () => { showView(); window.scrollTo(0, 0); });
showView();
