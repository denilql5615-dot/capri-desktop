const panel = document.getElementById('browser-panel');
const frame = document.getElementById('browser-panel-frame');
const title = document.getElementById('browser-panel-title');
const status = document.getElementById('browser-panel-status');
const address = document.getElementById('browser-panel-address');
let session;
let input = Promise.resolve();

function send(what, body) {
  const opened = session;
  input = input.then(() => {
    if (opened && session === opened) return window.host.browserPanelInput(what, body);
  }).catch(() => {});
}

async function refresh(opened) {
  if (session !== opened) return;
  if (!document.hidden) {
    const result = await window.host.browserPanelInput('frame').catch(() => null);
    if (session !== opened) return;
    if (result?.ok) {
      status.textContent = '';
      frame.src = `data:image/jpeg;base64,${result.jpeg}`;
      if (frame.hidden) {
        frame.hidden = false;
        if (document.activeElement?.type === 'submit') frame.focus();
      }
    } else {
      status.textContent = 'Ожидание страницы браузера…';
    }
  }
  setTimeout(() => refresh(opened), 180);
}

window.host.onBrowserPanel((node) => {
  title.textContent = node === 'tor' ? 'Браузер Альтаир · Tor' : 'Браузер Альтаир';
  frame.hidden = true;
  frame.removeAttribute('src');
  address.reset();
  status.textContent = 'Ожидание страницы браузера…';
  if (!panel.open) panel.showModal();
  session = {};
  refresh(session);
});
address.addEventListener('submit', (event) => {
  event.preventDefault();
  send('navigate', { url: address.querySelector('input').value });
});
panel.addEventListener('close', () => {
  if (panel.open) return;
  session = null;
  frame.hidden = true;
  frame.removeAttribute('src');
  window.host.browserPanelClose();
});
frame.addEventListener('click', (event) => {
  const rect = frame.getBoundingClientRect();
  send('tap', { x: (event.clientX - rect.x) / rect.width, y: (event.clientY - rect.y) / rect.height });
});
frame.addEventListener('wheel', (event) => {
  event.preventDefault();
  send('scroll', { dy: event.deltaY * (event.deltaMode ? 30 : 1) });
}, { passive: false });
frame.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.key === 'Escape') return;
  event.preventDefault();
  if (event.key.length === 1) send('type', { text: event.key });
  else send('key', { key: event.key });
});
frame.addEventListener('paste', (event) => {
  event.preventDefault();
  send('type', { text: event.clipboardData.getData('text') });
});
