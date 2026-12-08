# RUAccent for her voice (2026-12-08): one JSON line in ({"id", "text"}), one out ({"id", "text"} with "+" before
# each stressed vowel). Loaded once; voice/accent.js starts and stops it with her voice.
import json
import sys

from ruaccent import RUAccent

sys.stdout.reconfigure(encoding="utf-8")
sys.stdin.reconfigure(encoding="utf-8")

acc = RUAccent()
# tiny_mode: 1.05 GB of RAM instead of 1.8, the same homographs right (замОк на двери, мУка / мукА, стОит / стоИт)
acc.load(omograph_model_size="turbo3.1", use_dictionary=True, tiny_mode=True)
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        out = acc.process_all(req.get("text", ""))
        print(json.dumps({"id": req.get("id"), "text": out}, ensure_ascii=False), flush=True)
    except Exception as e:  # one bad line must not take the voice down
        print(json.dumps({"id": req.get("id") if isinstance(req, dict) else None, "error": str(e)}), flush=True)
