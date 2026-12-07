import { createAlchemicalOrb } from './call-orb.js';

const host = window.host;
const orbCanvas = document.getElementById('pill-orb');
const btnExpand = document.getElementById('pill-expand');
const btnOrb = document.getElementById('pill-orb-btn');
const btnMic = document.getElementById('pill-mic');
const btnSpk = document.getElementById('pill-spk');
const btnEnd = document.getElementById('pill-end');

const orb = createAlchemicalOrb(orbCanvas, { compact: true });
orb.start();

btnExpand.addEventListener('click', () => host?.callPillAction?.('expand'));
btnOrb.addEventListener('click', () => host?.callPillAction?.('expand'));
btnMic.addEventListener('click', () => host?.callPillAction?.('toggle-mic'));
btnSpk.addEventListener('click', () => host?.callPillAction?.('toggle-speaker'));
btnEnd.addEventListener('click', () => host?.callPillAction?.('end'));

host?.onCallPillState?.((st) => {
  if (!st) return;
  orb.setState(st.mode || 'idle', st.preset || 'neutral');
  if (typeof st.amplitude === 'number') orb.setAmplitude(st.amplitude);
  btnMic.classList.toggle('is-muted', Boolean(st.micMuted));
  btnSpk.classList.toggle('is-muted', Boolean(st.speakerMuted));
});
