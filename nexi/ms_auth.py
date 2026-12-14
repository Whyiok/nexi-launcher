"""Microsoft OAuth (device-code flow) and Minecraft services login."""

import json
import urllib.parse
import urllib.request

from .logging_setup import log
from .net import open_url


MS_SCOPE = "XboxLive.signin offline_access"


# Nexi Launcher's own Azure app (approved by Mojang on 2026-12-11 for the
# Minecraft API allow list). Prism's c36a9fb6-... ID was only for local tests.
MS_CLIENT_ID_DEFAULT = "e0940eeb-b136-4711-ad12-d40ac761cd4d"


MS_DEVICE_CODE_URL = ("https://login.microsoftonline.com/consumers/"
                      "oauth2/v2.0/devicecode")

MS_TOKEN_URL = ("https://login.microsoftonline.com/consumers/"
                "oauth2/v2.0/token")

MS_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"


XBL_URL = "https://user.auth.xboxlive.com/user/authenticate"


XSTS_URL = "https://xsts.auth.xboxlive.com/xsts/authorize"


MC_LOGIN_URL = ("https://api.minecraftservices.com/"
                "authentication/login_with_xbox")


MC_PROFILE_URL = "https://api.minecraftservices.com/minecraft/profile"


MC_ENTITLEMENTS_URL = ("https://api.minecraftservices.com/"
                       "entitlements/mcstore")


MC_SKIN_URL = ("https://api.minecraftservices.com/minecraft/profile/skins")


MC_CAPE_URL = ("https://api.minecraftservices.com/"
               "minecraft/profile/capes/active")


XSTS_ERRORS = {
    "2148916233": "This Microsoft account has no Xbox profile. Sign in "
                  "once at xbox.com, then try again.",
    "2148916235": "Xbox Live is not available in this account's country.",
    "2148916236": "This account needs adult verification.",
    "2148916237": "This account needs adult verification.",
    "2148916238": "This is a child account. Ask an adult in your Microsoft "
                  "family to allow it, then try again.",
}


class MCNotOwnedError(RuntimeError):
    """The signed-in account owns no Minecraft: Java Edition licence."""


class MSRequestError(Exception):
    """HTTP error returned by Microsoft / Xbox / Minecraft services."""

    def __init__(self, payload):
        self.payload = payload if isinstance(payload, dict) else {}
        detail = (self.payload.get("error_description")
                  or self.payload.get("error") or "Request failed")
        super().__init__(detail)


def _http_json(url, payload=None, token=None, timeout=60, form=False,
               method=None):
    if payload is None:
        data = None
    elif form:
        data = urllib.parse.urlencode(payload).encode("utf-8")
    else:
        data = json.dumps(payload).encode("utf-8")
    if method is None:
        method = "POST" if data is not None else "GET"
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Accept", "application/json")
    if data is not None:
        request.add_header(
            "Content-Type", "application/x-www-form-urlencoded" if form
            else "application/json")
    if token:
        request.add_header("Authorization", "Bearer " + token)
    try:
        with open_url(request, timeout=timeout) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {}
        if not isinstance(parsed, dict):
            parsed = {}
        parsed.setdefault("error", f"HTTP {exc.code}")
        parsed.setdefault(
            "error_description",
            parsed.get("errorMessage") or raw or f"HTTP {exc.code}")
        parsed["http_status"] = exc.code
        raise MSRequestError(parsed) from None
    return json.loads(body) if body else {}


def ms_device_code(client_id):
    """Start a device-code sign-in and return the code the player types."""
    return _http_json(MS_DEVICE_CODE_URL, {
        "client_id": client_id,
        "scope": MS_SCOPE,
    }, form=True)


def ms_poll_device_code(client_id, device_code):
    """Poll Microsoft once for the device-code token.

    While the player has not finished, Microsoft answers HTTP 400 with the
    ``authorization_pending`` error; :class:`MSRequestError` carries it.
    """
    return _http_json(MS_TOKEN_URL, {
        "client_id": client_id,
        "grant_type": MS_DEVICE_GRANT,
        "device_code": device_code,
    }, form=True)


def xbox_authenticate(ms_access_token):
    """Exchange a Microsoft access token for an Xbox Live token + user hash."""
    data = _http_json(XBL_URL, {
        "Properties": {
            "AuthMethod": "RPS",
            "SiteName": "user.auth.xboxlive.com",
            "RpsTicket": "d=" + ms_access_token,
        },
        "RelyingParty": "http://auth.xboxlive.com",
        "TokenType": "JWT",
    })
    token = data.get("Token", "")
    claims = (data.get("DisplayClaims") or {}).get("xui") or [{}]
    uhs = claims[0].get("uhs", "")
    if not token or not uhs:
        raise RuntimeError("Xbox Live did not return a token.")
    return token, uhs


def xbox_xsts(xbl_token):
    """Authorize the Xbox token for Minecraft, returning (token, xuid)."""
    try:
        data = _http_json(XSTS_URL, {
            "Properties": {"SandboxId": "RETAIL", "UserTokens": [xbl_token]},
            "RelyingParty": "rp://api.minecraftservices.com/",
            "TokenType": "JWT",
        })
    except MSRequestError as exc:
        code = str((exc.payload or {}).get("XErr", ""))
        raise RuntimeError(
            XSTS_ERRORS.get(code, "Xbox Live authorization failed "
                                  f"(error {code or 'unknown'}).")) from None
    token = data.get("Token", "")
    claims = (data.get("DisplayClaims") or {}).get("xui") or [{}]
    xuid = claims[0].get("xid", "")
    if not token:
        raise RuntimeError("Xbox Live authorization returned no token.")
    return token, xuid


def minecraft_login(xsts_token, uhs):
    """Exchange the XSTS token for a Minecraft access token."""
    data = _http_json(MC_LOGIN_URL, {
        "identityToken": f"XBL3.0 x={uhs};{xsts_token}"})
    token = data.get("access_token", "")
    if not token:
        raise RuntimeError("Minecraft did not return an access token.")
    return token, int(data.get("expires_in") or 86400)


def minecraft_entitlements(token):
    """Verify that the account owns Minecraft: Java Edition.

    Microsoft asks third-party launchers to call the mcstore entitlement
    endpoint after the Xbox/Minecraft login. An empty ``items`` list means the
    account has no game licence, so the launcher must not start the game even
    if a profile happens to exist.
    """
    data = _http_json(MC_ENTITLEMENTS_URL, token=token)
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list) or not items:
        raise MCNotOwnedError(
            "This Microsoft account does not own Minecraft: Java Edition.")
    return items


def minecraft_profile(token):
    """Fetch the player's UUID and name.

    Minecraft only serves a profile to accounts that own Java Edition: a 404
    means the account has no licence, so the launcher refuses to continue
    instead of starting the game unauthenticated.
    """
    try:
        data = _http_json(MC_PROFILE_URL, token=token)
    except MSRequestError as exc:
        if (exc.payload or {}).get("http_status") == 404:
            raise MCNotOwnedError(
                "This Microsoft account does not own Minecraft: Java Edition."
            ) from None
        raise
    profile_id = str(data.get("id", ""))
    name = str(data.get("name", ""))
    if not profile_id or not name:
        raise RuntimeError("Minecraft returned an empty profile.")
    return {"id": profile_id, "name": name}


def minecraft_capes(token):
    """The capes owned by the account, newest profile data first.

    Minecraft only lets a player enable a cape they already own; the launcher
    never uploads a cape texture. Each entry carries the texture URL and the
    ``ACTIVE``/``INACTIVE`` state reported by Mojang.
    """
    data = _http_json(MC_PROFILE_URL, token=token)
    capes = data.get("capes") if isinstance(data, dict) else None
    items = []
    if not isinstance(capes, list):
        return items
    for cape in capes:
        if not isinstance(cape, dict):
            continue
        cape_id = str(cape.get("id") or "").strip()
        url = str(cape.get("url") or "").strip()
        # Mojang still serves some old cape URLs over plain http; the texture
        # host answers over https, so upgrade instead of dropping the cape.
        if url.startswith("http://"):
            url = "https://" + url[len("http://"):]
        if not cape_id or not url.startswith("https://"):
            continue
        items.append({
            "id": cape_id,
            "url": url,
            "alias": str(cape.get("alias") or "").strip(),
            "state": str(cape.get("state") or "").strip(),
        })
    return items


def minecraft_set_cape(token, cape_id=""):
    """Enable an owned cape, or hide the current one when *cape_id* is empty."""
    cape_id = str(cape_id or "").strip()
    if cape_id:
        # Mojang's cape endpoint only accepts PUT; POST answers 405.
        return _http_json(MC_CAPE_URL, {"capeId": cape_id}, token=token,
                          method="PUT")
    return _http_json(MC_CAPE_URL, token=token, method="DELETE")



