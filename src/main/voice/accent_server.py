# RUAccent for her voice (2026-12-08): one JSON line in ({"id", "text"}), one out ({"id", "text"} with "+" before
# each stressed vowel). Loaded once; voice/accent.js starts and stops it with her voice.
import json
import os
import re
import sys

from ruaccent import RUAccent

sys.stdout.reconfigure(encoding="utf-8")
sys.stdin.reconfigure(encoding="utf-8")

acc = RUAccent()
# tiny_mode: 1.05 GB of RAM instead of 1.8, the same homographs right (замОк на двери, мУка / мукА, стОит / стоИт)
acc.load(omograph_model_size="turbo3.1", use_dictionary=True, tiny_mode=True)
# 2026-12-21, Danyal: stress only where Qwen gets it wrong — homographs (RUAccent's own list) and our fixes
# dictionary (stress-fixes.json next to this file). Every other word keeps Qwen's own stress: marking all of
# them killed its good stresses («мАяк»), and capitals slow the synthesis down. «ё» from RUAccent stays.
FIXES = {}
try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "stress-fixes.json"), encoding="utf-8") as f:
        FIXES = {k.lower(): v for k, v in json.load(f).items() if not k.startswith("_")}
except Exception:
    pass
OMOGRAPHS = set(getattr(acc, "omographs", {}) or {})
WORD = re.compile(r"[А-Яа-яЁё+]+")


def keep_word(word):
    plain = word.replace("+", "")
    low = plain.lower()
    if low in FIXES:
        fix = FIXES[low]
        return fix[0].upper() + fix[1:] if plain[:1].isupper() else fix
    if "+" in word and (low in OMOGRAPHS or low.replace("ё", "е") in OMOGRAPHS):
        return word
    return plain


def needs_stress(text):
    return any(w.lower() in FIXES or w.lower() in OMOGRAPHS for w in WORD.findall(text))


def selective(text):
    if not needs_stress(text):
        return text
    return WORD.sub(lambda m: keep_word(m.group(0)), acc.process_all(text))


print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        out = selective(req.get("text", ""))
        print(json.dumps({"id": req.get("id"), "text": out}, ensure_ascii=False), flush=True)
    except Exception as e:  # one bad line must not take the voice down
        print(json.dumps({"id": req.get("id") if isinstance(req, dict) else None, "error": str(e)}), flush=True)
