"""Microsoft and Ely.by account flows."""

import re
import secrets
import threading
import time
import urllib.request
import uuid

from ..config import ELY_OAUTH_REDIRECT_DEFAULT, OFFLINE_ACCOUNTS_ENABLED
from ..ely_auth import (
    ELY_INVALIDATE_URL, ELY_OAUTH_AUTHORIZE_URL, ELY_OAUTH_CLIENT_ID_DEFAULT,
    ELY_OAUTH_SCOPE, ElyAuthError, _ElyCallbackServer, ely_account_info,
    ely_authenticate, ely_oauth_exchange, ely_oauth_refresh, ely_refresh,
    loopback_redirect_target, pkce_pair,
)
from ..logging_setup import log
from ..ms_auth import (
    MSRequestError, MS_CLIENT_ID_DEFAULT, MS_SCOPE,
    MS_TOKEN_URL, _http_json, minecraft_login, minecraft_profile,
    ms_authorize_url, ms_exchange_code, xbox_authenticate, xbox_xsts,
)
from ..util import open_in_system

# Rate limiting for login attempts (protection against brute-force)
_login_attempts = {}  # {username: [(timestamp, success), ...]}
_login_attempts_lock = threading.Lock()
LOGIN_RATE_LIMIT = 5  # max attempts per minute
LOGIN_RATE_WINDOW = 60  # seconds


def _check_rate_limit(username: str) -> tuple[bool, str]:
    """Check if login attempts for username are within rate limit.

    Returns (allowed, error_message). If not allowed, error_message explains why.
    """
    with _login_attempts_lock:
        now = time.time()
        attempts = _login_attempts.get(username, [])
        # Clean old attempts outside the time window
        recent = [(t, success) for t, success in attempts if now - t < LOGIN_RATE_WINDOW]
        _login_attempts[username] = recent

        if len(recent) >= LOGIN_RATE_LIMIT:
            # Check if any recent attempts succeeded
            if any(success for _, success in recent):
                # Allow one more attempt after a successful one
                return True, ""
            return False, f"Too many login attempts. Please wait {LOGIN_RATE_WINDOW} seconds."
        return True, ""


def _record_login_attempt(username: str, success: bool):
    """Record a login attempt for rate limiting."""
    with _login_attempts_lock:
        now = time.time()
        attempts = _login_attempts.get(username, [])
        attempts.append((now, success))
        # Keep only recent attempts
        _login_attempts[username] = [(t, s) for t, s in attempts
                                     if now - t < LOGIN_RATE_WINDOW]


class AccountsApi:
    def account_select(self, account_id):
        with self._lock:
            account = self._account_by_id(account_id)
            if account is None:
                return {"ok": False,
                        "error": "That account no longer exists.",
                        "state": self.state()}
            self._active_account_id = str(account_id)
            if account["type"] == "offline":
                if not OFFLINE_ACCOUNTS_ENABLED:
                    return {"ok": False,
                            "error": ("Offline accounts are disabled in "
                                      "this build."),
                            "state": self.state()}
                if not self._offline_unlocked():
                    return {"ok": False,
                            "error": ("Sign in with Microsoft before using "
                                      "an offline account."),
                            "state": self.state()}
                self.player = account["name"]
            self._save()
        return {"ok": True, "state": self.state()}

    def account_add_offline(self, name=""):
        """Add or select an offline account with sanitized username.

        Sanitizes the name to prevent command injection in older MC versions.
        """
        # Sanitize: only alphanumeric, spaces, underscores, hyphens
        name = re.sub(r'[^\w\s-]', '', str(name or "").strip())[:16] or "Player"
        if not OFFLINE_ACCOUNTS_ENABLED:
            return {"ok": False,
                    "error": ("Offline accounts are disabled in this build. "
                              "Sign in with Microsoft instead."),
                    "state": self.state()}
        with self._lock:
            if not self._offline_unlocked():
                return {"ok": False,
                        "error": ("Sign in with Microsoft before adding "
                                  "an offline account."),
                        "state": self.state()}
            account = next(
                (item for item in self._accounts
                 if item["type"] == "offline"
                 and item["name"].lower() == name.lower()), None)
            if account is None:
                account = {"id": uuid.uuid4().hex, "type": "offline",
                           "name": name, "uuid": ""}
                self._accounts.append(account)
            self._active_account_id = account["id"]
            self.player = account["name"]
            self._save()
        log.info("Offline account added/selected: %s", name)
        return {"ok": True, "name": name, "state": self.state()}

    def account_reorder(self, order):
        """Persist a new account order, given the account ids from top to
        bottom."""
        if not isinstance(order, (list, tuple)):
            return {"ok": False, "error": "Invalid account order.",
                    "state": self.state()}
        ids = [str(item) for item in order]
        with self._lock:
            by_id = {account["id"]: account for account in self._accounts}
            if len(ids) != len(by_id) or set(ids) != set(by_id):
                return {"ok": False, "error": "The account list changed.",
                        "state": self.state()}
            if [account["id"] for account in self._accounts] == ids:
                return {"ok": True, "state": self.state()}
            self._accounts = [by_id[item] for item in ids]
            self._save()
        return {"ok": True, "state": self.state()}

    def account_remove(self, account_id):
        with self._lock:
            account = self._account_by_id(account_id)
            if account is None:
                return {"ok": False,
                        "error": "That account no longer exists.",
                        "state": self.state()}
            self._accounts = [item for item in self._accounts
                              if item["id"] != account["id"]]
            if self._active_account_id == account["id"]:
                self._active_account_id = self._accounts[0]["id"] \
                    if self._accounts else ""
                active = self._active_account()
                if active is not None and active["type"] == "offline":
                    self.player = active["name"]
            self._save()
        if account["type"] == "ely" and account.get("kind") != "oauth" \
                and account.get("access_token"):
            try:
                _http_json(ELY_INVALIDATE_URL, {
                    "accessToken": account["access_token"],
                    "clientToken": account.get("client_token", "")})
            except Exception as exc:
                log.warning("Ely.by token invalidation failed: %s", exc)
        log.info("Account removed: %s (%s)", account["name"], account["type"])
        self._event("refresh")
        return {"ok": True, "state": self.state()}

    def ms_login(self):
        """Sign in through the user's own browser (authorization code + PKCE).

        The launcher opens a normal browser window, receives the one-time
        code on a loopback port and exchanges it itself. No password and no
        client secret ever touch the launcher.
        """
        client_id = MS_CLIENT_ID_DEFAULT
        if not client_id:
            return {"ok": False,
                    "error": "Add your Azure Application (client) ID first."}
        if self._ms_device_thread is not None \
                and self._ms_device_thread.is_alive():
            return {"ok": False, "error": "Sign-in is already in progress."}
        self._ely_oauth_stop.set()

        verifier, challenge = pkce_pair()
        state = secrets.token_urlsafe(24)
        try:
            server = _ElyCallbackServer(("localhost", 0), "/",
                                        brand="Microsoft")
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open a local sign-in port: {exc}"}
        port = server.server_address[1]
        # Microsoft treats http://localhost as a native redirect and ignores
        # the port, so one loopback URI covers every run.
        redirect_uri = f"http://localhost:{port}/"
        url = ms_authorize_url(client_id, redirect_uri, state, challenge)

        self._ms_device_stop = threading.Event()
        self._ms_device_thread = threading.Thread(
            target=self._ms_code_worker,
            args=(server, client_id, redirect_uri, verifier, state),
            name="ms-login", daemon=True)
        self._ms_device_thread.start()

        open_in_system(url)
        log.info("Microsoft browser sign-in started on port %s", port)
        self._event("msauth", status="browser", verification_uri=url)
        return {"ok": True, "browser": True, "verification_uri": url}

    def ms_cancel_login(self):
        self._ms_device_stop.set()
        return {"ok": True}

    def ms_logout(self):
        self._ms_device_stop.set()
        account = self._active_account()
        if account is None or account["type"] != "microsoft":
            account = next((item for item in self._accounts
                            if item["type"] == "microsoft"), None)
        if account is not None:
            self.account_remove(account["id"])
        self._event("msauth", status="signed_out")
        log.info("Microsoft account removed")
        return {"ok": True, "state": self.state()}

    def _ms_code_worker(self, server, client_id, redirect_uri, verifier,
                        state):
        """Wait for the browser redirect, then finish the sign-in."""
        deadline = time.monotonic() + 300
        server.timeout = 1.0
        result = None
        try:
            while time.monotonic() < deadline:
                if self._ms_device_stop.is_set():
                    self._event("msauth", status="cancelled")
                    return
                server.handle_request()
                if server.result is not None:
                    result = server.result
                    break
        finally:
            try:
                server.server_close()
            except OSError:
                pass

        if result is None:
            self._event("msauth", status="error",
                        message="The browser sign-in timed out. Start again.")
            return
        if result.get("error"):
            description = (result.get("error_description") or [""])[0]
            self._event("msauth", status="error",
                        message=description or "Sign-in was cancelled.")
            return
        if (result.get("state") or [""])[0] != state:
            self._event("msauth", status="error",
                        message="The sign-in response did not match this "
                                "request. Start again.")
            return
        code = (result.get("code") or [""])[0]
        if not code:
            self._event("msauth", status="error",
                        message="Microsoft returned no authorization code.")
            return
        try:
            token = ms_exchange_code(client_id, code, redirect_uri, verifier)
        except MSRequestError as exc:
            log.warning("MS code exchange failed: %s", exc)
            message = str(exc)
            if "redirect" in message.lower():
                message = ("Microsoft rejected the local redirect URI. Add "
                           "http://localhost to this app registration's "
                           "Redirect URIs (platform: Mobile and desktop "
                           "applications).")
            self._event("msauth", status="error", message=message)
            return
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            self._event("msauth", status="error",
                        message=f"Could not reach Microsoft: {exc}")
            return
        self._finish_ms_login(token)

    def _finish_ms_login(self, token):
        try:
            ms_access = str(token.get("access_token", ""))
            if not ms_access:
                raise RuntimeError("Microsoft returned no access token.")
            xbl, uhs = xbox_authenticate(ms_access)
            xsts, xuid = xbox_xsts(xbl)
            mc_token, expires = minecraft_login(xsts, uhs)
            profile = minecraft_profile(mc_token)
        except MSRequestError as exc:
            log.warning("MS sign-in failed: %s", exc)
            self._event("msauth", status="error", message=str(exc))
            return
        except Exception as exc:
            log.exception("MS sign-in failed")
            self._event("msauth", status="error", message=str(exc))
            return
        with self._lock:
            account = {
                "type": "microsoft",
                "name": str(profile.get("name", "") or "")[:16],
                "uuid": str(profile.get("id", "") or ""),
                "refresh_token": str(token.get("refresh_token", "") or ""),
                "xuid": xuid,
                "_access": mc_token,
                "_exp": time.time() + max(60, expires - 60),
            }
            existing = self._account_for_profile(
                "microsoft", account["uuid"])
            if existing is not None and not account["refresh_token"]:
                account["refresh_token"] = existing.get("refresh_token", "")
            stored = self._upsert_account(account)
            self._save()
        log.info("Microsoft sign-in complete: %s (%s)", stored["name"],
                 stored["uuid"])
        self._event("msauth", status="ok", name=stored["name"],
                    uuid=stored["uuid"])
        self._event("refresh")

    def _ms_refresh(self, account):
        """Return a fresh Minecraft access token, or "" if refresh failed."""
        with self._lock:
            cached = account.get("_access", "")
            if cached and time.time() < account.get("_exp", 0.0):
                return cached
            refresh_token = account.get("refresh_token", "")
            client_id = MS_CLIENT_ID_DEFAULT
        if not refresh_token or not client_id:
            account["_reauth"] = True
            return ""
        try:
            data = _http_json(MS_TOKEN_URL, {
                "client_id": client_id,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "scope": MS_SCOPE,
            }, form=True)
            xbl, uhs = xbox_authenticate(str(data.get("access_token", "")))
            xsts, xuid = xbox_xsts(xbl)
            mc_token, expires = minecraft_login(xsts, uhs)
            profile = minecraft_profile(mc_token)
        except MSRequestError as exc:
            log.warning("Microsoft token refresh failed: %s", exc)
            payload = getattr(exc, "payload", {}) or {}
            # Only these mean the stored refresh token is dead; a timeout or
            # a 5xx must not tell the user to remove the account.
            if str(payload.get("error") or "") in (
                    "invalid_grant", "interaction_required",
                    "consent_required", "unauthorized_client"):
                account["_reauth"] = True
            return ""
        except Exception as exc:
            log.warning("Microsoft token refresh failed: %s", exc)
            return ""
        with self._lock:
            account["_access"] = mc_token
            account["_exp"] = time.time() + max(60, expires - 60)
            account["_reauth"] = False
            if data.get("refresh_token"):
                account["refresh_token"] = str(data["refresh_token"])
            account["name"] = str(profile.get("name", "") or "")[:16]
            account["uuid"] = str(profile.get("id", "") or "")
            account["xuid"] = xuid
            self._save()
        return mc_token

    def _refresh_failed_message(self, account, service="Microsoft"):
        """Explain a failed token refresh without blaming flaky Wi-Fi."""
        if account.get("_reauth"):
            return (f"This {service} account needs to sign in again. "
                    "Remove it and add it from Settings.")
        return (f"Could not refresh the {service} sign-in. Check your "
                "internet connection and try again.")

    def ely_login(self, username, password, totp=""):
        """Sign in to Ely.by. The password is used once and never stored.

        Rate-limited to prevent brute-force attacks.
        """
        username = str(username or "").strip()
        password = str(password or "")
        totp = str(totp or "").strip()
        if not username or not password:
            return {"ok": False,
                    "error": "Enter your Ely.by e-mail/username and password."}

        # Rate limiting check
        allowed, error_msg = _check_rate_limit(username.lower())
        if not allowed:
            return {"ok": False, "error": error_msg}

        self._ely_oauth_stop.set()
        self._ms_device_stop.set()
        with self._lock:
            client_token = str(uuid.uuid4())
        secret = password + (":" + totp if totp else "")
        try:
            data = ely_authenticate(username, secret, client_token)
        except ElyAuthError as exc:
            log.warning("Ely.by sign-in failed: %s", exc)
            _record_login_attempt(username.lower(), False)
            if exc.two_factor:
                return {"ok": False, "two_factor": True,
                        "error": "This account uses two-factor "
                                 "authentication. Enter the current 6-digit "
                                 "code from your authenticator app."}
            message = str(exc)
            if "invalid credentials" in message.lower():
                message = ("Invalid Ely.by e-mail/username or password."
                           if not totp else
                           "Invalid password or two-factor code.")
            return {"ok": False, "error": message}
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            _record_login_attempt(username.lower(), False)
            return {"ok": False,
                    "error": f"Could not reach Ely.by: {exc}"}
        access = str(data.get("accessToken", ""))
        profile = data.get("selectedProfile") or {}
        name = str(profile.get("name", "") or "")
        profile_id = str(profile.get("id", "") or "")
        if not access or not profile_id or not name:
            _record_login_attempt(username.lower(), False)
            return {"ok": False,
                    "error": "Ely.by returned an incomplete profile."}

        _record_login_attempt(username.lower(), True)
        with self._lock:
            account = {
                "type": "ely",
                "name": name[:16],
                "uuid": profile_id,
                "access_token": access,
                "client_token": str(data.get("clientToken")
                                    or client_token),
                "refresh_token": "",
                "kind": "yggdrasil",
            }
            stored = self._upsert_account(account)
            self._save()
        log.info("Ely.by sign-in complete: %s (%s)", stored["name"],
                 stored["uuid"])
        self._event("refresh")
        return {"ok": True, "name": stored["name"], "state": self.state()}

    def ely_logout(self):
        self._ely_oauth_stop.set()
        account = self._active_account()
        if account is None or account["type"] != "ely":
            account = next((item for item in self._accounts
                            if item["type"] == "ely"), None)
        if account is not None:
            self.account_remove(account["id"])
        log.info("Ely.by account removed")
        return {"ok": True, "state": self.state()}

    def _ely_refresh(self, account):
        """Return a fresh Ely.by access token, or "" if it cannot be renewed."""
        with self._lock:
            kind = account.get("kind", "")
            token = account.get("access_token", "")
            client_token = account.get("client_token", "")
            refresh_token = account.get("refresh_token", "")
            client_id = self._ely_oauth_client_id \
                or ELY_OAUTH_CLIENT_ID_DEFAULT
            client_secret = self._ely_oauth_secret
        if not token:
            account["_reauth"] = True
            return ""
        if kind == "oauth":
            if not refresh_token or not client_id:
                account["_reauth"] = True
                return ""
            try:
                data = ely_oauth_refresh(refresh_token, client_id,
                                         client_secret)
            except Exception as exc:
                log.warning("Ely.by OAuth refresh failed: %s", exc)
                return ""
            new_token = str(data.get("access_token", ""))
            if not new_token:
                account["_reauth"] = True
                return ""
            with self._lock:
                account["access_token"] = new_token
                account["_reauth"] = False
                if data.get("refresh_token"):
                    account["refresh_token"] = str(data["refresh_token"])
                self._save()
            return new_token
        try:
            data = ely_refresh(token, client_token)
        except Exception as exc:
            log.warning("Ely.by token refresh failed: %s", exc)
            return ""
        new_token = str(data.get("accessToken", ""))
        if not new_token:
            account["_reauth"] = True
            return ""
        profile = data.get("selectedProfile") or {}
        with self._lock:
            account["access_token"] = new_token
            account["_reauth"] = False
            if profile.get("id") and profile.get("name"):
                account["name"] = str(profile["name"])[:16]
                account["uuid"] = str(profile["id"])
            self._save()
        return new_token

    def ely_browser_login(self):
        if self._ely_oauth_thread is not None \
                and self._ely_oauth_thread.is_alive():
            return {"ok": False,
                    "error": "Browser sign-in is already in progress."}
        self._ms_device_stop.set()
        with self._lock:
            client_id = self._ely_oauth_client_id \
                or ELY_OAUTH_CLIENT_ID_DEFAULT
            client_secret = self._ely_oauth_secret
            redirect_uri = self._ely_oauth_redirect \
                or ELY_OAUTH_REDIRECT_DEFAULT
        if not client_id:
            return {"ok": False,
                    "error": "Ely.by browser sign-in is unavailable right "
                             "now. Use the password form instead."}
        try:
            address, path = loopback_redirect_target(redirect_uri)
        except ValueError as exc:
            return {"ok": False, "setup": True, "error": str(exc)}
        self._ely_oauth_stop = threading.Event()
        self._ely_oauth_thread = threading.Thread(
            target=self._ely_oauth_worker,
            args=(client_id, client_secret, redirect_uri, address, path),
            name="ely-oauth", daemon=True)
        self._ely_oauth_thread.start()
        return {"ok": True}

    def ely_cancel_login(self):
        self._ely_oauth_stop.set()
        return {"ok": True}

    def _ely_oauth_worker(self, client_id, client_secret, redirect_uri,
                          address, path):
        state = secrets.token_urlsafe(24)
        verifier, challenge = pkce_pair()
        params = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": ELY_OAUTH_SCOPE,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        query = urllib.parse.urlencode(params)
        try:
            server = _ElyCallbackServer(address, path)
        except OSError as exc:
            log.warning("Ely.by OAuth callback server failed: %s", exc)
            self._event("elyauth", status="error",
                        message=f"Could not listen on {address[0]}:"
                                f"{address[1]} for the browser redirect: "
                                f"{exc}")
            return
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self._event("elyauth", status="waiting")
            open_in_system(ELY_OAUTH_AUTHORIZE_URL + "?" + query)
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                if self._ely_oauth_stop.is_set():
                    self._event("elyauth", status="cancelled")
                    return
                if server.event.wait(0.5):
                    break
            else:
                self._event("elyauth", status="error",
                            message="Browser sign-in timed out. Try again.")
                return
            params = server.result or {}
            if params.get("error"):
                message = (params.get("error_message")
                           or params.get("error") or ["Sign-in failed."])[0]
                self._event("elyauth", status="error",
                            message=urllib.parse.unquote_plus(str(message)))
                return
            code = (params.get("code") or [""])[0]
            returned = (params.get("state") or [""])[0]
            if returned != state:
                self._event("elyauth", status="error",
                            message="Sign-in state mismatch. Try again.")
                return
            if not code:
                self._event("elyauth", status="error",
                            message="Ely.by returned no authorization code.")
                return
            try:
                data = ely_oauth_exchange(code, client_id, client_secret,
                                          redirect_uri,
                                          "" if client_secret else verifier)
                access = str(data.get("access_token", ""))
                if not access:
                    raise RuntimeError("Ely.by returned no access token.")
                info = ely_account_info(access)
            except ElyAuthError as exc:
                log.warning("Ely.by browser sign-in failed: %s", exc)
                self._event("elyauth", status="error", message=str(exc))
                return
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                self._event("elyauth", status="error",
                            message=f"Could not reach Ely.by: {exc}")
                return
            except Exception as exc:
                log.exception("Ely.by browser sign-in failed")
                self._event("elyauth", status="error", message=str(exc))
                return
            name = str(info.get("username", "") or "")
            profile_id = str(info.get("uuid", "") or "").replace("-", "")
            if not name or not profile_id:
                self._event("elyauth", status="error",
                            message="Ely.by returned an incomplete profile.")
                return
            with self._lock:
                account = {
                    "type": "ely",
                    "name": name[:16],
                    "uuid": profile_id,
                    "access_token": access,
                    "client_token": "",
                    "refresh_token": str(
                        data.get("refresh_token", "") or ""),
                    "kind": "oauth",
                }
                stored = self._upsert_account(account)
                self._save()
            log.info("Ely.by browser sign-in complete: %s (%s)",
                     stored["name"], stored["uuid"])
            self._event("elyauth", status="ok", name=stored["name"],
                        uuid=stored["uuid"])
            self._event("refresh")
        finally:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass
