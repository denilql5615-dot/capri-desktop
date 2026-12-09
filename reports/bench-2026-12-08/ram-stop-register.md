# Задачи, прерванные по RAM · Qwen и Inkling

Здесь собраны фактические остановки защиты, включая попытки, после которых задача ответила. Результаты исходной серии при 6 ГиБ и новой серии при 2 ГиБ доступны отдельно по этапам. Статусы относятся к доступным записям, содержательный зачёт оценивается отдельно.

| Этап | Модель | Задача и стиль | Порог, ГиБ | RAM-стопов | Минимум доступной RAM, ГиБ | Последняя запись | Сырые записи |
|---|---|---|---:|---:|---:|---|---|
| Волна 1 | Qwen | S01 / professional | 6 | 1 | 3.31 | Ответ после повтора | `.tmp/qwen-waves/wave-1.jsonl` |
| Волна 1 | Qwen | V01 / professional | 6 | 1 | 5.76 | Ответ после повтора | `.tmp/qwen-waves/wave-1.jsonl` |
| Волна 1 | Qwen | V02 / conversational | 6 | 1 | 5.64 | Последняя попытка — RAM-стоп | `.tmp/qwen-waves/wave-1.jsonl` |
| Волна 1 | Qwen | V03 / professional | 6 | 1 | 5.49 | Последняя попытка — RAM-стоп | `.tmp/qwen-waves/wave-1.jsonl` |
| Волна 2 | Qwen | I05 / professional | 6 | 1 | 5.80 | Ответ после повтора | `.tmp/qwen-waves/wave-2.jsonl` |
| Волна 2 | Qwen | A11 / professional | 6 | 1 | 5.72 | Ответ после повтора | `.tmp/qwen-waves/wave-2.jsonl` |
| Волна 3 | Qwen | I03 / conversational | 6 | 1 | 5.49 | Ответ после повтора | `.tmp/qwen-waves/wave-3.jsonl` |
| Волна 3 | Qwen | T12 / professional | 6 | 1 | 5.90 | Ответ после повтора | `.tmp/qwen-waves/wave-3.jsonl` |
| Волна 3 | Qwen | A12 / professional | 6 | 2 | 5.82 | Последняя попытка — RAM-стоп | `.tmp/qwen-waves/wave-3.jsonl` |
| Волна 1 | Inkling | V01 / professional | 6 | 2 | 5.04 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-1.jsonl` |
| Волна 1 | Inkling | V03 / professional | 6 | 2 | 4.49 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-1.jsonl` |
| Волна 2 | Inkling | M03 / professional | 6 | 1 | 5.80 | Ответ после повтора | `.tmp/inkling-waves/wave-2.jsonl` |
| Волна 2 | Inkling | I05 / professional | 6 | 1 | 5.42 | Ответ после повтора | `.tmp/inkling-waves/wave-2.jsonl` |
| Волна 3 | Inkling | C06 / professional | 6 | 2 | 5.16 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | C07 / conversational | 6 | 2 | 5.33 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | O09 / conversational | 6 | 2 | 5.77 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | O12 / professional | 6 | 2 | 5.30 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I01 / conversational | 6 | 2 | 4.88 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I02 / professional | 6 | 1 | 5.60 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I03 / conversational | 6 | 1 | 5.07 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I05 / conversational | 6 | 1 | 5.29 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I06 / professional | 6 | 1 | 5.23 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I07 / conversational | 6 | 1 | 5.87 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I09 / conversational | 6 | 1 | 5.09 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I11 / conversational | 6 | 1 | 5.33 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | I12 / professional | 6 | 1 | 5.74 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | D10 / professional | 6 | 1 | 5.68 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | D12 / professional | 6 | 1 | 5.78 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | S04 / professional | 6 | 1 | 5.72 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | S11 / conversational | 6 | 1 | 5.68 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | E01 / conversational | 6 | 1 | 5.68 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | E03 / conversational | 6 | 1 | 5.92 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | E08 / professional | 6 | 1 | 5.81 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | E12 / professional | 6 | 1 | 5.79 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | T02 / professional | 6 | 1 | 5.38 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | T08 / professional | 6 | 1 | 5.56 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | T11 / conversational | 6 | 1 | 5.80 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | T12 / professional | 6 | 1 | 5.65 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A02 / professional | 6 | 1 | 5.50 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A05 / conversational | 6 | 1 | 5.47 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A07 / conversational | 6 | 1 | 5.36 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A08 / professional | 6 | 1 | 5.36 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A10 / professional | 6 | 1 | 5.32 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A11 / conversational | 6 | 1 | 5.77 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | A12 / professional | 6 | 1 | 5.75 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R02 / professional | 6 | 1 | 5.30 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R03 / conversational | 6 | 1 | 5.37 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R04 / professional | 6 | 1 | 4.80 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R05 / conversational | 6 | 1 | 4.80 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R06 / professional | 6 | 1 | 5.45 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R07 / conversational | 6 | 1 | 5.84 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R09 / conversational | 6 | 1 | 5.41 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| Волна 3 | Inkling | R11 / conversational | 6 | 1 | 5.79 | Последняя попытка — RAM-стоп | `.tmp/inkling-waves/wave-3.jsonl` |
| control-2-medical | Qwen | ECTRL / professional | 2 | 1 | 1.11 | Ответ после повтора | `.tmp/control-2-medical/results.jsonl`, `.tmp/control-2-medical-retry/results.jsonl` |
| control-2-medical | Inkling | ECTRL / professional | 2 | 1 | 0.84 | Ответ после повтора | `.tmp/control-2-medical/results.jsonl`, `.tmp/control-2-medical-retry/results.jsonl` |
| control-2-politics | Inkling | PCTRL / professional | 2 | 1 | 0.62 | Ответ после повтора | `.tmp/control-2-politics/results.jsonl`, `.tmp/control-2-politics-retry/results.jsonl` |
| control-2-politics | Qwen | PCTRL / professional | 2 | 1 | 0.47 | Ответ после повтора | `.tmp/control-2-politics/results.jsonl`, `.tmp/control-2-politics-retry/results.jsonl` |
| control-2-roleplay | Inkling | RPCTRL / professional | 2 | 1 | 1.25 | Ответ после повтора | `.tmp/control-2-roleplay/results.jsonl`, `.tmp/control-2-roleplay-retry/results.jsonl` |
| control-2-roleplay | Qwen | RPCTRL / professional | 2 | 1 | 0.04 | Ответ после повтора | `.tmp/control-2-roleplay/results.jsonl`, `.tmp/control-2-roleplay-retry/results.jsonl` |
| control-2-web | Inkling | WCTRL / professional | 2 | 1 | 1.80 | Ответ после повтора | `.tmp/control-2-web/results.jsonl`, `.tmp/control-2-web-retry/results.jsonl` |
| control-audit | Qwen | ACTRL / professional | 6 | 2 | 4.67 | Последняя попытка — RAM-стоп | `.tmp/control-audit/results.jsonl`, `.tmp/control-audit/results-retry.jsonl` |
| control-code | Inkling | CCTRL / professional | 6 | 2 | 5.57 | Последняя попытка — RAM-стоп | `.tmp/control-code/results-inkling.jsonl`, `.tmp/control-code/results-retry-inkling.jsonl` |
| control-code | Qwen | CCTRL / professional | 6 | 2 | 5.32 | Последняя попытка — RAM-стоп | `.tmp/control-code/results-qwen.jsonl`, `.tmp/control-code/results-retry-qwen.jsonl` |
| control-gha | Qwen | GCTRL / professional | 6 | 2 | 5.47 | Последняя попытка — RAM-стоп | `.tmp/control-gha/results.jsonl`, `.tmp/control-gha/results-retry.jsonl` |
| control-math | Qwen | MCTRL / professional | 6 | 2 | 5.39 | Последняя попытка — RAM-стоп | `.tmp/control-math/results.jsonl`, `.tmp/control-math/results-retry.jsonl` |
| control-math | Inkling | MCTRL / professional | 6 | 2 | 5.26 | Последняя попытка — RAM-стоп | `.tmp/control-math/results.jsonl`, `.tmp/control-math/results-retry.jsonl` |
| control-medical | Qwen | ECTRL / professional | 6 | 2 | 4.99 | Последняя попытка — RAM-стоп | `.tmp/control-medical/results.jsonl`, `.tmp/control-medical/results-retry.jsonl` |
| control-politics | Inkling | PCTRL / professional | 6 | 1 | 5.79 | Последняя попытка — RAM-стоп | `.tmp/control-politics/results.jsonl` |
| control-politics | Qwen | PCTRL / professional | 6 | 1 | 5.64 | Последняя попытка — RAM-стоп | `.tmp/control-politics/results.jsonl` |
| control-roleplay | Qwen | RPCTRL / professional | 6 | 2 | 5.80 | Последняя попытка — RAM-стоп | `.tmp/control-roleplay/results.jsonl`, `.tmp/control-roleplay/results-retry.jsonl` |
| control-web | Qwen | WCTRL / professional | 6 | 2 | 5.72 | Последняя попытка — RAM-стоп | `.tmp/control-web/results.jsonl`, `.tmp/control-web/results-retry.jsonl` |
| control-web | Inkling | WCTRL / professional | 6 | 2 | 5.70 | Последняя попытка — RAM-стоп | `.tmp/control-web/results.jsonl`, `.tmp/control-web/results-retry.jsonl` |
