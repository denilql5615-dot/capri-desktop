'use strict';

// One continuous Opus stream per call turn (2026-12-21). The phone used to get the reply as separate MP3
// pieces; every piece brought its own encoder priming, and the joints were audible. Here the TTS PCM goes
// into a single libopus encoder (ffmpeg, already on the PC for MP3) as it is synthesized, and raw Opus
// packets (20 ms frames) come out as soon as they are ready, to be sent over the open SSE stream. No joints:
// the phone decodes one stream into one AudioTrack.

const { spawn } = require('node:child_process');

const SR = 24000;

/** Splits an Ogg byte stream into packets; calls onPacket(buf) in order. */
function oggPackets(onPacket) {
  let buf = Buffer.alloc(0);
  let partial = [];
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 27) return;
      if (buf.toString('ascii', 0, 4) !== 'OggS') throw new Error('not an Ogg stream');
      const nSeg = buf[26];
      if (buf.length < 27 + nSeg) return;
      let body = 0;
      for (let i = 0; i < nSeg; i++) body += buf[27 + i];
      const pageLen = 27 + nSeg + body;
      if (buf.length < pageLen) return;
      let off = 27 + nSeg;
      for (let i = 0; i < nSeg; i++) {
        const len = buf[27 + i];
        partial.push(buf.subarray(off, off + len));
        off += len;
        if (len < 255) { onPacket(Buffer.concat(partial)); partial = []; }
      }
      buf = buf.subarray(pageLen);
    }
  };
}

/**
 * createOpusStream({ bitrate, onHead, onPackets }) -> { push(pcm), end(), kill() }
 * pcm: s16le mono at 24 kHz. onHead(OpusHead) once; onPackets([Buffer...]) for each batch of audio packets.
 */
function createOpusStream({ bitrate = '24k', onHead = () => {}, onPackets = () => {}, ffmpegBin = 'ffmpeg' } = {}) {
  const p = spawn(ffmpegBin, [
    '-v', 'error', '-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libopus', '-b:a', bitrate, '-application', 'audio', '-frame_duration', '20',
    // hand every packet out at once: one Ogg page per frame, flushed
    '-flush_packets', '1', '-page_duration', '20000', '-f', 'ogg', 'pipe:1',
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let n = 0;
  let batch = [];
  let failed = null;
  const flush = () => { if (batch.length) { const b = batch; batch = []; onPackets(b); } };
  const parse = oggPackets((pkt) => {
    n++;
    if (n === 1) return onHead(pkt); // OpusHead
    if (n === 2) return; // OpusTags
    batch.push(pkt);
  });
  p.stdout.on('data', (chunk) => { try { parse(chunk); flush(); } catch (e) { failed = e; p.kill(); } });
  const done = new Promise((resolve) => p.on('close', () => { flush(); resolve(); }));
  p.on('error', (e) => { failed = e; });
  p.stdin.on('error', () => {});
  return {
    push(pcm) { if (!failed && pcm?.length && !p.stdin.destroyed) p.stdin.write(pcm); },
    async end() { if (!p.stdin.destroyed) p.stdin.end(); await done; if (failed) throw failed; },
    kill() { try { p.kill(); } catch {} },
  };
}

module.exports = { createOpusStream, oggPackets, SR };
