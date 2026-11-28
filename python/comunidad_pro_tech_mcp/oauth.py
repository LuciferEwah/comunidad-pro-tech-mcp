from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import secrets
import threading
import time
import urllib.parse
import webbrowser
from pathlib import Path
from typing import Any, Callable, Mapping
from urllib.error import HTTPError
from urllib.request import Request, urlopen

DEFAULT_STORE_PATH = Path.home() / ".config" / "comunidad-pro-tech-mcp" / "tokens.json"
REFRESH_SKEW_SEC = 60
LOGIN_TIMEOUT_SEC = 300


def generate_pkce() -> tuple[str, str]:
    """Genera par PKCE (RFC 7636 S256)."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    return verifier, challenge


def _origin(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    return f"{parsed.scheme}://{parsed.netloc}"


def _read_all_stored(store_path: Path = DEFAULT_STORE_PATH) -> dict[str, Any]:
    if not store_path.exists():
        return {}
    try:
        data = json.loads(store_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _write_all_stored(data: dict[str, Any], store_path: Path = DEFAULT_STORE_PATH) -> None:
    store_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(store_path.parent, 0o700)
    except OSError:
        pass
    store_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(store_path, 0o600)
    except OSError:
        pass


def load_stored_auth(url: str, store_path: Path = DEFAULT_STORE_PATH) -> dict[str, Any] | None:
    entry = _read_all_stored(store_path).get(_origin(url))
    return entry if isinstance(entry, dict) else None


def save_stored_auth(url: str, auth: dict[str, Any], store_path: Path = DEFAULT_STORE_PATH) -> None:
    all_data = _read_all_stored(store_path)
    all_data[_origin(url)] = auth
    _write_all_stored(all_data, store_path)


def clear_stored_auth(url: str, store_path: Path = DEFAULT_STORE_PATH) -> bool:
    origin = _origin(url)
    all_data = _read_all_stored(store_path)
    if origin not in all_data:
        return False
    del all_data[origin]
    _write_all_stored(all_data, store_path)
    return True


def _default_opener(req: Request, timeout: float = 30.0) -> tuple[int, Mapping[str, str], str]:
    try:
        with urlopen(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read().decode("utf-8", errors="replace")
    except HTTPError as err:
        return err.code, {}, err.read().decode("utf-8", errors="replace")


def discover_authorization_server(
    url: str,
    opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
) -> dict[str, Any]:
    call = opener or _default_opener
    origin = _origin(url)
    req = Request(f"{origin}/.well-known/oauth-authorization-server", method="GET", headers={"Accept": "application/json"})
    status, _, body = call(req)
    if status < 200 or status >= 300:
        raise RuntimeError(f"No se pudo descubrir OAuth en {origin} (HTTP {status})")
    return json.loads(body)


def refresh_oauth_token(
    url: str,
    stored: dict[str, Any],
    opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
    store_path: Path = DEFAULT_STORE_PATH,
) -> dict[str, Any] | None:
    if not stored.get("refreshToken") or not stored.get("clientId") or not stored.get("tokenEndpoint"):
        return None
    call = opener or _default_opener
    form = urllib.parse.urlencode(
        {
            "grant_type": "refresh_token",
            "refresh_token": stored["refreshToken"],
            "client_id": stored["clientId"],
        }
    ).encode("utf-8")
    req = Request(
        stored["tokenEndpoint"],
        data=form,
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
        method="POST",
    )
    status, _, body = call(req)
    if status < 200 or status >= 300:
        clear_stored_auth(url, store_path)
        return None
    tokens = json.loads(body)
    if not tokens.get("access_token"):
        clear_stored_auth(url, store_path)
        return None
    updated = {
        **stored,
        "accessToken": tokens["access_token"],
        "refreshToken": tokens.get("refresh_token") or stored["refreshToken"],
        "expiresAt": time.time() + float(tokens.get("expires_in", 3600)),
        "scope": tokens.get("scope") or stored.get("scope", ""),
    }
    save_stored_auth(url, updated, store_path)
    return updated


def login_with_oauth(
    url: str,
    opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
    open_browser: Callable[[str], Any] | None = None,
    stderr: Any = None,
    store_path: Path = DEFAULT_STORE_PATH,
    timeout_sec: float = LOGIN_TIMEOUT_SEC,
) -> dict[str, Any]:
    call = opener or _default_opener
    meta = discover_authorization_server(url, call)

    result: dict[str, str] = {}
    done = threading.Event()

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/callback":
                self.send_response(404)
                self.end_headers()
                return
            qs = urllib.parse.parse_qs(parsed.query)
            if "error" in qs:
                result["error"] = qs["error"][0]
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write("<h1>Autorización rechazada</h1><p>Puedes cerrar esta pestaña.</p>".encode("utf-8"))
                done.set()
                return
            result["code"] = (qs.get("code") or [""])[0]
            result["state"] = (qs.get("state") or [""])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(
                "<h1>Conectado a Comunidad Pro Tech</h1><p>Autorización completada. Ya puedes cerrar esta pestaña.</p>".encode(
                    "utf-8"
                )
            )
            done.set()

        def log_message(self, _format: str, *_args: Any) -> None:
            return

    server = http.server.HTTPServer(("127.0.0.1", 0), CallbackHandler)
    port = server.server_address[1]
    redirect_uri = f"http://127.0.0.1:{port}/callback"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        reg_req = Request(
            meta["registration_endpoint"],
            data=json.dumps(
                {
                    "client_name": "comunidad-pro-tech-mcp (CLI local Python)",
                    "redirect_uris": [redirect_uri],
                    "grant_types": ["authorization_code", "refresh_token"],
                    "response_types": ["code"],
                    "token_endpoint_auth_method": "none",
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method="POST",
        )
        reg_status, _, reg_body = call(reg_req)
        if reg_status < 200 or reg_status >= 300:
            raise RuntimeError(f"Error registrando cliente OAuth (HTTP {reg_status})")
        client = json.loads(reg_body)

        verifier, challenge = generate_pkce()
        state = base64.urlsafe_b64encode(secrets.token_bytes(16)).rstrip(b"=").decode("ascii")
        query = {
            "response_type": "code",
            "client_id": client["client_id"],
            "redirect_uri": redirect_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        scopes = meta.get("scopes_supported")
        if isinstance(scopes, list) and scopes:
            query["scope"] = " ".join(scopes)
        auth_url = f"{meta['authorization_endpoint']}?{urllib.parse.urlencode(query)}"

        if stderr is not None:
            stderr.write(f"\n[comunidad-pro-tech-mcp] Inicia sesión y autoriza el acceso en tu navegador:\n{auth_url}\n\n")
            stderr.flush()
        (open_browser or webbrowser.open)(auth_url)

        if not done.wait(timeout=timeout_sec):
            raise TimeoutError("Tiempo agotado esperando autorización OAuth en el navegador (5 min).")
    finally:
        server.shutdown()
        server.server_close()

    if "error" in result:
        raise RuntimeError(f"OAuth cancelado: {result['error']}")
    if not result.get("code") or result.get("state") != state:
        raise RuntimeError("Callback OAuth inválido (state o code ausente).")

    token_form = urllib.parse.urlencode(
        {
            "grant_type": "authorization_code",
            "code": result["code"],
            "client_id": client["client_id"],
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
        }
    ).encode("utf-8")
    tok_req = Request(
        meta["token_endpoint"],
        data=token_form,
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
        method="POST",
    )
    tok_status, _, tok_body = call(tok_req)
    if tok_status < 200 or tok_status >= 300:
        raise RuntimeError(f"Error intercambiando code OAuth (HTTP {tok_status}): {tok_body}")
    tokens = json.loads(tok_body)
    stored = {
        "clientId": client["client_id"],
        "tokenEndpoint": meta["token_endpoint"],
        "accessToken": tokens["access_token"],
        "refreshToken": tokens.get("refresh_token"),
        "expiresAt": time.time() + float(tokens.get("expires_in", 3600)),
        "scope": tokens.get("scope", ""),
        "loggedInAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    save_stored_auth(url, stored, store_path)
    return stored


def create_oauth_token_provider(
    url: str,
    opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
    open_browser: Callable[[str], Any] | None = None,
    stderr: Any = None,
    store_path: Path = DEFAULT_STORE_PATH,
) -> Callable[[bool], str]:
    """Proveedor de token OAuth con auto-refresh y re-login automático al vencer los 15 días."""
    lock = threading.Lock()

    def get_token(force_refresh: bool = False) -> str:
        with lock:
            stored = load_stored_auth(url, store_path)
            expires_at = float(stored.get("expiresAt") or 0) if stored else 0.0
            # Compatibilidad con tokens guardados por el CLI Node (ms) o Python (s)
            if expires_at > 1e12:
                expires_at = expires_at / 1000.0
            expired = not stored or not stored.get("accessToken") or (expires_at - REFRESH_SKEW_SEC <= time.time())

            if stored and not expired and not force_refresh:
                return str(stored["accessToken"])

            if stored and stored.get("refreshToken"):
                refreshed = refresh_oauth_token(url, stored, opener=opener, store_path=store_path)
                if refreshed and refreshed.get("accessToken"):
                    return str(refreshed["accessToken"])
                if stderr is not None:
                    stderr.write("[comunidad-pro-tech-mcp] Tu sesión OAuth de 15 días venció o fue revocada. Reabriendo login...\n")
                    stderr.flush()

            logged = login_with_oauth(url, opener=opener, open_browser=open_browser, stderr=stderr, store_path=store_path)
            return str(logged["accessToken"])

    return get_token
