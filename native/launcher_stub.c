/* Tiny development entry point for Nexi Launcher.
 *
 * Sits in the repository root as nexi-launcher.exe. Instead of unpacking the
 * whole PyInstaller bundle on every start, it launches the current sources:
 * the built Tauri shell (which runs the Python backend from the checkout) or
 * launcher.py directly when no shell exists. It waits for the child, never
 * opens a console window and does not need rebuilding after code edits.
 */

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

#define CMD_CAP 32768

static int file_exists(const wchar_t *path) {
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static int dir_exists(const wchar_t *path) {
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static void append_raw(wchar_t *buf, size_t *len, const wchar_t *text) {
    size_t n = wcslen(text);
    if (*len + n + 1 >= CMD_CAP) return;
    wmemcpy(buf + *len, text, n);
    *len += n;
    buf[*len] = L'\0';
}

static void append_arg(wchar_t *buf, size_t *len, const wchar_t *arg) {
    int need_quotes = *arg == L'\0';
    for (const wchar_t *p = arg; *p; p++) {
        if (*p == L' ' || *p == L'\t' || *p == L'"') {
            need_quotes = 1;
            break;
        }
    }
    if (!need_quotes) {
        append_raw(buf, len, arg);
        return;
    }
    wchar_t chunk[CMD_CAP];
    size_t pos = 0;
    chunk[pos++] = L'"';
    size_t backslashes = 0;
    for (const wchar_t *p = arg; *p; p++) {
        if (*p == L'\\') {
            backslashes++;
        } else if (*p == L'"') {
            for (size_t i = 0; i < backslashes * 2 + 1; i++) chunk[pos++] = L'\\';
            chunk[pos++] = L'"';
            backslashes = 0;
        } else {
            for (size_t i = 0; i < backslashes; i++) chunk[pos++] = L'\\';
            backslashes = 0;
            chunk[pos++] = *p;
        }
        if (pos + 4 >= CMD_CAP) break;
    }
    for (size_t i = 0; i < backslashes * 2; i++) chunk[pos++] = L'\\';
    chunk[pos++] = L'"';
    chunk[pos] = L'\0';
    append_raw(buf, len, chunk);
}

static const wchar_t *command_line_tail(void) {
    const wchar_t *p = GetCommandLineW();
    if (*p == L'"') {
        p++;
        while (*p && *p != L'"') p++;
        if (*p == L'"') p++;
    } else {
        while (*p && *p != L' ' && *p != L'\t') p++;
    }
    while (*p == L' ' || *p == L'\t') p++;
    return p;
}

static int env_equals(const wchar_t *name, const wchar_t *expected) {
    wchar_t value[64];
    DWORD n = GetEnvironmentVariableW(name, value, 64);
    return n > 0 && n < 64 && _wcsicmp(value, expected) == 0;
}

static int find_python(wchar_t *out, size_t cap) {
    wchar_t override[CMD_CAP];
    DWORD n = GetEnvironmentVariableW(L"NEXI_PYTHON", override, CMD_CAP);
    if (n > 0 && n < CMD_CAP && file_exists(override)) {
        wcsncpy(out, override, cap - 1);
        out[cap - 1] = L'\0';
        return 1;
    }
    static const wchar_t *names[] = {
        L"pythonw.exe", L"python.exe", L"pythonw", L"python"
    };
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
        DWORD len = SearchPathW(NULL, names[i], NULL, (DWORD)cap, out, NULL);
        if (len > 0 && len < cap) return 1;
    }
    return 0;
}

static int run_and_wait(wchar_t *cmdline, const wchar_t *cwd) {
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(NULL, cmdline, NULL, NULL, FALSE,
                        CREATE_NO_WINDOW, NULL, cwd, &si, &pi)) {
        return -1;
    }
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int)code;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE prev, PWSTR args, int show) {
    (void)instance; (void)prev; (void)args; (void)show;

    wchar_t exe[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return 1;
    wchar_t *slash = wcsrchr(exe, L'\\');
    if (slash) *slash = L'\0';
    const wchar_t *root = exe;

    wchar_t launcher[MAX_PATH], app_py[MAX_PATH], nexi_dir[MAX_PATH];
    swprintf(launcher, MAX_PATH, L"%s\\launcher.py", root);
    swprintf(app_py, MAX_PATH, L"%s\\nexi\\app.py", root);
    swprintf(nexi_dir, MAX_PATH, L"%s\\nexi", root);
    int live_source = file_exists(launcher) && file_exists(app_py) && dir_exists(nexi_dir);

    const wchar_t *tail = command_line_tail();
    int force_pywebview = env_equals(L"NEXI_SHELL", L"pywebview");

    if (live_source && !force_pywebview) {
        wchar_t target[CMD_CAP] = L"";
        wchar_t env_target[CMD_CAP];
        DWORD env_len = GetEnvironmentVariableW(L"NEXI_TAURI_SHELL", env_target, CMD_CAP);
        if (env_len > 0 && env_len < CMD_CAP && file_exists(env_target)) {
            wcsncpy(target, env_target, CMD_CAP - 1);
        }
        if (!target[0]) {
            static const wchar_t *rel[] = {
                L"\\_dist\\tauri\\NexiLauncher\\nexi-launcher.exe",
                L"\\tauri\\target\\release\\nexi-launcher.exe",
                L"\\tauri\\target\\debug\\nexi-launcher.exe",
            };
            for (size_t i = 0; i < sizeof(rel) / sizeof(rel[0]); i++) {
                wchar_t candidate[MAX_PATH];
                swprintf(candidate, MAX_PATH, L"%s%s", root, rel[i]);
                if (file_exists(candidate)) {
                    wcsncpy(target, candidate, CMD_CAP - 1);
                    target[CMD_CAP - 1] = L'\0';
                    break;
                }
            }
        }
        if (target[0]) {
            wchar_t cmdline[CMD_CAP] = L"";
            size_t len = 0;
            append_arg(cmdline, &len, target);
            if (*tail) {
                append_raw(cmdline, &len, L" ");
                append_raw(cmdline, &len, tail);
            }
            wchar_t cwd[CMD_CAP];
            wcsncpy(cwd, target, CMD_CAP - 1);
            cwd[CMD_CAP - 1] = L'\0';
            wchar_t *sep = wcsrchr(cwd, L'\\');
            if (sep) *sep = L'\0';
            int code = run_and_wait(cmdline, cwd);
            if (code >= 0) return code;
        }
    }

    if (!live_source) return 1;

    wchar_t python[CMD_CAP];
    if (!find_python(python, CMD_CAP)) return 1;
    wchar_t cmdline[CMD_CAP] = L"";
    size_t len = 0;
    append_arg(cmdline, &len, python);
    append_raw(cmdline, &len, L" ");
    append_arg(cmdline, &len, launcher);
    if (*tail) {
        append_raw(cmdline, &len, L" ");
        append_raw(cmdline, &len, tail);
    }
    int code = run_and_wait(cmdline, root);
    return code < 0 ? 1 : code;
}
