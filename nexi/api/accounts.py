"""Microsoft account sign-in and Minecraft services tokens.

The launcher supports exactly one way to play: a Microsoft account that owns
Minecraft: Java Edition. There is no offline mode and no third-party auth, so
every launch is backed by a real licence check.
"""

import secrets
import threading
import time
import urllib.request

from ..logging_setup import log
from ..ms_auth import (
    LoopbackServer, MCNotOwnedError, MSRequestError, MS_CLIENT_ID_DEFAULT,
    MS_SCOPE, MS_TOKEN_URL, _http_json, minecraft_entitlements,
    minecraft_login, minecraft_profile, ms_authorize_url, ms_exchange_code,
    pkce_pair, xbox_authenticate, xbox_xsts,
)
from ..util import open_in_system


class AccountsApi:
    def account_select(self, account_id):
        with self._lock:
            account = self._account_by_id(account_id)
            if account is None:
                return {"ok": False,
                        "error": "That account no longer exists.",
                        "state": self.state()}
            self._active_account_id = str(account_id)
            self._save()
        return {"ok": True, "state": self.state()}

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
            self._save()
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
                    "error": "Microsoft sign-in is not configured in this "
                             "build."}
        if self._ms_device_thread is not None \
                and self._ms_device_thread.is_alive():
            return {"ok": False, "error": "Sign-in is already in progress."}

        verifier, challenge = pkce_pair()
        state = secrets.token_urlsafe(24)
        try:
            server = LoopbackServer(("localhost", 0), "/", brand="Microsoft")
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
                message = ("Microsoft rejected the sign-in redirect. Install "
                           "the latest launcher build and try again.")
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
            # The explicit entitlement check is the ownership proof Microsoft
            # asks third-party launchers to perform; the profile is fetched
            # only after the account has passed it.
            minecraft_entitlements(mc_token)
            profile = minecraft_profile(mc_token)
        except MCNotOwnedError as exc:
            log.info("MS sign-in rejected: %s", exc)
            self._event("msauth", status="error", message=str(exc))
            return
        except MSRequestError as exc:
            log.warning("MS sign-in failed: %s", exc)
            self._event("msauth", status="error", message=_sign_in_error(exc))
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
            minecraft_entitlements(mc_token)
            profile = minecraft_profile(mc_token)
        except MCNotOwnedError as exc:
            log.info("Microsoft entitlement check failed: %s", exc)
            account["_no_entitlement"] = True
            return ""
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
            account["_no_entitlement"] = False
            if data.get("refresh_token"):
                account["refresh_token"] = str(data["refresh_token"])
            account["name"] = str(profile.get("name", "") or "")[:16]
            account["uuid"] = str(profile.get("id", "") or "")
            account["xuid"] = xuid
            self._save()
        return mc_token

    def _refresh_failed_message(self, account, service="Microsoft"):
        """Explain a failed token refresh without blaming flaky Wi-Fi."""
        if account.get("_no_entitlement"):
            return ("This Microsoft account does not own Minecraft: Java "
                    "Edition.")
        if account.get("_reauth"):
            return (f"This {service} account needs to sign in again. "
                    "Remove it and add it from Settings.")
        return (f"Could not refresh the {service} sign-in. Check your "
                "internet connection and try again.")


def _sign_in_error(exc):
    """Turn a raw services error into something a player can act on."""
    payload = getattr(exc, "payload", {}) or {}
    detail = str(exc)
    status = payload.get("http_status")
    if status == 403:
        return ("Microsoft has not approved this launcher build for "
                "Minecraft sign-in yet. Install the latest release and try "
                "again later.")
    if status == 429:
        return "Microsoft is rate-limiting sign-in attempts. Wait a minute " \
               "and try again."
    return detail or "Microsoft sign-in failed."
