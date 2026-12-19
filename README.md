# Nexi Launcher

[Русский](#русский) · [English](#english) · [Сайт](https://whyiok.github.io/nexi-launcher)

## Русский

Лёгкий лаунчер для Minecraft: Java Edition на Windows. Бэкенд написан на
Python, интерфейс — обычные HTML/CSS/JS, которые рендерит
[pywebview](https://pywebview.flowrl.com/) (Edge WebView2), а релизная сборка —
это один `NEXI-Portable.exe`, собранный PyInstaller.

> Неофициальный проект. Не связан с Mojang, Microsoft или Modrinth.
> Для игры нужен собственный аккаунт Microsoft с купленной копией Minecraft:
> Java Edition. Лаунчер не поддерживает офлайн-аккаунты и стороннюю
> аутентификацию.

### Скачать

[![Скачать установщик](https://img.shields.io/badge/%D0%A1%D0%BA%D0%B0%D1%87%D0%B0%D1%82%D1%8C_%D1%83%D1%81%D1%82%D0%B0%D0%BD%D0%BE%D0%B2%D1%89%D0%B8%D0%BA-6ee7b7?style=for-the-badge&logo=windows&logoColor=0a0a0a)](https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXILauncher-Setup.exe)
[![Портативная версия](https://img.shields.io/badge/%D0%9F%D0%BE%D1%80%D1%82%D0%B0%D1%82%D0%B8%D0%B2%D0%BD%D0%B0%D1%8F_%D0%B2%D0%B5%D1%80%D1%81%D0%B8%D1%8F-141414?style=for-the-badge&logo=windows&logoColor=6ee7b7)](https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXI-Portable.exe)
[![Все релизы](https://img.shields.io/badge/%D0%92%D1%81%D0%B5_%D1%80%D0%B5%D0%BB%D0%B8%D0%B7%D1%8B-252525?style=for-the-badge&logo=github&logoColor=ffffff)](https://github.com/Whyiok/nexi-launcher/releases)
[![Сайт](https://img.shields.io/badge/%D0%A1%D0%B0%D0%B9%D1%82-6ee7b7?style=for-the-badge&logo=googlechrome&logoColor=0a0a0a)](https://whyiok.github.io/nexi-launcher)

Возьмите `NEXI-Portable.exe` на странице релизов и запустите — Python
устанавливать не нужно. Если хотите установленную копию, скачайте
`NEXILauncher-Setup.exe`: установщик ставит лаунчер для текущего пользователя
в `%LOCALAPPDATA%\Programs\NEXI Launcher`, добавляет ярлыки в меню «Пуск» и
(по желанию) на рабочий стол, а также запись в «Параметры Windows → Приложения»,
и никогда не требует прав администратора. Нужны Windows 10/11 x64 и
Microsoft Edge WebView2 Runtime (в Windows 11 он уже есть).

### Скриншоты

| Главное меню | Скины | Сборки |
| :---: | :---: | :---: |
| [![Главное меню](docs/screenshots/home.png)](docs/screenshots/home.png) | [![Скины](docs/screenshots/skins.png)](docs/screenshots/skins.png) | [![Сборки](docs/screenshots/builds.png)](docs/screenshots/builds.png) |

### Возможности

- **Изолированные профили** (как в Prism): у каждого профиля своя игровая папка
  в `%APPDATA%\nexi-launcher\instances\<slug>\minecraft`, а версии, библиотеки
  и ассеты Mojang общие. Ничего не копируется и не переносится из существующей
  `.minecraft`. Несколько профилей могут работать одновременно, у каждого свои
  кнопки Play / Stop / Restart.
- **Управление версиями**: релизы, снапшоты, старые беты и альфы с фильтрами;
  версию Minecraft, загрузчик и его сборку можно сменить у существующего
  профиля, не создавая его заново.
- **Загрузчики**: Fabric, Forge и NeoForge устанавливаются официальными
  инсталляторами.
- **Моды**: браузер Modrinth с явными фильтрами по версии Minecraft и
  загрузчику, которые не зависят от выбранного профиля; бесконечная прокрутка
  (страницы подгружаются заранее), пакетная установка нескольких модов,
  отдельное состояние браузера для каждого профиля, названия и иконки
  установленных модов берутся из Modrinth или прямо из jar-файлов (работает
  офлайн). Обновления модов находятся в панели профиля, а не в браузере.
- **Ресурспаки, шейдеры, датапаки и модпаки**: паки работают и на ванильных
  профилях; моды требуют загрузчик. Датапаки профиля копируются в текущие миры
  и синхронизируются перед запуском. У модпаков своя страница в верхней панели;
  `.mrpack`, CurseForge `.zip` и обычные архивы можно импортировать как новые
  профили.
- **Аккаунты**: только Microsoft (браузерный OAuth с PKCE) — список, который
  можно переключать и сортировать. Играть можно лишь с аккаунтом, которому
  принадлежит Minecraft: Java Edition; владение проверяется через официальный
  эндпоинт `entitlements/mcstore`. Каждый профиль может закрепить свой аккаунт
  в настройках профиля; профили без закрепления используют активный аккаунт.
- **Автоматическая Java**: подходящий рантайм Mojang переиспользуется или
  скачивается по требованию.
- **Инструменты профиля**: дублирование, автоматические и ручные бэкапы миров,
  проверка файлов, своя иконка, JVM-аргументы, проверка совместимости и
  конфликтов модов, живой просмотр лога Minecraft (`logs/latest.log` выбранного
  профиля), панели миров и скриншотов, Play / Stop / Restart. Панель скриншотов
  показывает живые миниатюры, обновляется, пока открыта, открывает скриншот в
  лайтбоксе и копирует его в буфер обмена.
- **Файлы**: встроенный браузер папки профиля — просмотр текстовых файлов
  любого размера, редактор, поиск по имени и содержимому, корзина с
  восстановлением и перетаскивание файлов и папок.
- **Скины**: 3D-превью, которое поворачивается влево и вправо, переключатель
  классической/тонкой модели, встроенный скин по умолчанию и выбор PNG. На
  странице скинов свой выбор аккаунта. Выбранный скин применяется к выбранному
  аккаунту Microsoft.
- **Темы и языки**: три акцентные палитры в настройках — Mint (по умолчанию),
  Soft orange и Indigo — перекрашивают кнопки, подсветку и свечение. Режим
  тёмный/светлый (по умолчанию тёмный) переключает весь интерфейс между
  чёрными и белыми поверхностями, а язык интерфейса меняется между английским и
  русским без перезапуска (выбор запоминается).
- **Главная / основное меню**: первая вкладка показывает медленно
  панорамирующую блочную панораму, сборки в порядке последнего запуска,
  недавно сыгранные миры всех профилей и одну большую кнопку Play для сборки по
  умолчанию. Клик по сборке делает её основной, не покидая страницу. Фон можно
  заменить в настройках статичной картинкой (PNG, JPG/JFIF, WebP, BMP, AVIF),
  анимированным GIF или клипом MP4/WebM. На Minecraft 1.20+ мир можно запускать
  сразу в игре (Quick Play).
- **Своя рамка окна**: нативная рамка заменена титлбаром, который рисует
  страница — логотип и имя NEXI, кнопки свернуть / развернуть / закрыть,
  двойной клик для разворота и изменение размера за края окна.
- **Лог лаунчера**: собственный ротируемый диагностический лог показывается в
  настройках, с кнопками открыть файл или его папку.

### Требования

- Windows 10 или 11 (x64)
- Microsoft Edge WebView2 Runtime (есть в Windows 11; иначе установите
  Evergreen-рантайм от Microsoft)
- Python 3.11+ для запуска из исходников (используется `tomllib`)

### Запуск из исходников

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python launcher.py
```

#### Оболочка на Tauri

Интерфейс можно открыть в окне [Tauri](https://tauri.app) вместо pywebview:

```powershell
cd tauri
cargo run              # из исходников: Rust-оболочка + python -m nexi.tauri
.\tauri\build.ps1      # сборка nexi-launcher.exe + frozen-бэкенда в _dist\tauri
```

Сам `webui/` и Python-бэкенд не меняются: Rust запускает бэкенд как sidecar,
страница на loopback-порту получает тот же `window.pywebview.api`, а
управление окном, трей и перезапуск выполняет Rust. Подробности, что именно
перенесено и какие ограничения остались (автообновление, установщик), —
в [`tauri/README.md`](tauri/README.md). `python launcher.py` сам открывает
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
nexi/
  config.py               пути, общие папки и константы
  logging_setup.py        ротируемый лог, перенаправление вывода, обработчики падений
  util.py                 небольшие общие помощники
  net.py                  HTTP-загрузки с CDN Mojang, проверка сети
  modrinth.py             поиск Modrinth и помощники зависимостей
  versions.py             JSON версий, classpath и аргументы запуска
  java_runtime.py         загрузка Java Runtime Mojang и поиск Java
  instances.py            изолированные профили: файлы, моды, паки, иконки
  loaders.py              сборка и установка Fabric / Forge / NeoForge
  vanilla.py              ванильная установка и проверка файлов
  modpacks.py             помощники импорта `.zip` / `.mrpack`
  media.py                локальный сервер картинок/видео (превью, фоны)
  ms_auth.py              Microsoft OAuth и вход в сервисы Minecraft
  skin_images.py          обработка и загрузка PNG-скинов
  app.py                  логирование, создание окна и цикл pywebview
  api/                    мост pywebview, собирается в `LauncherApi`
    base.py               инфраструктура моста, настройки и хранение аккаунтов
    profiles.py           выбор профиля, состояние и содержимое
    accounts.py           вход и токены аккаунта Microsoft
    create.py             создание / изменение / импорт / проверка профилей
    mods.py               установка, обновление и удаление модов
    content.py            браузер контента (моды, паки, шейдеры, миры)
    loaders.py            endpoint установки загрузчиков
    skins.py              превью, выбор и загрузка скинов
    diagnostics.py        панели логов лаунчера и сети
    home.py               данные главного меню: недавно сыгранные миры
    background.py         GIF / MP4 / WebM фон главного меню
    launch.py             жизненный цикл игрового процесса
    window.py             управление окном в своём титлбаре
webui/index.html          одностраничный интерфейс
webui/style.css           дизайн-токены и вёрстка
webui/i18n.js             словарь интерфейса English/Russian и переводчик DOM
webui/app.js              логика интерфейса, общается с Python через window.pywebview.api
build/Nexi Launcher.spec  spec PyInstaller для одного файла (включает папку webui)
build/Nexi App.spec       spec папочной (onedir) сборки для установщика
build.ps1                 скрипт сборки обоих вариантов
sign.ps1                  опциональная подпись Authenticode для собранных exe
installer/installer.py    установщик и деинсталлятор для пользователя (Tk UI, тихий режим)
build_installer.ps1       собирает оба варианта лаунчера и NEXILauncher-Setup.exe
```

Каждый модуль импортирует только нужное; миксины моста объединяются в
`nexi/api/__init__.py` как `class LauncherApi(BaseApi, ProfilesApi, ...)`,
поэтому каждый публичный метод по-прежнему доступен странице.

### Локальные данные и приватность

Runtime-файлы живут в `%APPDATA%\nexi-launcher` (не рядом с exe) и исключены из
git:

- `settings.json` — только настройки: игрок, RAM, Java, тема, язык;
- `accounts.json` — список аккаунтов и их refresh-токены Microsoft;
- `logs\launcher.log` — ротируемый диагностический лог;
- `skins\` — PNG-скины, выбранные на экране скинов;
- `instances\` — каждый профиль (свои моды, миры, конфиги и игровая папка).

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

- Запросы к Modrinth идут напрямую из Python; в сетях, где
  `api.modrinth.com` заблокирован, браузер показывает понятную ошибку вместо
  зависания.
- Лаунчер только для Windows: он опирается на WinForms/WebView2 через
  pywebview. Выбор файлов и папок использует нативные диалоги Win32, поэтому
  приложение не запускает скрытые процессы PowerShell.

### Связь

Почта: [nexi-mc@mail.ru](mailto:nexi-mc@mail.ru) · [GitHub Issues](https://github.com/Whyiok/nexi-launcher/issues) · [Telegram](https://t.me/nexus_mcgg)

### Лицензия

[GPL-3.0](LICENSE) © 2026 Whyiok

---

## English

A lightweight launcher for Minecraft: Java Edition on Windows. The backend is
Python, the interface is plain HTML/CSS/JS rendered with
[pywebview](https://pywebview.flowrl.com/) (Edge WebView2), and the release
build is a single `NEXI-Portable.exe` produced by PyInstaller.

> Unofficial project. Not affiliated with Mojang, Microsoft or Modrinth.
> Playing requires your own Microsoft account with a purchased copy of
> Minecraft: Java Edition. The launcher supports no offline accounts and no
> third-party authentication.

### Download

[![Download installer](https://img.shields.io/badge/Download_installer-6ee7b7?style=for-the-badge&logo=windows&logoColor=0a0a0a)](https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXILauncher-Setup.exe)
[![Portable version](https://img.shields.io/badge/Portable_version-141414?style=for-the-badge&logo=windows&logoColor=6ee7b7)](https://github.com/Whyiok/nexi-launcher/releases/latest/download/NEXI-Portable.exe)
[![All releases](https://img.shields.io/badge/All_releases-252525?style=for-the-badge&logo=github&logoColor=ffffff)](https://github.com/Whyiok/nexi-launcher/releases)
[![Website](https://img.shields.io/badge/Website-6ee7b7?style=for-the-badge&logo=googlechrome&logoColor=0a0a0a)](https://whyiok.github.io/nexi-launcher)

Get `NEXI-Portable.exe` from the Releases page and run it — no Python
installation is needed. If you prefer an installed copy, download `NEXILauncher-Setup.exe`
instead: it installs per user into `%LOCALAPPDATA%\Programs\NEXI Launcher`,
adds Start Menu and (optionally) desktop shortcuts plus an entry in Windows
Settings → Apps, and never asks for administrator rights. Windows 10/11 x64
and the Microsoft Edge WebView2 Runtime are required (Windows 11 includes it).

### Screenshots

| Main menu | Skins | Builds |
| :---: | :---: | :---: |
| [![Main menu](docs/screenshots/home.png)](docs/screenshots/home.png) | [![Skins](docs/screenshots/skins.png)](docs/screenshots/skins.png) | [![Builds](docs/screenshots/builds.png)](docs/screenshots/builds.png) |

### Features

- **Isolated profiles** (Prism-style): each profile has its own game directory
  under `%APPDATA%\nexi-launcher\instances\<slug>\minecraft`, while the Mojang
  versions, libraries and assets are shared. Nothing is copied or migrated from
  an existing `.minecraft`. Several profiles can run at the same time, each
  with its own Play / Stop / Restart controls.
- **Version management**: releases, snapshots, old betas and old alphas with
  filter chips; change the Minecraft version, the mod loader or the loader
  build of an existing profile without recreating it.
- **Loaders**: Fabric, Forge and NeoForge installed from their official
  installers.
- **Mods**: Modrinth browser with explicit Minecraft-version and mod-loader
  filters that do not follow the selected profile, infinite scroll (pages are
  prefetched before you reach the bottom), multi-select batch install,
  per-profile browser state, installed mod names and icons resolved from
  Modrinth or straight from the jar files (works offline). Mod updates live in
  the profile pane, not in the browser.
- **Resource packs, shaders, datapacks and modpacks**: packs work on vanilla
  profiles; mods require a loader. Profile datapacks are copied into current
  worlds and synced before launch. Modpacks have their own page in the top bar,
  and `.mrpack`, CurseForge `.zip` and plain archives can be imported as new
  profiles.
- **Accounts**: Microsoft only (browser OAuth with PKCE), kept as a list you
  can reorder and switch between. Playing requires an account that owns
  Minecraft: Java Edition; ownership is checked through the official
  `entitlements/mcstore` endpoint. Each profile can also pin its own account in
  Profile settings; profiles left on the default use the active account.
- **Automatic Java**: the Mojang runtime matching the selected version is
  reused or downloaded on demand.
- **Profile tools**: duplicate, automatic and manual world backups, file
  verification, custom icon and banner (a new profile starts with the artwork
  of its Minecraft version), JVM arguments, mod compatibility/conflict checks,
  a live Minecraft log viewer (`logs/latest.log` of the selected profile),
  worlds and screenshots panes, Play / Stop / Restart. The screenshots pane
  shows live thumbnails, refreshes itself while it is open, previews a
  screenshot in a lightbox and copies it to the clipboard.
- **Files**: a built-in browser for the profile folder — view text files of any
  size, edit them, search by name and content, restore deleted items from the
  trash, and drag files or folders in.
- **Skins**: a 3D preview that turns left and right, the classic/slim model
  toggle, a built-in default skin, and a PNG chooser. The skin page has its own
  account picker. The chosen skin is applied to the picked Microsoft account.
- **Themes and languages**: three accent palettes picked in Settings — Mint
  (default), Soft orange and Indigo — recolour the buttons, highlights and
  glows. A dark/light colour mode (dark by default) switches the whole
  interface between black and white surfaces, and the interface language can be
  set to English or Russian without a restart (the choice is remembered).
- **Home / main menu**: the first tab shows a slowly panning blocky panorama,
  the builds ordered by their last launch, the recently played worlds of every
  profile and one large Play button for the default build. Clicking a build
  makes it the default without leaving the page. The background can be
  replaced in Settings with a still image (PNG, JPG/JFIF, WebP, BMP, AVIF),
  an animated GIF or an MP4/WebM clip. On Minecraft 1.20+ a
  world can be started straight into the game (Quick Play).
- **Custom window chrome**: the native frame is replaced by a title bar drawn
  by the page — the NEXI logo and name, minimize / maximize / close buttons,
  double-click to maximize, and native edge resizing.
- **Launcher log**: the launcher's own rotating diagnostic log is shown in
  Settings, with buttons to open the file or its folder.

### Requirements

- Windows 10 or 11 (x64)
- Microsoft Edge WebView2 Runtime (preinstalled on Windows 11; otherwise
  install the Evergreen runtime from Microsoft)
- Python 3.11+ to run from source (`tomllib` is used)

### Run from source

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python launcher.py
```

#### Tauri shell

The interface can also run in a [Tauri](https://tauri.app) window instead of
pywebview:

```powershell
cd tauri
cargo run              # from source: Rust shell + python -m nexi.tauri
.\tauri\build.ps1      # nexi-launcher.exe + frozen backend in _dist\tauri
```

`webui/` and the Python backend stay as they are: Rust starts the backend as a
sidecar, the loopback page gets the same `window.pywebview.api`, and window
controls, tray and restart are handled by Rust. What moved and what is still
open (auto-update, installer) is described in [`tauri/README.md`](tauri/README.md).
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
nexi/
  config.py               paths, shared directories and constants
  logging_setup.py        rotating log, stream redirection, crash hooks
  util.py                 small shared helpers
  net.py                  HTTP downloads from the Mojang CDN, network probe
  modrinth.py             Modrinth search and dependency helpers
  versions.py             version JSON, classpath and launch arguments
  java_runtime.py         Mojang Java runtime download and Java discovery
  instances.py            isolated profiles: files, mods, packs, icons
  banners.py              version artwork used as the default profile banner
  loaders.py              Fabric / Forge / NeoForge builds and installers
  vanilla.py              vanilla install and file verification
  modpacks.py             `.zip` / `.mrpack` import helpers
  media.py                loopback image/video server (previews, backgrounds)
  ms_auth.py              Microsoft OAuth and Minecraft services login
  skin_images.py          skin PNG handling and uploads
  app.py                  logging, window creation and the pywebview loop
  api/                    pywebview bridge, composed into `LauncherApi`
    base.py               bridge plumbing, settings and account storage
    profiles.py           profile selection, state and contents
    accounts.py           Microsoft account sign-in and tokens
    create.py             create / edit / import / verify profiles
    mods.py               mod install, update and uninstall
    content.py            content browser (mods, packs, shaders, worlds)
    loaders.py            loader installation endpoint
    skins.py              skin preview, picker and upload
    diagnostics.py        launcher and network log panels
    home.py               main menu data: recently played worlds
    background.py         GIF / MP4 / WebM Home background
    launch.py             game process lifecycle
    window.py             custom title bar window controls
webui/index.html          single-page UI
webui/style.css           design tokens and layout
webui/i18n.js             English/Russian interface dictionary and DOM translator
webui/app.js              UI logic, talks to Python via window.pywebview.api
build/Nexi Launcher.spec  single-file PyInstaller spec (bundles the webui folder)
build/Nexi App.spec       folder (onedir) spec used by the installer
build.ps1                 convenience build script for both variants
sign.ps1                  optional Authenticode signing for built executables
installer/installer.py    per-user setup and uninstaller (Tk UI, silent mode)
build_installer.ps1       builds both launcher variants and NEXILauncher-Setup.exe
```

Each module imports only what it needs; the bridge mixins are combined in
`nexi/api/__init__.py` as `class LauncherApi(BaseApi, ProfilesApi, ...)`, so
every public method is still exposed to the page exactly as before.

### Local data and privacy

Runtime files live in `%APPDATA%\nexi-launcher` (not next to the executable) and
are excluded from git:

- `settings.json` — preferences only: player, RAM, Java, theme, language;
- `accounts.json` — the account list and its Microsoft refresh tokens;
- `logs\launcher.log` — rotating diagnostic log;
- `skins\` — PNG skins picked in the Skins screen;
- `instances\` — every profile (its own mods, worlds, configs and game dir).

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

- Modrinth requests are made directly from Python; on networks where
  `api.modrinth.com` is blocked the browser shows a clear error instead of
  hanging.
- The launcher is Windows-only: it relies on WinForms/WebView2 through
  pywebview. File and folder pickers use the native Win32 common dialogs, so
  the app does not spawn hidden PowerShell processes.

### Contact

E-mail: [nexi-mc@mail.ru](mailto:nexi-mc@mail.ru) · [GitHub Issues](https://github.com/Whyiok/nexi-launcher/issues) · [Telegram](https://t.me/nexus_mcgg)

### License

[GPL-3.0](LICENSE) © 2026 Whyiok
