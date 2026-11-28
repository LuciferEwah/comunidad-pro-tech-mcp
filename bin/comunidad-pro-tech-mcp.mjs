#!/usr/bin/env node
import { createReadStream, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createBridge, DEFAULT_URL, fetchCatalog, parseArgs } from '../src/bridge.mjs'
import { clearStoredAuth, createOAuthTokenProvider, loginWithOAuth } from '../src/oauth.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(__dirname, '../package.json'), 'utf8'))

const opts = parseArgs(process.argv.slice(2), process.env)

if (opts.help) {
  process.stdout.write(`comunidad-pro-tech-mcp v${pkg.version}

Servidor MCP local (stdio) para Comunidad Pro Tech.
Conecta cualquier cliente MCP (Claude Desktop, Cursor, VS Code, Codex CLI, etc.)
con el endpoint remoto Streamable HTTP (${DEFAULT_URL}).

Si no pasas COMUNIDAD_API_TOKEN, inicia OAuth 2.1 en el navegador automáticamente
y renueva la sesión hasta su expiración absoluta de 15 días (luego pide re-login).

Uso:
  npx -y github:LuciferEwah/comunidad-pro-tech-mcp --login
  npx -y github:LuciferEwah/comunidad-pro-tech-mcp
  COMUNIDAD_API_TOKEN=cpt_live_... npx -y comunidad-pro-tech-mcp

Opciones:
  --login           Inicia sesión OAuth 2.1 en el navegador (vigencia 15 días)
  --logout          Cierra la sesión OAuth guardada localmente
  --token <token>   Token Bearer estático (o usa env COMUNIDAD_API_TOKEN)
  --url <url>       Endpoint MCP (default: ${DEFAULT_URL})
  --codemode        Activa X-MCP-Mode: codemode (search_tools + execute_code)
  --info            Consulta el catálogo público (GET sin auth) y sale
  -v, --version     Muestra la versión
  -h, --help        Muestra esta ayuda
`)
  process.exit(0)
}

if (opts.version) {
  process.stdout.write(`${pkg.version}\n`)
  process.exit(0)
}

if (opts.info) {
  try {
    const info = await fetchCatalog(opts.url)
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`)
    process.exit(0)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}

if (opts.logout) {
  const removed = clearStoredAuth(opts.url)
  process.stdout.write(
    removed ? 'Sesión OAuth eliminada localmente.\n' : 'No había sesión OAuth guardada para este servidor.\n',
  )
  process.exit(0)
}

if (opts.login) {
  try {
    await loginWithOAuth({ url: opts.url })
    process.stdout.write('Sesión OAuth guardada correctamente (vigencia máxima: 15 días).\n')
    process.exit(0)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}

const bridge = createBridge({
  url: opts.url,
  token: opts.token,
  getToken: opts.token ? null : createOAuthTokenProvider({ url: opts.url }),
  codemode: opts.codemode,
  version: pkg.version,
})

const rl = createInterface({
  input: process.stdin.isTTY ? createReadStream('/dev/stdin') : process.stdin,
  crlfDelay: Infinity,
})

let queue = Promise.resolve()

rl.on('line', (line) => {
  queue = queue.then(async () => {
    try {
      const response = await bridge.handleLine(line)
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`)
      }
    } catch (err) {
      process.stderr.write(`[comunidad-pro-tech-mcp] ${err instanceof Error ? err.message : String(err)}\n`)
    }
  })
})

rl.on('close', async () => {
  await queue
  process.exit(0)
})
