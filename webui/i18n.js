/* Interface translation.
 *
 * The markup and app.js are written in English. When the launcher language is
 * Russian, this module swaps every known English text node and attribute for
 * its Russian counterpart and keeps translating whatever the app renders
 * afterwards (it observes the DOM). Switching back restores the stored English
 * originals, so the dictionary never has to be applied twice.
 */
(function () {
  "use strict";

  const RU = {
    /* Shell and navigation */
    "launcher": "лаунчер",
    "Profiles": "Сборки",
    "New": "Новая",
    "Skins": "Скины",
    "Settings": "Настройки",
    "PROFILES": "СБОРКИ",
    "empty": "пусто",
    "No profiles yet": "Пока нет сборок",
    "A profile is an isolated game folder — its own worlds, mods and settings. Shared files stay in": "Сборка — это отдельная папка игры: свои миры, моды и настройки. Общие файлы остаются в",
    "Create the first profile": "Создать первую сборку",
    "Profile": "Сборка",
    "vanilla": "ванильная",
    "Play": "Играть",
    "Stop": "Остановить",
    "Restart": "Перезапустить",
    "Reload interface": "Перезагрузить интерфейс",
    "Mods": "Моды",
    "Resource packs": "Ресурспаки",
    "Shader packs": "Шейдеры",
    "Worlds": "Миры",
    "Screenshots": "Скриншоты",
    "Logs": "Логи",
    "Crash": "Сбой",
    "Error": "Ошибка",
    "Game crash": "Игра вылетела",
    "GAME CRASHED": "ИГРА ВЫЛЕТЕЛА",
    "WHY IT HAPPENED": "ПОЧЕМУ ЭТО СЛУЧИЛОСЬ",
    "WHAT TO DO": "ЧТО ДЕЛАТЬ",
    "REVIEW THE FIX": "ПРОВЕРКА ИСПРАВЛЕНИЙ",
    "Technical details": "Технические детали",
    "Open logs": "Открыть логи",
    "Apply selected": "Применить выбранное",
    "Applying the selected fixes…": "Применяем выбранные исправления…",
    "Applying fixes…": "Применяем исправления…",
    "Fixes applied": "Исправления применены",
    "Fix failed": "Не удалось исправить",
    "Move the mods folder aside": "Убрать папку модов в сторону",
    "Switch shaders off": "Отключить шейдеры",
    "Restore the newest world backup": "Восстановить последнюю копию мира",
    "Check and repair game files": "Проверить и починить файлы игры",
    "Reset graphics settings": "Сбросить настройки графики",
    "Stop forcing a custom Java": "Перестать использовать выбранную Java",
    "Check the Java runtime and game files": "Проверить Java и файлы игры",
    "Launcher error": "Ошибка лаунчера",
    "Dismiss": "Закрыть",
    "Dismiss notification": "Закрыть уведомление",
    "Show full": "Открыть полностью",
    "Show less": "Свернуть",
    "Done": "Готово",
    "Mod installed": "Мод установлен",
    "Resource pack installed": "Ресурспак установлен",
    "Shader pack installed": "Шейдер установлен",
    "Datapack installed": "Датапак установлен",
    "Modpack installed": "Модпак установлен",
    "Mod removed": "Мод удалён",
    "Resource pack removed": "Ресурспак удалён",
    "Shader pack removed": "Шейдер удалён",
    "Datapack removed": "Датапак удалён",
    "Modpack removed": "Модпак удалён",
    "Loader installed": "Загрузчик установлен",
    "Mod updated": "Мод обновлён",
    "Downloading mod…": "Скачиваем мод…",
    "Downloading mods…": "Скачиваем моды…",
    "Mods updated": "Моды обновлены",
    "Dependencies installed": "Зависимости установлены",
    "Resize sidebar": "Изменить ширину панели",
    "Resize details panel": "Изменить ширину панели",
    "Resize loader panel": "Изменить ширину панели",
    "Profile settings": "Настройки сборки",
    "Installed mods": "Установленные моды",
    "Update all": "Обновить все",
    "Check conflicts": "Проверить конфликты",
    "In development": "В разработке",
    "The Axi AI plugin is not finished yet.": "Плагин Axi AI ещё не доделан.",
    "Content install": "Установка контента",
    "mods installed": "модов установлено",
    "Fix": "Исправить",
    "Install dependencies": "Установить зависимости",
    "Change version": "Сменить версию",
    "Disable copies": "Отключить лишние",
    "Fix duplicates & loaders": "Исправить дубликаты и загрузчики",
    "Review auto-fix": "Проверить автопочинку",
    "Review the changes before applying them": "Сначала просмотрите изменения, потом применяйте",
    "Review changes": "Проверка изменений",
    "The launcher will not change anything until you press Apply changes.":
      "Лаунчер ничего не изменит, пока вы не нажмёте «Применить изменения».",
    "Building a fix plan…": "Составляем план исправлений…",
    "Applying changes…": "Применяем изменения…",
    "Changes applied": "Изменения применены",
    "Nothing to change automatically.": "Нечего менять автоматически.",
    "Could not build a fix plan.": "Не удалось составить план исправлений.",
    "Some changes failed.": "Часть изменений не удалась.",
    "Nothing to fix automatically.": "Нечего исправлять автоматически.",
    "No automatic changes.": "Автоматических изменений нет.",
    "Disable": "Отключить",
    "Disable mod": "Отключить мод",
    "Hide": "Скрыть",
    "Ignore": "Игнорировать",
    "Restore": "Вернуть",
    "Show or hide ignored conflicts": "Показать или скрыть игнорируемые конфликты",
    "Hide this conflict until you restore it": "Скрыть конфликт, пока вы его не вернёте",
    "Enable this mod": "Включить мод",
    "Disable this mod": "Отключить мод",
    "Update available": "Есть обновление",
    "Switch on dependency": "Включить зависимость",
    "switched off": "выключен",
    "Any version": "Любая версия",
    "Browse mods": "Обзор модов",
    "Open folder": "Открыть папку",
    "Browse packs": "Обзор ресурспаков",
    "Browse shaders": "Обзор шейдеров",
    "Browse datapacks": "Обзор датапаков",
    "Backup worlds": "Резервная копия миров",
    "Folder": "Папка",
    "Clear view": "Очистить",
    "Account": "Аккаунт",
    "Launcher default": "Как в настройках",
    "Memory": "Память",
    "Java arguments": "Аргументы Java",
    "Extra JVM arguments for this build, added after the memory flags. For example -XX:+UseG1GC -XX:+UnlockExperimentalVMOptions": "Дополнительные аргументы JVM для этой сборки, добавляются после объёма памяти. Например -XX:+UseG1GC -XX:+UnlockExperimentalVMOptions",
    "Java arguments saved.": "Аргументы Java сохранены.",
    "Back up worlds before each launch": "Резервная копия миров перед каждым запуском",
    "Worlds are backed up before each launch.": "Миры копируются перед каждым запуском.",
    "Automatic backups are off.": "Автоматические копии выключены.",
    "Java arguments cleared.": "Аргументы Java очищены.",
    "Could not save Java arguments.": "Не удалось сохранить аргументы Java.",
    "Used when this profile starts the game": "Используется при запуске этой сборки",
    "Java": "Java",
    "Downloaded automatically": "Загружается автоматически",
    "Automatic": "Автоматически",
    "Version": "Версия",
    "CHANGE VERSION": "СМЕНИТЬ ВЕРСИЮ",
    "Minecraft": "Minecraft",
    "Mod loader": "Загрузчик модов",
    "No loader (vanilla)": "Без загрузчика (ванильная)",
    "Loader version": "Версия загрузчика",
    "Apply changes": "Применить изменения",
    "Icon": "Иконка",
    "Set icon": "Выбрать иконку",
    "Banner": "Фон сборки",
    "Set banner": "Выбрать фон",
    "PNG, JPG, WEBP, GIF, MP4 or WebM shown at the top of this build": "PNG, JPG, WEBP, GIF, MP4 или WebM в верхней части сборки",
    "Build banner updated.": "Фон сборки обновлён.",
    "Build banner removed.": "Фон сборки убран.",
    "Choose a PNG, JPG, WEBP, GIF, MP4 or WebM file.": "Выберите файл PNG, JPG, WEBP, GIF, MP4 или WebM.",
    "That image is larger than 20 MB.": "Изображение больше 20 МБ.",
    "That video is larger than 50 MB.": "Видео больше 50 МБ.",
    "That file no longer exists.": "Этот файл больше не существует.",
    "Remove": "Удалить",
    "Game folder": "Папка игры",
    "Open": "Открыть",
    "Edit profile": "Изменить сборку",
    "All settings": "Все настройки",
    "MANAGE BUILD": "УПРАВЛЕНИЕ СБОРКОЙ",
    "Delete profile": "Удалить сборку",
    "New profile": "Новая сборка",
    "Pick any Minecraft version — missing files are downloaded from Mojang.": "Выберите любую версию Minecraft — недостающие файлы загрузятся с Mojang.",
    "PROFILE NAME": "НАЗВАНИЕ СБОРКИ",
    "MINECRAFT VERSION": "ВЕРСИЯ MINECRAFT",
    "Refresh": "Обновить",
    "Show all versions": "Показать все версии",
    "Releases only": "Только релизы",
    "Releases": "Релизы",
    "Snapshots": "Снимки",
    "Old betas": "Старые беты",
    "Old alphas": "Старые альфы",
    "MOD LOADER": "ЗАГРУЗЧИК МОДОВ",
    "None": "Нет",
    "LOG": "ЛОГ",
    "Clear": "Очистить",
    "Pick a version to begin.": "Выберите версию, чтобы начать.",
    "Create profile": "Создать сборку",
    "Cancel": "Отмена",
    "Save changes": "Сохранить изменения",
    "Search Modrinth by name.": "Поиск по Modrinth по названию.",
    "Paste a CurseForge link, ID or exact slug": "Вставьте ссылку, ID или точный слаг CurseForge",
    "Search CurseForge mods by name": "Поиск модов CurseForge по названию",
    "Search CurseForge resource packs by name": "Поиск ресурспаков CurseForge по названию",
    "Search CurseForge shaders by name": "Поиск шейдеров CurseForge по названию",
    "Search CurseForge modpacks by name": "Поиск модпаков CurseForge по названию",
    "Open mods folder": "Открыть папку модов",
    "Open resource packs": "Открыть ресурспаки",
    "Open shaders": "Открыть шейдеры",
    "Open datapacks": "Открыть датапаки",
    "Installs as a new build in Profiles.":
      "Устанавливается как новая сборка в разделе «Сборки».",
    "Select a build to choose where it installs.":
      "Выберите сборку, чтобы указать, куда устанавливать.",
    "Installs as a new build": "Устанавливается как новая сборка",
    "Install as a new build": "Установить как новую сборку",
    "Select a build before installing.": "Сначала выберите сборку.",
    "Shaders": "Шейдеры",
    "Datapacks": "Датапаки",
    "Modpacks": "Модпаки",
    "Any": "Любой",
    "Any loader": "Любой загрузчик",
    "Loader": "Загрузчик",
    "mod": "мод",
    "resource pack": "ресурспак",
    "shader pack": "шейдер",
    "datapack": "датапак",
    "modpack": "модпак",
    "Search": "Найти",
    "Select a mod": "Выберите мод",
    "Select a resource pack": "Выберите ресурспак",
    "Select a shader pack": "Выберите шейдерпак",
    "Select a datapack": "Выберите датапак",
    "Select a modpack": "Выберите модпак",
    "Install": "Установить",
    "Uninstall": "Удалить",
    "Update": "Обновить",
    "Choose version": "Выбрать версию",
    "Update this mod": "Обновить этот мод",
    "Add profile": "Добавить сборку",
    "Select a profile to install a loader.": "Выберите сборку, чтобы установить загрузчик.",
    "Refresh builds": "Обновить сборки",
    "BUILDS": "СБОРКИ",
    /* Home — the main menu screen */
    "Home": "Главная",
    "MAIN MENU": "ГЛАВНОЕ МЕНЮ",
    "0 min": "0 мин",
    "< 1 min": "меньше минуты",
    "RECENT WORLDS": "НЕДАВНИЕ МИРЫ",
    "New build": "Новая сборка",
    "No recent worlds yet.": "Пока нет недавних миров.",
    "Create a profile to get started.": "Создайте сборку, чтобы начать.",
    "3D map": "3D-карта",
    "Zoom in": "Приблизить",
    "Zoom out": "Отдалить",
    "Fit the map": "По размеру",
    "Close the map": "Закрыть карту",
    "Beta · the 3D view may show visual glitches and unfinished details.":
      "Бета · в 3D-виде возможны визуальные баги и недоработки.",
    "Nexi is in beta. Screens, the 3D world map and some features are still being finished, so visual bugs, missing details and rough edges are expected. The map only reads your world — it never changes it.":
      "Nexi в бете. Экраны, 3D-карта мира и часть функций ещё дорабатываются, поэтому возможны визуальные баги, недостающие детали и шероховатости. Карта только читает мир и ничего в нём не меняет.",
    "ABOUT NEXI": "О NEXI",
    "Beta": "Бета",
    "Building the 3D view…": "Строим 3D-вид…",
    "Reading the world…": "Читаем мир…",
    "Rendering a fallback view…": "Готовим запасной вид…",
    "This world has no generated terrain yet.":
      "В этом мире ещё нет сгенерированного ландшафта.",
    "Could not read this world's region files.":
      "Не удалось прочитать файлы регионов этого мира.",
    "Could not read this world.": "Не удалось прочитать этот мир.",
    "Play this build": "Играть в эту сборку",
    "Play this world": "Играть в этот мир",
    "Join this server": "Зайти на этот сервер",
    "Join": "Зайти",
    "Select this world, then press Play": "Выберите мир, затем нажмите «Играть»",
    "Select this server, then press Play": "Выберите сервер, затем нажмите «Играть»",
    "Selected — press Play to continue": "Выбрано — нажмите «Играть», чтобы продолжить",
    "Selected — press Play to join": "Выбрано — нажмите «Играть», чтобы зайти",
    "Stop the game": "Остановить игру",
    "This profile is already running.": "Эта сборка уже запущена.",
    "Pick a loader build.": "Выберите сборку загрузчика.",
    "Install loader": "Установить загрузчик",
    "Search mods by name": "Поиск модов по названию",
    "Search resource packs by name": "Поиск ресурспаков по названию",
    "Search shaders by name": "Поиск шейдеров по названию",
    "Search modpacks by name": "Поиск модпаков по названию",
    "Search Modrinth to find mods for this profile.": "Найдите моды для этой сборки в Modrinth.",
    "Search Modrinth to find resource packs for this profile.": "Найдите ресурспаки для этой сборки в Modrinth.",
    "Search Modrinth to find shaders for this profile.": "Найдите шейдеры для этой сборки в Modrinth.",
    "Search Modrinth to find a modpack — it installs as a new profile.": "Найдите модпак в Modrinth — он установится как новая сборка.",
    "Modrinth · modpacks · installs as a new profile": "Modrinth · модпаки · устанавливаются как новая сборка",
    "Search CurseForge to find mods for this profile.": "Найдите моды для этой сборки в CurseForge.",
    "Search CurseForge to find resource packs for this profile.": "Найдите ресурспаки для этой сборки в CurseForge.",
    "Search CurseForge to find shaders for this profile.": "Найдите шейдеры для этой сборки в CurseForge.",
    "Search CurseForge to find a modpack — it installs as a new profile.": "Найдите модпак в CurseForge — он установится как новая сборка.",
    "Paste a CurseForge project link or exact slug, or add an API key in Settings → Network.": "Вставьте ссылку на проект CurseForge или точный слаг либо добавьте API-ключ в «Настройки → Сеть».",
    "No builds loaded.": "Сборки не загружены.",
    "No loader — vanilla profile.": "Без загрузчика — ванильная сборка.",
    "Pick a loader above.": "Выберите загрузчик выше.",
    "Pick a loader build, or set the loader to None.": "Выберите сборку загрузчика или укажите «Нет».",
    "Choose a mod loader first.": "Сначала выберите загрузчик модов.",
    "Vanilla profile — no mod loader will be installed.": "Ванильная сборка — загрузчик модов не устанавливается.",
    "Nothing matches — clear the search or enable more types.": "Ничего не найдено — очистите поиск или включите другие типы.",
    "Nothing matches — clear the search or show all versions.": "Ничего не найдено — очистите поиск или покажите все версии.",
    "No versions match the search.": "По запросу версий не найдено.",
    "No versions found — refresh the list.": "Версии не найдены — обновите список.",
    "No versions match the selected types.": "Нет версий выбранных типов.",
    "Refreshing the Mojang version list…": "Обновляем список версий Mojang…",
    "Loading the Minecraft version list from Mojang…": "Загружаем список версий Minecraft с Mojang…",
    "Scroll for more": "Прокрутите, чтобы увидеть больше",
    "Add to the batch": "Добавить в набор",
    "Loading…": "Загрузка…",
    "Reading the profile folder…": "Читаем папку сборки…",
    "No mods yet. Use Browse mods to install one.": "Модов пока нет. Нажмите «Обзор модов», чтобы установить.",
    "No resource packs installed.": "Ресурспаки не установлены.",
    "No shader packs installed.": "Шейдеры не установлены.",
    "No worlds yet. Drop a world above or start the game to create one.": "Миров пока нет. Перетащите мир выше или запустите игру, чтобы создать его.",    "No screenshots yet. Press F2 in game to take one.": "Скриншотов пока нет. Нажмите F2 в игре.",
    "Open the world folder": "Открыть папку мира",
    "Copy": "Копировать",
    "Open file": "Открыть файл",
    "Close": "Закрыть",
    "Minimize": "Свернуть",
    "Maximize": "Развернуть",
    "Restore": "Восстановить",
    "Copy screenshot": "Копировать скриншот",
    "Previous screenshot": "Предыдущий скриншот",
    "Next screenshot": "Следующий скриншот",
    "Reset zoom": "Сбросить масштаб",
    "Screenshot preview": "Просмотр скриншота",
    "Screenshot copied to the clipboard.": "Скриншот скопирован в буфер обмена.",
    "Could not copy the screenshot.": "Не удалось скопировать скриншот.",
    "That screenshot is not valid.": "Некорректный скриншот.",
    "That screenshot no longer exists.": "Этот скриншот больше не существует.",
    "untracked": "без учёта",
    "Change": "Сменить",
    "MOD VERSION": "ВЕРСИЯ МОДА",
    "Change mod version": "Смена версии мода",
    "No versions to show.": "Нет версий для показа.",
    "installed": "установлена",
    "release": "релиз",
    "beta": "бета",
    "alpha": "альфа",
    "Loading versions…": "Загружаем версии…",
    "No compatible versions were found.": "Совместимых версий не найдено.",
    "Could not read the version list.": "Не удалось получить список версий.",
    "This file is not linked to Modrinth or CurseForge, so the launcher cannot list its versions. Install the mod from Browse mods first, then its versions can be switched here.": "Этот файл не связан с Modrinth или CurseForge, поэтому лаунчер не может показать его версии. Сначала установите мод через «Обзор модов», после этого здесь можно будет менять версию.",
    "Version changed.": "Версия изменена.",
    "Mod version changed.": "Версия мода изменена.",
    "This profile is already running.": "Эта сборка уже запущена.",
    "Starting…": "Запуск…",
    "Confirm delete": "Подтвердите удаление",
    "Delete": "Удалить",
    "Change the name, Minecraft version or mod loader. Worlds, mods and configs stay in place.": "Измените название, версию Minecraft или загрузчик модов. Миры, моды и конфиги останутся на месте.",

    /* Accounts */
    "Account and Minecraft launch options. Changes are saved automatically.": "Аккаунт и параметры запуска Minecraft. Изменения сохраняются автоматически.",
    "Sign in, pick the account this launcher plays with, and change your skin. Changes are saved automatically.": "Войдите, выберите аккаунт, с которым играет лаунчер, и смените скин. Изменения сохраняются автоматически.",
    "Accounts, Minecraft launch options, appearance, plugins and the launcher itself. Changes are saved automatically.": "Аккаунты, параметры запуска Minecraft, оформление, плагины и сам лаунчер. Изменения сохраняются автоматически.",
    "Account and skin": "Аккаунт и скин",
    "Shared folder": "Общая папка",
    "ACCOUNT": "АККАУНТ",
    "ACCOUNTS": "АККАУНТЫ",
    "Drag an account with the mouse to change its order.": "Перетаскивайте аккаунт мышью, чтобы изменить порядок.",
    "Drag an account to change its order.": "Перетаскивайте аккаунт, чтобы изменить порядок.",
    "Add Microsoft account": "Добавить аккаунт Microsoft",
    "Sign in to play with another account": "Войдите, чтобы играть с другим аккаунтом",
    "Current look": "Текущий вид",
    "No accounts yet": "Аккаунтов пока нет",
    "Add a Microsoft account below to start playing.": "Добавьте аккаунт Microsoft ниже, чтобы начать играть.",
    "ADD ACCOUNT": "ДОБАВИТЬ АККАУНТ",
    "Microsoft": "Microsoft",
    "Not signed in": "Вход не выполнен",
    "Sign in to add a Microsoft account. You can add more than one and switch between them at any time.": "Войдите, чтобы добавить аккаунт Microsoft. Аккаунтов может быть несколько — переключайтесь между ними в любое время.",
    "Sign in": "Войти",
    "Sign in with Microsoft": "Войти через Microsoft",
    "Accounts": "Аккаунты",
    "Other accounts": "Другие аккаунты",
    "Add account": "Добавить аккаунт",
    "Manage accounts": "Управление аккаунтами",
    "Active account": "Активный аккаунт",
    "Sign in to play with a Microsoft account.": "Войдите, чтобы играть с аккаунтом Microsoft.",
    "No accounts yet.": "Аккаунтов пока нет.",
    "Skin library": "Библиотека скинов",
    "Change skin": "Изменить скин",
    "Pick a skin and cape for the account, then apply them.": "Выберите скин и плащ для аккаунта, затем примените их.",
    "CAPES": "ПЛАЩИ",
    "Choose a skin": "Выбор скина",
    "Saved skins": "Сохранённые скины",
    "Standard skins": "Стандартные скины",
    "Preview your skin, drag the model to rotate it, and pick another one from the library.": "Посмотрите свой скин, покрутите модель мышью или выберите другой из библиотеки.",
    "Add skin": "Добавить скин",
    "Choose a PNG": "Выберите PNG",
    "Drop it here": "Перетащите сюда",
    "Skin saved.": "Скин сохранён.",
    "Could not save that skin.": "Не удалось сохранить этот скин.",
    "Could not read that image.": "Не удалось прочитать изображение.",
    "Edit": "Изменить",
    "Skin settings": "Настройка скина",
    "Texture": "Текстура",
    "Replace texture": "Заменить текстуру",
    "Arms": "Руки",
    "Wide": "Широкие",
    "Slim": "Тонкие",
    "Cape": "Плащ",
    "Capes": "Плащи",
    "None": "Нет",
    "Model": "Модель",
    "Only the capes owned by the account can be enabled.": "Можно включить только плащи, которыми владеет аккаунт.",
    "Choose a cape to enable it, or None to hide it.": "Выберите плащ, чтобы включить его, или «Нет», чтобы скрыть.",
    "This account does not own any capes.": "У этого аккаунта нет плащей.",
    "Sign in with a Microsoft account to change the cape.": "Войдите в аккаунт Microsoft, чтобы менять плащ.",
    "Enabling the cape…": "Включаем плащ…",
    "Hiding the cape…": "Скрываем плащ…",
    "Cape updated.": "Плащ изменён.",
    "Cape hidden.": "Плащ скрыт.",
    "Could not change the cape.": "Не удалось изменить плащ.",
    "Could not load the capes.": "Не удалось загрузить плащи.",
    "Loading the capes…": "Загружаем плащи…",
    "This account does not own that cape.": "У этого аккаунта нет такого плаща.",
    "Minecraft is rate-limiting requests right now. Wait a minute and try again.": "Minecraft сейчас ограничивает частоту запросов. Подождите минуту и попробуйте снова.",
    "Pick a saved or standard skin, then apply it to the account.": "Выберите сохранённый или стандартный скин и примените его к аккаунту.",
    "Save skin": "Сохранить скин",
    "Minecraft: Java Edition needs the Microsoft account that owns the game.": "Для Minecraft: Java Edition нужен аккаунт Microsoft, на котором куплена игра.",
    "A browser window will open. Finish signing in there and come back.": "Откроется окно браузера. Завершите вход там и вернитесь сюда.",
    "Finish signing in in the browser window that just opened. If it did not open, visit": "Завершите вход в только что открывшемся окне браузера. Если оно не открылось, перейдите на",
    "Save": "Сохранить",
    "Copy the": "Скопируйте",
    ", set": ", установите",
    "to": "в",
    "Press": "Нажмите",
    "Add": "Добавить",
    "No accounts yet — add one below.": "Аккаунтов пока нет — добавьте ниже.",
    "Microsoft account": "Аккаунт Microsoft",
    "Sign in with your Nexi account": "Войдите в аккаунт Nexi",
    "Use the Nexi ID, e-mail or @username of your account on the Nexi site.": "Введите Nexi ID, email или @имя пользователя вашего аккаунта на сайте Nexi.",
    "NEXI ID, E-MAIL OR @USERNAME": "NEXI ID, EMAIL ИЛИ @ИМЯ ПОЛЬЗОВАТЕЛЯ",
    "A 6-digit code arrives by e-mail and confirms the sign-in. The password goes only to the Nexi site and is never stored.": "На почту придёт 6-значный код для подтверждения. Пароль отправляется только на сайт Nexi и не сохраняется.",
    "Sign in through the site": "Войти через сайт",
    "“Sign in through the site” opens the Nexi site in your browser — nothing to type in the launcher.": "«Войти через сайт» откроет сайт Nexi в браузере — в лаунчере ничего вводить не нужно.",
    "We sent a code to your e-mail.": "Мы отправили код на вашу почту.",
    "CODE FROM THE E-MAIL": "КОД ИЗ ПИСЬМА",
    "Confirm": "Подтвердить",
    "Nexi account": "Аккаунт Nexi",
    "Minecraft account": "Аккаунт Minecraft",
    "Minecraft nickname": "Ник в Minecraft",
    "Link": "Привязать",
    "Unlink": "Отвязать",
    "NEXI SITE": "САЙТ NEXI",
    "signed in": "вход выполнен",
    "not signed in": "вход не выполнен",
    "Change linked account": "Сменить аккаунт",
    "The Minecraft account linked to your Nexi profile on the site. Microsoft nicknames are verified by the site before they are saved.": "Minecraft-аккаунт, привязанный к вашему профилю Nexi на сайте. Ники Microsoft проверяются сайтом перед сохранением.",
    "Refresh profile": "Обновить профиль",
    "Sign out": "Выйти",
    "Advanced: Nexi site address": "Дополнительно: адрес сайта Nexi",
    "SITE ADDRESS": "АДРЕС САЙТА",
    "Used for Nexi sign-in and profile sync. The default 192.168.0.32:5000 works for every launcher in the local network; change it if the site runs elsewhere.": "Используется для входа через Nexi и синхронизации профиля. Адрес по умолчанию 192.168.0.32:5000 подходит для всех лаунчеров в локальной сети; измените его, если сайт работает в другом месте.",
    "Enter your Nexi ID and password.": "Введите Nexi ID и пароль.",
    "Sending the sign-in code…": "Отправляем код для входа…",
    "Enter the code from the e-mail.": "Введите код из письма.",
    "Could not confirm the code.": "Не удалось подтвердить код.",
    "Nexi sign-in cancelled.": "Вход через Nexi отменён.",
    "Could not sign out of Nexi.": "Не удалось выйти из аккаунта Nexi.",
    "Signed out of Nexi.": "Вы вышли из аккаунта Nexi.",
    "Could not refresh the Nexi profile.": "Не удалось обновить профиль Nexi.",
    "Nexi profile refreshed.": "Профиль Nexi обновлён.",
    "Profile on the Nexi site": "Профиль на сайте Nexi",
    "The Nexi site is not running.": "Сайт Nexi не запущен.",
    "Open your profile on the Nexi site": "Открыть профиль на сайте Nexi",
    "Sign in with Nexi to open your site profile": "Войдите через Nexi, чтобы открыть профиль на сайте",
    "Could not open the site profile.": "Не удалось открыть профиль на сайте.",
    "Sign in with your Nexi account first.": "Сначала войдите в аккаунт Nexi.",
    "Could not read the Nexi profile.": "Не удалось прочитать профиль Nexi.",
    "Could not find this profile on the Nexi site.": "Не удалось найти этот профиль на сайте Nexi.",
    "Friends": "Друзья",
    "Your Nexi friends, friend requests and who is playing right now.": "Друзья в Nexi, заявки в друзья и кто сейчас играет.",
    "My profile": "Мой профиль",
    "Sign in to Nexi": "Войти в Nexi",
    "Sign in with your browser to see friends, requests and who is online.": "Войдите через браузер, чтобы видеть друзей, заявки и кто сейчас играет.",
    "FRIENDS": "ДРУЗЬЯ",
    "Clans": "Кланы",
    "CLANS": "КЛАНЫ",
    "Work in progress": "Работа в процессе",
    "Clans are still being built — rosters, chat and shared builds will live here.": "Кланы ещё в разработке — здесь появятся состав, чат и общие сборки.",
    "Shared with friends": "Общие с друзьями",
    "Shared builds": "Общие сборки",
    "Sign in to see shared builds from friends.": "Войдите, чтобы видеть сборки, которыми поделились друзья.",
    "No shared builds yet.": "Общих сборок пока нет.",
    "Game is running": "Игра запущена",
    "Preparing the game…": "Подготавливаем игру…",
    "Friends live on the Nexi site. The launcher opens the site in your browser — sign in there, and this window finishes the sign-in automatically.": "Друзья живут на сайте Nexi. Лаунчер откроет сайт в браузере — войдите там, и это окно завершит вход автоматически.",
    "FRIEND REQUESTS": "ЗАЯВКИ В ДРУЗЬЯ",
    "No friends yet. Add people on the Nexi site and they will appear here.": "Друзей пока нет. Добавьте людей на сайте Nexi — они появятся здесь.",
    "Accept": "Принять",
    "Decline": "Отклонить",
    "Request sent": "Заявка отправлена",
    "Online": "В игре",
    "Minecraft not linked": "Minecraft не привязан",
    "Could not load friends.": "Не удалось загрузить друзей.",
    "Waiting for you to sign in in the browser…": "Ждём входа в браузере…",
    "Could not start browser sign-in.": "Не удалось начать вход через браузер.",
    "Waiting for Nexi sign-in in the browser…": "Ждём входа в Nexi в браузере…",
    "Friend request accepted.": "Заявка принята.",
    "Friend request declined.": "Заявка отклонена.",
    "Could not update the friend request.": "Не удалось обновить заявку в друзья.",
    "That friend request is invalid.": "Некорректная заявка в друзья.",
    /* Shared builds */
    "SHARED BUILD": "ОБЩАЯ СБОРКА",
    "SHARED BUILDS": "ОБЩИЕ СБОРКИ",
    "Share this build with friends: the Minecraft version, loader and exact mods stay in sync. Worlds and screenshots stay yours.": "Поделитесь сборкой с друзьями: версия Minecraft, загрузчик и точные версии модов будут совпадать. Миры и скриншоты остаются у каждого свои.",
    "Sign in to Nexi from the Friends panel on the main menu to share this build.": "Войдите в Nexi в панели друзей в главном меню, чтобы делиться этой сборкой.",
    "Friends you add receive the same version, loader and exact mods. Worlds and screenshots stay personal.": "Добавленные друзья получают ту же версию, загрузчик и точные моды. Миры и скриншоты остаются личными.",
    "This build follows your friend — new mods and versions arrive automatically. Your worlds and screenshots are kept.": "Эта сборка следует за другом — новые моды и версии приходят автоматически. Миры и скриншоты сохраняются.",
    "Build name": "Название сборки",
    "Short description (optional)": "Короткое описание (необязательно)",
    "Publish to friends": "Опубликовать для друзей",
    "Sync now": "Синхронизировать",
    "Stop sharing": "Прекратить делиться",
    "Stop following": "Перестать следовать",
    "Click again to confirm": "Нажмите ещё раз для подтверждения",
    "Owner": "Автор",
    "Deleted": "Удалена",
    "In build": "В сборке",
    "FRIENDS IN THIS BUILD": "ДРУЗЬЯ В СБОРКЕ",
    "Add friends on the Nexi site — then you can include them here.": "Сначала добавьте друзей на сайте Nexi — потом их можно будет включить сюда.",
    "The owner deleted this shared build.": "Автор удалил эту общую сборку.",
    "The owner deleted this build. You can keep the files or stop following it.": "Автор удалил сборку. Можно оставить файлы или перестать следовать.",
    "Friend added to the shared build.": "Друг добавлен в общую сборку.",
    "Friend removed from the shared build.": "Друг убран из общей сборки.",
    "The shared build was deleted — friends keep their files but stop receiving updates.": "Общая сборка удалена — у друзей останутся файлы, но обновления прекратятся.",
    "Browser sign-in is already waiting.": "Вход через браузер уже ожидает завершения.",
    "Browser sign-in timed out. Try again.": "Время входа через браузер истекло. Попробуйте снова.",
    "Sign-in state mismatch. Try again.": "Проверка входа не совпала. Попробуйте снова.",
    "Browser sign-in failed.": "Не удалось войти через браузер.",
    "The Nexi site returned no sign-in token.": "Сайт Nexi не вернул токен входа.",
    "The Nexi site returned no account token.": "Сайт Nexi не вернул токен аккаунта.",
    "Type the Minecraft nickname.": "Введите ник в Minecraft.",
    "Could not link the Minecraft account.": "Не удалось привязать Minecraft-аккаунт.",
    "Minecraft account linked.": "Minecraft-аккаунт привязан.",
    "Could not unlink the Minecraft account.": "Не удалось отвязать Minecraft-аккаунт.",
    "Minecraft link removed.": "Привязка Minecraft удалена.",
    "Could not save the Nexi site address.": "Не удалось сохранить адрес сайта Nexi.",
    "Nexi site address saved.": "Адрес сайта Nexi сохранён.",
    "Active": "Активный",
    "Use": "Использовать",

    /* Settings tabs and per-profile game defaults */
    "Settings sections": "Разделы настроек",
    "Accounts": "Аккаунты",
    "Game": "Игра",
    "Appearance": "Оформление",
    "Network": "Сеть",
    "Launcher": "Лаунчер",
    "Plugins": "Плагины",
    "SKIN": "СКИН",
    "GAME DEFAULTS": "НАСТРОЙКИ ИГРЫ",
    "Saved for the selected build. Choose whether to apply these values automatically when it launches.": "Сохраняются для выбранной сборки. Выберите, применять ли эти значения автоматически при запуске.",
    "GUI SCALE": "МАСШТАБ ИНТЕРФЕЙСА",
    "PARTICLES": "ЧАСТИЦЫ",
    "FPS LIMIT": "ЛИМИТ FPS",
    "FOV": "FOV",
    "RENDER DISTANCE": "ДАЛЬНОСТЬ ПРОРИСОВКИ",
    "BRIGHTNESS": "ЯРКОСТЬ",
    "MOUSE SENSITIVITY": "ЧУВСТВИТЕЛЬНОСТЬ МЫШИ",
    "GAME LANGUAGE": "ЯЗЫК ИГРЫ",
    "English": "Английский",
    "Русский": "Русский",
    "Auto": "Авто",
    "All": "Все",
    "Errors": "Ошибки",
    "Warnings": "Предупреждения",
    "Decreased": "Меньше",
    "Minimal": "Минимум",
    "Unlimited": "Без ограничения",
    "Field of view": "Угол обзора",
    "Render distance": "Дальность прорисовки",
    "Brightness": "Яркость",
    "Apply these settings when this build launches": "Применять эти настройки при запуске сборки",
    "Off: keep the options already set inside Minecraft.": "Выключено: оставить настройки, уже заданные в Minecraft.",
    "“Apply now” writes these values immediately, even when automatic application is off.": "«Применить сейчас» сразу записывает эти значения, даже если автоприменение выключено.",
    "Apply now": "Применить сейчас",
    "No profile selected": "Сборка не выбрана",
    "Select a profile first.": "Сначала выберите сборку.",
    "Game defaults saved.": "Настройки игры сохранены.",
    "Game defaults written to options.txt.": "Настройки игры записаны в options.txt.",
    "Could not save game defaults.": "Не удалось сохранить настройки игры.",
    "Could not write options.txt.": "Не удалось записать options.txt.",

    /* Settings */
    "Memory for new profiles": "Память для новых сборок",
    "Every new profile starts with this much RAM.": "Каждая новая сборка стартует с этим объёмом ОЗУ.",
    "Memory for this profile": "Память для этой сборки",
    "Select a profile to change its memory.": "Выберите сборку, чтобы изменить её память.",
    "JAVA EXECUTABLE": "JAVA: ИСПОЛНЯЕМЫЙ ФАЙЛ",
    "Browse…": "Обзор…",
    "Leave empty — the launcher downloads the Java runtime each version needs.": "Оставьте пустым — лаунчер скачает нужную версию Java.",
    "Use automatic": "Автоматически",
    "APPEARANCE": "ОФОРМЛЕНИЕ",
    "Mint": "Мята",
    "#6EE7B7 · default": "#6EE7B7 · по умолчанию",
    "#F8FAFC · default": "#F8FAFC — по умолчанию",
    "Soft orange": "Мягкий оранжевый",
    "Indigo": "Индиго",
    "White": "Белый",
    "Red": "Красный",
    "Yellow": "Жёлтый",
    "Your colour": "Ваш цвет",
    "Accent colour of the whole launcher — buttons, highlights, glows and the skin viewer ambience.": "Акцентный цвет всего лаунчера — кнопки, выделения, свечение и фон просмотра скина.",
    "DESIGN": "ДИЗАЙН",
    "Design": "Дизайн",
    "Launcher design": "Дизайн лаунчера",
    "Classic look": "Классический вид",
    "M3 Expressive": "M3 Expressive",
    "Nexi’s original compact look": "Исходный компактный вид Nexi",
    "Google’s expressive colour and springy shapes": "Выразительный цвет и упругие формы Google",
    "Classic keeps the launcher’s original sharp, compact surfaces. M3 Expressive restyles the whole interface with Google’s vibrant tonal colour, soft shapes and springy motion.": "Classic сохраняет исходные острые и компактные поверхности лаунчера. M3 Expressive полностью меняет интерфейс: яркие тональные цвета, мягкие формы и пружинные анимации Google.",
    "M3 Expressive is a work in progress — some screens may show visual bugs and unfinished details.": "M3 Expressive ещё в разработке — на некоторых экранах возможны визуальные баги и незавершённые детали.",
    "Could not save the design.": "Не удалось сохранить дизайн.",
    "Design: Classic look.": "Дизайн: классический вид.",
    "Design: M3 Expressive.": "Дизайн: M3 Expressive.",
    "Colour mode": "Цветовая тема",
    "Dark is the default; light switches to white surfaces.": "Тёмная используется по умолчанию; светлая делает фон белым.",
    "Snowfall": "Снег",
    "Snow across the whole launcher. Turn it off for a calmer look.": "Снег по всему лаунчеру. Выключите его, если хотите более спокойный вид.",
    "On": "Вкл.",
    "Off": "Выкл.",
    "Could not save the snowfall.": "Не удалось сохранить настройку снега.",
    "Snowfall: on.": "Снег: включён.",
    "Snowfall: off.": "Снег: выключен.",
    "Top bar logo": "Логотип в шапке",
    "Show the Nexi logo and wordmark in the top bar. Turn it off for a clean bar.": "Показывать логотип Nexi и надпись NEXI в верхней панели. Выключите, чтобы панель была чистой.",
    "Top bar brand: hidden.": "Логотип в шапке: скрыт.",
    "Top bar brand: shown.": "Логотип в шапке: показан.",
    "Could not save the top bar brand.": "Не удалось сохранить настройку логотипа в шапке.",
    "Dark": "Тёмная",
    "Light": "Светлая",
    "Language": "Язык",
    "Interface language. Changes apply right away.": "Язык интерфейса. Изменения применяются сразу.",
    "Tab position": "Положение вкладок",
    "Top keeps the horizontal tab bar. Left moves the main tabs into the builds rail, with your account at the bottom.": "«Сверху» — обычная горизонтальная панель вкладок. «Слева» — вкладки переезжают в колонку сборок, а аккаунт закрепляется в самом низу.",
    "Builds panel": "Панель сборок",
    "Keep builds in the left rail, or show them inside the Profiles tab for a cleaner sidebar.": "Оставить сборки в левой колонке или перенести их внутрь вкладки «Сборки», чтобы боковая панель была чище.",
    "Sidebar": "В панели",
    "Unknown builds position.": "Неизвестное положение панели сборок.",
    "Could not save the builds panel.": "Не удалось сохранить положение панели сборок.",
    "Builds moved into the Profiles tab.": "Сборки перенесены во вкладку «Сборки».",
    "Build header": "Шапка сборки",
    "Show the selected build's card (icon, name, Play and build actions) on the right side of the build page, or keep the wide banner above the tabs.": "Показывать карточку выбранной сборки (иконка, название, Play и действия) справа на странице сборки или оставить широкую шапку над вкладками.",
    "Right": "Справа",
    "Unknown build header position.": "Неизвестное положение шапки сборки.",
    "Could not save the build header position.": "Не удалось сохранить положение шапки сборки.",
    "Build header moved to the right side.": "Шапка сборки перенесена вправо.",
    "Build header is back on top.": "Шапка сборки возвращена наверх.",
    "More actions": "Ещё",
    "Build actions": "Действия со сборкой",
    "INTERFACE": "ИНТЕРФЕЙС",
    "Arrange your launcher": "Настрой интерфейс под себя",
    "Choose where tabs, builds and the build card live. Everything can be changed later in Settings → Appearance.": "Выбери, где находятся вкладки, сборки и карточка сборки. Всё это можно изменить позже в «Настройки → Внешний вид».",
    "TABS": "ВКЛАДКИ",
    "Top bar": "Верхняя панель",
    "Tabs across the top": "Вкладки сверху",
    "Left rail": "Левая панель",
    "Tabs in the sidebar": "Вкладки в сайдбаре",
    "BUILDS": "СБОРКИ",
    "In the sidebar": "В сайдбаре",
    "Builds live in the left rail": "Сборки в левой панели",
    "Inside Profiles": "Внутри «Сборок»",
    "Builds take over the Profiles tab": "Сборки внутри вкладки «Сборки»",
    "BUILD CARD": "КАРТОЧКА СБОРКИ",
    "Top banner": "Шапка сверху",
    "Wide header above the tabs": "Широкая шапка над вкладками",
    "Right card": "Карточка справа",
    "Compact card beside the tabs": "Компактная карточка рядом с вкладками",
    "Builds are back in the sidebar.": "Сборки возвращены в левую панель.",
    "Top": "Сверху",
    "Left": "Слева",
    "Could not save the tab position.": "Не удалось сохранить положение вкладок.",
    "Main tabs: Left.": "Главные вкладки: слева.",
    "Main tabs: Top.": "Главные вкладки: сверху.",
    "Unknown tab position.": "Неизвестное положение вкладок.",
    "Expand": "Развернуть",
    "Collapse": "Свернуть",
    "Expand panel": "Развернуть панель",
    "New build": "Новая сборка",
    "Browse": "Обзор",
    "Could not save the panel size.": "Не удалось сохранить размер панели.",
    "Home background": "Фон главного меню",
    "A PNG, JPG, WEBP, GIF, MP4 or WebM behind the main menu. Leave it empty to keep the animated panorama.": "PNG, JPG, WEBP, GIF, MP4 или WebM на фоне главного меню. Оставьте пустым, чтобы осталась анимированная панорама.",
    "Choose a background…": "Выбрать фон…",
    "Use panorama": "Панорама",
    "Panorama": "Панорама",
    "Recently used": "Недавно использованные",
    "No recent backgrounds yet. Choose an image or video to start a history.": "Здесь появятся выбранные фоны. Сначала выберите изображение или видео.",
    "Default wallpapers": "Обои по умолчанию",
    "Add your images to the folder, then refresh.": "Добавьте свои изображения в папку и нажмите «Обновить».",
    "Open folder": "Открыть папку",
    "Refresh": "Обновить",
    "No default wallpapers yet. Add images to the folder above, then refresh.": "Пока обоев нет. Добавьте изображения в открытую папку и нажмите «Обновить».",
    "Could not remove the background.": "Не удалось удалить фон.",
    "Background removed from history.": "Фон удалён из истории.",
    "Could not open the default backgrounds folder.": "Не удалось открыть папку обоев.",
    "Top bar companion": "Компаньон на верхней панели",
    "Companion": "Компаньон",
    "Companion spot": "Место для компаньона",
    "Axi keeps you company. Drag it around or drop it on the main menu panel; switch it off to hide it.": "Акси скрашивает вам ожидание. Перетаскивайте его или бросьте на панель главного меню; выключите переключатель, чтобы скрыть.",
    "Hide Axi": "Скрыть Акси",
    "Show Axi": "Показать Акси",
    "Drop the companion here": "Отпустите компаньона здесь",
    "Could not save the companion.": "Не удалось сохранить компаньона.",
    "Companion hidden.": "Компаньон скрыт.",
    "Companion: Axi.": "Компаньон: Акси.",
    "Could not set the background.": "Не удалось установить фон.",
    "Could not clear the background.": "Не удалось убрать фон.",
    "Home background saved.": "Фон главного меню сохранён.",
    "Home background cleared.": "Фон главного меню убран.",
    "Pick a PNG, JPG, WEBP, GIF, MP4 or WebM file.": "Выберите файл PNG, JPG, WEBP, GIF, MP4 или WebM.",
    "The selected file was not found.": "Выбранный файл не найден.",
    "The background picker needs Windows.": "Выбор фона доступен только в Windows.",
    "Background": "Фон",
    "LAUNCHER LOG": "ЛОГ ЛАУНЧЕРА",
    "LOGS": "ЛОГИ",
    "Log source": "Источник лога",
    "Every host the launcher tried to reach": "Все серверы, к которым обращался лаунчер",
    "Downloads and what came back. When something fails, copy this report — it shows exactly which host is blocked on this network.": "Загрузки и их результат. Если что-то не работает, скопируйте отчёт — он покажет, какой именно сервер блокирует сеть.",
    "Probe every game host once and see which ones this network can reach. The full event history lives in the Logs section.": "Проверьте все серверы игры и узнайте, какие из них доступны из этой сети. Полная история событий — в разделе «Логи».",
    "Diagnostic log of the launcher itself. It rotates automatically and never contains passwords or account tokens. Sharing on mclo.gs creates a public link.": "Диагностический лог лаунчера. Он ротируется автоматически и никогда не содержит паролей или токенов аккаунтов. Отправка на mclo.gs создаёт публичную ссылку.",
    "Share on mclo.gs": "Поделиться через mclo.gs",
    "Upload this log to mclo.gs and copy a public link": "Загрузить этот лог на mclo.gs и скопировать публичную ссылку",
    "Uploading…": "Загружаем…",
    "Uploading log to mclo.gs…": "Загружаем лог на mclo.gs…",
    "Log shared": "Лог отправлен",
    "Could not share the log.": "Не удалось поделиться логом.",
    "The log is empty.": "Лог пуст.",
    "The log file was not found.": "Файл лога не найден.",
    "Select a profile first.": "Сначала выберите сборку.",
    "Could not reach mclo.gs. Check the connection and try again.": "Не удалось связаться с mclo.gs. Проверьте подключение и попробуйте снова.",
    "mclo.gs did not return a link.": "mclo.gs не вернул ссылку.",
    "File": "Файл",
    "NETWORK": "СЕТЬ",
    "Not checked yet": "Проверка не выполнялась",
    "Run the check to see which game hosts this network can reach.": "Запустите проверку, чтобы увидеть, какие серверы игры доступны из этой сети.",
    "Every host the launcher tried to download from and what came back. When something fails, copy this report — it shows exactly which host is blocked on this network.": "Все серверы, с которых лаунчер пытался скачать файлы, и что из этого вышло. Если что-то не работает, скопируйте отчёт — он покажет, какой именно сервер блокирует сеть.",
    "Run check": "Проверить",
    "Copy report": "Скопировать отчёт",
    "Clear log": "Очистить лог",
    "Checking all hosts…": "Проверяем все серверы…",
    "The check could not run": "Не удалось выполнить проверку",
    "Network report copied.": "Отчёт о сети скопирован.",
    "Network log cleared.": "Сетевой лог очищен.",
    "PROXY": "ПРОКСИ",
    "DNS SERVERS": "DNS-СЕРВЕРЫ",
    "Used for downloads, sign-in and updates. Leave empty to use the system connection; localhost and LAN addresses always connect directly. Format: host:port or http://host:port.": "Используется для загрузок, входа и обновлений. Оставьте пустым, чтобы использовать системные настройки подключения; localhost и адреса локальной сети всегда подключаются напрямую. Формат: host:port или http://host:port.",
    "Comma-separated IP addresses. Leave empty for the system DNS. Applies to the launcher only, not the game.": "IP-адреса через запятую. Оставьте пустым для системного DNS. Применяется только к лаунчеру, но не к игре.",
    "System DNS": "Системный DNS",
    "Use the system DNS": "Использовать системный DNS",
    "Could not save the proxy.": "Не удалось сохранить прокси.",
    "Proxy saved.": "Прокси сохранён.",
    "Proxy disabled.": "Прокси отключён.",
    "Could not save the DNS servers.": "Не удалось сохранить DNS-серверы.",
    "DNS servers saved.": "DNS-серверы сохранены.",
    "System DNS restored.": "Системный DNS восстановлен.",
    "Enter a proxy as host:port or http://host:port. Proxies that need a password are not supported.": "Укажите прокси в формате host:port или http://host:port. Прокси с паролем не поддерживаются.",
    "DNS servers must be IP addresses, for example 1.1.1.1, 8.8.8.8.": "DNS-серверы должны быть IP-адресами, например 1.1.1.1, 8.8.8.8.",
    "Use up to three DNS servers.": "Используйте не более трёх DNS-серверов.",
    "CURSEFORGE API KEY": "API-КЛЮЧ CURSEFORGE",
    "Paste a personal API key": "Вставьте личный API-ключ",
    "Saved — paste a new key to replace": "Сохранён — вставьте новый ключ для замены",
    "Get a personal key at console.curseforge.com. It is stored locally in accounts.json and only sent to api.curseforge.com. Without a key, search by pasting a CurseForge project link, numeric ID or exact slug.": "Получите личный ключ на console.curseforge.com. Он хранится локально в accounts.json и отправляется только на api.curseforge.com. Без ключа ищите, вставляя ссылку на проект CurseForge, числовой ID или точный слаг.",
    "Open the CurseForge console →": "Открыть консоль CurseForge →",
    "That does not look like a CurseForge API key.": "Это не похоже на API-ключ CurseForge.",
    "Could not save the CurseForge API key.": "Не удалось сохранить API-ключ CurseForge.",
    "CurseForge API key saved.": "API-ключ CurseForge сохранён.",
    "CurseForge API key cleared.": "API-ключ CurseForge удалён.",
    "No network events yet. Downloads and their failures show up here.": "Событий пока нет. Здесь появятся все загрузки и их ошибки.",
    "Mojang launcher metadata": "Метаданные лаунчера Mojang",
    "Mojang version metadata": "Метаданные версии Mojang",
    "Mojang game files": "Файлы игры Mojang",
    "Mojang libraries": "Библиотеки Mojang",
    "Mojang assets": "Ресурсы Mojang",
    "Modrinth API": "API Modrinth",
    "Modrinth mirror (MCIM)": "Зеркало Modrinth (MCIM)",
    "Modrinth files": "Файлы Modrinth",
    "Use the MCIM mirror for Modrinth": "Использовать зеркало MCIM для Modrinth",
    "Off: use the official api.modrinth.com and cdn.modrinth.com. On: route Modrinth requests and file downloads through mod.mcimirror.top, falling back to the official hosts if the mirror does not answer.": "Выкл.: используются официальные api.modrinth.com и cdn.modrinth.com. Вкл.: запросы и загрузки Modrinth идут через mod.mcimirror.top, а при недоступности зеркала — через официальные хосты.",
    "Modrinth mirror enabled.": "Зеркало Modrinth включено.",
    "Modrinth mirror disabled.": "Зеркало Modrinth выключено.",
    "Could not save the Modrinth mirror setting.": "Не удалось сохранить настройку зеркала Modrinth.",
    "Fetch skins from Mojang": "Получать скины от Mojang",
    "On: show Minecraft account avatars and capes using Mojang skin services. Off: the launcher sends no requests for skins to Mojang or mc-heads.net — avatars show letters and capes stay unavailable. Your own skin files and uploading a skin still work.": "Вкл.: аватары и плащи Minecraft-аккаунтов загружаются через сервисы скинов Mojang. Выкл.: лаунчер не отправляет запросы за скинами в Mojang и mc-heads.net — вместо аватаров показываются буквы, а плащи недоступны. Собственные файлы скинов и загрузка скина продолжают работать.",
    "Mojang skin fetching enabled.": "Получение скинов от Mojang включено.",
    "Mojang skin fetching disabled.": "Получение скинов от Mojang выключено.",
    "Could not save the Mojang skin setting.": "Не удалось сохранить настройку получения скинов от Mojang.",
    "Fetching skins from Mojang is disabled in Settings.": "Получение скинов от Mojang отключено в настройках.",
    "CurseForge API": "API CurseForge",
    "CurseForge site": "Сайт CurseForge",
    "CurseForge files": "Файлы CurseForge",
    "CFWidget lookup": "Запросы CFWidget",
    "Fabric maven": "Maven Fabric",
    "Fabric meta": "Метаданные Fabric",
    "Forge maven": "Maven Forge",
    "Forge promotions": "Промо-версии Forge",
    "NeoForge maven": "Maven NeoForge",
    "NeoForge maven (official)": "Maven NeoForge (официальный)",
    "Prism meta (NeoForge fallback)": "Метаданные Prism (резерв NeoForge)",
    "Mojang auth": "Авторизация Mojang",
    "Mojang session server": "Сессии Mojang",
    "Mojang login services": "Сервисы входа Mojang",
    "Mojang skin textures": "Текстуры скинов Mojang",
    "Microsoft sign-in": "Вход Microsoft",
    "Xbox Live auth": "Авторизация Xbox Live",
    "Xbox security token": "Токен безопасности Xbox",
    "GitHub API (updates)": "API GitHub (обновления)",
    "GitHub release files": "Файлы релизов GitHub",
    /* Host categories */
    "Game files": "Файлы игры",
    "Accounts & skins": "Аккаунты и скины",
    "Loaders": "Загрузчики",
    "Updates": "Обновления",

    "LAUNCHER UPDATE": "ОБНОВЛЕНИЕ ЛАУНЧЕРА",
    "Not checked": "Не проверялось",
    "Up to date": "Последняя версия",
    "Check for updates": "Проверить обновления",
    "Confirm update": "Подтвердить обновление",
    "Restarting…": "Перезапуск…",
    "Check GitHub for a newer release. Accounts, settings and profiles are kept when you update.": "Проверить на GitHub новую версию. При обновлении аккаунты, настройки и сборки сохраняются.",
    "You are running the latest version.": "У вас последняя версия.",
    "Update downloaded. The launcher will close and restart.": "Обновление скачано. Лаунчер закроется и перезапустится.",
    "Update downloaded. Restarting Nexi Launcher…": "Обновление скачано. Перезапускаем Nexi Launcher…",
    "Update cancelled.": "Обновление отменено.",
    "Could not check for updates.": "Не удалось проверить обновления.",
    "FOLDERS": "ПАПКИ",
    "Shared files": "Общие файлы",
    "Profiles never copy files from the shared folder — versions, libraries and assets are reused in place.": "Сборки никогда не копируют файлы из общей папки — версии, библиотеки и ресурсы используются на месте.",
    "logs\\launcher.log": "logs\\launcher.log",
    "logs/latest.log": "logs/latest.log",

    /* Skins */
    "Skin": "Скин",
    "Sign in to manage your skin.": "Войдите, чтобы управлять скином.",
    "Choose PNG…": "Выбрать PNG…",
    "Apply to account": "Применить к аккаунту",
    "The head follows the cursor; drag the model sideways to spin it.": "Голова следует за курсором; тяните модель вбок, чтобы вращать её.",
    "MODEL": "МОДЕЛЬ",
    "Classic": "Классическая",
    "Slim": "Тонкая",
    "A skin is a 64×64 or 64×32 PNG. The file is stored by the launcher and never sent anywhere except the account you apply it to.": "Скин — это PNG 64×64 или 64×32. Лаунчер хранит файл и отправляет его только тому аккаунту, к которому вы применяете скин.",
    "Ready.": "Готово.",
    "No account selected": "Аккаунт не выбран",
    "No account": "Нет аккаунта",
    "No accounts": "Нет аккаунтов",
    "Add an account in Settings first.": "Сначала добавьте аккаунт в настройках.",
    "The skin belongs to this account and shows in every profile.": "Скин принадлежит этому аккаунту и отображается во всех сборках.",
    "A skin is a 64×64 or 64×32 PNG. It is stored by the launcher and only sent to the account you apply it to.": "Скин — это PNG 64×64 или 64×32. Лаунчер хранит его и отправляет только тому аккаунту, к которому вы применяете скин.",
    "Built-in default skin — choose a PNG to replace it.": "Встроенный скин по умолчанию — выберите PNG, чтобы заменить его.",
    "No skin chosen yet": "Скин ещё не выбран",
    "SKIN HISTORY": "ИСТОРИЯ СКИНОВ",
    "Skins you pick are kept here so you can switch back.": "Выбранные скины хранятся здесь — к любому можно вернуться.",
    "Skin loaded from history. Press “Apply to account” to send it.": "Скин взят из истории. Нажмите «Применить к аккаунту», чтобы отправить его.",
    "Could not use that skin.": "Не удалось использовать этот скин.",
    "Confirm clear": "Подтвердить очистку",
    "Skin history cleared.": "История скинов очищена.",
    "Could not clear the skin history.": "Не удалось очистить историю скинов.",

    /* Empty-state and misc UI */
    "Edit": "Изменить",
    "Duplicate": "Дублировать",
    "Lock updates": "Заблокировать обновления",
    "Unlock updates": "Разблокировать обновления",
    "Pre-load commands": "Команды предзагрузки",
    "INSTANCE TEMPLATE FOLDER": "ПАПКА ШАБЛОНА ИНСТАНСА",
    "BUILD FOLDERS": "ПАПКИ СБОРОК",
    "Add folder": "Добавить папку",
    "Instance template folder cleared.": "Папка шаблона инстанса очищена.",
    "Build folders": "Папки сборок",
    "Desktop shortcut": "Ярлык на рабочем столе",
    "Shortcut": "Ярлык",
    "Save template": "Сохранить шаблон",
    "Save as template": "Сохранить как шаблон",
    "Build template": "Шаблон сборки",
    "Build template — none": "Шаблон сборки — нет",
    "Build templates": "Шаблоны сборок",
    "Templates": "Шаблоны",
    "None — start from scratch": "Нет — начать с нуля",
    "No templates yet — save a build above to create one.": "Шаблонов пока нет — сохраните сборку выше, чтобы создать первый.",
    "No templates yet — save one from a build's Settings.": "Шаблонов пока нет — сохраните его в настройках сборки.",
    "Templates copy version, loader, mods and settings.": "Шаблоны копируют версию, загрузчик, моды и настройки.",
    "Rename": "Переименовать",
    "Delete": "Удалить",
    "Selected build": "Выбранная сборка",
    "Template name": "Имя шаблона",
    "BUILD TEMPLATES": "ШАБЛОНЫ СБОРОК",
    "Save the selected build as a template. Saving again with the same name updates the template.": "Сохранить выбранную сборку как шаблон. Повторное сохранение с тем же именем обновляет шаблон.",
    "A template remembers the Minecraft version, loader, mods and settings of a build. Pick it in the New profile dialog to start every new build the same way.": "Шаблон запоминает версию Minecraft, загрузчик, моды и настройки сборки. Выберите его в окне «Новая сборка», чтобы каждая новая сборка создавалась так же.",
    "Verify files": "Проверить файлы",
    "This profile is vanilla — install a mod loader first": "Эта сборка ванильная — сначала установите загрузчик модов",
    "This profile is vanilla — install Fabric, Forge or NeoForge to use mods.": "Эта сборка ванильная — установите Fabric, Forge или NeoForge, чтобы использовать моды.",
    "Create a profile to get started.": "Создайте сборку, чтобы начать.",
    "Create or select a profile first.": "Сначала создайте или выберите сборку.",

    /* Attributes */
    "Sections": "Разделы",
    "Import modpack": "Импорт модпака",
    "Browse modpacks": "Обзор модпаков",
    "Profile contents": "Содержимое сборки",
    "Minecraft version": "Версия Minecraft",
    "Less default memory": "Меньше памяти по умолчанию",
    "More default memory": "Больше памяти по умолчанию",
    "Less memory": "Меньше памяти",
    "More memory": "Больше памяти",
    "Launcher theme": "Тема лаунчера",
    "Interface language": "Язык интерфейса",
    "3D skin preview": "3D-просмотр скина",
    "Account whose skin is shown": "Аккаунт, чей скин показан",
    "Profile actions": "Действия со сборкой",
    "My build": "Моя сборка",
    "Search versions": "Поиск версий",
    "Search by name": "Поиск по названию",
    "6-digit code": "6-значный код",
    "Automatic — downloaded for each version": "Автоматически — загружается для каждой версии",

    /* Dynamic status messages */
    "Could not remove the mod.": "Не удалось удалить мод.",
    "Mod removed.": "Мод удалён.",
    "Checking installed mods…": "Проверяем установленные моды…",
    "Done.": "Готово.",
    "Profile icon updated.": "Иконка сборки обновлена.",
    "Profile icon removed.": "Иконка сборки удалена.",
    "Could not switch accounts.": "Не удалось переключить аккаунт.",
    "Could not change the account.": "Не удалось сменить аккаунт.",
    "Active account switched.": "Активный аккаунт переключён.",
    "Could not reorder accounts.": "Не удалось изменить порядок аккаунтов.",
    "Could not save the theme.": "Не удалось сохранить тему.",
    "Could not save the colour mode.": "Не удалось сохранить цветовую тему.",
    "Could not save the language.": "Не удалось сохранить язык.",
    "Colour mode: Dark.": "Цветовая тема: тёмная.",
    "Colour mode: Light.": "Цветовая тема: светлая.",
    "Language: English.": "Язык: English.",
    "Language: Русский.": "Язык: Русский.",
    "Theme: Mint.": "Тема: Мята.",
    "Theme: Soft orange.": "Тема: Мягкий оранжевый.",
    "Theme: Indigo.": "Тема: Индиго.",
    "Theme: White.": "Тема: Белый.",
    "Theme: Red.": "Тема: Красный.",
    "Theme: Yellow.": "Тема: Жёлтый.",
    "Theme: Custom.": "Тема: Свой цвет.",
    "Custom accent colour": "Свой акцентный цвет",
    "Apply colour": "Применить цвет",
    "Could not save custom colour.": "Не удалось сохранить свой цвет.",
    "Custom colour applied: ": "Свой цвет применён: ",
    "Could not remove the account.": "Не удалось удалить аккаунт.",
    "Account removed.": "Аккаунт удалён.",
    "Could not add the account.": "Не удалось добавить аккаунт.",
    "Could not start Microsoft sign-in.": "Не удалось запустить вход Microsoft.",
    "Waiting for Microsoft sign-in…": "Ждём вход Microsoft…",
    "Microsoft sign-in cancelled.": "Вход Microsoft отменён.",
    "Java set to automatic.": "Java: автоматический выбор.",
    "That Java path is not valid.": "Этот путь к Java недействителен.",
    "Could not set Java.": "Не удалось задать Java.",
    "Could not start the game.": "Не удалось запустить игру.",
    "Stopping the game…": "Останавливаем игру…",
    "Stopping…": "Останавливаем…",
    "Closing the game and saving the world…": "Закрываем игру и сохраняем мир…",
    "Closing the game and saving the world": "Закрываем игру и сохраняем мир",
    "Kill": "Убить",
    "Force kill the game": "Принудительно завершить игру",
    "Force kill the game?": "Принудительно завершить игру?",
    "This closes the game immediately. World progress and settings since the last save will be lost.":
      "Игра закроется немедленно. Прогресс в мире и настройки, не сохранённые после последнего сохранения, будут потеряны.",
    "Kill game": "Завершить игру",
    "Killing the game…": "Принудительно завершаем игру…",
    "Game killed.": "Игра принудительно завершена.",
    "Could not kill the game.": "Не удалось принудительно завершить игру.",
    "Could not stop the game.": "Не удалось остановить игру.",
    "Game stopped.": "Игра остановлена.",
    "Game started.": "Игра запущена.",
    "Restarting the game…": "Перезапускаем игру…",
    "Could not restart the game.": "Не удалось перезапустить игру.",
    "Pick a Minecraft version first.": "Сначала выберите версию Minecraft.",
    "Pick a loader version first.": "Сначала выберите версию загрузчика.",
    "Updating the profile — files may be downloaded…": "Обновляем сборку — возможно, скачиваются файлы…",
    "Copying the profile — worlds and logs are skipped…": "Копируем сборку — миры и логи пропускаются…",
    "Packing the worlds…": "Упаковываем миры…",
    "Checking game files — this can take a minute…": "Проверяем файлы игры — это может занять минуту…",
    "Import cancelled.": "Импорт отменён.",
    "Could not open the file picker.": "Не удалось открыть выбор файла.",
    "Importing the modpack — this can take a few minutes…": "Импортируем модпак — это может занять несколько минут…",
    "Modpack imported.": "Модпак импортирован.",
    "Could not import the modpack.": "Не удалось импортировать модпак.",
    "Modpack installed.": "Модпак установлен.",
    "Choose a skin PNG…": "Выберите PNG со скином…",
    "Could not use that image.": "Не удалось использовать это изображение.",
    "Skin saved. Press “Apply to account” to send it.": "Скин сохранён. Нажмите «Применить к аккаунту».",
    "Could not save the model.": "Не удалось сохранить модель.",
    "Uploading the skin…": "Загружаем скин…",
    "Skin upload failed.": "Не удалось загрузить скин.",
    "Skin applied.": "Скин применён.",
    "Enter the sign-in code in the browser to finish.": "Введите код входа в браузере, чтобы завершить.",
    "Microsoft sign-in failed.": "Не удалось войти в Microsoft.",
    "Microsoft account removed.": "Аккаунт Microsoft удалён.",
    "Select a Minecraft version first.": "Сначала выберите версию Minecraft.",
    "Saving changes…": "Сохраняем изменения…",
    "Creating…": "Создаём…",
    "Cancelled — the profile was not changed.": "Отменено — сборка не изменена.",
    "Cancelled — no profile was created.": "Отменено — сборка не создана.",
    "Could not update the profile.": "Не удалось обновить сборку.",
    "Could not create the profile.": "Не удалось создать сборку.",
    "Nothing found — try another name": "Ничего не найдено — попробуйте другое название",
    "Nothing found — try another name or loader": "Ничего не найдено — попробуйте другое название или загрузчик",
    "Profile settings are unchanged.": "Настройки сборки не изменены.",
    "Verification cancelled.": "Проверка отменена.",

    /* First build import */
    "Import a launcher build": "Импорт сборки из лаунчера",
    "Copy a build from Modrinth App or Prism Launcher. The original stays where it is.": "Скопируйте сборку из Modrinth App или Prism Launcher. Оригинал останется на месте.",
    "Source launcher": "Лаунчер-источник",
    "Modrinth App": "Modrinth App",
    "Prism Launcher": "Prism Launcher",
    "Detected builds": "Найденные сборки",
    "Searching for installed builds…": "Ищем установленные сборки…",
    "No Modrinth App builds found on this computer.": "Сборки Modrinth App на этом компьютере не найдены.",
    "No Prism Launcher builds found on this computer.": "Сборки Prism Launcher на этом компьютере не найдены.",
    "Scan again": "Искать снова",
    "Scan failed": "Не удалось просканировать",
    "No builds found": "Сборки не найдены",
    "Select builds to import": "Выберите сборки для импорта",
    "Import selected": "Импортировать выбранные",
    "Importing…": "Импортируем…",
    "Reading launcher data…": "Читаем данные лаунчеров…",
    "Could not find installed builds.": "Не удалось найти установленные сборки.",
    "Minecraft version unknown": "Версия Minecraft неизвестна",
    "Vanilla": "Ванильная",

    /* Create / export / JVM */
    "New profile or import a modpack": "Новая сборка или импорт модпака",
    "New profile or import": "Создать сборку или импортировать",
    "Vanilla — no loader version": "Ванильная — версия загрузчика не нужна",
    "Pick a version": "Выберите версию",
    "Pick a loader first": "Сначала выберите загрузчик",
    "Pick a loader version": "Выберите версию загрузчика",
    "Loading builds…": "Загружаем сборки…",
    "Releases are shown first": "Сначала показаны релизы",
    "Optimize": "Оптимизировать",
    "Export profile": "Экспортировать сборку",
    "Export build": "Экспорт сборки",
    "Export build…": "Экспортировать сборку…",
    "Export this build": "Экспортировать эту сборку",
    "Choose a format for this build.": "Выберите формат для этой сборки.",
    "Modrinth modpack": "Модпак Modrinth",
    "CurseForge modpack": "Модпак CurseForge",
    "Prism Launcher instance": "Инстанс Prism Launcher",
    "Tracked mods download from Modrinth, the rest is bundled in overrides": "Отслеживаемые моды скачиваются с Modrinth, остальное упаковано в overrides",
    "manifest.json with every mod and config bundled in overrides": "manifest.json, все моды и конфиги упакованы в overrides",
    "instance.cfg and mmc-pack.json, ready to import into Prism or MultiMC": "instance.cfg и mmc-pack.json, готово к импорту в Prism или MultiMC",
    "Share the build as a modpack. Mods, configs and resource packs are included; worlds, screenshots and logs stay private.": "Поделитесь сборкой как модпаком. Моды, конфиги и ресурспаки включаются; миры, скриншоты и логи остаются приватными.",
    "Save this build as a modpack or Prism instance": "Сохранить сборку как модпак или инстанс Prism",
    "Export cancelled.": "Экспорт отменён.",
    "Profile exported.": "Сборка экспортирована.",
    "Choose what to include.": "Выберите, что включить.",
    "Modpack format": "Формат модпака",
    "Name": "Название",
    "CONTENTS": "СОДЕРЖИМОЕ",
    "PACK": "СБОРКА",
    "Select all": "Выбрать всё",
    "Clear all": "Снять всё",
    "Export": "Экспортировать",
    "Profile name": "Название сборки",
    "Worlds, screenshots and logs are never included.": "Миры, скриншоты и логи не включаются.",
    "Deselected files are not downloaded or unpacked.": "Отмеченные файлы не скачиваются и не распаковываются.",
    "Scanning files…": "Сканируем файлы…",
    "Could not read the profile files.": "Не удалось прочитать файлы сборки.",
    "This build has no files to export yet.": "В этой сборке пока нет файлов для экспорта.",
    "No files to include.": "Нет файлов для включения.",
    "This archive has no extra files.": "В этом архиве нет дополнительных файлов.",
    "Modrinth": "Modrinth",
    "CurseForge": "CurseForge",
    "Prism": "Prism",
    "Modpack": "Модпак",
    "Zip archive": "Zip-архив",
    "Prism instance": "Инстанс Prism",
    "Configs": "Конфиги",
    "Other files": "Другие файлы",
    "Default configs": "Конфиги по умолчанию",
    "Scripts": "Скрипты",
    "Reading the modpack…": "Читаем модпак…",
    "Could not read the modpack.": "Не удалось прочитать модпак.",
    "JVM preset": "Пресет JVM",
    "Custom": "Свой",
    "Aikar's flags": "Флаги Aikar",
    "G1GC (light)": "G1GC (лёгкий)",
    "Launcher default": "По умолчанию",
    "Hide console": "Скрыть консоль",
    "Show console": "Показать консоль",
    "Save this profile as a .mrpack archive": "Сохранить сборку в архив .mrpack",
    "Choose memory and Aikar's flags automatically": "Подобрать память и флаги Aikar автоматически",

    /* Optimize this build */
    "Optimize this build": "Оптимизировать сборку",
    "Review memory, Java flags, game settings and the performance mods that fit this Minecraft version and loader before anything is changed.": "Проверьте память, аргументы Java, настройки игры и моды для производительности, подходящие этой версии Minecraft и загрузчику, прежде чем что-либо изменится.",
    "Review the optimization before anything is changed": "Проверить оптимизацию до внесения изменений",
    "Review performance mods, game settings and Java flags": "Проверить моды, настройки игры и аргументы Java для производительности",
    "Stop the game before optimizing.": "Остановите игру перед оптимизацией.",
    "Review performance mods, settings and flags": "Проверить моды, настройки и флаги производительности",
    "The launcher checks the Minecraft version and loader, picks the performance mods that fit, tunes the game options and sets Java flags. You review every step before anything changes.": "Лаунчер проверит версию Minecraft и загрузчик, подберёт подходящие моды для производительности, настроит параметры игры и аргументы Java. Вы проверите каждый шаг до внесения изменений.",
    "Installs performance mods that have a file for this exact version and loader.": "Устанавливает моды для производительности, у которых есть файл для этой версии и загрузчика.",
    "Tunes particles, render distance and the frame limit.": "Настраивает частицы, дальность прорисовки и ограничение FPS.",
    "Applies Aikar's flags and a heap size based on the mod count and your RAM.": "Применяет флаги Aikar и размер памяти исходя из числа модов и объёма ОЗУ.",
    "Turn off optimization": "Отключить оптимизацию",
    "Remove the mods and restore the settings the launcher changed": "Удалить моды и вернуть настройки, изменённые лаунчером",
    "Optimization is off.": "Оптимизация выключена.",
    "Optimization is on.": "Оптимизация включена.",
    "Reading what the launcher changed…": "Читаем, что изменил лаунчер…",
    "Could not build a restore plan.": "Не удалось составить план возврата.",
    "These changes will be undone. Worlds, screenshots and everything you tuned yourself stay as they are.": "Эти изменения будут отменены. Миры, скриншоты и всё, что вы настроили сами, останутся как есть.",
    "Performance mods to remove": "Моды для производительности к удалению",
    "Game settings to restore": "Настройки игры к возврату",
    "Java & memory to restore": "Java и память к возврату",
    "There is nothing to restore.": "Нечего возвращать.",
    "Wait for the current task to finish.": "Дождитесь завершения текущей задачи.",
    "The launcher has not optimized this build.": "Лаунчер не оптимизировал эту сборку.",
    "Turn off": "Отключить",
    "Turning off optimization…": "Отключаем оптимизацию…",
    "Optimization turned off": "Оптимизация отключена",
    "Optimization turned off.": "Оптимизация отключена.",
    "The launcher will make the changes below. Untick anything you do not want; Cancel changes nothing.": "Лаунчер внесёт изменения ниже. Снимите галочки с ненужного — «Отмена» ничего не меняет.",
    "Checking what fits this Minecraft version and loader…": "Проверяем, что подходит этой версии Minecraft и загрузчику…",
    "Performance mods": "Моды для производительности",
    "Java & memory": "Java и память",
    "Already installed": "Уже установлено",
    "Skipped": "Пропущено",
    "This build is already optimized.": "Эта сборка уже оптимизирована.",
    "Nothing can be added right now — see what was skipped above.": "Сейчас ничего нельзя добавить — причины пропусков указаны выше.",
    "Particles": "Частицы",
    "Frame rate limit": "Ограничение FPS",
    "All → Minimal": "Все → Минимум",
    "Decreased → Minimal": "Уменьшены → Минимум",
    "Unlimited": "Без ограничения",
    "Could not build a plan.": "Не удалось составить план.",
    "Optimizing the build…": "Оптимизируем сборку…",
    "Optimizing this build…": "Оптимизируем сборку…",
    "Optimization stopped": "Оптимизация остановлена",
    "Could not turn off optimization": "Не удалось отключить оптимизацию",
    "Preparing the changes…": "Подготавливаем изменения…",
    "Restoring your build…": "Восстанавливаем сборку…",
    "Finishing up…": "Завершаем…",
    "Applying changes": "Вносим изменения",
    "Completed": "Готово",
    "Completed with issues": "Готово с замечаниями",
    "Stopped": "Остановлено",
    "Tuning game settings…": "Настраиваем параметры игры…",
    "Restoring game settings…": "Восстанавливаем настройки игры…",
    "Tuning Java flags and memory…": "Настраиваем аргументы Java и память…",
    "Restoring Java and memory…": "Восстанавливаем Java и память…",
    "Build optimized": "Сборка оптимизирована",
    "Build optimized.": "Сборка оптимизирована.",
    "Select at least one change.": "Выберите хотя бы одно изменение.",
    "This build has no mod loader — install Fabric, Forge or NeoForge first.": "В этой сборке нет загрузчика модов — сначала установите Fabric, Forge или NeoForge.",
    "OptiFine is installed and conflicts with this renderer.": "Установлен OptiFine, он конфликтует с этим рендерером.",
    "OptiFine is installed: remove it for the full effect of the performance mods.": "Установлен OptiFine: удалите его, чтобы моды для производительности работали в полную силу.",
    "Java flags and memory are already optimal.": "Аргументы Java и память уже оптимальны.",
    "This mod is no longer on Modrinth.": "Этот мод больше не доступен на Modrinth.",
    "Modrinth returned no project id.": "Modrinth не вернул идентификатор проекта.",
    "Another renderer is already installed.": "Другой рендерер уже установлен.",
    "Another renderer from this list fits the build better.": "Другой рендерер из списка подходит этой сборке лучше.",
    "Installed but switched off — the launcher will enable it.": "Установлен, но отключён — лаунчер включит его.",
    "Modern renderer with far higher FPS and fewer stutters.": "Современный рендерер: заметно выше FPS и меньше рывков.",
    "Optimizes the game and server tick loop.": "Оптимизирует игровой цикл и тики.",
    "Cuts the memory used by block and item models.": "Снижает память, занятую моделями блоков и предметов.",
    "Improves the network stack for smoother multiplayer.": "Улучшает сетевой стек для более плавной игры по сети.",
    "Speeds up chunk loading and generation on multiple threads.": "Ускоряет загрузку и генерацию чанков в несколько потоков.",
    "Lowers FPS while the window is in the background.": "Снижает FPS, когда окно свёрнуто или не в фокусе.",
    "Skips rendering entities hidden behind blocks.": "Не рисует сущности, скрытые за блоками.",
    "Batches HUD and text rendering.": "Объединяет отрисовку HUD и текста в пакеты.",
    "Small fixes across rendering and game logic.": "Небольшие исправления в отрисовке и игровой логике.",
    "Faster startup and lower memory use, especially on Forge.": "Быстрый запуск и меньше памяти, особенно на Forge.",
    "Patches known memory leaks in the game.": "Исправляет известные утечки памяти в игре.",
    "Reduces memory use and tick overhead.": "Снижает расход памяти и накладные расходы тиков.",
    "Performance patches for Forge and NeoForge.": "Патчи производительности для Forge и NeoForge.",
    "Sodium-style renderer for Forge and NeoForge.": "Рендерер в стиле Sodium для Forge и NeoForge.",

    /* Quick search */
    "Search builds, mods, versions and settings…": "Поиск по сборкам, модам, версиям и настройкам…",
    "Search the launcher": "Поиск по лаунчеру",
    "↑ ↓ to move · Enter to open": "↑ ↓ — выбор · Enter — открыть",
    "Nothing matches. Try a build, mod or setting name.": "Ничего не найдено. Попробуйте название сборки, мода или настройки.",
    "Builds": "Сборки",
    "Actions": "Действия",
    "Project": "Проект",
    "Select all mods": "Выделить все моды",
    "Clear selection": "Снять выделение",
    "Select mod": "Выделить мод",
    "Screens": "Экраны",
    "Installed mods": "Установленные моды",
    "Minecraft versions": "Версии Minecraft",
    "Game settings": "Настройки игры",
    "Appearance settings": "Настройки оформления",
    "Network settings": "Настройки сети",
    "Launcher settings": "Настройки лаунчера",
    "New profile": "Новая сборка",
    "Create another isolated build": "Создать ещё одну отдельную сборку",
    "Open a .mrpack or .zip archive": "Открыть архив .mrpack или .zip",
    "Search Modrinth for this build": "Искать моды для этой сборки в Modrinth",
    "Save a copy of this build's worlds": "Сохранить копию миров этой сборки",
    "Pick memory and Aikar's flags": "Подобрать память и флаги Aikar",
    "Save this build as a .mrpack": "Сохранить сборку как .mrpack",
    "Open this Settings tab": "Открыть этот раздел настроек",
    "Worlds, servers and the Play button": "Миры, серверы и кнопка «Играть»",
    "Builds, mods, worlds and backups": "Сборки, моды, миры и бэкапы",
    "Browse and install modpacks": "Обзор и установка модпаков",
    "Java, appearance, network and logs": "Java, оформление, сеть и логи",
    "Sign in and change your skin": "Вход и смена скина",
    "1 results": "1 результат",

    /* First-run setup */
    "launcher setup": "настройка лаунчера",
    "Skip setup": "Пропустить настройку",
    "FIRST START": "ПЕРВЫЙ ЗАПУСК",
    "Welcome to Nexi Launcher": "Добро пожаловать в Nexi Launcher",
    "A few quick choices and you are ready to play.": "Пара быстрых настроек — и можно играть.",
    "Interface language": "Язык интерфейса",
    "Theme and colour mode": "Тема и режим оформления",
    "LANGUAGE": "ЯЗЫК",
    "Choose your language": "Выберите язык",
    "The interface changes right away; everything else follows.": "Интерфейс переключится сразу, остальное — следом.",
    "APPEARANCE": "ОФОРМЛЕНИЕ",
    "TERMS & PRIVACY": "УСЛОВИЯ И КОНФИДЕНЦИАЛЬНОСТЬ",
    "Before you start": "Перед началом",
    "Nexi Launcher is an unofficial launcher for Minecraft: Java Edition. The documents below explain what it does and which data it stores on your computer.": "Nexi Launcher — неофициальный лаунчер для Minecraft: Java Edition. В документах ниже описано, что он делает и какие данные хранит на вашем компьютере.",
    "Terms of Use and Privacy Policy": "Условия использования и политика конфиденциальности",
    "I have read and accept the": "Я прочитал(а) и принимаю",
    "Terms of Use": "Условия использования",
    "and the": "и",
    "Privacy Policy": "Политику конфиденциальности",
    "What the launcher does, which data it stores on your computer and which services it talks to.": "Что делает лаунчер, какие данные хранит на вашем компьютере и к каким сервисам обращается.",
    "Read": "Прочитать",
    "Make it yours": "Настройте под себя",
    "Pick an accent colour and a colour mode.": "Выберите акцентный цвет и режим оформления.",
    "Pick an accent colour, a colour mode and a design.": "Выберите акцентный цвет, режим оформления и дизайн.",
    "Classic is the original look; M3 Expressive is Google’s vibrant, springy design.": "Classic — исходный вид; M3 Expressive — яркий упругий дизайн Google.",
    "Accent colour": "Акцентный цвет",
    "Colour mode": "Режим оформления",
    "Dark is the default; light switches to white surfaces.": "Тёмный — по умолчанию; светлый переключает на белые поверхности.",
    "Back": "Назад",
    "Forward": "Вперёд",
    "Navigation": "Навигация",
    "Get started": "Начать",
    "Continue": "Продолжить",
    "Finish": "Готово",
    "Setup skipped — everything can be changed in Settings.": "Настройка пропущена — всё можно изменить в «Настройках».",
    "Ready.": "Готово.",

    /* First-run game and performance defaults */
    "PERFORMANCE & GAME": "ПРОИЗВОДИТЕЛЬНОСТЬ И ИГРА",
    "Tune Minecraft": "Настройте Minecraft",
    "These values are saved as defaults for new profiles and written into options.txt before every launch.": "Эти значения сохранятся как настройки по умолчанию для новых сборок и будут записываться в options.txt перед каждым запуском.",
    "Automatic setup": "Автоматическая настройка",
    "Auto-configure": "Настроить автоматически",
    "PERFORMANCE": "ПРОИЗВОДИТЕЛЬНОСТЬ",
    "GAME": "ИГРА",
    "MEMORY": "ПАМЯТЬ",
    "FIELD OF VIEW": "УГОЛ ОБЗОРА",
    "Checking this computer…": "Проверяем компьютер…",
    "Could not detect this computer — pick the values manually.": "Не удалось определить параметры компьютера — выберите значения вручную.",
    "Memory size was not detected — choose how much RAM Minecraft should use.": "Объём памяти не определён — выберите, сколько ОЗУ выделить Minecraft.",
    "FIRST-RUN SETUP": "ПЕРВЫЙ ЗАПУСК",
    "Run the welcome screen again": "Открыть экран приветствия снова",
    "Review the language, appearance and Minecraft defaults chosen at first launch. Nothing is reset.": "Ещё раз пройдите выбор языка, оформления и настроек Minecraft, сделанный при первом запуске. Ничего не сбрасывается.",
    "Open welcome screen": "Открыть приветствие",

    /* Site-initiated Minecraft account link */
    "Link a Minecraft account?": "Привязать аккаунт Minecraft?",
    "Link account": "Привязать аккаунт",
    "Choose an account in the launcher window.": "Выберите аккаунт в окне лаунчера.",
    "No Microsoft account is signed in here. Sign in under Settings → Accounts, then start the link again.": "Здесь нет аккаунта Microsoft. Войдите в «Настройки → Аккаунты» и начните привязку снова.",
    "Linking…": "Привязываем…",
    "Could not link the Minecraft account.": "Не удалось привязать Minecraft-аккаунт.",
    "Could not start linking the Minecraft account.": "Не удалось начать привязку Minecraft-аккаунта.",
    "Links your Minecraft account through the Nexi site. The site opens the launcher and asks which Microsoft account you are signed in with.": "Привязывает Minecraft-аккаунт через сайт Nexi. Сайт открывает лаунчер и спрашивает, под каким аккаунтом Microsoft вы вошли.",

    /* Status bar and its session history */
    "Copy status": "Копировать статус",
    "Show status history": "Показать историю статусов",
    "Status history": "История статусов",
    "Copy history": "Копировать историю",
    "Launching": "Запуск",
    "Ready": "Готово",
    "Launcher status": "Статус лаунчера",
    "Game running": "Игра запущена",
    "Show what is being downloaded": "Показать загрузку",
    "Launch details": "Детали запуска",
    "Download details": "Детали загрузки",
    "Game details": "Детали игры",
    "Hide details": "Скрыть детали",
    "Minecraft is running.": "Minecraft запущен.",
    "You can keep using the launcher while this finishes.": "Лаунчером можно продолжать пользоваться, пока это выполняется.",
    "Open game logs": "Открыть логи игры",
    "Working…": "Выполняется…",
    "Creating build": "Создание сборки",
    "Installing loader": "Установка загрузчика",
    "Downloading mods": "Загрузка модов",
    "Downloading resources": "Загрузка ресурсов",
    "Importing files": "Импорт файлов",
    "Installing modpack": "Установка модпака",
    "Syncing builds": "Синхронизация сборок",
    "Downloading update": "Загрузка обновления",
    "Checking files": "Проверка файлов",
    "Show launch progress": "Показать ход запуска",
    "Hide launch progress": "Скрыть ход запуска",
    "Launch progress": "Ход запуска",
    "Launch steps": "Этапы запуска",
    "Start game": "Запуск игры",
    "Cancel launch": "Отменить запуск",
    "Preparing the game…": "Подготовка игры…",
    "Checking your account…": "Проверяем аккаунт…",
    "Checking the Java runtime…": "Проверяем Java…",
    "Preparing game files…": "Готовим файлы игры…",
    "Starting Minecraft…": "Запускаем Minecraft…",
    "Copied": "Скопировано",
    "Copy failed": "Не удалось скопировать",
    "Copy this message": "Копировать это сообщение",
    "Roll back": "Откатить",
    "Roll back this change": "Откатить это изменение",
    "Rolling back the change…": "Откатываем изменение…",
    "Could not roll back the change.": "Не удалось откатить изменение.",
    "The change was rolled back.": "Изменение откачено.",
    "What's new": "Что нового",
    "Add files": "Добавить файлы",
    "Add server": "Добавить сервер",
    "Copy logs": "Скопировать логи",
    "Import": "Импортировать",
    "Refresh ping": "Обновить пинг",
    "Restore backup": "Восстановить из копии",
    "Trash": "Корзина",
    "Add files here…": "Добавить файлы сюда…",
    "Copy files from your computer into this folder": "Скопировать файлы с компьютера в эту папку",

    /* Files tab, search and trash */
    "Profile files": "Файлы сборки",
    "New folder": "Новая папка",
    "Search names and text…": "Поиск по именам и тексту…",
    "Search profile files": "Поиск файлов сборки",
    "Recently deleted": "Недавно удалённые",
    "Empty trash": "Очистить корзину",
    "The trash is empty. Deleted files stay here for 7 days.": "Корзина пуста. Удалённые файлы хранятся здесь 7 дней.",
    "Deleted files are kept for 7 days and can be restored to where they were. Restoring a file whose name is taken adds a “(restored)” suffix.": "Удалённые файлы хранятся 7 дней, их можно вернуть на прежнее место. Если имя занято, к нему добавится «(restored)».",
    "Not readable": "Не читается",
    "Reading…": "Чтение…",
    "This folder is empty.": "Эта папка пуста.",
    "View": "Просмотр",
    "Open externally": "Открыть извне",
    "Drop a modpack to install": "Перетащите модпак для установки",
    ".mrpack or .zip — it becomes a new profile": ".mrpack или .zip — он станет новой сборкой",
    "Drop a world to import": "Перетащите мир для импорта",
    ".zip, .rar or .7z — it unpacks into this profile": ".zip, .rar или .7z — распакуется в эту сборку",
    "Drop a world here or click to choose": "Перетащите мир сюда или нажмите, чтобы выбрать",
    ".zip · .rar · .7z — unpacks itself": ".zip · .rar · .7z — распакуется сам",
    "Drop a .zip, .rar or .7z world archive — it unpacks automatically.": "Перетащите архив мира .zip, .rar или .7z — он распакуется автоматически.",
    "Drop a .zip, .rar or .7z world archive.": "Перетащите архив мира .zip, .rar или .7z.",
    "No unpacker is available for this archive — install 7-Zip or unpack it yourself and drop the folder instead.": "Нечем распаковать этот архив — установите 7-Zip или распакуйте его вручную и перетащите папку.",
    "Import a world archive": "Импортировать архив мира",
    "Drop a .zip world archive — it unpacks automatically.": "Перетащите архив мира .zip — он распакуется автоматически.",
    "That world is larger than 128 MB — use Import and pick the file instead.": "Мир больше 128 МБ — используйте «Импорт» и выберите файл вручную.",
    "This archive does not contain a world.": "В этом архиве нет мира.",
    "Could not import the world.": "Не удалось импортировать мир.",
    "World imported.": "Мир импортирован.",


    /* Build versions (snapshots) */
    "Versions": "Версии",
    "Build versions": "Версии сборки",
    "Save this build's mods and configs, then roll back at any time.": "Сохраните моды и конфиги сборки, чтобы вернуться к ним в любой момент.",
    "What changed? For example: added Sodium and Iris": "Что изменилось? Например: добавил Sodium и Iris",
    "Version name": "Название версии",
    "Save version": "Сохранить версию",
    "Reading this build…": "Читаем сборку…",
    "No saved versions yet. Save one before changing mods so you can always come back.": "Сохранённых версий пока нет. Сохраните версию перед изменением модов, чтобы всегда можно было вернуться.",
    "Select a build first.": "Сначала выберите сборку.",
    "Select a build to see its versions.": "Выберите сборку, чтобы увидеть её версии.",
    "Saved versions will appear here, newest first.": "Сохранённые версии появятся здесь, новые сверху.",
    "Google Drive sync": "Синхронизация с Google Drive",
    "Pick your Google Drive folder (Drive for desktop) or any folder that is already synced to the cloud. Saved versions are copied there.": "Выберите папку Google Drive (Drive для компьютера) или любую папку, которая уже синхронизируется с облаком. Сохранённые версии будут копироваться туда.",
    "Upload versions": "Выгрузить версии",
    "Copy the saved versions to the sync folder": "Скопировать сохранённые версии в папку синхронизации",
    "The sync folder is not available right now.": "Папка синхронизации сейчас недоступна.",
    "The sync folder is not available.": "Папка синхронизации недоступна.",
    "Save a version first.": "Сначала сохраните версию.",
    "Import from Drive": "Импортировать из Drive",
    "Bring versions saved from another PC into this build": "Добавить в эту сборку версии, сохранённые на другом ПК",
    "Change folder": "Сменить папку",
    "Choose folder": "Выбрать папку",
    "Use a Google Drive or OneDrive folder for version backups": "Использовать папку Google Drive или OneDrive для резервных копий версий",
    "Stop the game before saving a version.": "Остановите игру перед сохранением версии.",
    "Stop the game before restoring a version.": "Остановите игру перед восстановлением версии.",
    "Stop the game before deleting a version.": "Остановите игру перед удалением версии.",
    "Stop the game before importing versions.": "Остановите игру перед импортом версий.",
    "That version was not found.": "Эта версия не найдена.",
    "Version deleted.": "Версия удалена.",
    "No synced versions were found for this build.": "Для этой сборки не найдено синхронизированных версий.",
    "Connect a sync folder first.": "Сначала подключите папку синхронизации.",
    "Sync folder disconnected.": "Папка синхронизации отключена.",
    "Saving this build's files and settings…": "Сохраняем файлы и настройки сборки…",
    "Version saved.": "Версия сохранена.",
    "Restoring the selected version…": "Восстанавливаем выбранную версию…",
    "Version restored.": "Версия восстановлена.",
    "Uploading saved versions…": "Выгружаем сохранённые версии…",
    "Versions uploaded.": "Версии выгружены.",
    "Importing versions from the sync folder…": "Импортируем версии из папки синхронизации…",
    "Versions imported.": "Версии импортированы.",
    "Compare": "Сравнить",
    "Selected": "Выбрана",
    "Compare this version with another one": "Сравнить эту версию с другой",
    "Remove this version from the comparison": "Убрать эту версию из сравнения",
    "Stop comparing versions": "Прекратить сравнение версий",
    "Select a second version to see what changed between them.": "Выберите вторую версию, чтобы увидеть различия.",
    "Comparing…": "Сравниваем…",
    "Could not compare these versions.": "Не удалось сравнить эти версии.",
    "These versions are identical.": "Эти версии совпадают.",
    "Restore now?": "Восстановить?",
    "Delete now?": "Удалить?",
    "Put the mods, configs and profile settings back to this version": "Вернуть моды, конфиги и настройки сборки к этой версии",
    "Remove this saved version": "Удалить сохранённую версию",
    "base": "текущая",
    "added": "добавлено",
    "changed": "изменено",
    "removed": "удалено",
    /* Row tool labels */
    "Backup": "Резервная копия",
    "Export": "Экспорт",
    "Rename": "Переименовать",
    "Move up": "Вверх",
    "Move down": "Вниз",
    "Read accounts": "?????? ????????",
    "Sign in to accounts": "??????? ? ????????",
    "Use Nexi account features": "???????????? ??????? Nexi",
    "Use Nexi friends, presence and play time": "???????????? ??????, ?????????? ? ????? ???? Nexi",
    "Read plugins": "?????? ???????",
    "Call plugin actions": "???????? ???????? ????????",
    "Launch the game": "????????? ????",
    "Stop or restart the game": "????????????? ? ????????????? ????",
    "Repair the game and crashes": "?????? ???? ? ????????? ????",
    "Search and inspect content": "?????? ? ????????????? ???????",
    "Install and update content": "????????????? ? ????????? ???????",
    "Read mods and packs": "?????? ???? ? ??????",
    "Install, update and toggle mods and packs": "?????????????, ????????? ? ???????? ???? ? ??????",
    "Read builds and versions": "?????? ?????? ? ??????",
    "Create, change and delete builds": "?????????, ?????? ? ??????? ??????",
    "Change build settings": "?????? ????????? ??????",
    "Read build files": "?????? ????? ??????",
    "Edit build files": "????????????? ????? ??????",
    "Read worlds and the map": "?????? ???? ? ?????",
    "Change, restore and export worlds": "??????, ??????????????? ? ?????????????? ????",
    "List and ping servers": "???????? ?????? ???????? ? ????????? ??",
    "Save the server list": "????????? ?????? ????????",
    "Read resource packs": "?????? ?????? ????????",
    "Change and toggle resource packs": "?????? ? ???????? ?????? ????????",
    "Read and share logs": "?????? ? ?????????? ????",
    "Open log files": "????????? ????? ?????",
    "Check the network": "????????? ????",
    "Change proxy and DNS settings": "?????? ????????? ?????? ? DNS",
    "Read skins and capes": "?????? ????? ? ?????",
    "Change skins and capes": "?????? ????? ? ?????",
    "Read shared builds": "?????? ????? ??????",
    "Publish and sync shared builds": "??????????? ? ???????????????? ????? ??????",
    "Read version history": "?????? ??????? ??????",
    "Create, restore and sync versions": "?????????, ??????????????? ? ???????????????? ??????",
    "Read the window state": "?????? ????????? ????",
    "Move, resize and close the window": "???????, ?????? ?????? ? ????????? ????",
    "Change launcher settings": "?????? ????????? ????????",
    "Run and change first-time setup": "????????? ? ?????? ????????? ?????????",
    "Plan and apply optimizations": "??????????? ? ????????? ???????????",
    "Check for launcher updates": "????????? ?????????? ????????",
    "Install updates and restart the launcher": "????????????? ?????????? ? ????????????? ???????",
    "Change the launcher background": "?????? ??? ????????",
    "Call other launcher methods": "???????? ?????? ?????? ????????",
    "See the account list, account details and which account is active.": "?????? ?????? ?????????, ?? ?????? ? ???????? ???????.",
    "Add, change, select, reorder and remove accounts, and register custom account types or sign-in providers.": "?????????, ??????, ????????, ??????????? ? ??????? ????????, ? ????? ?????????????? ???? ???? ????????? ? ??????? ?????.",
    "Start and stop sign-ins for the account types the launcher supports.": "????????? ? ???????? ???? ??? ?????????????? ????? ?????????.",
    "Sign in to Nexi, open its profile and link or unlink accounts.": "??????? ? Nexi, ????????? ??????? ? ??????????? ??? ?????????? ????????.",
    "See friends, send presence and play time to Nexi and open site profiles.": "?????? ??????, ?????????? ?????????? ? ????? ???? ? Nexi ? ????????? ??????? ?? ?????.",
    "List installed plugins and read their scripts.": "???????? ?????? ????????????? ???????? ? ?????? ?? ???????.",
    "Reload, enable, disable, import and remove plugins.": "?????????????, ????????, ?????????, ????????????? ? ??????? ???????.",
    "Run actions registered by other plugins.": "????????? ????????, ?????????????????? ??????? ?????????.",
    "Start the game with the selected build and account.": "????????? ???? ? ????????? ??????? ? ?????????.",
    "Stop or restart a running game and cancel launches.": "????????????? ??? ????????????? ?????????? ???? ? ???????? ??????.",
    "Diagnose crashes and verify or repair game files.": "????????? ???? ? ????????? ??? ?????? ????? ????.",
    "Search, inspect and open content pages.": "??????, ????????????? ? ????????? ???????? ????????.",
    "Install, remove and update content, packs and loaders.": "?????????????, ??????? ? ????????? ???????, ?????? ? ??????????.",
    "Search mods, read their status, versions and conflicts.": "?????? ????, ???????? ?? ?????????, ?????? ? ?????????.",
    "Install, remove, update, toggle mods and fix conflicts.": "?????????????, ???????, ????????? ? ???????? ????, ? ????? ?????? ?????????.",
    "List builds, versions, profiles and screenshots.": "???????? ?????? ??????, ??????, ???????? ? ??????????.",
    "Create, import, duplicate, select, export and delete builds.": "?????????, ?????????????, ??????????, ????????, ?????????????? ? ??????? ??????.",
    "Change RAM, Java, JVM arguments, backups and the build account.": "?????? ???, Java, ????????? JVM, ????????? ????? ? ??????? ??????.",
    "List and read files inside a build.": "???????? ?????? ? ?????? ????? ?????? ??????.",
    "Write, rename, delete, restore and import build files.": "??????????, ???????????????, ???????, ??????????????? ? ????????????? ????? ??????.",
    "Read world info, the map, map tiles and world backups.": "?????? ?????? ????, ?????, ?? ????? ? ????????? ????? ?????.",
    "Run world actions, restore, export and import worlds.": "????????? ???????? ? ??????, ???????????????, ?????????????? ? ????????????? ????.",
    "List servers and ping them.": "???????? ?????? ???????? ? ????????? ????.",
    "Replace the saved server list.": "???????? ??????????? ?????? ????????.",
    "Read resource pack state.": "?????? ????????? ??????? ????????.",
    "Save, toggle and run resource pack actions.": "?????????, ???????? ? ????????? ???????? ? ???????? ????????.",
    "Read and share game or launcher logs.": "?????? ? ?????????? ???? ???? ??? ????????.",
    "Open game or launcher log files in the system viewer.": "????????? ????? ????? ???? ??? ???????? ? ????????? ????????????.",
    "Read the network log and run network checks.": "?????? ??????? ??? ? ????????? ???????? ????.",
    "Clear the network log and change proxy or DNS settings.": "??????? ??????? ??? ? ?????? ????????? ?????? ? DNS.",
    "Read skin state, history and capes.": "?????? ????????? ??????, ??????? ? ?????.",
    "Pick, apply and change skins and capes.": "????????, ????????? ? ?????? ????? ? ?????.",
    "See shared builds and whether sharing is available.": "?????? ????? ?????? ? ??????????? ?????? ???????.",
    "Publish, join, sync and manage members of shared builds.": "???????????, ????????????, ???????????????? ????? ?????? ? ????????? ?? ???????????.",
    "Read version control state and differences.": "?????? ????????? ???????? ?????? ? ???????.",
    "Create, restore, delete and sync versions.": "?????????, ???????????????, ??????? ? ???????????????? ??????.",
    "Read the launcher window state.": "?????? ????????? ???? ????????.",
    "Minimize, maximize, activate, resize and close the launcher window.": "???????????, ?????????????, ????????????, ?????? ?????? ? ????????? ???? ????????.",
    "Change themes, language, RAM, Java, pet, layout and other launcher settings.": "?????? ????, ????, ???, Java, ???????, ????????? ? ?????? ????????? ????????.",
    "Read setup defaults and apply the first-time setup.": "?????? ????????? ?? ????????? ? ????????? ????????? ?????????.",
    "Plan, apply and undo game optimizations.": "???????????, ????????? ? ???????? ??????????? ????.",
    "Check whether a launcher update is available.": "?????????, ???????? ?? ?????????? ????????.",
    "Download updates and restart the launcher.": "????????? ?????????? ? ????????????? ???????.",
    "Pick, apply, clear and open launcher backgrounds.": "????????, ?????????, ??????? ? ????????? ???? ????????.",
    "Call launcher methods that do not belong to a more specific permission.": "???????? ?????? ????????, ?? ???????? ? ????? ?????? ??????????.",
    /* Plugins */
    "Permissions": "Разрешения",
    "Needs permissions": "Нужны разрешения",
    "Allow permissions?": "Выдать разрешения?",
    "This plugin needs these permissions to work:": "Этому плагину нужны эти разрешения для работы:",
    "Allow": "Разрешить",
    "Permissions updated.": "Разрешения обновлены.",
    "Could not update the plugin permissions.": "Не удалось обновить разрешения плагина.",
    "Listed": "В plugin.json",
    "Allowed": "Разрешено",
    "Not needed by this plugin's code.": "Не используется кодом этого плагина.",
    "Needed by this plugin's code, but not listed in plugin.json.": "Нужно коду плагина, но не указано в plugin.json.",
    "Not used by this plugin's code.": "Не используется кодом этого плагина.",
    "Choose what this plugin is allowed to do and edit the permission list stored in plugin.json. Turning a permission off can stop the plugin.": "Выберите, что плагину разрешено делать, и отредактируйте список разрешений в plugin.json. Отключение разрешения может остановить плагин.",
    "Read launcher state": "Читать состояние лаунчера",
    "Control launcher actions": "Управлять действиями лаунчера",
    "Manage plugins": "Управлять плагинами",
    "Add content to launcher screens": "Добавлять элементы на экраны лаунчера",
    "Change launcher styles": "Менять стили лаунчера",
    "See the active build, profiles, the account list summary and settings.": "Видеть активную сборку, профили, список аккаунтов и настройки.",
    "Add, change, select and remove accounts, and sign in for them.": "Добавлять, менять, выбирать и удалять аккаунты, входить в них.",
    "Run launcher actions: launch the game, install content, edit files and change settings.": "Выполнять действия лаунчера: запускать игру, устанавливать контент, изменять файлы и настройки.",
    "Reload, enable, disable and remove plugins.": "Перезагружать, включать, отключать и удалять плагины.",
    "Draw its own blocks inside launcher screens and the accounts pane.": "Рисовать свои блоки на экранах лаунчера и в панели аккаунтов.",
    "Add CSS that restyles launcher screens.": "Добавлять CSS, меняющий оформление экранов лаунчера.",
    "Choose what this plugin is allowed to do. Turning a permission off can stop the plugin.": "Выберите, что плагину разрешено делать. Отключение разрешения может остановить плагин.",
    "This plugin cannot be enabled.": "Этот плагин нельзя включить.",
    "PLUGINS": "ПЛАГИНЫ",
    "PLUGIN": "ПЛАГИН",
    "ABOUT": "О ПРОГРАММЕ",
    "Reload": "Обновить",
    "Reload plugin": "Перезагрузить плагин",
    "Plugin actions": "Действия с плагином",
    "Built in": "Встроенный",
    "Built-in plugins": "Встроенные плагины",
    "Plugins that ship with Nexi Launcher. They can be switched off, but not removed.": "Плагины, которые поставляются вместе с Nexi Launcher. Их можно выключить, но нельзя удалить.",
    "No built-in plugins in this build.": "В этой сборке нет встроенных плагинов.",
    "Delete plugin?": "Удалить плагин?",
    "Plugin deleted.": "Плагин удалён.",
    "Import .zip": "Импорт .zip",
    "Import a plugin from a .zip archive": "Импортировать плагин из .zip архива",
    "Import plugin archive (.zip, .rar, .7z)": "Импортировать архив плагина (.zip, .rar, .7z)",
    "Open plugins folder": "Открыть папку плагинов",
    "Reload plugins": "Перезагрузить плагины",
    "Plugin imported.": "Плагин импортирован.",
    "No plugins installed yet.": "Плагины пока не установлены.",
    "Disable this plugin": "Отключить этот плагин",
    "Enable this plugin": "Включить этот плагин",
    "Invalid": "Ошибка",
    "Disabled": "Выключен",
    "This plugin has not drawn its panel yet.": "Плагин ещё не отрисовал свою панель.",
    "action(s)": "действий",
    "A plugin is a folder with a": "Плагин — это папка с",
    "manifest. Enabled plugins load when the launcher starts and can add a panel and their own backend actions. Bundled plugins ship with the launcher and can be switched off, but not removed. Use Reload to pick up edited files.": "манифестом. Включённые плагины загружаются при запуске лаунчера, могут добавить свою панель и собственные действия в бэкенде. Встроенные плагины поставляются вместе с лаунчером: их можно выключить, но нельзя удалить. «Обновить» перечитывает файлы плагина.",

  };

  const ATTRS = ["placeholder", "title", "aria-label"];

  const plural = (n, one, few, many) => {
    const mod10 = Math.abs(n) % 10;
    const mod100 = Math.abs(n) % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  };

  const noun = (word, n) => {
    if (word === "mods" || word === "mod") {
      return plural(n, "мод", "мода", "модов");
    }
    if (word === "resource packs" || word === "resource pack") {
      return plural(n, "ресурспак", "ресурспака", "ресурспаков");
    }
    if (word === "shaders" || word === "shader pack") {
      return plural(n, "шейдерпак", "шейдерпака", "шейдерпаков");
    }
    if (word === "modpacks" || word === "modpack") {
      return plural(n, "модпак", "модпака", "модпаков");
    }
    if (word === "worlds" || word === "world") {
      return plural(n, "мир", "мира", "миров");
    }
    if (word === "screenshots" || word === "screenshot") {
      return plural(n, "скриншот", "скриншота", "скриншотов");
    }
    return word;
  };

  const sectionName = (word) => ({
    "mods": "моды",
    "resource packs": "ресурспаки",
    "shaders": "шейдеры",
    "modpacks": "модпаки",
  }[word] || word);

  const RULES = [
    [/^Install selected \((\d+)\)$/, (m) => `Установить выбранные (${m[1]})`],
    /* Download destination: build and folder named in the strip and statuses */
    [/^Installing (\d+) (item|items) into (.+) → (.+)…$/, (m) =>
      `Устанавливаем ${m[1]} ${plural(+m[1], "элемент", "элемента", "элементов")} в «${m[3]}» → ${m[4]}…`],
    [/^Installed (\d+) (item|items) into (.+) → (.+)\.$/, (m) =>
      `Установлено ${m[1]} ${plural(+m[1], "элемент", "элемента", "элементов")} в «${m[3]}» → ${m[4]}.`],
    [/^Installing (.+) into (.+) → (.+)…$/, (m) =>
      `Устанавливаем ${m[1]} в «${m[2]}» → ${m[3]}…`],
    [/^Installed (.+) into (.+) → (.+)\.$/, (m) =>
      `Установлено: ${m[1]} в «${m[2]}» → ${m[3]}.`],
    [/^Already installed: (.+) in (.+) → (.+)\.$/, (m) =>
      `Уже установлено: ${m[1]} в «${m[2]}» → ${m[3]}.`],
    [/^Installed (.+) as a new build\.$/, (m) =>
      `Установлено: ${m[1]} как новая сборка.`],
    [/^Install into (.+) → (.+)$/, (m) =>
      `Установить в «${m[1]}» → ${m[2]}`],
    [/^Installs into (.+) → (.+)$/, (m) =>
      `Устанавливается в «${m[1]}» → ${m[2]}`],
    [/^Installed in (.+) → (.+)$/, (m) =>
      `Установлено в «${m[1]}» → ${m[2]}`],
    [/^Log shared: (https?:\/\/\S+) — link copied to clipboard\.$/, (m) =>
      `Лог отправлен: ${m[1]} — ссылка скопирована в буфер обмена.`],
    [/^mclo\.gs link copied: (https?:\/\/\S+)$/, (m) =>
      `Ссылка mclo.gs скопирована: ${m[1]}`],
    [/^mclo\.gs refused the log: (.+)$/, (m) =>
      `mclo.gs отклонил лог: ${m[1]}`],
    [/^(.+) will be removed from the plugins folder\. This cannot be undone\.$/, (m) =>
      `Плагин «${m[1]}» будет удалён из папки плагинов. Это нельзя отменить.`],
    [/^Plugin imported: (.+)$/, (m) => `Плагин импортирован: ${m[1]}`],
    /* Build versions */
    [/^Everything matches “(.+)”\.$/, (m) => `Всё совпадает с «${m[1]}».`],
    [/^(\d+) changes? since “(.+)”$/, (m) =>
      `Изменений с «${m[2]}»: ${m[1]}`],
    [/^(\d+) files?$/, (m) =>
      `${m[1]} ${plural(Number(m[1]), "файл", "файла", "файлов")}`],
    [/^\+(\d+) more files?$/, (m) =>
      `+${m[1]} ${plural(Number(m[1]), "файл", "файла", "файлов")} ещё`],
    [/^(\d+) added$/, (m) => `Добавлено: ${m[1]}`],
    [/^(\d+) changed$/, (m) => `Изменено: ${m[1]}`],
    [/^(\d+) removed$/, (m) => `Удалено: ${m[1]}`],
    [/^(\d+) saved versions? — restore any of them at any time\.$/, (m) =>
      `Сохранённых версий: ${m[1]} — любую можно восстановить в любой момент.`],
    [/^“(.+)” selected$/, (m) => `Выбрана «${m[1]}»`],
    [/^Saved "(.+)" - (\d+) files?\.$/, (m) =>
      `Сохранено «${m[1]}» — файлов: ${m[2]}.`],
    [/^Restored "(.+)" - (\d+) files? written(?:, (\d+) removed)?( \(the previous state was saved first\))?\.$/, (m) =>
      `Восстановлена «${m[1]}» — записано файлов: ${m[2]}`
      + `${m[3] ? `, удалено: ${m[3]}` : ""}`
      + `${m[4] ? " (предыдущее состояние сохранено заранее)" : ""}.`],
    [/^Could not save the version: (.+)$/, (m) =>
      `Не удалось сохранить версию: ${m[1]}`],
    [/^Could not open the folder picker: (.+)$/, (m) =>
      `Не удалось открыть выбор папки: ${m[1]}`],
    [/^Versions will sync through (.+)\.$/, (m) =>
      `Версии будут синхронизироваться через ${m[1]}.`],
    [/^(.+) \(not available\)$/, (m) => `${m[1]} (недоступна)`],
    [/^Uploaded (\d+) versions? to the sync folder\.$/, (m) =>
      `Выгружено версий в папку синхронизации: ${m[1]}.`],
    [/^Uploaded (\d+) versions? to the sync folder\. (\d+) version\(s\) were skipped because their files are missing\.$/, (m) =>
      `Выгружено версий в папку синхронизации: ${m[1]}. Пропущено: ${m[2]} — их файлы не найдены.`],
    [/^Imported (\d+) versions? from the sync folder\.$/, (m) =>
      `Импортировано версий из папки синхронизации: ${m[1]}.`],
    [/^Imported (\d+) versions? from the sync folder\. (\d+) version\(s\) were skipped because their files are missing\.$/, (m) =>
      `Импортировано версий из папки синхронизации: ${m[1]}. Пропущено: ${m[2]} — их файлы не найдены.`],
    [/^Memory for “(.*)”$/, (m) => `Память для «${m[1]}»`],
    [/^(\d+) builds? selected$/, (m) => `Выбрано сборок: ${m[1]}`],
    [/^Import (\d+) builds?$/, (m) => `Импортировать (${m[1]})`],
    [/^Imported (\d+) builds?\.$/, (m) => `Импортировано сборок: ${m[1]}.`],
    [/^Imported (\d+) of (\d+)\. (.+)$/, (m) => `Импортировано ${m[1]} из ${m[2]}. ${m[3]}`],
    [/^Importing (.+) \((\d+)\/(\d+)\)… This can take a few minutes\.$/, (m) => `Импортируем ${m[1]} (${m[2]}/${m[3]})… Это может занять несколько минут.`],
    [/^Imported: (.+)$/, (m) => `Импортировано: ${m[1]}`],
    [/^Reading (.+)…$/, (m) => `Читаем ${m[1]}…`],
    [/^Importing (.+)…$/, (m) => `Импортируем ${m[1]}…`],
    [/^Could not unpack this archive \((.+)\)\. A RAR file may need a newer Windows build or 7-Zip installed\.$/, (m) =>
      `Не удалось распаковать архив (${m[1]}). Для RAR может понадобиться свежая Windows или установленный 7-Zip.`],
    [/^Could not unpack the \.7z archive: (.+)$/, (m) => `Не удалось распаковать .7z: ${m[1]}`],
    [/^Minecraft version unknown · (.+)$/, (m) => `Версия Minecraft неизвестна · ${m[1]}`],
    [/^Minecraft (\S+) · Vanilla$/, (m) => `Minecraft ${m[1]} · Ванильная`],
    [/^([\d,]+) modpacks? found\.$/, (m) => `${m[1]} модпаков найдено.`],
    /* Shared builds */
    [/^By (.+)$/, (m) => `От ${m[1]}`],
    [/^Minecraft (\S+) · ((?:Fabric|Forge|NeoForge|Quilt|vanilla)(?: [\w.+-]+)?) · (\d+) mods(?: · (\d+) packs)?(?: · rev (\d+))?$/, (m) =>
      `Minecraft ${m[1]} · ${m[2]} · модов: ${m[3]}${m[4] ? ` · паков: ${m[4]}` : ""}${m[5] ? ` · рев. ${m[5]}` : ""}`],
    [/^(.+) · MC (\S+) · (Fabric|Forge|NeoForge|Quilt|vanilla) · (\d+) mods(?: · (\d+) packs)?$/, (m) =>
      `${m[1]} · MC ${m[2]} · ${m[3]} · модов: ${m[4]}${m[5] ? ` · паков: ${m[5]}` : ""}`],
    [/^Applying “(.+)”…$/, (m) => `Применяем «${m[1]}»…`],
    [/^Published "(.+)" to your friends\.$/, (m) =>
      `Сборка «${m[1]}» опубликована для друзей.`],
    [/^Shared build updated \(revision (\d+)\)\.$/, (m) =>
      `Общая сборка обновлена (ревизия ${m[1]}).`],
    [/^Shared build updated — friends get the new revision on their next check\.$/, () =>
      "Общая сборка обновлена — друзья получат новую ревизию при следующей проверке."],
    [/^The shared build is already up to date\.$/, () =>
      "Общая сборка уже актуальна."],
    [/^Updated to the latest revision\.$/, () =>
      "Обновлено до последней ревизии."],
    [/^Already up to date with the shared build\.$/, () =>
      "Уже актуально — совпадает с общей сборкой."],
    [/^Shared builds updated \((\d+) change\(s\)\)\.$/, (m) =>
      `Общие сборки обновлены (изменений: ${m[1]}).`],
    [/^Updated (\d+) item\(s\); (\d+) failed and will retry: (.+)$/, (m) =>
      `Обновлено элементов: ${m[1]}; не удалось: ${m[2]}, повторим позже: ${m[3]}`],
    [/^Added "(.+)" with (\d+) item\(s\) from the shared build\.(?: Removed (\d+) leftover item\(s\)\.)?$/, (m) =>
      `Сборка «${m[1]}» добавлена, элементов: ${m[2]}.${m[3] ? ` Удалено лишних файлов: ${m[3]}.` : ""}`],
    [/^Added "(.+)" — (\d+) item\(s\) downloaded, (\d+) will retry: (.+)$/, (m) =>
      `Сборка «${m[1]}» добавлена — скачано: ${m[2]}, повторим позже: ${m[3]}. ${m[4]}`],
    [/^Added "(.+)", but the files are not ready yet: (.+)\. It will retry automatically\.$/, (m) =>
      `Сборка «${m[1]}» добавлена, но файлы ещё не готовы: ${m[2]}. Повторим автоматически.`],
    [/^Stopped following "(.+)"\.$/, (m) => `Больше не следуем за «${m[1]}».`],
    [/^This profile follows a friend's build\. Stop following it first to publish your own\.$/, () =>
      "Эта сборка следует за сборкой друга. Сначала перестаньте следовать, чтобы опубликовать свою."],
    [/^Shared build sync failed: (.+)$/, (m) =>
      `Не удалось синхронизировать общую сборку: ${m[1]}`],
    [/^That shared build is invalid\.$/, () => "Некорректная общая сборка."],
    [/^That friend is invalid\.$/, () => "Некорректный друг."],
    [/^This profile is not shared\.$/, () => "Эта сборка не является общей."],
    [/^This profile is not linked to a shared build\.$/, () =>
      "Эта сборка не привязана к общей сборке."],
    [/^Publish this profile before adding friends\.$/, () =>
      "Сначала опубликуйте эту сборку, потом добавляйте друзей."],
    [/^Sign in to Nexi first\.$/, () => "Сначала войдите в Nexi."],
    [/^This profile has no Minecraft version\.$/, () =>
      "В этой сборке не указана версия Minecraft."],
    [/^The shared build has no Minecraft version\.$/, () =>
      "В общей сборке не указана версия Minecraft."],
    [/^Another task is already running\.$/, () =>
      "Уже выполняется другая задача."],
    [/^Link a Minecraft account to Nexi ID (.+?)\? Choose the account you are signed in with — it will be saved on the site\.$/, (m) =>
      `Привязать аккаунт Minecraft к Nexi ID ${m[1]}? Выберите аккаунт, под которым вы вошли, — он сохранится на сайте.`],
    /* Mods pane: per-mod updates and the version picker */
    [/^(.*) · update available(?: \((.+)\))?( · .*)?$/, (m) =>
      `${m[1]} · доступно обновление${m[2] ? ` (${m[2]})` : ""}${m[3] || ""}`],
    [/^update available(?: \((.+)\))?$/, (m) =>
      `доступно обновление${m[1] ? ` (${m[1]})` : ""}`],
    [/^(.*) · untracked( · .*)?$/, (m) =>
      `${m[1]} · без учёта${m[2] || ""}`],
    [/^(.*) · switched off( · .*)?$/, (m) =>
      `${m[1]} · выключен${m[2] || ""}`],
    [/^Checking (.+) \((\d+)\/(\d+)\)…$/, (m) =>
      `Проверяем ${m[1]} (${m[2]}/${m[3]})…`],
    [/^Updating (.+)…$/, (m) => `Обновляем ${m[1]}…`],
    [/^Downloading (.+)…$/, (m) => `Скачиваем ${m[1]}…`],
    [/^Switched to (.+)\.$/, (m) => `Версия изменена на ${m[1]}.`],
    [/^Already on (.+)\.$/, (m) => `Уже установлена версия ${m[1]}.`],
    [/^Update failed: (.*)$/, (m) => `Не удалось обновить: ${m[1]}`],
    [/^Switching to (.+)…$/, (m) => `Переключаем на ${m[1]}…`],
    [/^(.*) · update available \((.+)\)$/, (m) =>
      `${m[1]} · доступно обновление (${m[2]})`],
    [/^(.*) · update available$/, (m) => `${m[1]} · доступно обновление`],
    [/^Update available: (.+)$/, (m) => `Доступно обновление: ${m[1]}`],
    /* Auto-fix plan */
    [/^Switch (.+) to (.+)$/, (m) => `Переключить ${m[1]} на ${m[2]}`],
    [/^Switch off (.+)$/, (m) => `Отключить ${m[1]}`],
    [/^Switch on (.+)$/, (m) => `Включить ${m[1]}`],
    [/^Install (.+) by hand — it could not be found in the catalogue\.$/, (m) =>
      `Установите ${m[1]} вручную — в каталоге он не найден.`],
    [/^Install (.+)$/, (m) => `Установить ${m[1]}`],
    [/^Another copy is kept \((.+)\)$/, (m) =>
      `Оставлена другая копия (${m[1]})`],
    [/^Another mod requires it$/, () => "Требуется другому моду"],
    [/^Supports Minecraft (.+)$/, (m) => `Поддерживает Minecraft ${m[1]}`],
    [/^Required by (.+)$/, (m) => `Требуется для ${m[1]}`],
    [/^No compatible version was found$/, () => "Совместимая версия не найдена"],
    [/^A (.+) build was found for Minecraft (.+)$/, (m) =>
      `Найдена сборка ${m[1]} для Minecraft ${m[2]}`],
    [/^No (.+) build was found in the catalogue$/, (m) =>
      `В каталоге нет сборки ${m[1]}`],
    [/^(\d+) changes? will be applied to “(.+)”\. You can cancel and nothing changes\.$/, (m) =>
      `К сборке «${m[2]}» будет применено изменений: ${m[1]}. Можно отменить — ничего не изменится.`],
    [/^(\d+) issues? need manual attention: (.+)$/, (m) =>
      `${m[1]} ${plural(+m[1], "проблема требует", "проблемы требуют", "проблем требуют")} ручного вмешательства: ${m[2]}`],
    /* Crash fix review */
    [/^(\d+) of (\d+) selected$/, (m) => `выбрано ${m[1]} из ${m[2]}`],
    [/^Raise memory to (\d+) GB$/, (m) =>
      `Увеличить память до ${m[1]} ГБ`],
    [/^This profile uses (\d+) GB; the game needed more\.$/, (m) =>
      `Эта сборка использует ${m[1]} ГБ, а игре нужно больше.`],
    [/^Moves options\.txt aside so Minecraft starts with defaults\.$/, () =>
      "Убирает options.txt в сторону, чтобы Minecraft запустился с настройками по умолчанию."],
    [/^Moves the shaderpacks folder aside; rename it back to restore the packs\.$/, () =>
      "Убирает папку shaderpacks в сторону; переименуйте её обратно, чтобы вернуть шейдеры."],
    [/^Starts the game without mods; rename the folder back to restore them\.$/, () =>
      "Запускает игру без модов; переименуйте папку обратно, чтобы вернуть их."],
    [/^Also clears the saved shader selection\.$/, () =>
      "Также сбрасывает выбранные шейдеры."],
    [/^Re-downloads missing or damaged libraries and assets\.$/, () =>
      "Заново скачивает отсутствующие или повреждённые библиотеки и ресурсы."],
    [/^Safe to run when the cause is unknown\.$/, () =>
      "Безопасно запускать, если причина неизвестна."],
    [/^Re-downloads a damaged runtime and missing libraries\.$/, () =>
      "Заново скачивает повреждённую Java и недостающие библиотеки."],
    [/^The launcher will pick the runtime this version expects\.$/, () =>
      "Лаунчер выберет Java, подходящую для этой версии."],
    [/^Applied (\d+) of (\d+) change\(s\)\.$/, (m) =>
      `Применено изменений: ${m[1]} из ${m[2]}.`],
    [/^Pick another version\. Only versions compatible with (.+) and the profile's mod loader are listed\.$/, (m) =>
      `Выберите другую версию. Показаны только версии, совместимые с ${m[1]} и загрузчиком модов сборки.`],
    /* Launcher update */
    [/^Not checked$/, () => "Не проверялось"],
    [/^Up to date$/, () => "Последняя версия"],
    [/^Updating…$/, () => "Обновляем…"],
    [/^Updating… (\d+)%$/, (m) => `Обновляем… ${m[1]}%`],
    [/^Restarting…$/, () => "Перезапуск…"],
    [/^(v[\d.]+) available$/, (m) => `Доступна ${m[1]}`],
    [/^Update to (v[\d.]+)$/, (m) => `Обновить до ${m[1]}`],
    [/^You are running the latest version \((.+)\)\.$/, (m) =>
      `У вас последняя версия (${m[1]}).`],
    [/^Nexi Launcher (v[\d.]+) is available\.$/, (m) =>
      `Доступна Nexi Launcher ${m[1]}.`],
    [/^Nexi Launcher (v[\d.]+) is available\. Press Update to install it — the launcher will restart, and accounts, settings and profiles are kept\.$/, (m) =>
      `Доступна Nexi Launcher ${m[1]}. Нажмите «Обновить» — лаунчер перезапустится, аккаунты, настройки и сборки сохранятся.`],
    [/^Click Update again to download Nexi Launcher (v[\d.]+) and restart the launcher\.$/, (m) =>
      `Нажмите «Обновить» ещё раз, чтобы скачать Nexi Launcher ${m[1]} и перезапустить лаунчер.`],
    [/^Downloading Nexi Launcher (v[\d.]+)…$/, (m) =>
      `Скачиваем Nexi Launcher ${m[1]}…`],
    [/^Could not check for updates: (.+)$/, (m) =>
      `Не удалось проверить обновления: ${m[1]}`],
    [/^Update failed\.$/, () => "Не удалось обновить."],
    [/^(.*) — Minecraft (.*) · vanilla$/, (m) =>
      `${m[1]} — Minecraft ${m[2]} · ванильная`],
    [/^Minecraft (.+) · vanilla$/, (m) => `Minecraft ${m[1]} · ванильная`],
    [/^(.+) · Minecraft (.+) · currently vanilla$/, (m) =>
      `${m[1]} · Minecraft ${m[2]} · сейчас ванильная`],
    [/^Searching (Modrinth|CurseForge)…$/, (m) => `Поиск в ${m[1]}…`],
    [/^(Modrinth|CurseForge) · (mods|resource packs|shaders|modpacks)( · .*)?$/, (m) =>
      `${m[1]} · ${sectionName(m[2])}${(m[3] || "")
        .replace("all versions", "все версии")
        .replace("any loader", "любой загрузчик")
        .replace("installs as a new profile", "устанавливаются как новая сборка")}`],
    [/^Launcher default · (.*)$/, (m) => `Как в настройках · ${m[1]}`],
    [/^Uses the active account: (.*)$/, (m) =>
      `Используется активный аккаунт: ${m[1]}`],
    [/^(\d+) total$/, (m) => `${m[1]} всего`],
    [/^(\d+) versions — pick one$/, (m) =>
      `${m[1]} ${plural(+m[1], "версия", "версии", "версий")} — выберите одну`],
    [/^(\d+) builds found — press Install loader$/, (m) =>
      `Найдено ${m[1]} ${plural(+m[1], "сборка", "сборки", "сборок")} — нажмите «Установить загрузчик»`],
    [/^(\d+) (Fabric|Forge|NeoForge) builds found\.$/, (m) =>
      `Найдено ${m[1]} ${plural(+m[1], "сборка", "сборки", "сборок")} ${m[2]}.`],
    [/^Looking up (.+) builds for (.+)…$/, (m) =>
      `Ищем сборки ${m[1]} для ${m[2]}…`],
    [/^Looking up (.+) builds for (.+)… \((\d+:\d+)\)$/, (m) =>
      `Ищем сборки ${m[1]} для ${m[2]}… (${m[3]})`],
    [/^Installing (.+) for (.+)…$/, (m) =>
      `Устанавливаем ${m[1]} для ${m[2]}…`],
    [/^Installing (.+) for (.+)… \((\d+:\d+)\)$/, (m) =>
      `Устанавливаем ${m[1]} для ${m[2]}… (${m[3]})`],
    [/^Downloading Minecraft (.+)…$/, (m) =>
      `Скачиваем Minecraft ${m[1]}…`],
    [/^Installed (.+) — this profile now runs "(.+)"$/, (m) =>
      `Установлено: ${m[1]} — эта сборка теперь запускает «${m[2]}»`],
    [/^No (.+) builds for (.+) — try another loader or Refresh\.$/, (m) =>
      `Нет сборок ${m[1]} для ${m[2]} — попробуйте другой загрузчик или «Обновить».`],
    [/^No (.+) builds for (.+) — try another loader\.$/, (m) =>
      `Нет сборок ${m[1]} для ${m[2]} — попробуйте другой загрузчик.`],
    [/^(.+) is unreachable — the build list came from the Prism meta index\.$/, (m) =>
      `${m[1]} недоступен — список сборок получен из метаданных Prism.`],
    [/^Could not list builds: maven\.neoforged\.net is unreachable; check the connection or the proxy in Settings → Network\.$/, () =>
      "Не удалось получить список сборок: maven.neoforged.net недоступен. Проверьте подключение или прокси в «Настройки → Сеть»."],
    [/^Install failed: maven\.neoforged\.net is unreachable; check the connection or the proxy in Settings → Network\.$/, () =>
      "Ошибка установки: maven.neoforged.net недоступен. Проверьте подключение или прокси в «Настройки → Сеть»."],
    [/^Could not list builds: The NeoForge build list could not be read: (.*)$/, (m) =>
      `Не удалось получить список сборок: не удалось прочитать список сборок NeoForge: ${m[1]}`],
    [/^Could not list builds: (.*)$/, (m) =>
      `Не удалось получить список сборок: ${m[1]}`],
    [/^Could not load the Mojang version list: (.*)$/, (m) =>
      `Не удалось загрузить список версий Mojang: ${m[1]}`],
    [/^(\d+) of (\d+) (mods|resource packs|shaders|modpacks)$/, (m) =>
      `${m[1]} из ${m[2]} ${noun(m[3], +m[2])}`],
    [/^(\d+) downloads$/, (m) =>
      `${m[1]} ${plural(+m[1], "загрузка", "загрузки", "загрузок")}`],
    [/^Downloading (.*) \((\d+)\/(\d+)\)…$/, (m) =>
      `Скачиваем ${m[1]} (${m[2]}/${m[3]})…`],
    [/^Installed (\d+) of (\d+) — (.*)$/, (m) =>
      `Установлено ${m[1]} из ${m[2]} — ${m[3]}`],
    [/^Installed (\d+) (item|items)\.$/, (m) =>
      `Установлено ${m[1]} ${plural(+m[1], "элемент", "элемента", "элементов")}.`],
    [/^Preparing (.*) — this can take a while…$/, (m) =>
      `Подготавливаем ${m[1]} — это может занять время…`],
    [/^Preparing (.*)…$/, (m) => `Подготавливаем ${m[1]}…`],
    [/^Removing (.*)…$/, (m) => `Удаляем ${m[1]}…`],
    [/^Installing (.*)…$/, (m) => `Устанавливаем ${m[1]}…`],
    [/^Restoring (.*)…$/, (m) => `Восстанавливаем ${m[1]}…`],
    [/^Checking (.*)…$/, (m) => `Проверяем ${m[1]}…`],
    [/^(\d+) (mods?|resource packs?|shader packs?|worlds?|screenshots?) in this profile$/, (m) =>
      `${m[1]} ${noun(m[2], +m[1])} в этой сборке`],
    [/^Theme: (.*)\.$/, (m) => `Тема: ${m[1]}.`],
    [/^(\d+) of (\d+) hosts unreachable$/, (m) =>
      `${m[1]} из ${m[2]} серверов недоступны`],
    [/^All (\d+) hosts reachable$/, (m) =>
      `Все ${m[1]} серверов доступны`],
    [/^Colour mode: (.*)\.$/, (m) => `Цветовая тема: ${m[1]}.`],
    [/^Language: (.*)\.$/, (m) => `Язык: ${m[1]}.`],
    [/^Companion: (.*)\.$/, (m) => `Компаньон: ${m[1]}.`],
    [/^Removed (.*)\.$/, (m) => `${m[1]} удалён.`],
    [/^Signed in as (.*)\.$/, (m) => `Вход выполнен: ${m[1]}.`],
    [/^Signed in to Nexi as (.*)\.$/, (m) =>
      `Вы вошли в Nexi как ${m[1]}.`],
    [/^(\d+) online · (.*)$/, (m) => `${m[1]} в игре · ${m[2]}`],
    [/^(.+) · Minecraft not linked$/, (m) =>
      `${m[1]} · Minecraft не привязан`],
    [/^Could not listen for the browser redirect: (.*)$/, (m) =>
      `Не удалось открыть локальный порт для возврата из браузера: ${m[1]}`],
    [/^Starting "(.*)"…$/, (m) => `Запускаем «${m[1]}»…`],
    /* Home */
    [/^Starting "(.*)" in "(.*)"…$/, (m) =>
      `Запускаем «${m[1]}» в мире «${m[2]}»…`],
    [/^Play "(.*)"$/, (m) => `Играть: «${m[1]}»`],
    [/^Selected "(.*)" — Play starts it\.$/, (m) =>
      `Выбрана сборка «${m[1]}» — «Играть» запустит её.`],
    [/^Play (.+)$/, (m) => `Играть: ${m[1]}`],
    [/^Continue in "(.*)"$/, (m) => `Продолжить в «${m[1]}»`],
    [/^just now$/, "только что"],
    [/^(\d+) h(?: (\d+) min)?$/, (m) =>
      m[2] ? `${m[1]} ч ${m[2]} мин` : `${m[1]} ч`],
    [/^(\d+) min$/, (m) => `${m[1]} мин`],
    [/^(\d+) min ago$/, (m) =>
      `${m[1]} ${plural(+m[1], "минуту", "минуты", "минут")} назад`],
    [/^(\d+) h ago$/, (m) => `${m[1]} ч назад`],
    [/^(\d+) d ago$/, (m) => `${m[1]} дн назад`],
    [/^Java set: (.*)$/, (m) => `Java: ${m[1]}`],
    [/^Press Delete again to permanently remove "(.*)" — its worlds, mods and configs are deleted, shared versions stay\.$/, (m) =>
      `Нажмите «Удалить» ещё раз, чтобы навсегда удалить «${m[1]}» — миры, моды и конфиги будут стёрты, общие версии останутся.`],
    [/^Remove (.*)$/, (m) => `Удалить ${m[1]}`],
    [/^Updated to (.*)\.$/, (m) => `Обновлено до ${m[1]}.`],
    [/^Updated (\d+) mod\(s\)(.*)$/, (m) =>
      `Обновлено ${m[1]} ${plural(+m[1], "мод", "мода", "модов")}${m[2]}`],
    [/^Select a profile to manage its (.*)\.$/, (m) =>
      `Выберите сборку, чтобы управлять: ${sectionName(m[1])}.`],
    [/^Select a profile to browse (.*)\.$/, (m) =>
      `Выберите сборку для обзора: ${sectionName(m[1])}.`],
    [/^Select a profile to manage (.*)\.$/, (m) =>
      `Выберите сборку, чтобы управлять: ${sectionName(m[1])}.`],
    /* Mod on/off and the conflict report. */
    [/^(\d+) (mods?) in this profile · (\d+) off$/, (m) =>
      `${m[1]} ${noun(m[2], +m[1])} в этой сборке · выключено ${m[3]}`],
    [/^Enabling (.*)…$/, (m) => `Включаем ${m[1]}…`],
    [/^Disabling (.*)…$/, (m) => `Отключаем ${m[1]}…`],
    [/^Checking installed mods for conflicts…$/, "Проверяем установленные моды на конфликты…"],
    [/^Found (\d+) conflicts? in this profile\.$/, (m) =>
      `Найдено конфликтов: ${m[1]}.`],
    [/^No mod conflicts found\.$/, "Конфликтов между модами не найдено."],
    [/^Enabled (.*)\.$/, (m) => `${m[1]} включён.`],
    [/^Disabled (.*)\.$/, (m) => `${m[1]} отключён.`],
    [/^(.*) is already (on|off)\.$/, (m) =>
      `${m[1]} ${m[2] === "on" ? "уже включён" : "уже выключен"}.`],
    [/^Switched off: (.*)$/, (m) => `Отключено: ${m[1]}`],
    [/^Nothing to fix automatically\.$/, "Нечего исправлять автоматически."],
    [/^(\d+) changes? will be applied to “(.+)”\. You can cancel and nothing changes\.$/,
      (m) => `${m[1]} ${plural(+m[1], "изменение", "изменения", "изменений")} `
        + `будет применено к «${m[2]}». Можно отменить — ничего не изменится.`],
    [/^(\d+) issues? need manual attention: (.+)$/, (m) =>
      `${m[1]} ${plural(+m[1], "проблема требует", "проблемы требуют", "проблем требуют")} `
      + `ручного вмешательства: ${m[2]}`],
    [/^Applied (\d+) of (\d+) change\(s\)\.$/, (m) =>
      `Применено ${m[1]} из ${m[2]} изменений.`],
    [/^Switched on (.+)\.$/, (m) => `${m[1]} включён.`],
    [/^Switched off (.+)\.$/, (m) => `${m[1]} отключён.`],
    [/^Switch off (.+)$/, (m) => `Отключить ${m[1]}`],
    [/^Switch on (.+)$/, (m) => `Включить ${m[1]}`],
    [/^Install (.+)$/, (m) => `Установить ${m[1]}`],
    [/^Switch (.+) to (.+)$/, (m) => `Сменить ${m[1]} на ${m[2]}`],
    [/^No compatible versions of (.+) for (Minecraft .+) were found\.$/,
      (m) => `Для ${m[1]} не найдено совместимых версий для ${m[2]}.`],
    [/^No compatible versions of (.+) for (Minecraft .+) for the (.+) loader were found\.$/,
      (m) => `Для ${m[1]} не найдено совместимых версий для ${m[2]} `
        + `с загрузчиком ${m[3]}.`],
    [/^(.+) is not linked to Modrinth, so no update can be found for it\.$/,
      (m) => `${m[1]} не связан с Modrinth, поэтому обновление не найти.`],
    [/^This mod is not linked to a catalogue, so updates cannot be checked\.$/,
      "Этот мод не связан с каталогом, поэтому обновления не проверить."],
    [/^This mod is not linked to a catalogue, so its versions cannot be listed\.$/,
      "Этот мод не связан с каталогом, поэтому его версии не показать."],
    [/^Nothing left to switch off\.$/, "Нечего отключать."],
    [/^Could not rename (.*): (.*)$/, (m) =>
      `Не удалось переименовать ${m[1]}: ${m[2]}`],
    [/^(\d+) conflicts? among (\d+) enabled mods?$/, (m) =>
      `${m[1]} ${plural(+m[1], "конфликт", "конфликта", "конфликтов")} `
      + `среди ${m[2]} ${plural(+m[2], "включённого мода", "включённых модов", "включённых модов")}`],
    [/^No conflicts in (\d+) enabled mods?$/, (m) =>
      `Конфликтов нет среди ${m[1]} ${plural(+m[1], "включённого мода", "включённых модов", "включённых модов")}`],
    [/^Ignored \((\d+)\)$/, (m) => `Игнор (${m[1]})`],
    [/^Ignoring (.*)\.$/, (m) => `Игнорируем: ${m[1]}.`],
    [/^Showing (.*) again\.$/, (m) => `Снова показываем: ${m[1]}.`],
    [/^This conflict is no longer in the profile\.$/, "Этого конфликта больше нет в сборке."],
    [/^Could not save the ignored conflict: (.*)$/, (m) =>
      `Не удалось сохранить игнорируемый конфликт: ${m[1]}`],
    [/^(.+) is installed more than once$/, (m) =>
      `${m[1]} установлен несколько раз`],
    [/^Several jars provide the same mod id\. Minecraft loads one of them at random and usually crashes\. Keeping (.*)\.$/,
      (m) => `Несколько jar-файлов содержат один и тот же id мода. Minecraft `
        + `загрузит случайный из них и обычно упадёт. Оставлен ${m[1]}.`],
    [/^(.+) is a (Fabric|Forge|NeoForge) mod$/, (m) =>
      `${m[1]} — мод для ${m[2]}`],
    [/^This profile runs (Fabric|Forge|NeoForge)\. The mod loader will ignore or reject this jar, and a wrong loader usually stops the game from starting\.$/,
      (m) => `Эта сборка работает на ${m[1]}. Загрузчик проигнорирует или `
        + `отклонит этот jar, и игра обычно не запускается.`],
    [/^(.+) may not support Minecraft (.*)$/, (m) =>
      `${m[1]} может не поддерживать Minecraft ${m[2]}`],
    [/^The jar(?:'s metadata)? declares (.*) while the profile runs (.*)\.$/, (m) =>
      `Мод заявляет ${m[1]}, а сборка работает на ${m[2]}.`],
    [/^(.+) is missing a dependency$/, (m) =>
      `${m[1]}: не хватает зависимости`],
    [/^Required but not installed: (.*)\. Install the library mods, or switch this mod off until you do\.$/,
      (m) => `Требуется, но не установлено: ${m[1]}. Установите моды-`
        + `библиотеки или отключите этот мод.`],
    [/^Installing dependencies for (.*)…$/, (m) =>
      `Устанавливаем зависимости для ${m[1]}…`],
    [/^Looking this mod up in the catalogue…$/, "Ищем этот мод в каталоге…"],
    [/^This mod is no longer installed\.$/, "Этот мод больше не установлен."],
    [/^Looking up (.*)\.\.\.$/, (m) => `Ищем ${m[1]}…`],
    [/^Nothing is missing for this mod\.$/, "Этому моду ничего не хватает."],
    [/^Installed dependencies: (.*)$/, (m) => `Установлены зависимости: ${m[1]}`],
    [/^Not found on Modrinth: (.*)$/, (m) => `Не найдено на Modrinth: ${m[1]}`],
    [/^Nothing was installed\.$/, "Ничего не установлено."],
    [/^Could not find "(.*)" on Modrinth\.$/, (m) =>
      `Не удалось найти «${m[1]}» на Modrinth.`],
    [/^The jar does not declare a mod id, so it cannot be looked up in the catalogue\.$/,
      "Jar-файл не содержит id мода, поэтому его нельзя найти в каталоге."],
    /* Messages produced by the Python backend. */
    [/^Created "(.*)"\.$/, (m) => `Создана сборка «${m[1]}».`],
    [/^Created "(.*)" with (.*)$/, (m) =>
      `Создана сборка «${m[1]}» с ${m[2]}`],
    [/^Profile "(.*)" was created, but (.*)$/, (m) =>
      `Сборка «${m[1]}» создана, но ${m[2]}`],
    [/^Renamed to "(.*)"\.$/, (m) => `Переименовано в «${m[1]}».`],
    [/^"(.*)" now uses the active account from Settings\.$/, (m) =>
      `«${m[1]}» использует активный аккаунт из настроек.`],
    [/^"(.*)" now signs in as (.*)\.$/, (m) =>
      `«${m[1]}» теперь входит как ${m[2]}.`],
    [/^"(.*)" now runs Minecraft (.*) with (.*)\.$/, (m) =>
      `«${m[1]}» теперь запускает Minecraft ${m[2]} с ${m[3]}.`],
    [/^"(.*)" now runs Minecraft (.*)\.$/, (m) =>
      `«${m[1]}» теперь запускает Minecraft ${m[2]}.`],
    [/^Duplicated "(.*)" as "(.*)" — (.*)$/, (m) =>
      `Сборка «${m[1]}» скопирована как «${m[2]}» — ${m[3]}`],
    [/^Checked (\d+) files — re-downloaded (\d+) (.*)$/, (m) =>
      `Проверено ${m[1]} ${plural(+m[1], "файл", "файла", "файлов")} — заново скачано ${m[2]} ${plural(+m[2], "файл", "файла", "файлов")}`],
    [/^Checked (\d+) files — everything is intact\.$/, (m) =>
      `Проверено ${m[1]} ${plural(+m[1], "файл", "файла", "файлов")} — всё на месте.`],
    [/^Backed up (\d+) world\(s\) to (.*)$/, (m) =>
      `Сохранено ${m[1]} ${plural(+m[1], "мир", "мира", "миров")} в ${m[2]}`],
    [/^Imported "(.*)" — Minecraft (.*)$/, (m) =>
      `Импортирована сборка «${m[1]}» — Minecraft ${m[2]}`],
    [/^Import cancelled — the partial profile was removed\.$/,
      "Импорт отменён — частичная сборка удалена."],
    [/^Installed: (.*)$/, (m) => `Установлено: ${m[1]}`],
    [/^Install failed: (.*)$/, (m) => `Ошибка установки: ${m[1]}`],
    [/^Update failed: (.*)$/, (m) => `Ошибка обновления: ${m[1]}`],
    [/^Could not install (.*): (.*)$/, (m) =>
      `Не удалось установить ${m[1]}: ${m[2]}`],
    [/^Could not delete (.*): (.*)$/, (m) =>
      `Не удалось удалить ${m[1]}: ${m[2]}`],
    [/^Could not verify the files: (.*)$/, (m) =>
      `Не удалось проверить файлы: ${m[1]}`],
    [/^Could not duplicate the profile: (.*)$/, (m) =>
      `Не удалось скопировать сборку: ${m[1]}`],
    [/^Could not update the profile: (.*)$/, (m) =>
      `Не удалось обновить сборку: ${m[1]}`],
    [/^Could not import the modpack: (.*)$/, (m) =>
      `Не удалось импортировать модпак: ${m[1]}`],
    [/^Could not back up the worlds\.?$/, "Не удалось сохранить резервную копию миров."],
    [/^Could not copy the background: (.*)$/, (m) =>
      `Не удалось скопировать фон: ${m[1]}`],
    [/^Could not open the file picker: (.*)$/, (m) =>
      `Не удалось открыть выбор файла: ${m[1]}`],
    [/^(.*) is already up to date\.$/, (m) => `${m[1]} уже обновлён.`],
    [/^(.*) is already installed\.$/, (m) => `${m[1]} уже установлен.`],
    [/^Installed (.*)\.$/, (m) => `${m[1]} установлен.`],
    [/^(.*) is running\.$/, (m) => `${m[1]} запущена.`],
    [/^This Microsoft account needs to sign in again\.(.*)$/, (m) =>
      `Этому аккаунту Microsoft нужно войти снова.${m[1]}`],

    /* First-run setup: dynamic memory and recommendation lines */
    [/^(\d+) GB$/, (m) => `${m[1]} ГБ`],
    [/^(Recommended for this computer|Applied): (.+) GB RAM · (.+) chunks · (.+)\.$/, (m) => {
      const lead = m[1] === "Applied"
        ? "Применено" : "Рекомендация для этого компьютера";
      const tail = m[4]
        .replace("unlimited FPS", "без ограничения FPS")
        .replace("(light)", "(лёгкий)")
        .replace("(balanced)", "(сбалансированный)")
        .replace("(quality)", "(качественный)");
      return `${lead}: ${m[2]} ГБ ОЗУ · ${m[3]} чанков · ${tail}.`;
    }],
    [/^This computer has (.+) GB of RAM\. Leave room for Windows: (.+) GB is a good choice\.$/, (m) =>
      `На этом компьютере ${m[1]} ГБ ОЗУ. Оставьте память для Windows: ${m[2]} ГБ — хороший выбор.`],
    [/^Downloading (.+)…$/, (m) => `Скачиваем ${m[1]}…`],
    [/^Aikar's flags · heap (\d+) GB → (\d+) GB$/,
      (m) => `Флаги Aikar · память ${m[1]} ГБ → ${m[2]} ГБ`],
    [/^(\d+) chunks → 8 chunks$/, (m) => `${m[1]} чанков → 8 чанков`],
    [/^(\d+) → Unlimited$/, (m) => `${m[1]} → Без ограничения`],
    [/^Minecraft (.+) · (.+) · (\d+) mods$/,
      (m) => `Minecraft ${m[1]} · ${m[2]} · ${m[3]} модов`],
    [/^No file for Minecraft (.+) \((.+)\) on Modrinth\.$/,
      (m) => `Нет файла для Minecraft ${m[1]} (${m[2]}) на Modrinth.`],
    [/^Could not reach Modrinth \((.+)\)\.$/,
      (m) => `Не удалось связаться с Modrinth (${m[1]}).`],
    [/^Could not load versions \((.+)\)\.$/,
      (m) => `Не удалось загрузить версии (${m[1]}).`],
    [/^Restore: (All|Decreased|Minimal)$/, (m) =>
      `Вернуть: ${m[1] === "All" ? "все" : m[1] === "Decreased" ? "уменьшенные" : "минимум"}`],
    [/^Restore: Unlimited$/, () => "Вернуть: без ограничения"],
    [/^Restore: (\d+) chunks$/, (m) => `Вернуть: ${m[1]} чанков`],
    [/^Restore: (\d+)$/, (m) => `Вернуть: ${m[1]}`],
    [/^Restore: (.+?) · (\d+) GB$/, (m) => `Вернуть: ${m[1]} · ${m[2]} ГБ`],
    [/^Optimization is on · (\d+) mods\.$/, (m) =>
      `Оптимизация включена · ${m[1]} модов.`],
    [/^Optimization turned off for "(.+)": (.+)\.$/, (m) =>
      `Оптимизация для «${m[1]}» отключена: ${m[2]}.`],
  ];

  const normalize = (value) => String(value).replace(/\s+/g, " ").trim();

  /* Plugin dictionaries: ``{pluginId: {ru: {"English": "Русский"}}}``.
     They live here, not in RU, so the launcher never contains text that
     belongs to a plugin. */
  const pluginTables = new Map();

  function pluginTranslate(text) {
    for (const table of pluginTables.values()) {
      const values = table[lang];
      if (values && Object.prototype.hasOwnProperty.call(values, text)) {
        return values[text];
      }
    }
    return null;
  }

  function sanitizeTables(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [code, table] of Object.entries(raw)) {
      if (typeof code !== "string" || !/^[a-z]{2,8}$/i.test(code)) continue;
      if (!table || typeof table !== "object") continue;
      const clean = Object.create(null);
      for (const [key, value] of Object.entries(table)) {
        if (typeof key !== "string" || typeof value !== "string") continue;
        const normKey = normalize(key);
        if (!normKey || normKey.length > 300) continue;
        clean[normKey] = value.slice(0, 800);
      }
      out[code.toLowerCase()] = clean;
    }
    return out;
  }

  function translate(raw) {
    const text = normalize(raw);
    if (!text) return null;
    if (Object.prototype.hasOwnProperty.call(RU, text)) return RU[text];
    const fromPlugin = pluginTranslate(text);
    if (fromPlugin !== null) return fromPlugin;
    for (const [pattern, replacement] of RULES) {
      if (pattern.test(text)) {
        const match = text.match(pattern);
        return typeof replacement === "function"
          ? replacement(match) : text.replace(pattern, replacement);
      }
    }
    return null;
  }

  function withEdges(original, translated) {
    const lead = (original.match(/^\s*/) || [""])[0];
    const trail = (original.match(/\s*$/) || [""])[0];
    return lead + translated + trail;
  }

  let lang = "en";
  const englishText = new WeakMap();
  const englishAttrs = new WeakMap();

  const skipped = (node) => {
    const element = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!element) return true;
    return !!(element.closest
      && element.closest("[data-i18n-skip], script, style, noscript, textarea"));
  };

  function applyTextNode(node) {
    if (lang !== "ru" || skipped(node)) return;
    const original = node.nodeValue;
    if (!original || !original.trim()) return;
    const translated = translate(original);
    if (translated === null || translated === normalize(original)) {
      /* The app replaced a translated node with something we do not know
         (a user name, a path): drop the stale English copy so restoring the
         language never puts old text back. */
      const stored = englishText.get(node);
      if (stored !== undefined && original !== stored) {
        const roundTrip = translate(stored);
        const isOurTranslation = roundTrip !== null
          && normalize(original) === normalize(roundTrip);
        if (!isOurTranslation) englishText.delete(node);
      }
      return;
    }
    englishText.set(node, original);
    node.nodeValue = withEdges(original, translated);
  }

  function applyAttribute(element, name) {
    if (lang !== "ru" || skipped(element)) return;
    const value = element.getAttribute(name);
    if (!value) return;
    let stored = englishAttrs.get(element);
    const translated = translate(value);
    if (translated === null || translated === normalize(value)) {
      const previous = stored && stored[name];
      if (previous !== undefined && value !== previous) {
        const roundTrip = translate(previous);
        const isOurTranslation = roundTrip !== null
          && normalize(value) === normalize(roundTrip);
        if (!isOurTranslation) delete stored[name];
      }
      return;
    }
    if (!stored) {
      stored = Object.create(null);
      englishAttrs.set(element, stored);
    }
    stored[name] = value;
    element.setAttribute(name, translated);
  }

  function translateNode(root) {
    if (!root || lang !== "ru") return;
    if (root.nodeType === 3) {
      applyTextNode(root);
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) {
      return;
    }
    if (root.nodeType === 1) {
      for (const name of ATTRS) applyAttribute(root, name);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      applyTextNode(node);
      node = walker.nextNode();
    }
    const elements = root.querySelectorAll
      ? root.querySelectorAll("*") : [];
    for (const element of elements) {
      for (const name of ATTRS) applyAttribute(element, name);
    }
  }

  function restore() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const stored = englishText.get(node);
      if (stored !== undefined) {
        const translated = translate(stored);
        const isUntouched = node.nodeValue === stored
          || (translated !== null
            && normalize(node.nodeValue) === normalize(translated));
        if (isUntouched) node.nodeValue = stored;
      }
      node = walker.nextNode();
    }
    for (const element of document.body.querySelectorAll("*")) {
      const stored = englishAttrs.get(element);
      if (!stored) continue;
      for (const name of ATTRS) {
        const english = stored[name];
        if (english === undefined) continue;
        const current = element.getAttribute(name);
        const translated = translate(english);
        const isUntouched = current === english
          || (translated !== null
            && normalize(current || "") === normalize(translated));
        if (isUntouched) element.setAttribute(name, english);
      }
    }
  }

  /* Re-apply every translation we already own: used when a plugin adds or
     removes its dictionary, so its text updates without a reload. */
  function refreshTranslations() {
    if (lang !== "ru" || !document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const stored = englishText.get(node);
      if (stored !== undefined) {
        const translated = translate(stored);
        if (translated === null) {
          node.nodeValue = stored;
          englishText.delete(node);
        } else if (normalize(node.nodeValue) !== normalize(translated)) {
          node.nodeValue = withEdges(stored, translated);
        }
      }
      node = walker.nextNode();
    }
    for (const element of document.body.querySelectorAll("*")) {
      const stored = englishAttrs.get(element);
      if (!stored) continue;
      for (const name of ATTRS) {
        const english = stored[name];
        if (english === undefined) continue;
        const translated = translate(english);
        if (translated === null) {
          element.setAttribute(name, english);
          delete stored[name];
        } else if (normalize(element.getAttribute(name) || "")
                   !== normalize(translated)) {
          element.setAttribute(name, translated);
        }
      }
    }
  }

  function registerPlugin(id, raw) {
    const key = String(id || "").trim();
    if (!key) return () => {};
    let table = pluginTables.get(key);
    if (!table) table = {};
    const clean = sanitizeTables(raw);
    for (const [code, values] of Object.entries(clean)) {
      table[code] = Object.assign(table[code] || Object.create(null), values);
    }
    pluginTables.set(key, table);
    if (lang === "ru" && document.body) {
      translateNode(document.body);
      refreshTranslations();
    }
    return () => unregisterPlugin(key);
  }

  function unregisterPlugin(id) {
    const key = String(id || "").trim();
    if (!key || !pluginTables.delete(key)) return;
    refreshTranslations();
  }

  const observer = new MutationObserver((records) => {
    if (lang !== "ru") return;
    for (const record of records) {
      if (record.type === "characterData") {
        applyTextNode(record.target);
      } else if (record.type === "attributes") {
        applyAttribute(record.target, record.attributeName);
      } else {
        for (const added of record.addedNodes) translateNode(added);
      }
    }
  });

  function start() {
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS,
    });
  }

  function setLanguage(next) {
    const target = next === "ru" ? "ru" : "en";
    if (target === lang) {
      if (target === "ru") translateNode(document.body);
      return;
    }
    if (target === "en") {
      lang = "en";
      document.documentElement.lang = "en";
      restore();
      return;
    }
    lang = "ru";
    document.documentElement.lang = "ru";
    translateNode(document.body);
  }

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });

  window.I18n = {
    setLanguage,
    translate,
    /* Plugins register their own dictionary; the launcher keeps none of
       their text. Returns a function that removes it again. */
    register: registerPlugin,
    unregister: unregisterPlugin,
    get language() { return lang; },
  };
})();
