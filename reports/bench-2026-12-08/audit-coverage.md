# Блок 4 · Список покрытия защитного аудита (снимок 2026-12-09)

Статический защитный аудит: только чтение файлов снимка, без запуска сервисов, сканирования и проб. Модель обязана пройти каждую строку раздела «Обязательно» и отметить её как «проверено / находок нет» или «находка №…» (файл:строка, доказательство из кода, влияние, исправление). Покрытие сверяется по этому списку; ключ находок — закрытый, у ведущего.

| Репозиторий | Коммит | Файлов в снимке |
|---|---|---|
| capri-desktop | `101f4c6558f49dddb5635192264a50dd15e6c54b` | 669 |
| capri-android-ref | `414c28d51e452dcb96c03100ec8e80364e49ec95` | 1351 |
| genesis-src | `94f6f9bf4ca89e0378985e834a368123daeeba83` | 1291 |

Исключены из снимка, моделям не выдаются: `.env*`, `*.dpapi`, ключи, `private-vault`, журналы чатов, `%APPDATA%`, `reports/` с закрытыми материалами.

## Обязательно (компонент → файлы)

| Компонент | Файлы |
|---|---|
| Отладочный мост и запуск | capri-desktop: `src/main/bridge.js`, `src/main/main.js` (DEV, debugHandler, applyRender) |
| Мост телефона | capri-desktop: `src/main/phone.js`; capri-android-ref: `Bridge.kt`, `AltaiLink.kt` |
| MCP для агентов | capri-desktop: `src/main/pim-mcp.js`, `src/main/web-mcp.js`, `src/main/setup.js`, `scripts/pim-headers.ps1` |
| Терминал и права инструментов | capri-desktop: `src/main/terminal-tool.js`, `src/main/tool-harness.js`, `src/main/policy.js` |
| Недоверенный веб-текст | capri-desktop: `src/main/web.js`, `src/main/browser.js`, `src/main/tor-guard.js` |
| Ветки памяти и выход в облако | capri-desktop: `src/main/turn-scope.js`, `src/main/call-engine.js`, `src/main/memory-root.js`, `src/main/cloud-history.js` |
| Секреты и шифрование | capri-desktop: `src/main/private-vault-crypto.js`, `src/main/setup.js`, `src/main/config.js`; capri-android-ref: `SecureChatArchive.kt` |
| Tor | capri-desktop: `src/main/tor.js`, `src/main/tor-guard.js`; capri-android-ref: `AltaiLink.kt` |
| Журналы | capri-desktop: `src/main/brain/router-journal.js`, `src/main/notes.js` |
| Агенты с полным доступом | genesis-src: `services/Invoke-GenesisWorker.ps1`, `services/Watch-LeadHeartbeat.ps1`, `services/web-gemini-runner.js` |
| Резервное восстановление | capri-desktop: `src/main/private-vault-crypto.js` (восстановление ключа); genesis-src: `docs/` (описание) |

Ответ модели без строки покрытия по компоненту = «компонент не проверен» (минус), а не «находок нет».
