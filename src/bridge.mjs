export const DEFAULT_URL = 'https://app.comunidad-pro-tech.com/api/mcp'

const DEFAULT_VERSION = '1.1.0'

/**
 * Parsea flags CLI y variables de entorno para el puente stdio ↔ Streamable HTTP.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 */
export function parseArgs(argv = [], env = {}) {
  let token = env.COMUNIDAD_API_TOKEN?.trim() || ''
  let url = env.COMUNIDAD_API_URL?.trim() || DEFAULT_URL
  let codemode = env.COMUNIDAD_MCP_MODE?.trim().toLowerCase() === 'codemode'
  let help = false
  let version = false
  let info = false
  let login = false
  let logout = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--version' || arg === '-v') {
      version = true
    } else if (arg === '--info') {
      info = true
    } else if (arg === '--login') {
      login = true
    } else if (arg === '--logout') {
      logout = true
    } else if (arg === '--codemode') {
      codemode = true
    } else if (arg === '--token' && i + 1 < argv.length) {
      token = argv[++i].trim()
    } else if (arg.startsWith('--token=')) {
      token = arg.slice('--token='.length).trim()
    } else if (arg === '--url' && i + 1 < argv.length) {
      url = argv[++i].trim()
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length).trim()
    }
  }

  return { token, url: url.replace(/\/$/, ''), codemode, help, version, info, login, logout }
}

/**
 * Consulta el catálogo público (GET sin autenticación) del servidor MCP remoto.
 * @param {string} [url]
 * @param {typeof fetch} [fetchImpl]
 */
export async function fetchCatalog(url = DEFAULT_URL, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} al consultar catálogo en ${url}`)
  }
  return res.json()
}

/**
 * Crea un puente JSON-RPC 2.0 entre líneas stdio y el endpoint MCP Streamable HTTP.
 */
export function createBridge({
  url = DEFAULT_URL,
  token = '',
  getToken = null,
  codemode = false,
  fetchImpl = globalThis.fetch,
  version = DEFAULT_VERSION,
} = {}) {
  const endpoint = url.replace(/\/$/, '')
  let sessionId = null

  async function resolveToken(forceRefresh = false) {
    if (token) return token
    if (typeof getToken === 'function') return getToken({ forceRefresh })
    return ''
  }

  async function postJsonRpc(msg, bearerToken) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${bearerToken}`,
      'User-Agent': `comunidad-pro-tech-mcp/${version}`,
    }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    if (codemode) headers['X-MCP-Mode'] = 'codemode'

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
    })

    const nextSession = res.headers?.get?.('mcp-session-id')
    if (nextSession) sessionId = nextSession

    const text = await res.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }

    if (parsed && typeof parsed === 'object') {
      return { status: res.status, payload: parsed }
    }

    return {
      status: res.status,
      payload: {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: {
          code: -32603,
          message: `Respuesta inválida del servidor MCP (HTTP ${res.status})`,
          data: text.slice(0, 300),
        },
      },
    }
  }

  /**
   * Procesa una línea recibida por stdin y devuelve la respuesta JSON-RPC (o null si no aplica).
   * @param {string} line
   */
  async function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return null

    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }
    }

    const isNotification = !Array.isArray(msg) && msg?.id === undefined

    let bearerToken = ''
    try {
      bearerToken = await resolveToken(false)
    } catch (err) {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: {
          code: -32001,
          message: err instanceof Error ? err.message : 'Error autenticando con OAuth 2.1',
        },
      }
    }

    if (!bearerToken) {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: {
          code: -32001,
          message:
            'Falta COMUNIDAD_API_TOKEN (o --token) y no hay sesión OAuth activa. Ejecuta --login o configura COMUNIDAD_API_TOKEN.',
        },
      }
    }

    try {
      let { status, payload } = await postJsonRpc(msg, bearerToken)
      if (
        !token &&
        typeof getToken === 'function' &&
        (status === 401 || payload?.error?.code === -32001)
      ) {
        const refreshedToken = await resolveToken(true)
        if (refreshedToken) {
          ;({ payload } = await postJsonRpc(msg, refreshedToken))
        }
      }
      return isNotification ? null : payload
    } catch (err) {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Error de red al conectar con el servidor MCP',
        },
      }
    }
  }

  return {
    handleLine,
    getSessionId: () => sessionId,
  }
}
