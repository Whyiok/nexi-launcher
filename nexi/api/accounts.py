"""Microsoft account sign-in and Minecraft services tokens.

The launcher supports exactly one way to play: a Microsoft account that owns
Minecraft: Java Edition. There is no offline mode and no third-party auth, so
every launch is backed by a real licence check.
"""

import threading
import time
import urllib.request

from ..logging_setup import log
from ..ms_auth import (
    MCNotOwnedError, MSRequestError, MS_CLIENT_ID_DEFAULT, MS_SCOPE,
    MS_TOKEN_URL, _http_json, minecraft_entitlements, minecraft_login,
    minecraft_profile, ms_device_code, ms_poll_device_code, xbox_authenticate,
    xbox_xsts,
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
            if account["type"] == "offline":
                # The game uses the nickname when there is no session.
                self.player = account["name"]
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
                active = self._active_account()
                if active is not None and active["type"] == "offline":
                    self.player = active["name"]
            self._save()
        log.info("Account removed: %s (%s)", account["name"], account["type"])
        self._event("refresh")
        return {"ok": True, "state": self.state()}

    def ms_login(self):
        """Sign in with Microsoft's device-code flow.

        The launcher shows a short code, opens Microsoft's page and polls in
        the background until the code is approved. No password and no client
        secret ever touch the launcher, and no local port is needed.
        """
        client_id = MS_CLIENT_ID_DEFAULT
        if not client_id:
            return {"ok": False,
                    "error": "Microsoft sign-in is not configured in this "
                             "build."}
        if self._ms_device_thread is not None \
                and self._ms_device_thread.is_alive():
            return {"ok": False, "error": "Sign-in is already in progress."}

        try:
            device = ms_device_code(client_id)
        except MSRequestError as exc:
            log.warning("Microsoft device-code request failed: %s", exc)
            return {"ok": False,
                    "error": f"Could not start Microsoft sign-in: {exc}"}
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            return {"ok": False,
                    "error": f"Could not reach Microsoft: {exc}"}

        device_code = str(device.get("device_code") or "")
        user_code = str(device.get("user_code") or "")
        url = str(device.get("verification_uri")
                  or "https://microsoft.com/devicelogin")
        if not device_code or not user_code:
            return {"ok": False,
                    "error": "Microsoft did not return a sign-in code."}
        try:
            interval = max(2, int(device.get("interval") or 5))
            expires = max(60, int(device.get("expires_in") or 900))
        except (TypeError, ValueError):
            interval, expires = 5, 900

        self._ms_device_stop = threading.Event()
        self._ms_device_thread = threading.Thread(
            target=self._ms_device_worker,
            args=(device_code, client_id, interval, expires),
            name="ms-login", daemon=True)
        self._ms_device_thread.start()

        open_in_system(url)
        log.info("Microsoft device sign-in started (code %s)", user_code)
        self._event("msauth", status="device", user_code=user_code,
                    verification_uri=url, expires_in=expires)
        return {"ok": True, "device": True, "user_code": user_code,
                "verification_uri": url, "expires_in": expires}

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

    def _ms_device_worker(self, device_code, client_id, interval, expires):
        """Poll Microsoft until the player approves the device code."""
        deadline = time.monotonic() + expires
        while time.monotonic() < deadline:
            # Sleep in short steps so Cancel reacts immediately.
            wake_at = time.monotonic() + interval
            while time.monotonic() < wake_at:
                if self._ms_device_stop.is_set():
                    self._event("msauth", status="cancelled")
                    return
                time.sleep(0.25)
            if self._ms_device_stop.is_set():
                self._event("msauth", status="cancelled")
                return
            try:
                token = ms_poll_device_code(client_id, device_code)
            except MSRequestError as exc:
                payload = getattr(exc, "payload", {}) or {}
                error = str(payload.get("error") or "").lower()
                if error == "authorization_pending":
                    continue
                if error == "slow_down":
                    interval = min(interval + 5, 30)
                    continue
                if error in ("expired_token", "code_expired"):
                    self._event("msauth", status="error",
                                message="The Microsoft sign-in code expired. "
                                        "Start again.")
                    return
                if error in ("authorization_declined", "access_denied"):
                    self._event("msauth", status="error",
                                message="Sign-in was cancelled in the "
                                        "browser.")
                    return
                if error:
                    self._event("msauth", status="error", message=str(exc))
                    return
                # A network hiccup should not kill a valid code.
                log.warning("Device sign-in poll failed: %s", exc)
                interval = min(interval + 2, 15)
                continue
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                log.warning("Device sign-in poll failed: %s", exc)
                interval = min(interval + 2, 15)
                continue
            self._finish_ms_login(token)
            return
        self._event("msauth", status="error",
                    message="The Microsoft sign-in code expired. Start again.")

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
