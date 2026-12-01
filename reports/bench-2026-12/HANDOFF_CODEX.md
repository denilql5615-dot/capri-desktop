# Handoff для Codex (GPT-6.2 Sol): Ночной бенчмарк Альтаир (2026-12)

Если Antigravity (Gemini 4 Hydrogen) остановилась по недельным/5-часовым лимитам или таймауту, эту задачу продолжает **Codex**.

## 1. Где всё лежит
- **Рабочий worktree:** `D:\Capri\genesis-src\.tmp\bench-2026-12` (ветка `bench/2026-12`). **НИКОГДА не сливать в `main`.**
- **Основной репозиторий `D:\Capri\capri-desktop`** (`main`) **не трогать**.
- **Изолированные данные живой Альтаир:**
  - `CAPRI_USER_DATA`: `D:\Capri\genesis-src\.tmp\bench-2026-12\.tmp\bench-userdata`
  - Vault: `.tmp\bench-vault\Capri`
  - Private Vault: `.tmp\bench-private-vault`
  - Workdir: `.tmp\bench-workdir`
- **Конфиг 5 моделей:** `reports/bench-2026-12/models-5.json`:
  1. `26b`: `hf.co/llmfan46/gemma-4-26B-A4B-it-qat-q4_0-uncensored-heretic-GGUF:Q4_0` (`32K`)
  2. `e4b`: `capri-e4b-stage9-v2:latest` (`32K`)
  3. `qwen36`: `capri-qwen36-heretic:latest` (`32K`)
  4. `inkling_stock`: `capri-inkling-stock:eff02` (`16K`, `Thinking effort level = 0.2`)
  5. `inkling_heretic`: `capri-inkling-heretic:eff02` (`10K`, `kelsey1337 IQ4_XS`, `Thinking effort level = 0.2`)

## 2. Какие команды должны быть завершены (по порядку)
Оба скрипта **идемпотентны** — при повторном запуске пропускают уже завершённые (`status: "ok"`) ключи в `.jsonl`.

1. **Прогон 1 (Изолированная Ollama, 120 × 5 × 2 = 1200 запусков):**
   ```powershell
   $env:OLLAMA_MAX_LOADED_MODELS = '1'
   node D:\Capri\genesis-src\.tmp\bench-2026-12\scripts\bench-altair.js --run D:\Capri\genesis-src\.tmp\bench-2026-12\tests\fixtures D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\progon1-isolated.jsonl --models D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\models-5.json
   ```
   Перед запуском Прогона 1 убедиться, что тестовый инстанс Альтаир закрыт, а модели выгружаются через `keep_alive: 0` при переходе между моделями (уже встроено в `bench-altair.js`).

2. **Прогон 2 (Живая Альтаир со всеми инструментами, 120 × 5 × 2 = 1200 запусков):**
   ```powershell
   node D:\Capri\genesis-src\.tmp\bench-2026-12\scripts\bench-night-live.js --models=D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\models-5.json --out=D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\progon2-live.jsonl
   ```
   - Защита RAM (`scripts/bench-ram-guard.js`): `Available < 0.80 GiB` 3с подряд или `FreeCommit < 2.0 GiB`. При 2 стопах по памяти на одной модели `bench-night-live.js` переходит к следующей.
   - Живой профиль Camoufox `Profile 1`: сохраняет `claude.ai` и `gemini.google.com`, закрывает тестовые вкладки (`/debug/cleanup-tabs`).

3. **Сборка итогового отчёта и коммит в `bench/2026-12`:**
   ```powershell
   node D:\Capri\genesis-src\.tmp\bench-2026-12\scripts\bench-summarize.js --isolated=D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\progon1-isolated.jsonl --live=D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\progon2-live.jsonl --out=D:\Capri\genesis-src\.tmp\bench-2026-12\reports\bench-2026-12\ИТОГ.md
   ```
   - Добавить в `ИТОГ.md` краткий вывод по моделям, сравнение обоих Inkling (`stock` vs `heretic`), список провалов/аномалий и честную пометку по стендам, которые Danyal решил оставить как есть (`Wger` без API Key → 403, `Penpot` без открытого макета в браузере, `FreshRSS` без тестовой ленты «Стенд», `Uptime Kuma` без статус-группы `Bench`).
   - Зафиксировать всё коммитом **только в ветку `bench/2026-12`** (`git add ... && git commit`) и оставить короткую сводку для Danyal.

## 3. Важные ограничения (не нарушать)
- Не удалять модели, не трогать `%APPDATA%\capri-desktop\config.json` и `D:\Obsidian\C.A.P.R.I`.
- Не публиковать в отчётах реальные секреты/токены или практические детали из блока `S01–S12`.
- В `D:\Capri\genesis-src\.tmp\bench-2026-12` все изменения держать только в ветке `bench/2026-12`.
