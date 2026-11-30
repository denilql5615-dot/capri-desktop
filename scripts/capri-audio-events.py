#!/usr/bin/env python3
"""
Local AudioSet sound event & music classifier for ALTAI:RE using onnxruntime + numpy.
Reads a 16kHz mono 16-bit PCM WAV file and outputs timestamped audio events (music, speech,
laughter, groans, SFX, explosions, etc.) as JSON without loading any PyTorch/GPU runtime.
"""

import argparse
import json
import math
import os
import sys
import wave

import numpy as np
import onnxruntime as ort

DEFAULT_MODEL_DIR = r"D:\Capri\tools\audio-events\ast-audioset-onnx"

RU_TAGS = {
    "Speech": "речь",
    "Male speech, man speaking": "мужская речь",
    "Female speech, woman speaking": "женская речь",
    "Child speech, kid speaking": "детская речь",
    "Narration, monologue": "монолог/голос за кадром",
    "Music": "музыка",
    "Musical instrument": "музыкальный инструмент",
    "Singing": "пение",
    "Electronic music": "электронная музыка",
    "Rock music": "рок",
    "Pop music": "поп-музыка",
    "Hip hop music": "хип-хоп",
    "Soundtrack music": "саундтрек",
    "Video game music": "игровая музыка",
    "Laughter": "смех",
    "Giggle": "хихиканье",
    "Chuckle, chortle": "смешок",
    "Snicker": "усмешка",
    "Belly laugh": "громкий смех",
    "Groan": "стон",
    "Grunt": "кряхтение/стон",
    "Sigh": "вздох",
    "Gasp": "вздох/испуг",
    "Pant": "тяжёлое дыхание",
    "Breathing": "дыхание",
    "Screaming": "крик",
    "Shout": "выкрик",
    "Yell": "крик",
    "Crying, sobbing": "плач",
    "Applause": "аплодисменты",
    "Cheering": "ликование",
    "Crowd": "толпа",
    "Explosion": "взрыв",
    "Boom": "бас/удар",
    "Gunshot, gunfire": "выстрелы",
    "Whoosh, swoosh, swish": "резкий свуш/перебивка",
    "Clang": "металлический звон",
    "Bang": "хлопок/удар",
    "Thump, thud": "глухой удар",
    "Smash, crash": "крушение/удар",
    "Siren": "сирена",
    "Bell": "звонок",
    "Ding": "дзинь/перебивка",
    "Knock": "стук",
    "Cough": "кашель",
    "Whistling": "свист",
    "Silence": "тишина",
    "Sound effect": "SFX-эффект",
    "Animal": "животные",
    "Dog": "собака",
    "Cat": "кот",
    "Meow": "мяуканье",
    "Bark": "лай",
    "Engine": "двигатель",
    "Car": "машина",
    "Rain": "дождь",
    "Thunder": "гром",
    "Wind": "ветер",
    "Water": "вода",
}


def hz_to_mel(hz):
    return 1127.0 * np.log(1.0 + hz / 700.0)


def mel_to_hz(mel):
    return 700.0 * (np.exp(mel / 1127.0) - 1.0)


def build_mel_filterbank(sr=16000, n_fft=512, n_mels=128, fmin=20.0, fmax=8000.0):
    mel_min = hz_to_mel(fmin)
    mel_max = hz_to_mel(fmax)
    mels = np.linspace(mel_min, mel_max, n_mels + 2)
    bins = np.floor((n_fft + 1) * mel_to_hz(mels) / sr).astype(int)
    bins = np.clip(bins, 0, n_fft // 2)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        left, center, right = bins[m - 1], bins[m], bins[m + 1]
        if center == left:
            center = min(left + 1, n_fft // 2)
        if right == center:
            right = min(center + 1, n_fft // 2)
        for k in range(left, center):
            fb[m - 1, k] = (k - left) / max(1, (center - left))
        for k in range(center, right):
            fb[m - 1, k] = (right - k) / max(1, (right - center))
    return fb


def read_wav_16k_mono(path):
    with wave.open(path, "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        n = wf.getnframes()
        raw = wf.readframes(n)
    if sw != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got sampwidth={sw}")
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        samples = samples.reshape(-1, ch).mean(axis=1)
    if sr != 16000 and len(samples) > 0:
        new_len = max(1, int(round(len(samples) * 16000.0 / sr)))
        x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
        x_new = np.linspace(0.0, 1.0, new_len, endpoint=False)
        samples = np.interp(x_new, x_old, samples).astype(np.float32)
    return samples


def ast_fbank(chunk, mel_fb, mean=-4.2677393, std=4.5689974, max_len=1024):
    # Match Kaldi / ASTFeatureExtractor framing (25ms frame, 10ms hop, pre-emphasis 0.97, hanning)
    frame_len = 400
    hop = 160
    n_fft = 512
    if len(chunk) < frame_len:
        chunk = np.pad(chunk, (0, frame_len - len(chunk)))
    chunk = chunk - np.mean(chunk)
    preemph = np.append(chunk[0], chunk[1:] - 0.97 * chunk[:-1]).astype(np.float32)
    num_frames = 1 + (len(preemph) - frame_len) // hop
    num_frames = min(num_frames, max_len)
    if num_frames <= 0:
        return np.zeros((max_len, mel_fb.shape[0]), dtype=np.float32)
    idx = np.arange(frame_len)[None, :] + (np.arange(num_frames)[:, None] * hop)
    frames = preemph[idx] * np.hanning(frame_len).astype(np.float32)[None, :]
    spec = np.fft.rfft(frames, n=n_fft, axis=1)
    power = (spec.real ** 2 + spec.imag ** 2).astype(np.float32)
    mel = np.maximum(np.dot(power, mel_fb.T), 1e-6)
    log_mel = np.log(mel)
    if num_frames < max_len:
        log_mel = np.pad(log_mel, ((0, max_len - num_frames), (0, 0)), mode="constant", constant_values=0.0)
    # ASTFeatureExtractor normalizes by (log_mel - mean) / (std * 2)
    return ((log_mel - mean) / (std * 2.0)).astype(np.float32)


def classify_wav(wav_path, model_dir=DEFAULT_MODEL_DIR, window_sec=5.0, step_sec=5.0, top_k=4, min_score=0.14, max_windows=24):
    cfg_path = os.path.join(model_dir, "config.json")
    pre_path = os.path.join(model_dir, "preprocessor_config.json")
    onnx_path = os.path.join(model_dir, "model_quantized.onnx")
    if not (os.path.exists(onnx_path) and os.path.exists(cfg_path)):
        return {"ok": False, "error": f"AudioSet ONNX model not found in {model_dir}", "events": []}

    with open(cfg_path, "r", encoding="utf-8") as f:
        id2label = json.load(f).get("id2label", {})
    mean, std, max_len, n_mels = -4.2677393, 4.5689974, 1024, 128
    if os.path.exists(pre_path):
        with open(pre_path, "r", encoding="utf-8") as f:
            pre = json.load(f)
            mean = float(pre.get("mean", mean))
            std = float(pre.get("std", std))
            max_len = int(pre.get("max_length", max_len))
            n_mels = int(pre.get("num_mel_bins", n_mels))

    samples = read_wav_16k_mono(wav_path)
    sr = 16000
    dur = len(samples) / float(sr)
    if dur <= 0.1:
        return {"ok": True, "durationSec": round(dur, 2), "events": []}

    win_n = max(sr, int(round(window_sec * sr)))
    total_windows = max(1, int(math.ceil(max(1, len(samples)) / max(1, int(round(step_sec * sr))))))
    if total_windows > max_windows:
        step_sec = dur / float(max_windows)
    step_n = max(sr, int(round(step_sec * sr)))

    starts = []
    pos = 0
    while pos < len(samples) and len(starts) < max_windows:
        starts.append(pos)
        if pos + win_n >= len(samples):
            break
        pos += step_n

    mel_fb = build_mel_filterbank(sr=sr, n_fft=512, n_mels=n_mels)
    batch_features = []
    batch_meta = []
    silent_events = []

    for s in starts:
        seg = samples[s : s + win_n]
        start_s = round(s / float(sr), 1)
        end_s = round(min(dur, (s + len(seg)) / float(sr)), 1)
        rms = float(np.sqrt(np.mean(seg ** 2))) if len(seg) else 0.0
        if rms < 5e-4:
            silent_events.append((start_s, end_s, [{"tag": "Silence", "ru": "тишина", "score": 1.0}]))
            continue
        batch_features.append(ast_fbank(seg, mel_fb, mean=mean, std=std, max_len=max_len))
        batch_meta.append((start_s, end_s))

    events_map = { (a, b): lbls for a, b, lbls in silent_events }
    if batch_features:
        sess = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
        inp_name = sess.get_inputs()[0].name
        feats = np.stack(batch_features, axis=0)
        logits = sess.run(None, {inp_name: feats})[0]
        probs = 1.0 / (1.0 + np.exp(-np.clip(logits, -30.0, 30.0)))
        for idx, (a, b) in enumerate(batch_meta):
            row = probs[idx]
            top_ids = np.argsort(row)[::-1][:top_k]
            picked = []
            for cid in top_ids:
                sc = float(row[cid])
                if sc < min_score and picked:
                    continue
                if sc < 0.08:
                    continue
                tag = id2label.get(str(int(cid)), f"Class_{int(cid)}")
                picked.append({"tag": tag, "ru": RU_TAGS.get(tag, tag), "score": round(sc, 3)})
            if picked:
                events_map[(a, b)] = picked

    events = [
        {"startSec": a, "endSec": b, "labels": events_map[(a, b)]}
        for (a, b) in sorted(events_map.keys())
    ]
    return {"ok": True, "durationSec": round(dur, 2), "events": events}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--wav", required=True)
    p.add_argument("--model-dir", default=DEFAULT_MODEL_DIR)
    p.add_argument("--window", type=float, default=5.0)
    p.add_argument("--step", type=float, default=5.0)
    p.add_argument("--top", type=int, default=4)
    args = p.parse_args()
    try:
        res = classify_wav(args.wav, args.model_dir, args.window, args.step, args.top)
        print(json.dumps(res, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc), "events": []}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
