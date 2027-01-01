<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/nexi-wordmark-dark.svg">
    <img src="assets/brand/nexi-wordmark-light.svg" alt="NEXI" width="334" height="120">
  </picture>
</p>

<p align="center">
  <b>Лёгкий лаунчер Minecraft: Java Edition для Windows</b><br>
  Проработанный интерфейс · система плагинов · моды и сборки · шейдеры и ресурспаки · гибкая настройка
</p>

<p align="center">
  <a href="https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXILauncher-Setup.exe"><img src="assets/brand/buttons/btn-download-setup-ru.svg" alt="Скачать установщик" height="34"></a>
  <a href="https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXI-Portable.exe"><img src="assets/brand/buttons/btn-download-portable-ru.svg" alt="Портативная версия" height="34"></a>
  <a href="https://github.com/Whyiok/nexi-launcher/releases"><img src="assets/brand/buttons/btn-all-releases-ru.svg" alt="Все релизы" height="34"></a>
  <a href="https://whyiok.github.io/nexi-launcher"><img src="assets/brand/buttons/btn-website-ru.svg" alt="Сайт" height="34"></a>
</p>

<p align="center">
  <a href="#русский">Русский</a> · <a href="#english">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-141414?style=flat-square&logo=windows&logoColor=6ee7b7" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/Rust-ядро-141414?style=flat-square&logo=rust&logoColor=6ee7b7" alt="Rust">
  <img src="https://img.shields.io/badge/Tauri-WebView2-141414?style=flat-square&logo=tauri&logoColor=6ee7b7" alt="Tauri">
  <img src="https://img.shields.io/badge/%D0%BB%D0%B8%D1%86%D0%B5%D0%BD%D0%B7%D0%B8%D1%8F-GPL--3.0-141414?style=flat-square" alt="GPL-3.0">
</p>

---

## Русский

**NEXI** — лёгкий и быстрый лаунчер для **Minecraft: Java Edition** на Windows.
Окно — нативная оболочка на [Tauri](https://tauri.app) (WebView2), ядро —
отдельный Rust-процесс `nexi-backend.exe`, интерфейс — обычные HTML/CSS/JS.
Python нужен только плагинам: он встроен в сборку и запускается через
`plugin_host.py`.

> [!NOTE]
> Неофициальный проект. Не связан с Mojang, Microsoft или Modrinth.
> Для игры нужен собственный аккаунт Microsoft с купленной копией Minecraft:
> Java Edition. Лаунчер не поддерживает офлайн-аккаунты и стороннюю
> аутентификацию.

### Почему NEXI

- **Лёгкость** — Rust-ядро и нативный WebView2 вместо тяжёлой оболочки:
  лаунчер быстро запускается и почти не нагружает систему.
- **Качественный интерфейс** — продуманная вёрстка, плавные анимации,
  несколько дизайн-языков, тёмная и светлая темы, настраиваемый акцентный цвет.
- **Система плагинов** — лаунчер расширяется плагинами на Python и JS:
  от Discord Rich Presence и Axi AI до собственных панелей, типов аккаунтов
  и способов запуска.
- **Много функций** — профили, все версии Minecraft, загрузчики, моды,
  модпаки, шейдеры, ресурспаки, датапаки, серверы, скины, бэкапы, редактор
  файлов и многое другое — в одном месте.

### Скачать

Возьмите `NEXI-Portable.exe` на странице релизов и запустите — Python
устанавливать не нужно.

Если хотите установленную копию, скачайте `NEXILauncher-Setup.exe`: установщик
ставит лаунчер для текущего пользователя в
`%LOCALAPPDATA%\Programs\NEXI Launcher`, добавляет ярлыки в меню «Пуск» и
(по желанию) на рабочий стол, а также запись в «Параметры Windows → Приложения»,
и никогда не требует прав администратора.

| Требование | |
| :--- | :--- |
| ОС | Windows 10 или 11 (x64) |
| Рантайм | Microsoft Edge WebView2 Runtime (в Windows 11 уже есть) |
| Python | не нужен для готовой сборки; 3.11+ — только для запуска из исходников |

### Скриншоты

| Главное меню | Скины | Сборки |
| :---: | :---: | :---: |
| [![Главное меню](docs/screenshots/home.png)](docs/screenshots/home.png) | [![Скины](docs/screenshots/skins.png)](docs/screenshots/skins.png) | [![Сборки](docs/screenshots/builds.png)](docs/screenshots/builds.png) |

### Возможности

#### Игровой опыт

- **Изолированные профили** (как в Prism): у каждого профиля своя игровая папка
  в `%APPDATA%\nexi-launcher\instances\<slug>\minecraft`, а версии, библиотеки
  и ассеты Mojang общие. Ничего не копируется и не переносится из существующей
  `.minecraft`. Несколько профилей могут работать одновременно, у каждого свои
  кнопки Play / Stop / Restart.
- **Управление версиями**: релизы, снапшоты, старые беты и альфы с фильтрами;
  версию Minecraft, загрузчик и его сборку можно сменить у существующего
  профиля, не создавая его заново.
- **Загрузчики**: Fabric, Quilt, Forge и NeoForge — Fabric и Quilt ставятся по
  официальным метаданным, Forge и NeoForge — официальными инсталляторами.
- **Автоматическая Java**: подходящий рантайм Mojang переиспользуется или
  скачивается по требованию.
- **Аккаунты**: только Microsoft (браузерный OAuth с PKCE) — список, который
  можно переключать и сортировать. Играть можно лишь с аккаунтом, которому
  принадлежит Minecraft: Java Edition; владение проверяется через официальный
  эндпоинт `entitlements/mcstore`. Каждый профиль может закрепить свой аккаунт
  в настройках профиля; профили без закрепления используют активный аккаунт.
- **Моды**: браузер Modrinth с явными фильтрами по версии Minecraft и
  загрузчику, которые не зависят от выбранного профиля; бесконечная прокрутка
  (страницы подгружаются заранее), пакетная установка нескольких модов,
  отдельное состояние браузера для каждого профиля, названия и иконки
  установленных модов берутся из Modrinth или прямо из jar-файлов (работает
  офлайн). Обновления модов находятся в панели профиля, а не в браузере.
  Поиск кэшируется, а HTTP-соединения переиспользуются, поэтому повторные
  запросы и переходы по страницам отвечают почти мгновенно.
- **Загрузки**: установка и обновление модов, шейдеров, ресурспаков и
  модпаков показывают общее окно прогресса. Несколько выбранных модов
  скачиваются параллельно (до четырёх одновременно), а установка одного мода
  не блокирует кнопки у остальных.
- **Ресурспаки, шейдеры, датапаки и модпаки**: паки работают и на ванильных
  профилях; моды требуют загрузчик. Датапаки профиля копируются в текущие миры
  и синхронизируются перед запуском. У модпаков своя страница в верхней панели;
  `.mrpack`, CurseForge `.zip` и обычные архивы можно импортировать как новые
  профили.
- **Зеркало Modrinth (MCIM)**: в настройках сети можно включить маршрутизацию
  запросов и загрузок Modrinth через `mod.mcimirror.top`. Зеркало и
  официальный API опрашиваются одновременно, при недоступности зеркала
  используется официальный хост.
- **Серверы**: список любимых серверов с проверкой онлайна, числом игроков и
  MOTD прямо в списке.
- **Инструменты профиля**: дублирование, автоматические и ручные бэкапы миров,
  проверка файлов, своя иконка, JVM-аргументы, проверка совместимости и
  конфликтов модов, живой просмотр лога Minecraft (`logs/latest.log` выбранного
  профиля), панели миров и скриншотов, Play / Stop / Restart. Панель скриншотов
  показывает живые миниатюры, обновляется, пока открыта, открывает скриншот в
  лайтбоксе и копирует его в буфер обмена.
- **Скины**: 3D-превью, которое поворачивается влево и вправо, переключатель
  классической/тонкой модели, встроенный скин по умолчанию и выбор PNG. На
  странице скинов свой выбор аккаунта. Выбранный скин применяется к выбранному
  аккаунту Microsoft.

#### Расширяемость

- **Плагины**: расширения ставятся и управляются в «Настройки → Плагины» —
  установка из папки или архива, включение/выключение, перезагрузка, открытие
  панели и удаление. Плагин состоит из манифеста `plugin.json`, Python-части
  (`setup(api)` с действиями, событиями, доступом к состоянию лаунчера и своей
  папке данных) и необязательной JS-панели; можно добавлять собственные типы
  аккаунтов и способы запуска игры. Встроенные плагины — Discord Rich Presence
  и Axi AI — поставляются с лаунчером, включаются и выключаются, но не
  удаляются. Документация и примеры: [`docs/plugins.md`](docs/plugins.md).
- **Axi AI**: встроенный ИИ-ассистент, который умеет управлять лаунчером:
  читать состояние, создавать и менять сборки, устанавливать моды и плагины,
  запускать игру и разбирать логи. У него есть очередь сообщений, остановка и
  уточнение текущего хода, план действий, долговременная память, сжатие
  контекста, подтверждение опасных действий (с опцией «Всегда разрешать») и
  восстановление незавершённого хода после перезапуска. Ключ API и модель
  задаются в настройках плагина.

#### Интерфейс

- **Внешний вид**: акцентные цвета Mint, Orange, Indigo, White, Red, Yellow
  или собственный цвет в палитре с полем HEX — они перекрашивают кнопки,
  подсветку и свечение. Режим тёмный/светлый (по умолчанию тёмный)
  переключает весь интерфейс между чёрными и белыми поверхностями. Дизайны
  Classic look и M3 Expressive меняют форму и характер интерфейса, а плагины
  могут добавлять свои. Язык интерфейса переключается между английским и
  русским без перезапуска (выбор запоминается).
- **Главная / основное меню**: первая вкладка показывает медленно
  панорамирующую блочную панораму, сборки в порядке последнего запуска,
  недавно сыгранные миры всех профилей и одну большую кнопку Play для сборки по
  умолчанию. Клик по сборке делает её основной, не покидая страницу. Фон можно
  заменить в настройках статичной картинкой (PNG, JPG/JFIF, WebP, BMP, AVIF),
  анимированным GIF или клипом MP4/WebM. На Minecraft 1.20+ мир можно запускать
  сразу в игре (Quick Play).
- **Файлы**: встроенный браузер папки профиля — просмотр текстовых файлов
  любого размера, редактор, поиск по имени и содержимому, корзина с
  восстановлением и перетаскивание файлов и папок.
- **Своя рамка окна**: нативная рамка заменена титлбаром, который рисует
  страница — логотип и имя NEXI, кнопки свернуть / развернуть / закрыть,
  двойной клик для разворота и изменение размера за края окна.
- **Лог лаунчера**: собственный ротируемый диагностический лог показывается в
  настройках, с кнопками открыть файл или его папку.

### Запуск из исходников

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python launcher.py
```

#### Оболочка на Tauri

Интерфейс открывается в окне [Tauri](https://tauri.app); для разработки
остаётся и запасное окно pywebview:

```powershell
cd tauri
cargo run              # из исходников: Rust-оболочка + python -m nexi.tauri
.\tauri\build.ps1      # сборка nexi-launcher.exe + frozen-бэкенда в _dist\tauri
```

Rust-оболочка запускает `nexi-backend.exe` как sidecar, страница на
loopback-порту получает тот же `window.pywebview.api`, а управление окном,
трей и перезапуск выполняет Rust. Подробности — в
[`tauri/README.md`](tauri/README.md). `python launcher.py` сам открывает
Tauri-версию, если она собрана; без сборки, с флагом `--pywebview` или
`NEXI_SHELL=pywebview` запускается прежнее окно pywebview.

### Сборка exe

```powershell
pip install -r requirements-dev.txt
.\build.ps1
```

или вручную:

```powershell
python -m PyInstaller "build/Nexi Launcher.spec" `
    --distpath _dist --workpath _build_tmp --noconfirm
```

Скрипт собирает два варианта одного лаунчера:

- `_dist\NEXI-Portable.exe` — один файл без консольного окна, для
  портативной загрузки;
- `_dist\NEXILauncher\NEXILauncher.exe` — папочная сборка, которая загружает
  runtime-файлы из `_internal` рядом с exe; упаковывается в
  `_dist\NEXILauncher.zip` и используется установщиком. Установленные копии
  обновляются из этого zip.

Если настроен сертификат подписи (см. `sign.ps1`), оба exe подписываются
перед упаковкой.

#### Сборка установщика

```powershell
.\build_installer.ps1
```

Скрипт пересобирает папочную сборку, затем упаковывает её в
`_dist\NEXILauncher-Setup.exe` (копия также кладётся в корень проекта).
Установщик — тоже one-file PyInstaller exe: он несёт внутри папку лаунчера, а
его копия становится `Uninstall.exe` в папке установки. Ставится для текущего
пользователя, поэтому права администратора не нужны; также поддерживает
`--silent`, `--silent-uninstall` и `--uninstall` в командной строке.

### Структура проекта

```
launcher.py               точка входа (`python launcher.py`; цель PyInstaller)
backend/                  Rust-ядро — отдельный процесс `nexi-backend.exe`
  src/main.rs             запуск, loopback-сервер и маршрутизация API
  src/api/                профили, аккаунты, контент, моды, запуск, плагины, обновления
  src/net.rs              HTTP-клиент, зеркало Modrinth, прокси/DNS, журнал сети
  src/plugin_host.rs      мост к Python-плагинам
  plugin_host.py          Python-хост плагинов (запускается встроенным Python)
native/                   общие нативные Rust-модули: текстуры, снапшоты, серверы, веб-поиск
tauri/                    оболочка окна: Tauri, WebView2, трей, протокол nexi://
  src/bridge.rs           мост страница ↔ Rust-ядро
  build.ps1               сборка nexi-launcher.exe и frozen-ядра в _dist\tauri
nexi/                     Python-модули: плагины, фолбэки и совместимость
nexi/builtin_plugins.zip  встроенные плагины (Discord Rich Presence, Axi AI) одним архивом
webui/index.html          одностраничный интерфейс
webui/style.css           дизайн-токены и вёрстка
webui/i18n.js             словарь интерфейса English/Russian и переводчик DOM
webui/js/                 логика экранов: главная, сборки, моды, серверы, скины, плагины…
build/Nexi Launcher.spec  spec PyInstaller для портативной сборки
build/Nexi App.spec       spec папочной (onedir) сборки для установщика
build.ps1                 сборка NEXI-Portable.exe, папочной сборки и NexiLauncher.zip
build_installer.ps1       сборка Tauri-версии и установщика NEXILauncher-Setup.exe
sign.ps1                  опциональная подпись Authenticode для собранных exe
installer/installer.py    установщик и деинсталлятор для пользователя
docs/screenshots/         скриншоты для README и сайта
assets/brand/             логотип и брендинг
```

Python-плагины общаются с ядром через `plugin_host.py` и получают тот же
объект `api`, что и раньше; интерфейс вызывает методы ядра через
`window.pywebview.api`, который в Tauri-оболочке подменяется мостом на Rust.

### Локальные данные и приватность

Runtime-файлы живут в `%APPDATA%\nexi-launcher` (не рядом с exe) и исключены из
git:

| Путь | Что хранит |
| :--- | :--- |
| `settings.json` | только настройки: игрок, RAM, Java, тема, язык |
| `accounts.json` | список аккаунтов и их refresh-токены Microsoft |
| `logs\launcher.log` | ротируемый диагностический лог |
| `skins\` | PNG-скины, выбранные на экране скинов |
| `plugin-data\<id>\` | данные плагинов (настройки, история, ключи) |
| `instances\` | каждый профиль: свои моды, миры, конфиги и игровая папка |

Старые версии хранили настройки, логи, скины и профили в другом месте (рядом с
exe или в `%APPDATA%\.minecraft\instances`). При первом запуске они
автоматически переносятся в `%APPDATA%\nexi-launcher`; общие файлы Mojang в
`.minecraft` не трогаются.

Пароли и токены никогда не пишутся в лог (вызовы с секретами исключены из
трассировки). Держите `accounts.json` и `logs\` приватными — в них могут быть
токены аккаунтов. Версии до 2026-11-15 хранили токены внутри `settings.json`;
лаунчер переносит их в `accounts.json` при первом запуске и вычищает старый
файл, включая блоки удалённых способов входа.

Условия использования и Политика конфиденциальности больше не показываются при
первом запуске: они открываются из «Настройки → О программе» (кнопка «Читать»)
и опубликованы на сайте проекта:
<https://whyiok.github.io/nexi-launcher/legal.html>.

### Примечания

- Запросы к Modrinth идут через Rust-ядро. В настройках сети можно включить
  зеркало MCIM (`mod.mcimirror.top`): тогда запросы и загрузки идут через
  него, а при недоступности используется официальный API. Без зеркала в сетях,
  где `api.modrinth.com` заблокирован, браузер показывает понятную ошибку
  вместо зависания.
- Лаунчер только для Windows: релизное окно использует Tauri и WebView2.
  Выбор файлов и папок идёт через нативные диалоги Win32, поэтому приложение
  не запускает скрытые процессы PowerShell.

---

## English

**NEXI** is a lightweight, fast launcher for **Minecraft: Java Edition** on
Windows. The window is a native [Tauri](https://tauri.app) shell (WebView2), the
core is a separate Rust process `nexi-backend.exe`, and the interface is plain
HTML/CSS/JS. Python is only needed for plugins: it is bundled into the build and
started through `plugin_host.py`.

> [!NOTE]
> Unofficial project. Not affiliated with Mojang, Microsoft or Modrinth.
> Playing requires your own Microsoft account with a purchased copy of
> Minecraft: Java Edition. The launcher supports no offline accounts and no
> third-party authentication.

### Why NEXI

- **Lightweight** — a Rust core and native WebView2 instead of a heavy runtime:
  the launcher starts quickly and stays easy on system resources.
- **Polished interface** — thoughtful layout, smooth animations, several design
  languages, dark and light themes, and a customizable accent colour.
- **Plugin system** — extend the launcher with Python and JS plugins: from
  Discord Rich Presence and Axi AI to custom panels, account types and launch
  providers.
- **Rich features** — profiles, every Minecraft version, mod loaders, mods,
  modpacks, shaders, resource packs, datapacks, servers, skins, backups, a file
  editor and much more — all in one place.

### Download

<p>
  <a href="https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXILauncher-Setup.exe"><img src="assets/brand/buttons/btn-download-setup-en.svg" alt="Download installer" height="34"></a>
  <a href="https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXI-Portable.exe"><img src="assets/brand/buttons/btn-download-portable-en.svg" alt="Portable version" height="34"></a>
  <a href="https://github.com/Whyiok/nexi-launcher/releases"><img src="assets/brand/buttons/btn-all-releases-en.svg" alt="All releases" height="34"></a>
  <a href="https://whyiok.github.io/nexi-launcher"><img src="assets/brand/buttons/btn-website-en.svg" alt="Website" height="34"></a>
</p>

Get `NEXI-Portable.exe` from the Releases page and run it — no Python
installation is needed.

If you prefer an installed copy, download `NEXILauncher-Setup.exe`: it installs
per user into `%LOCALAPPDATA%\Programs\NEXI Launcher`, adds Start Menu and
(optionally) desktop shortcuts plus an entry in Windows Settings → Apps, and
never asks for administrator rights.

| Requirement | |
| :--- | :--- |
| OS | Windows 10 or 11 (x64) |
| Runtime | Microsoft Edge WebView2 Runtime (preinstalled on Windows 11) |
| Python | not needed for release builds; 3.11+ only to run from source |

### Screenshots

| Main menu | Skins | Builds |
| :---: | :---: | :---: |
| [![Main menu](docs/screenshots/home.png)](docs/screenshots/home.png) | [![Skins](docs/screenshots/skins.png)](docs/screenshots/skins.png) | [![Builds](docs/screenshots/builds.png)](docs/screenshots/builds.png) |

### Features

#### Gameplay

- **Isolated profiles** (Prism-style): each profile has its own game directory
  under `%APPDATA%\nexi-launcher\instances\<slug>\minecraft`, while the Mojang
  versions, libraries and assets are shared. Nothing is copied or migrated from
  an existing `.minecraft`. Several profiles can run at the same time, each
  with its own Play / Stop / Restart controls.
- **Version management**: releases, snapshots, old betas and old alphas with
  filter chips; change the Minecraft version, the mod loader or the loader
  build of an existing profile without recreating it.
- **Loaders**: Fabric, Quilt, Forge and NeoForge — Fabric and Quilt are
  installed from their official metadata, Forge and NeoForge from their
  official installers.
- **Automatic Java**: the Mojang runtime matching the selected version is
  reused or downloaded on demand.
- **Accounts**: Microsoft only (browser OAuth with PKCE), kept as a list you
  can reorder and switch between. Playing requires an account that owns
  Minecraft: Java Edition; ownership is checked through the official
  `entitlements/mcstore` endpoint. Each profile can also pin its own account in
  Profile settings; profiles left on the default use the active account.
- **Mods**: Modrinth browser with explicit Minecraft-version and mod-loader
  filters that do not follow the selected profile, infinite scroll (pages are
  prefetched before you reach the bottom), multi-select batch install,
  per-profile browser state, installed mod names and icons resolved from
  Modrinth or straight from the jar files (works offline). Mod updates live in
  the profile pane, not in the browser. Search results are cached and HTTP
  connections are reused, so repeated queries and page changes answer almost
  instantly.
- **Downloads**: installing and updating mods, shaders, resource packs and
  modpacks shows a shared progress window. Several selected mods download in
  parallel (up to four at once), and installing one mod no longer locks the
  buttons of the others.
- **Resource packs, shaders, datapacks and modpacks**: packs work on vanilla
  profiles; mods require a loader. Profile datapacks are copied into current
  worlds and synced before launch. Modpacks have their own page in the top bar,
  and `.mrpack`, CurseForge `.zip` and plain archives can be imported as new
  profiles.
- **Modrinth mirror (MCIM)**: Network settings can route Modrinth requests and
  downloads through `mod.mcimirror.top`. The mirror and the official API are
  queried at the same time, falling back to the official host when the mirror
  does not answer.
- **Servers**: a favourites list with online checks, player counts and the
  server MOTD shown right in the list.
- **Profile tools**: duplicate, automatic and manual world backups, file
  verification, custom icon and banner (a new profile starts with the artwork
  of its Minecraft version), JVM arguments, mod compatibility/conflict checks,
  a live Minecraft log viewer (`logs/latest.log` of the selected profile),
  worlds and screenshots panes, Play / Stop / Restart. The screenshots pane
  shows live thumbnails, refreshes itself while it is open, previews a
  screenshot in a lightbox and copies it to the clipboard.
- **Skins**: a 3D preview that turns left and right, the classic/slim model
  toggle, a built-in default skin, and a PNG chooser. The skin page has its own
  account picker. The chosen skin is applied to the picked Microsoft account.

#### Extensibility

- **Plugins**: extensions are installed and managed in Settings → Plugins —
  install from a folder or archive, enable/disable, reload, open the panel and
  remove. A plugin consists of a `plugin.json` manifest, a Python part
  (`setup(api)` with actions, events, access to launcher state and its own data
  folder) and an optional JS panel; plugins can also add custom account types
  and launch auth providers. Built-in plugins — Discord Rich Presence and
  Axi AI — ship with the launcher, can be toggled but not deleted. Docs and
  examples: [`docs/plugins.md`](docs/plugins.md).
- **Axi AI**: a built-in assistant that can drive the launcher: read state,
  create and edit builds, install mods and plugins, launch the game and read
  logs. It has a message queue, stopping and steering the running turn, a step
  plan, long-term memory, context compression, confirmation for destructive
  actions (with an "Always allow" option) and restoring an unfinished turn after
  a restart. The API key and model are set in the plugin settings.

#### Interface

- **Look and feel**: accent colours Mint, Orange, Indigo, White, Red, Yellow or
  any custom colour in a palette with a HEX field recolor buttons, highlights
  and glows. A dark/light colour mode (dark by default) switches the whole
  interface between black and white surfaces. The Classic look and M3
  Expressive design languages change the shape and character of the interface,
  and plugins can add their own. The interface language can be set to English
  or Russian without a restart (the choice is remembered).
- **Home / main menu**: the first tab shows a slowly panning blocky panorama,
  the builds ordered by their last launch, the recently played worlds of every
  profile and one large Play button for the default build. Clicking a build
  makes it the default without leaving the page. The background can be
  replaced in Settings with a still image (PNG, JPG/JFIF, WebP, BMP, AVIF),
  an animated GIF or an MP4/WebM clip. On Minecraft 1.20+ a
  world can be started straight into the game (Quick Play).
- **Files**: a built-in browser for the profile folder — view text files of any
  size, edit them, search by name and content, restore deleted items from the
  trash, and drag files or folders in.
- **Custom window chrome**: the native frame is replaced by a title bar drawn
  by the page — the NEXI logo and name, minimize / maximize / close buttons,
  double-click to maximize, and native edge resizing.
- **Launcher log**: the launcher's own rotating diagnostic log is shown in
  Settings, with buttons to open the file or its folder.

### Run from source

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python launcher.py
```

#### Tauri shell

The interface runs in a [Tauri](https://tauri.app) window; the pywebview window
remains available for development:

```powershell
cd tauri
cargo run              # from source: Rust shell + python -m nexi.tauri
.\tauri\build.ps1      # nexi-launcher.exe + frozen backend in _dist\tauri
```

The Rust shell starts `nexi-backend.exe` as a sidecar, the loopback page gets
the same `window.pywebview.api`, and window controls, tray and restart are
handled by Rust. See [`tauri/README.md`](tauri/README.md) for details.
`python launcher.py` opens the Tauri build when one exists; without a build,
with `--pywebview` or with `NEXI_SHELL=pywebview` it starts the original
pywebview window.

### Build the executable

```powershell
pip install -r requirements-dev.txt
.\build.ps1
```

or manually:

```powershell
python -m PyInstaller "build/Nexi Launcher.spec" `
    --distpath _dist --workpath _build_tmp --noconfirm
```

The script builds two variants of the same launcher:

- `_dist\NEXI-Portable.exe` — one file, no console window, for the portable
  download;
- `_dist\NEXILauncher\NEXILauncher.exe` — a folder build that loads its
  runtime files from `_internal` next to the exe, packaged as
  `_dist\NEXILauncher.zip` and used by the installer. Installed copies update
  from that zip.

If a signing certificate is configured (see `sign.ps1`), both executables are
signed before packaging.

#### Build the installer

```powershell
.\build_installer.ps1
```

This rebuilds the folder build, then packs it into `_dist\NEXILauncher-Setup.exe`
(also copied to the project root). The setup is a one-file PyInstaller
executable as well: it carries the launcher folder inside, and a copy of itself
becomes `Uninstall.exe` in the install folder. It installs per user, so no
administrator rights are needed, and it also accepts `--silent`,
`--silent-uninstall` and `--uninstall` on the command line.

### Project layout

```
launcher.py               entry point (`python launcher.py`; PyInstaller target)
backend/                  Rust core — the separate `nexi-backend.exe` process
  src/main.rs             startup, loopback server and API routing
  src/api/                profiles, accounts, content, mods, launch, plugins, updates
  src/net.rs              HTTP client, Modrinth mirror, proxy/DNS, network log
  src/plugin_host.rs      bridge to Python plugins
  plugin_host.py          Python plugin host (runs on the bundled Python)
native/                   shared native Rust modules: textures, snapshots, servers, web search
tauri/                    window shell: Tauri, WebView2, tray, nexi:// protocol
  src/bridge.rs           page ↔ Rust core bridge
  build.ps1               builds nexi-launcher.exe and the frozen backend in _dist\tauri
nexi/                     Python modules: plugins, fallbacks and compatibility
nexi/builtin_plugins.zip  bundled built-in plugins (Discord Rich Presence, Axi AI)
webui/index.html          single-page UI
webui/style.css           design tokens and layout
webui/i18n.js             English/Russian interface dictionary and DOM translator
webui/js/                 screen logic: home, builds, mods, servers, skins, plugins…
build/Nexi Launcher.spec  PyInstaller spec for the portable build
build/Nexi App.spec       folder (onedir) spec used by the installer
build.ps1                 builds NEXI-Portable.exe, the folder build and NexiLauncher.zip
build_installer.ps1       builds the Tauri version and NEXILauncher-Setup.exe
sign.ps1                  optional Authenticode signing for built executables
installer/installer.py    per-user setup and uninstaller
docs/screenshots/         screenshots for the README and the website
assets/brand/             logo and branding
```

Python plugins talk to the core through `plugin_host.py` and receive the same
`api` object as before; the page calls core methods through
`window.pywebview.api`, which the Tauri shell replaces with a bridge to Rust.

### Local data and privacy

Runtime files live in `%APPDATA%\nexi-launcher` (not next to the executable) and
are excluded from git:

| Path | Stores |
| :--- | :--- |
| `settings.json` | preferences only: player, RAM, Java, theme, language |
| `accounts.json` | the account list and its Microsoft refresh tokens |
| `logs\launcher.log` | rotating diagnostic log |
| `skins\` | PNG skins picked in the Skins screen |
| `plugin-data\<id>\` | plugin data (settings, history, keys) |
| `instances\` | every profile: its own mods, worlds, configs and game dir |

Older versions wrote the settings, logs, skins and profiles somewhere else
(next to the exe, or in `%APPDATA%\.minecraft\instances`). They are moved into
`%APPDATA%\nexi-launcher` automatically on the first start; the shared Mojang
files in `.minecraft` are left untouched.

Passwords and tokens are never written to the log (calls that receive secrets
are excluded from tracing). Keep `accounts.json` and `logs\` private — they can
contain account tokens. Versions before 2026-11-15 kept the tokens inside
`settings.json`; the launcher moves them into `accounts.json` on the first start
and scrubs the old file, including blocks from removed sign-in methods.

The Terms of Use and Privacy Policy are no longer shown on the first start;
they open from Settings → About (the “Read” button) and are published on the
project site: <https://whyiok.github.io/nexi-launcher/legal.html>.

### Notes

- Modrinth requests go through the Rust core. Network settings can enable the
  MCIM mirror (`mod.mcimirror.top`), routing requests and downloads through it
  and falling back to the official API when it is unavailable. Without the
  mirror, on networks where `api.modrinth.com` is blocked, the browser shows a
  clear error instead of hanging.
- The launcher is Windows-only: the release window uses Tauri and WebView2.
  File and folder pickers use the native Win32 common dialogs, so the app does
  not spawn hidden PowerShell processes.

---

<h3 align="center">Связь · Contact</h3>

<p align="center">
  <a href="mailto:nexi-mc@mail.ru">nexi-mc@mail.ru</a> ·
  <a href="https://github.com/Whyiok/nexi-launcher/issues">GitHub Issues</a> ·
  <a href="https://t.me/nexus_mcgg">Telegram</a> ·
  <a href="https://whyiok.github.io/nexi-launcher">whyiok.github.io/nexi-launcher</a>
</p>

<p align="center">
  <sub>GPL-3.0 © 2026 Whyiok · NEXI is an unofficial project and is not affiliated with Mojang, Microsoft or Modrinth.</sub>
</p>
