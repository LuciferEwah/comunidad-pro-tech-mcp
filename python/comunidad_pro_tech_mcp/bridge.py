from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

DEFAULT_URL = "https://app.comunidad-pro-tech.com/api/mcp"
DEFAULT_VERSION = "1.1.0"


@dataclass(frozen=True)
class CliOptions:
    token: str
    url: str
    codemode: bool
    help: bool
    version: bool
    info: bool
    login: bool
    logout: bool


def parse_args(argv: Sequence[str] = (), env: Mapping[str, str] | None = None) -> CliOptions:
    """Parsea flags CLI y variables de entorno para el puente stdio ↔ Streamable HTTP."""
    env_map = env or {}
    token = (env_map.get("COMUNIDAD_API_TOKEN") or "").strip()
    url = (env_map.get("COMUNIDAD_API_URL") or DEFAULT_URL).strip()
    codemode = (env_map.get("COMUNIDAD_MCP_MODE") or "").strip().lower() == "codemode"
    help_flag = False
    version_flag = False
    info_flag = False
    login_flag = False
    logout_flag = False

    i = 0
    args = list(argv)
    while i < len(args):
        arg = args[i]
        if arg in ("--help", "-h"):
            help_flag = True
        elif arg in ("--version", "-v"):
            version_flag = True
        elif arg == "--info":
            info_flag = True
        elif arg == "--login":
            login_flag = True
        elif arg == "--logout":
            logout_flag = True
        elif arg == "--codemode":
            codemode = True
        elif arg == "--token" and i + 1 < len(args):
            i += 1
            token = args[i].strip()
        elif arg.startswith("--token="):
            token = arg[len("--token=") :].strip()
        elif arg == "--url" and i + 1 < len(args):
            i += 1
            url = args[i].strip()
        elif arg.startswith("--url="):
            url = arg[len("--url=") :].strip()
        i += 1

    return CliOptions(
        token=token,
        url=url.rstrip("/"),
        codemode=codemode,
        help=help_flag,
        version=version_flag,
        info=info_flag,
        login=login_flag,
        logout=logout_flag,
    )


def _default_opener(req: Request, timeout: float = 60.0) -> tuple[int, Mapping[str, str], str]:
    try:
        with urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, headers, body
    except HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        headers = {k.lower(): v for k, v in (err.headers.items() if err.headers else [])}
        return err.code, headers, body


def fetch_catalog(
    url: str = DEFAULT_URL,
    opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
) -> dict[str, Any]:
    """Consulta el catálogo público (GET sin autenticación) del servidor MCP remoto."""
    call = opener or _default_opener
    req = Request(url, method="GET", headers={"Accept": "application/json", "User-Agent": f"comunidad-pro-tech-mcp/{DEFAULT_VERSION}"})
    status, _headers, body = call(req)
    if status < 200 or status >= 300:
        raise RuntimeError(f"HTTP {status} al consultar catálogo en {url}")
    return json.loads(body)


class Bridge:
    """Puente JSON-RPC 2.0 entre líneas stdio y el endpoint MCP Streamable HTTP."""

    def __init__(
        self,
        url: str = DEFAULT_URL,
        token: str = "",
        get_token: Callable[[bool], str] | None = None,
        codemode: bool = False,
        opener: Callable[[Request], tuple[int, Mapping[str, str], str]] | None = None,
        version: str = DEFAULT_VERSION,
    ) -> None:
        self.endpoint = url.rstrip("/")
        self.token = token
        self.get_token = get_token
        self.codemode = codemode
        self._opener = opener or _default_opener
        self.version = version
        self.session_id: str | None = None

    def _resolve_token(self, force_refresh: bool = False) -> str:
        if self.token:
            return self.token
        if self.get_token is not None:
            return self.get_token(force_refresh)
        return ""

    def _post_jsonrpc(self, msg: Any, bearer_token: str) -> tuple[int, Any]:
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {bearer_token}",
            "User-Agent": f"comunidad-pro-tech-mcp/{self.version}",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        if self.codemode:
            headers["X-MCP-Mode"] = "codemode"

        req = Request(
            self.endpoint,
            data=json.dumps(msg).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        status, resp_headers, text = self._opener(req)
        next_session = resp_headers.get("mcp-session-id")
        if next_session:
            self.session_id = next_session

        parsed: Any = None
        if text:
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                parsed = None

        if isinstance(parsed, (dict, list)):
            return status, parsed

        msg_id = msg.get("id") if isinstance(msg, dict) else None
        return status, {
            "jsonrpc": "2.0",
            "id": msg_id,
            "error": {
                "code": -32603,
                "message": f"Respuesta inválida del servidor MCP (HTTP {status})",
                "data": text[:300],
            },
        }

    def handle_line(self, line: str) -> Any | None:
        """Procesa una línea recibida por stdin y devuelve la respuesta JSON-RPC (o None si no aplica)."""
        trimmed = line.strip()
        if not trimmed:
            return None

        try:
            msg = json.loads(trimmed)
        except json.JSONDecodeError:
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": "Parse error"},
            }

        is_notification = isinstance(msg, dict) and "id" not in msg
        msg_id = msg.get("id") if isinstance(msg, dict) else None

        try:
            bearer_token = self._resolve_token(False)
        except Exception as err:  # noqa: BLE001
            if is_notification:
                return None
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32001, "message": str(err) or "Error autenticando con OAuth 2.1"},
            }

        if not bearer_token:
            if is_notification:
                return None
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {
                    "code": -32001,
                    "message": (
                        "Falta COMUNIDAD_API_TOKEN (o --token) y no hay sesión OAuth activa. "
                        "Ejecuta --login o configura COMUNIDAD_API_TOKEN."
                    ),
                },
            }

        try:
            status, payload = self._post_jsonrpc(msg, bearer_token)
            err_code = payload.get("error", {}).get("code") if isinstance(payload, dict) else None
            if not self.token and self.get_token is not None and (status == 401 or err_code == -32001):
                refreshed = self._resolve_token(True)
                if refreshed:
                    _, payload = self._post_jsonrpc(msg, refreshed)
            return None if is_notification else payload
        except (URLError, OSError, ValueError) as err:
            if is_notification:
                return None
            reason = getattr(err, "reason", None) or str(err)
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {
                    "code": -32603,
                    "message": str(reason) or "Error de red al conectar con el servidor MCP",
                },
            }
