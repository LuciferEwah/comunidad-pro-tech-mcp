from __future__ import annotations

import json
import os
import sys
from typing import Sequence

from . import __version__
from .bridge import DEFAULT_URL, Bridge, fetch_catalog, parse_args
from .oauth import clear_stored_auth, create_oauth_token_provider, login_with_oauth


def main(argv: Sequence[str] | None = None) -> int:
    opts = parse_args(sys.argv[1:] if argv is None else argv, os.environ)

    if opts.help:
        sys.stdout.write(
            f"""comunidad-pro-tech-mcp v{__version__} (Python)

Servidor MCP local (stdio) para Comunidad Pro Tech.
Conecta cualquier cliente MCP (Claude Desktop, Cursor, VS Code, Codex CLI, etc.)
con el endpoint remoto Streamable HTTP ({DEFAULT_URL}).

Si no pasas COMUNIDAD_API_TOKEN, inicia OAuth 2.1 en el navegador automáticamente
y renueva la sesión hasta su expiración absoluta de 15 días (luego pide re-login).

Uso:
  uvx --from git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git comunidad-pro-tech-mcp --login
  uvx --from git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git comunidad-pro-tech-mcp
  COMUNIDAD_API_TOKEN=cpt_live_... comunidad-pro-tech-mcp

Opciones:
  --login           Inicia sesión OAuth 2.1 en el navegador (vigencia 15 días)
  --logout          Cierra la sesión OAuth guardada localmente
  --token <token>   Token Bearer estático (o usa env COMUNIDAD_API_TOKEN)
  --url <url>       Endpoint MCP (default: {DEFAULT_URL})
  --codemode        Activa X-MCP-Mode: codemode (search_tools + execute_code)
  --info            Consulta el catálogo público (GET sin auth) y sale
  -v, --version     Muestra la versión
  -h, --help        Muestra esta ayuda
"""
        )
        return 0

    if opts.version:
        sys.stdout.write(f"{__version__}\n")
        return 0

    if opts.info:
        try:
            info = fetch_catalog(opts.url)
            sys.stdout.write(f"{json.dumps(info, indent=2, ensure_ascii=False)}\n")
            return 0
        except Exception as err:  # noqa: BLE001
            sys.stderr.write(f"{err}\n")
            return 1

    if opts.logout:
        removed = clear_stored_auth(opts.url)
        sys.stdout.write(
            "Sesión OAuth eliminada localmente.\n"
            if removed
            else "No había sesión OAuth guardada para este servidor.\n"
        )
        return 0

    if opts.login:
        try:
            login_with_oauth(url=opts.url, stderr=sys.stderr)
            sys.stdout.write("Sesión OAuth guardada correctamente (vigencia máxima: 15 días).\n")
            return 0
        except Exception as err:  # noqa: BLE001
            sys.stderr.write(f"{err}\n")
            return 1

    bridge = Bridge(
        url=opts.url,
        token=opts.token,
        get_token=None if opts.token else create_oauth_token_provider(url=opts.url, stderr=sys.stderr),
        codemode=opts.codemode,
        version=__version__,
    )

    for line in sys.stdin:
        try:
            response = bridge.handle_line(line)
            if response is not None:
                sys.stdout.write(f"{json.dumps(response, ensure_ascii=False)}\n")
                sys.stdout.flush()
        except Exception as err:  # noqa: BLE001
            sys.stderr.write(f"[comunidad-pro-tech-mcp] {err}\n")
            sys.stderr.flush()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
