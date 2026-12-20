"""Reversible encryption for the local token store (accounts.json).

Account tokens (the Microsoft refresh token and the Nexi site token) and the
CurseForge API key are written to disk encrypted, so copying the JSON is not
enough to sign in as someone else.

On Windows the values are sealed with DPAPI (``CryptProtectData``): the key is
derived from the current Windows user, so another user account — or the same
file on another PC — cannot decrypt them. Elsewhere the launcher falls back to
Fernet (``cryptography``) with a key file kept next to the store; when that
package is missing the values are stored as before and the caller simply gets
the plain string back.

The format is a single prefix plus base64:

    enc:v1:<base64 ciphertext>

Nothing outside this module needs to know which backend produced the blob.
"""

import base64
import ctypes
import os
from pathlib import Path

from .config import DATA_DIR
from .logging_setup import log
try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
    import json as _json
    from . import nexi_native as _native
except ImportError:  # pragma: no cover - extension not built
    _native = None


def _native_call(name, *args):
    """Call a Rust helper, returning None when it is unavailable or fails."""
    if _native is None:
        return None
    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None



PREFIX = "enc:v1:"

# Extra entropy binds the ciphertext to this application, so a blob encrypted
# for the launcher cannot be pasted into another tool that uses DPAPI.
ENTROPY = b"nexi-launcher/accounts/v1"

# Which account fields are secrets. Everything else in an account (name, uuid,
# skin variant, ...) stays readable so a damaged store can still be inspected.
ACCOUNT_SECRET_FIELDS = {
    "microsoft": ("refresh_token",),
    "nexi": ("token",),
}


def register_account_secrets(kind, fields):
    """Declare secret fields for an account type owned by a plugin.

    Called with the plugin's manifest (``account_types[].secret_fields``) so
    third-party tokens are encrypted exactly like the built-in ones.
    """
    kind = str(kind or "").strip().lower()
    if not kind:
        return
    clean = tuple(str(field) for field in (fields or [])
                  if isinstance(field, str) and field)
    if not clean:
        return
    merged = tuple(ACCOUNT_SECRET_FIELDS.get(kind, ())) + clean
    ACCOUNT_SECRET_FIELDS[kind] = tuple(dict.fromkeys(merged))

# Sections of accounts.json that hold a secret value directly.
STORE_SECRET_FIELDS = (("curseforge", "api_key"),)


def is_encrypted(value):
    if isinstance(value, str):
        result = _native_call("extras_secret_store_is_encrypted", value)
        if result is not None:
            return bool(result)
    return isinstance(value, str) and value.startswith(PREFIX)


def encryption_available():
    """True when this platform can actually encrypt the store."""
    if os.name == "nt":
        return True
    return _fernet() is not None


def encrypt_secret(value):
    """Return the encrypted form of ``value`` (or it unchanged if empty)."""
    value = str(value or "")
    if not value or is_encrypted(value):
        return value
    blob = _protect(value.encode("utf-8"))
    if blob is None:
        return value
    return PREFIX + base64.b64encode(blob).decode("ascii")


def decrypt_secret(value):
    """Return the plaintext form of ``value``; "" if it cannot be read."""
    value = str(value or "")
    if not value:
        return ""
    if not is_encrypted(value):
        return value
    try:
        blob = base64.b64decode(value[len(PREFIX):].encode("ascii"))
    except (ValueError, TypeError):
        log.warning("Stored secret is not valid base64; dropping it.")
        return ""
    plain = _unprotect(blob)
    if plain is None:
        log.warning("Stored secret could not be decrypted; dropping it.")
        return ""
    try:
        return plain.decode("utf-8")
    except UnicodeDecodeError:
        log.warning("Stored secret is not valid UTF-8; dropping it.")
        return ""


def protect_account(account):
    """Copy of an account with its token fields encrypted."""
    kind = str((account or {}).get("type", "") or "")
    fields = ACCOUNT_SECRET_FIELDS.get(kind, ())
    if not fields:
        return dict(account or {})
    protected = dict(account or {})
    for field in fields:
        if protected.get(field):
            protected[field] = encrypt_secret(protected[field])
    return protected


def unprotect_account(account):
    """Copy of an account with its token fields decrypted."""
    kind = str((account or {}).get("type", "") or "")
    fields = ACCOUNT_SECRET_FIELDS.get(kind, ())
    if not fields:
        return dict(account or {})
    plain = dict(account or {})
    for field in fields:
        if plain.get(field):
            plain[field] = decrypt_secret(plain[field])
    return plain


def unprotect_store(data):
    """Decrypt every secret field of a whole accounts.json document."""
    if not isinstance(data, dict):
        return data
    store = dict(data)
    accounts = store.get("accounts")
    if isinstance(accounts, list):
        store["accounts"] = [
            unprotect_account(item) if isinstance(item, dict) else item
            for item in accounts]
    for section, field in STORE_SECRET_FIELDS:
        block = store.get(section)
        if isinstance(block, dict) and block.get(field):
            block = dict(block)
            block[field] = decrypt_secret(block[field])
            store[section] = block
    return store


def store_needs_encryption(data):
    """True while the document still carries a plaintext secret."""
    if not isinstance(data, dict):
        return False
    if not encryption_available():
        return False
    for item in data.get("accounts") or []:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type", "") or "")
        for field in ACCOUNT_SECRET_FIELDS.get(kind, ()):
            value = item.get(field)
            if value and not is_encrypted(value):
                return True
    for section, field in STORE_SECRET_FIELDS:
        block = data.get(section)
        if isinstance(block, dict):
            value = block.get(field)
            if value and not is_encrypted(value):
                return True
    return False


# --------------------------------------------------------------- Windows DPAPI

class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", ctypes.c_uint32),
                ("pbData", ctypes.POINTER(ctypes.c_char))]


def _dpapi_blob(data):
    buffer = ctypes.create_string_buffer(data, len(data))
    return _DataBlob(len(data), ctypes.cast(buffer,
                                            ctypes.POINTER(ctypes.c_char))), buffer


def _dpapi_protect(data):
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    source, _keep = _dpapi_blob(data)
    entropy, _keep2 = _dpapi_blob(ENTROPY)
    result = _DataBlob()
    ok = crypt32.CryptProtectData(
        ctypes.byref(source), None, ctypes.byref(entropy),
        None, None, 0x01, ctypes.byref(result))  # UI forbidden
    if not ok:
        log.warning("CryptProtectData failed: %s",
                    ctypes.get_last_error())
        return None
    try:
        return ctypes.string_at(result.pbData, result.cbData)
    finally:
        kernel32.LocalFree(result.pbData)


def _dpapi_unprotect(data):
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    source, _keep = _dpapi_blob(data)
    entropy, _keep2 = _dpapi_blob(ENTROPY)
    result = _DataBlob()
    ok = crypt32.CryptUnprotectData(
        ctypes.byref(source), None, ctypes.byref(entropy),
        None, None, 0x01, ctypes.byref(result))
    if not ok:
        return None
    try:
        return ctypes.string_at(result.pbData, result.cbData)
    finally:
        kernel32.LocalFree(result.pbData)


# ----------------------------------------------- other platforms: Fernet key

def _fernet():
    try:
        from cryptography.fernet import Fernet
    except ImportError:
        return None
    key_path = Path(DATA_DIR) / "token.key"
    try:
        if key_path.exists():
            key = key_path.read_bytes().strip()
        else:
            key = Fernet.generate_key()
            Path(DATA_DIR).mkdir(parents=True, exist_ok=True)
            key_path.write_bytes(key)
            try:
                os.chmod(key_path, 0o600)
            except OSError:
                pass
        return Fernet(key)
    except (OSError, ValueError):
        log.warning("Could not open the local encryption key.", exc_info=True)
        return None


def _protect(data):
    if os.name == "nt":
        return _dpapi_protect(data)
    fernet = _fernet()
    return fernet.encrypt(data) if fernet else None


def _unprotect(blob):
    if os.name == "nt":
        return _dpapi_unprotect(blob)
    fernet = _fernet()
    if not fernet:
        return None
    try:
        return fernet.decrypt(blob)
    except Exception:
        return None
