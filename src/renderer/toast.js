// Toast window renderer: receives show/update/hide cards from the main process.
const api = window.oy;
const cardEl = document.getElementById('card');
const titleEl = document.getElementById('title');
const bodyEl = document.getElementById('body');

// Wayland fallback uses a full-screen overlay window; position the card below
// the top panel. Normal 400x170 windows already sit at the top-center.
if (window.innerHeight > 300) document.body.classList.add('overlay');

api.on('toast', (msg) => {
  if (!msg || msg.action === 'hide') {
    cardEl.classList.remove('visible');
    bodyEl.classList.remove('streaming');
    return;
  }
  titleEl.textContent = msg.title ?? '';
  titleEl.className = msg.kind ?? 'info';
  bodyEl.textContent = msg.body ?? '';
  bodyEl.classList.toggle('streaming', !!msg.streaming);
  cardEl.classList.add('visible');
});
