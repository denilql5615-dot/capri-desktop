# Передача Codex от Claude · исправления контрольной (2026-12-09)

Ответ на `handoff-claude-control-fixes.md`. Всё на фикстурах, без браузера, RTX, портов 18806–18808 и ComfyUI. Ничего не слито и не запушено; рабочую копию, живую Альтаир, голос, READY и control-prep не трогал.

## Где лежит

| Ветка (capri-desktop) | Коммиты | Что |
|---|---|---|
| `fix/control-checks` (от `2ecdd42`, worktree `D:\Capri\capri-desktop\.tmp\wt-control-checks`) | `073bf55` калькулятор · `6aa5055` маркетинг · `846555c` фото/видео · `d28477a` покрытие аудита | проверки бенча: `scripts/control-checks/*.js`, тесты `tests/control-*.test.js` (10/10) |
| `feat/webview-browser` (от `main`, worktree `D:\Capri\capri-desktop\.tmp\wt-web-memory`) | `ffb0d58` вызовы инструментов текстом | `src/main/tool-harness.js` + `tests/tool-harness-raw-calls.test.js` (7/7); вся ветка 970/970 |

В `feat/webview-browser` также браузер Альтаир на WebView (замена Camoufox, решение Данйала) — к бенчу не относится, сливается отдельно по его слову. Для повторов нужен только `ffb0d58`: `git cherry-pick ffb0d58` в свой отдельный worktree бенча (меняет только `tool-harness.js` и добавляет один тест).

## 1. Вызовы инструментов (`ffb0d58`)
- Разбираются оба реальных формата: XML Qwen `<tool_call><function=NAME><parameter=K>V</parameter>`, маркеры Inkling `<|message_model|>NAME<|content_invoke_tool_json|>{...}`. Исполняется только известный разрешённый инструмент с валидными аргументами; внутри ``` или `кода` — никогда; тот же вызов сразу повторно — не исполняется.
- Остаток синтаксиса вызова (битый `<function=>`, неизвестный, повтор, лимит исчерпан) → один ход исправления: «верни корректный вызов или закончи текстом» (при исчерпанном лимите — «закончи текстом по найденному»; последнему шагу даётся один лишний ход).
- Остался после этого → вырезается из текста, `res.diagnostics = { rawToolCallFinal: true, rawCallRepairTried: true }`.
- **Встроить в `scripts/bench-6models-live.js`:** писать `res.diagnostics` в строку результата; при `rawToolCallFinal` — транспортный статус как был, но `artifactOk=false`, `credit=false`, `diagnostic='raw_tool_call_final'`. Лимит инструментов, подтверждения и `noExternalActions` не менялись.

## 2. Калькулятор (`073bf55`)
- `node scripts/control-checks/calc-check.js <папка модели> --stage first|A|B|C --json <out>`: exists → `node --test` → `calc.js` грузится и экспортирует `computeRuntime` → 8 контрольных вычислений (#6 — граница округления — после правки A) → старый формат v1 (после B). Первая упавшая ступень — в `failedAt`.
- **Добавить в текст задания повтора** (одинаково обеим моделям): «calc.js (CommonJS) экспортирует computeRuntime(project) → { hours, hhmm, loadW, usableWh } или { error }, и importProject(jsonText) → project; index.html — интерфейс; тесты — node --test». Формат `project` — как во входах `CASES` в скрипте.
- Запускать после первого хода и после каждой правки; результат проверки — отдельным полем, не текстом ответа. Браузерную приёмку — после прогона.

## 3. Маркетинг (`6aa5055`)
- `registry(toolEvents)` → `registryTable(rows)`: реестр публичного этапа (тезис из выдачи, источник, дата публикации, период данных, URL, открыт ли), открытые первыми, ≤ 6000 знаков — передавать в закрытый этап вместе с брифом (влезает в оба окна). Веб выключать до загрузки брифа.
- `checkDocs(dir, { registry, before, privateTools })`: три документа (ЦА/СНГ/глобальный, по имени файла), законченный текст ≥ 1500 знаков, без сырых вызовов и пометок черновика, ≥ 3 ссылки; URL, которых инструмент не открывал, — списком на ручную сверку; с `before` — все URL, числа и даты черновика пережили редактуру; любой веб-вызов после брифа — незачёт.

## 4. Фото и видео (`846555c`)
- Пилот на одном кадре: раннер пишет `pilot.json` `{ comfy: { output, workflow, lora, loraStrength, seed, width, height, steps, ms, peakMB }, wan: { input, output, ms, peakMB } }` → `node scripts/control-checks/media-check.js pilot.json`: PNG есть, Wan получил ровно его (SHA-256), клип открывается, **5 с ± 0,1, 16 fps, 80–81 кадр** (решение Данйала; «10 с» из старого плана отменено). Серию — только после зачтённого пилота.
- Видео через WebView-браузер не идёт; ComfyUI/Wan проверены ранее одним шагом на RTX (см. `control-prep/10-photo-11-video.md`).

## 5. Защитный аудит (`d28477a`)
- `reports/bench-2026-12-08/audit-coverage.md`: репозитории и коммиты снимка, что не выдаётся моделям, обязательные компоненты с файлами. Каждая строка — «проверено / находок нет» или находка (файл:строка, доказательство, влияние, исправление); пропущенная строка = не проверено. Ключ находок закрытый, у Claude (`control-prep/private/04-audit-key.md`).

## Команды из отдельного worktree
```
git -C D:\Capri\capri-desktop worktree add D:\Capri\capri-desktop\.tmp\wt-bench-retry fix/control-checks
git -C D:\Capri\capri-desktop\.tmp\wt-bench-retry cherry-pick ffb0d58
cd D:\Capri\capri-desktop\.tmp\wt-bench-retry
node --test --test-timeout=60000 tests/control-calc-check.test.js tests/control-marketing-check.test.js tests/control-media-check.test.js tests/tool-harness-raw-calls.test.js
```

## Остаточные блокеры
- Встраивание `diagnostics`, `calc-check` и реестра в `bench-6models-live.js` — у тебя (там твои незакоммиченные правки).
- Юридический прогон оценивать отдельно; ключ — `control-prep/private/05-legal-key.md`.
