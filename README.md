# comunidad-pro-tech-mcp

Servidor MCP local (`stdio`) oficial para conectar **Comunidad Pro Tech** en cualquier cliente de IA (Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Codex CLI, opencode, Gemini CLI, Zed, Antigravity).

Disponible en **Node.js (`npx` / npm)** y **Python (`uvx` / `pip`)** con **cero dependencias externas**. Por detrás se conecta de forma segura al endpoint oficial Streamable HTTP (`https://app.comunidad-pro-tech.com/api/mcp`) y descubre dinámicamente las **73 herramientas** disponibles según los scopes de tu token.

---

## Instalación y uso rápido

### Node.js (`npx` / npm)

- **Desde GitHub directo (funciona ahora mismo sin instalar nada):**
  ```bash
  COMUNIDAD_API_TOKEN=cpt_live_tu_token npx -y github:LuciferEwah/comunidad-pro-tech-mcp
  ```
- **Vía npm (una vez publicado en npm):**
  ```bash
  COMUNIDAD_API_TOKEN=cpt_live_tu_token npx -y comunidad-pro-tech-mcp
  ```

### Python (`uvx` / `pip`, Python >= 3.10)

- **Con `uvx` directo desde GitHub (sin instalar nada):**
  ```bash
  COMUNIDAD_API_TOKEN=cpt_live_tu_token uvx --from git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git comunidad-pro-tech-mcp
  ```
- **Instalando con `pip`:**
  ```bash
  pip install "git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git"
  COMUNIDAD_API_TOKEN=cpt_live_tu_token comunidad-pro-tech-mcp
  ```
- **Vía PyPI (una vez publicado en PyPI):**
  ```bash
  COMUNIDAD_API_TOKEN=cpt_live_tu_token uvx comunidad-pro-tech-mcp
  ```

---

## Cómo conectarlo en tu cliente MCP

### Claude Desktop / Cursor / Windsurf

Con **Node.js (`npx`)**:
```json
{
  "mcpServers": {
    "comunidad-pro-tech": {
      "command": "npx",
      "args": ["-y", "github:LuciferEwah/comunidad-pro-tech-mcp"],
      "env": {
        "COMUNIDAD_API_TOKEN": "cpt_live_TU_TOKEN"
      }
    }
  }
}
```

Con **Python (`uvx`)**:
```json
{
  "mcpServers": {
    "comunidad-pro-tech": {
      "command": "uvx",
      "args": [
        "--from",
        "git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git",
        "comunidad-pro-tech-mcp"
      ],
      "env": {
        "COMUNIDAD_API_TOKEN": "cpt_live_TU_TOKEN"
      }
    }
  }
}
```

### Claude Code
```bash
# Node.js
claude mcp add comunidad-pro-tech -e COMUNIDAD_API_TOKEN=cpt_live_TU_TOKEN -- npx -y github:LuciferEwah/comunidad-pro-tech-mcp

# Python
claude mcp add comunidad-pro-tech -e COMUNIDAD_API_TOKEN=cpt_live_TU_TOKEN -- uvx --from git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git comunidad-pro-tech-mcp
```

### VS Code (`.vscode/mcp.json`)
```json
{
  "servers": {
    "comunidad-pro-tech": {
      "type": "stdio",
      "command": "uvx",
      "args": [
        "--from",
        "git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git",
        "comunidad-pro-tech-mcp"
      ],
      "env": {
        "COMUNIDAD_API_TOKEN": "cpt_live_TU_TOKEN"
      }
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.comunidad-pro-tech]
command = "uvx"
args = ["--from", "git+https://github.com/LuciferEwah/comunidad-pro-tech-mcp.git", "comunidad-pro-tech-mcp"]

[mcp_servers.comunidad-pro-tech.env]
COMUNIDAD_API_TOKEN = "cpt_live_TU_TOKEN"
```

---

## Opciones de CLI y variables de entorno

| Flag | Variable de entorno | Descripción |
|---|---|---|
| `--token <token>` | `COMUNIDAD_API_TOKEN` | Token Bearer del condominio (`cpt_live_...`) |
| `--url <url>` | `COMUNIDAD_API_URL` | Endpoint MCP remoto (default: `https://app.comunidad-pro-tech.com/api/mcp`) |
| `--codemode` | `COMUNIDAD_MCP_MODE=codemode` | Activa Code Mode (`search_tools` + `execute_code`) |
| `--info` | — | Imprime el catálogo público (`GET` sin auth) y termina |

---

## Seguridad y flujo de escritura en dos pasos

- Cada token pertenece a un único condominio (`condominiumId` aislado en el servidor) y respeta scopes granulares (`*:read`, `*:write`).
- Todas las herramientas de escritura operan en **dos pasos**:
  1. La primera llamada usa `dryRun: true` (default), valida reglas y devuelve un `preview` + `confirmationToken`.
  2. Para confirmar la operación se repite la llamada con `dryRun: false` y ese `confirmationToken` (de un solo uso).

Documentación completa de la API: https://app.comunidad-pro-tech.com/docs/api
