"""Offline and Ely.by accounts for Nexi Launcher.

The launcher itself only ships Microsoft sign-in. This plugin restores the two
account types older builds had:

* **Offline** accounts are a nickname and a derived UUID; the game starts with
  the legacy ``0`` session.
* **Ely.by** accounts sign in through the Ely.by Yggdrasil server. The access
  token is stored (encrypted, via the manifest's ``secret_fields``), refreshed
  on every launch and handed to the game together with authlib-injector so
  skins and servers work.

Everything is written with the plugin API: the account types come from the
manifest, ``register_auth_provider`` teaches the launcher how to start a game
with them, and ``add_account`` stores them exactly like a Microsoft account.
"""

import base64
import hashlib
import http.server
import json
import os
import re
import secrets
import shutil
import threading
import time
import urllib.parse
import urllib.request
import uuid

from nexi.net import open_url

ELY_REFRESH_URL = "https://authserver.ely.by/auth/refresh"
ELY_INVALIDATE_URL = "https://authserver.ely.by/auth/invalidate"
ELY_OAUTH_AUTHORIZE_URL = "https://account.ely.by/oauth2/v1"
ELY_OAUTH_TOKEN_URL = "https://account.ely.by/api/oauth2/v1/token"
ELY_ACCOUNT_INFO_URL = "https://account.ely.by/api/account/v1/info"
ELY_OAUTH_SCOPE = "account_info offline_access minecraft_server_session"

# The OAuth client registered for this launcher. Sign-in opens the Ely.by
# page in the system browser and comes back to a local callback.
ELY_OAUTH_CLIENT_ID = "why-launcher"
ELY_OAUTH_REDIRECT = "http://localhost:26206/ely-callback"

AUTHLIB_VERSION = "1.2.8"
AUTHLIB_URL = ("https://github.com/yushijinhun/authlib-injector/releases/"
               f"download/v{AUTHLIB_VERSION}/authlib-injector-"
               f"{AUTHLIB_VERSION}.jar")

NAME_RE = re.compile(r"[^\w\s-]", re.UNICODE)
CLIENT_TOKEN = uuid.uuid4().hex

# Status lines live here, in the plugin; the launcher owns no text for it.
STATUS = {
    "en": {
        "offline_active": "Offline account {name} is active.",
        "ely_signed_in": "Signed in to Ely.by as {name}.",
        "no_refresh": "This Ely.by account has no refresh token — sign in "
                      "again in Settings → Plugins.",
        "no_new_session": "Ely.by did not return a new session — sign in "
                          "again.",
        "no_session": "This Ely.by account has no session — sign in again in "
                      "Settings → Plugins.",
        "not_renewed": "Ely.by did not renew the session — sign in again.",
        "authlib_failed": "Could not download authlib-injector, which Ely.by "
                          "needs: {error}",
        "login_waiting": "Ely.by sign-in is already waiting.",
        "login_not_configured": "Browser sign-in is not configured.",
        "port_busy": "Port {port} is busy: {error}. Close the other program "
                     "and try again.",
        "login_timeout": "Browser sign-in timed out.",
        "state_mismatch": "The answer did not match this request. Try again.",
        "no_token": "Ely.by returned no access token.",
        "incomplete_profile": "Ely.by returned an incomplete profile.",
        "request_failed": "Ely.by request failed.",
        "callback_done": "Ely.by sign-in complete — you can close this tab "
                         "and return to the launcher.",
    },
    "ru": {
        "offline_active": "Оффлайн-аккаунт {name} активен.",
        "ely_signed_in": "Вход в Ely.by выполнен: {name}.",
        "no_refresh": "У этого аккаунта Ely.by нет refresh-токена — войдите "
                      "снова в «Настройки → Плагины».",
        "no_new_session": "Ely.by не выдал новую сессию — войдите снова.",
        "no_session": "У этого аккаунта Ely.by нет сессии — войдите снова в "
                      "«Настройки → Плагины».",
        "not_renewed": "Ely.by не обновил сессию — войдите снова.",
        "authlib_failed": "Не удалось скачать authlib-injector, необходимый "
                          "Ely.by: {error}",
        "login_waiting": "Вход в Ely.by уже ожидает завершения.",
        "login_not_configured": "Вход через браузер не настроен.",
        "port_busy": "Порт {port} занят: {error}. Закройте другую программу и "
                     "попробуйте снова.",
        "login_timeout": "Вход через браузер не завершился вовремя.",
        "state_mismatch": "Ответ не совпал с этим запросом. Попробуйте снова.",
        "no_token": "Ely.by не вернул токен доступа.",
        "incomplete_profile": "Ely.by вернул неполный профиль.",
        "request_failed": "Запрос к Ely.by не удался.",
        "callback_done": "Вход в Ely.by завершён — закройте эту вкладку и "
                         "вернитесь в лаунчер.",
    },
}

_api = None
_oauth_stop = threading.Event()
_oauth_thread = None


def _message(key, **values):
    try:
        language = str((_api.state() or {}).get("language") or "en")
    except Exception:
        language = "en"
    text = STATUS.get(language, STATUS["en"]).get(key) or ""
    return text.format(**values) if text else ""


# --------------------------------------------------------------------- helpers

def _clean_name(value, fallback="Player"):
    """Same sanitising older builds used: no characters that break arguments."""
    name = NAME_RE.sub("", str(value or "").strip())[:16]
    return name or fallback


def offline_uuid(name):
    return str(uuid.uuid3(uuid.NAMESPACE_DNS, "OfflinePlayer:" + name))


def _http_json(url, payload=None, token=""):
    data = None
    headers = {"Accept": "application/json",
               "User-Agent": "NexiLauncher/plugin-offline-ely"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, data=data, headers=headers)
    with open_url(request, timeout=30) as response:
        body = response.read().decode("utf-8", "replace")
    try:
        return json.loads(body or "{}")
    except ValueError:
        return {}


def _http_json_form(url, payload):
    data = urllib.parse.urlencode(payload).encode("utf-8")
    request = urllib.request.Request(
        url, data=data,
        headers={"Content-Type": "application/x-www-form-urlencoded",
                 "Accept": "application/json",
                 "User-Agent": "NexiLauncher/plugin-offline-ely"})
    with open_url(request, timeout=30) as response:
        body = response.read().decode("utf-8", "replace")
    try:
        return json.loads(body or "{}")
    except ValueError:
        return {}


def _error_text(exc):
    payload = getattr(exc, "payload", None)
    if isinstance(payload, dict):
        return str(payload.get("errorMessage")
                   or payload.get("error_description")
                   or payload.get("error") or exc)
    return str(exc) or _message("request_failed")


class ElyError(Exception):
    """A user-readable Ely.by failure; the launcher shows its message."""


def ely_refresh_token(account):
    """Fresh Yggdrasil or OAuth2 access token, or raise :class:`ElyError`."""
    kind = str(account.get("kind") or "yggdrasil")
    if kind == "oauth":
        refresh_token = str(account.get("refresh_token") or "")
        if not refresh_token:
            raise ElyError(_message("no_refresh"))
        try:
            data = _http_json_form(ELY_OAUTH_TOKEN_URL, {
                "client_id": ELY_OAUTH_CLIENT_ID,
                "scope": ELY_OAUTH_SCOPE,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            })
        except Exception as exc:
            raise ElyError(_error_text(exc))
        token = str(data.get("access_token") or "")
        if not token:
            raise ElyError(_message("no_new_session"))
        return token, str(data.get("refresh_token") or refresh_token)

    access = str(account.get("access_token") or "")
    if not access:
        raise ElyError(_message("no_session"))
    try:
        data = _http_json(ELY_REFRESH_URL, {
            "accessToken": access,
            "clientToken": str(account.get("client_token") or CLIENT_TOKEN),
            "requestUser": True,
        })
    except Exception as exc:
        raise ElyError(_error_text(exc))
    token = str(data.get("accessToken") or "")
    if not token:
        raise ElyError(_message("not_renewed"))
    return token, ""


def ensure_authlib_injector():
    """Download authlib-injector once, into the plugin's own data folder."""
    target = _api.data_dir / f"authlib-injector-{AUTHLIB_VERSION}.jar"
    if target.is_file() and target.stat().st_size > 200_000:
        return target
    request = urllib.request.Request(
        AUTHLIB_URL, headers={"User-Agent": "NexiLauncher/plugin-offline-ely"})
    temp = target.with_name(target.name + ".part")
    try:
        with open_url(request, timeout=120) as response, open(temp, "wb") as handle:
            shutil.copyfileobj(response, handle)
        if temp.stat().st_size < 200_000:
            raise RuntimeError("the downloaded file is too small")
        os.replace(temp, target)
    except Exception as exc:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise ElyError(_message("authlib_failed", error=exc))
    return target


# ---------------------------------------------------------------- launch auth

def provide_auth(account, instance=None):
    """Turn a stored offline/Ely.by account into launch credentials."""
    kind = str(account.get("type") or "")
    if kind == "offline":
        name = _clean_name(account.get("name"))
        return {"name": name, "uuid": offline_uuid(name), "token": "0",
                "xuid": "", "kind": "offline"}
    if kind != "ely":
        return None
    token, refresh_token = ely_refresh_token(account)
    updates = {}
    if token and token != account.get("access_token"):
        updates["access_token"] = token
    if refresh_token and refresh_token != account.get("refresh_token"):
        updates["refresh_token"] = refresh_token
    if updates:
        _remember(account.get("id"), updates)
    authlib = ensure_authlib_injector()
    return {"name": _clean_name(account.get("name")),
            "uuid": str(account.get("uuid") or ""),
            "token": token, "xuid": "", "kind": "ely",
            "authlib": str(authlib)}


def _remember(account_id, fields):
    """Persist refreshed tokens without reordering or re-adding the account."""
    host = _api.launcher
    with host._lock:
        stored = host._account_by_id(account_id)
        if stored is not None:
            stored.update(fields)
            host._save()


# --------------------------------------------------------------------- actions

def offline_add(payload):
    name = _clean_name((payload or {}).get("name"))
    stored = _api.add_account({"type": "offline", "name": name, "uuid": ""})
    _api.status(_message("offline_active", name=stored["name"]))
    return {"ok": True, "name": stored["name"], "account": stored}


def ely_browser_login(payload):
    global _oauth_thread
    if _oauth_thread is not None and _oauth_thread.is_alive():
        return {"ok": False, "error": _message("login_waiting")}
    if not ELY_OAUTH_CLIENT_ID:
        return {"ok": False, "error": _message("login_not_configured")}
    parsed = urllib.parse.urlparse(ELY_OAUTH_REDIRECT)
    address = ("127.0.0.1", parsed.port or 26206)
    path = parsed.path or "/"
    try:
        server = _CallbackServer(address, path)
    except OSError as exc:
        return {"ok": False, "error": _message(
            "port_busy", port=address[1], error=exc)}
    _oauth_stop.clear()
    state = secrets.token_urlsafe(24)
    verifier, challenge = _pkce_pair()
    _oauth_thread = threading.Thread(
        target=_oauth_worker, args=(server, state, verifier, challenge),
        name="ely-oauth", daemon=True)
    _oauth_thread.start()
    return {"ok": True}


def ely_cancel_login(payload):
    _oauth_stop.set()
    return {"ok": True}


def ely_logout(payload):
    host = _api.launcher
    account = host._active_account()
    if account is None or account.get("type") != "ely":
        account = next((item for item in host._accounts
                        if item.get("type") == "ely"), None)
    if account is not None:
        host.account_remove(account["id"])
    return {"ok": True}


def _pkce_pair():
    verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _oauth_worker(server, state, verifier, challenge):
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        params = {
            "client_id": ELY_OAUTH_CLIENT_ID,
            "redirect_uri": ELY_OAUTH_REDIRECT,
            "response_type": "code",
            "scope": ELY_OAUTH_SCOPE,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        _api.event("ely_login", {"status": "waiting"})
        from nexi.util import open_in_system
        open_in_system(ELY_OAUTH_AUTHORIZE_URL + "?"
                       + urllib.parse.urlencode(params))
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if _oauth_stop.is_set():
                _api.event("ely_login", {"status": "cancelled"})
                return
            if server.event.wait(0.5):
                break
        else:
            _api.event("ely_login", {"status": "error",
                                     "message": _message("login_timeout")})
            return
        result = server.result or {}
        if result.get("error"):
            message = (result.get("error_message") or result.get("error")
                       or [_message("request_failed")])[0]
            _api.event("ely_login", {"status": "error",
                                     "message": urllib.parse.unquote_plus(
                                         str(message))})
            return
        code = (result.get("code") or [""])[0]
        if (result.get("state") or [""])[0] != state or not code:
            _api.event("ely_login", {"status": "error",
                                     "message": _message("state_mismatch")})
            return
        data = _http_json_form(ELY_OAUTH_TOKEN_URL, {
            "client_id": ELY_OAUTH_CLIENT_ID,
            "redirect_uri": ELY_OAUTH_REDIRECT,
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": verifier,
        })
        access = str(data.get("access_token") or "")
        if not access:
            raise ElyError(_message("no_token"))
        info = _http_json(ELY_ACCOUNT_INFO_URL, token=access)
        name = _clean_name(info.get("username"))
        profile_id = str(info.get("uuid") or "").replace("-", "")
        if not profile_id:
            raise ElyError(_message("incomplete_profile"))
        stored = _api.add_account({
            "type": "ely",
            "name": name,
            "uuid": profile_id,
            "access_token": access,
            "client_token": "",
            "refresh_token": str(data.get("refresh_token") or ""),
            "kind": "oauth",
        })
        _api.status(_message("ely_signed_in", name=stored["name"]))
        _api.event("ely_login", {"status": "ok", "name": stored["name"]})
    except Exception as exc:
        _api.event("ely_login", {"status": "error", "message": str(exc)})
    finally:
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass


class _CallbackServer(http.server.HTTPServer):
    allow_reuse_address = True

    def __init__(self, address, callback_path):
        super().__init__(address, _CallbackHandler)
        self.callback_path = callback_path.rstrip("/") or "/"
        self.result = None
        self.event = threading.Event()


class _CallbackHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        if path != self.server.callback_path:
            self._reply(404, "<!doctype html><meta charset='utf-8'>"
                             "<h1>Not found</h1>")
            return
        self.server.result = urllib.parse.parse_qs(parsed.query)
        self.server.event.set()
        self._reply(200, "<!doctype html><meta charset='utf-8'>"
                         "<title>Ely.by</title>"
                         "<body style='font:16px Segoe UI,sans-serif;"
                         "background:#0a0a0a;color:#f4f4f4;display:grid;"
                         "place-items:center;height:100vh;margin:0'>"
                         f"<p>{_message('callback_done')}</p>")

    def _reply(self, status, html):
        body = html.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


# ----------------------------------------------------------------------- setup

def setup(api):
    global _api
    _api = api
    api.register_account_type("offline", "Offline")
    api.register_account_type("ely", "Ely.by")
    api.register_auth_provider(provide_auth, "Offline and Ely.by sessions")
    api.register_action("offline_add", offline_add,
                        "Add or select an offline account")
    api.register_action("ely_browser_login", ely_browser_login,
                        "Sign in to Ely.by in the browser")
    api.register_action("ely_cancel_login", ely_cancel_login,
                        "Cancel the Ely.by browser sign-in")
    api.register_action("ely_logout", ely_logout,
                        "Remove the signed-in Ely.by account")
    api.log("offline/ely.by accounts ready")


def teardown():
    _oauth_stop.set()
