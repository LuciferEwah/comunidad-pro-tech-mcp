#!/usr/bin/env node
import { createReadStream, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createBridge, DEFAULT_URL, fetchCatalog, parseArgs } from '../src/bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(__dirname, '../package.json'), 'utf8'))

const opts = parseArgs(process.argv.slice(2), process.env)

if (opts.help) {
  process.stdout.write(`comunidad-pro-tech-mcp v${pkg.version}

Servidor MCP local (stdio) para Comunidad Pro Tech.
Conecta cualquier cliente MCP (Claude Desktop, Cursor, VS Code, Codex CLI, etc.)
con el endpoint remoto Streamable HTTP (${DEFAULT_URL}).

Uso:
  COMUNIDAD_API_TOKEN=cpt_live_... npx -y comunidad-pro-tech-mcp
  npx -y github:LuciferEwah/comunidad-pro-tech-mcp --token cpt_live_...

Opciones:
  --token <token>   Token Bearer (o usa env COMUNIDAD_API_TOKEN)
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

const bridge = createBridge({
  url: opts.url,
  token: opts.token,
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
