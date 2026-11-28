import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_STORE_PATH = path.join(os.homedir(), '.config', 'comunidad-pro-tech-mcp', 'tokens.json')
const REFRESH_SKEW_MS = 60_000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Genera par PKCE (RFC 7636 S256).
 */
export function generatePkce() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

function normalizeOrigin(url) {
  return new URL(url).origin
}

function readAllStored(storePath = DEFAULT_STORE_PATH) {
  if (!existsSync(storePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeAllStored(data, storePath = DEFAULT_STORE_PATH) {
  const dir = path.dirname(storePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(storePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(storePath, 0o600)
  } catch {
    // Windows / FS sin chmod
  }
}

export function loadStoredAuth(url, storePath = DEFAULT_STORE_PATH) {
  const origin = normalizeOrigin(url)
  const all = readAllStored(storePath)
  const entry = all[origin]
  return entry && typeof entry === 'object' ? entry : null
}

export function saveStoredAuth(url, auth, storePath = DEFAULT_STORE_PATH) {
  const origin = normalizeOrigin(url)
  const all = readAllStored(storePath)
  all[origin] = auth
  writeAllStored(all, storePath)
}

export function clearStoredAuth(url, storePath = DEFAULT_STORE_PATH) {
  const origin = normalizeOrigin(url)
  const all = readAllStored(storePath)
  if (!(origin in all)) return false
  delete all[origin]
  writeAllStored(all, storePath)
  return true
}

export function defaultOpenBrowser(targetUrl) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', targetUrl] : [targetUrl]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.unref()
  } catch {
    // Sin entorno gráfico: el link igualmente se imprime en stderr
  }
}

async function discoverAuthorizationServer(url, fetchImpl = globalThis.fetch) {
  const origin = normalizeOrigin(url)
  const res = await fetchImpl(`${origin}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) {
    throw new Error(`No se pudo descubrir OAuth en ${origin} (HTTP ${res.status})`)
  }
  return res.json()
}

export async function refreshOAuthToken({
  url,
  stored,
  fetchImpl = globalThis.fetch,
  storePath = DEFAULT_STORE_PATH,
}) {
  if (!stored?.refreshToken || !stored?.clientId || !stored?.tokenEndpoint) return null
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: stored.refreshToken,
    client_id: stored.clientId,
  })
  const res = await fetchImpl(stored.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  })
  if (!res.ok) {
    clearStoredAuth(url, storePath)
    return null
  }
  const tokens = await res.json()
  if (!tokens?.access_token) {
    clearStoredAuth(url, storePath)
    return null
  }
  const updated = {
    ...stored,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || stored.refreshToken,
    expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
    scope: tokens.scope || stored.scope || '',
  }
  saveStoredAuth(url, updated, storePath)
  return updated
}

function waitForAuthCallback({ server, expectedState, timeoutMs = LOGIN_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close()
      reject(new Error('Tiempo agotado esperando autorización OAuth en el navegador (5 min).'))
    }, timeoutMs)

    server.on('request', (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const error = reqUrl.searchParams.get('error')
        const code = reqUrl.searchParams.get('code')
        const state = reqUrl.searchParams.get('state')

        if (error) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h1>Autorización rechazada</h1><p>Puedes cerrar esta pestaña.</p>')
          clearTimeout(timer)
          server.close()
          reject(new Error(`OAuth cancelado: ${error}`))
          return
        }
        if (!code || state !== expectedState) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h1>Estado OAuth inválido</h1><p>Vuelve a intentar desde tu terminal.</p>')
          clearTimeout(timer)
          server.close()
          reject(new Error('Callback OAuth inválido (state o code ausente).'))
          return
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<h1>Conectado a Comunidad Pro Tech</h1><p>Autorización completada. Ya puedes cerrar esta pestaña.</p>')
        clearTimeout(timer)
        server.close()
        resolve(code)
      } catch (err) {
        clearTimeout(timer)
        server.close()
        reject(err)
      }
    })
  })
}

export async function loginWithOAuth({
  url,
  fetchImpl = globalThis.fetch,
  openBrowser = defaultOpenBrowser,
  stderr = process.stderr,
  storePath = DEFAULT_STORE_PATH,
  timeoutMs = LOGIN_TIMEOUT_MS,
}) {
  const meta = await discoverAuthorizationServer(url, fetchImpl)
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const redirectUri = `http://127.0.0.1:${port}/callback`

  const regRes = await fetchImpl(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'comunidad-pro-tech-mcp (CLI local)',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
  if (!regRes.ok) {
    server.close()
    throw new Error(`Error registrando cliente OAuth (HTTP ${regRes.status})`)
  }
  const client = await regRes.json()
  const { codeVerifier, codeChallenge } = generatePkce()
  const state = randomBytes(16).toString('base64url')

  const authUrl = new URL(meta.authorization_endpoint)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', client.client_id)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  if (Array.isArray(meta.scopes_supported) && meta.scopes_supported.length > 0) {
    authUrl.searchParams.set('scope', meta.scopes_supported.join(' '))
  }

  stderr?.write?.(
    `\n[comunidad-pro-tech-mcp] Inicia sesión y autoriza el acceso en tu navegador:\n${authUrl.toString()}\n\n`,
  )
  openBrowser(authUrl.toString())

  const code = await waitForAuthCallback({ server, expectedState: state, timeoutMs })

  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  })
  const tokenRes = await fetchImpl(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: tokenBody.toString(),
  })
  if (!tokenRes.ok) {
    const errText = await tokenRes.text()
    throw new Error(`Error intercambiando code OAuth (HTTP ${tokenRes.status}): ${errText}`)
  }
  const tokens = await tokenRes.json()
  const stored = {
    clientId: client.client_id,
    tokenEndpoint: meta.token_endpoint,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
    scope: tokens.scope || '',
    loggedInAt: new Date().toISOString(),
  }
  saveStoredAuth(url, stored, storePath)
  return stored
}

/**
 * Proveedor de token OAuth con auto-refresh y re-login automático al vencer los 15 días.
 */
export function createOAuthTokenProvider({
  url,
  fetchImpl = globalThis.fetch,
  openBrowser = defaultOpenBrowser,
  stderr = process.stderr,
  storePath = DEFAULT_STORE_PATH,
} = {}) {
  let inflight = null

  async function resolveToken({ forceRefresh = false } = {}) {
    let stored = loadStoredAuth(url, storePath)
    const expired = !stored?.accessToken || !stored?.expiresAt || stored.expiresAt - REFRESH_SKEW_MS <= Date.now()

    if (stored && !expired && !forceRefresh) {
      return stored.accessToken
    }

    if (stored?.refreshToken) {
      const refreshed = await refreshOAuthToken({ url, stored, fetchImpl, storePath })
      if (refreshed?.accessToken) {
        return refreshed.accessToken
      }
      stderr?.write?.('[comunidad-pro-tech-mcp] Tu sesión OAuth de 15 días venció o fue revocada. Reabriendo login...\n')
    }

    const logged = await loginWithOAuth({ url, fetchImpl, openBrowser, stderr, storePath })
    return logged.accessToken
  }

  return async function getToken(opts = {}) {
    if (!inflight) {
      inflight = resolveToken(opts).finally(() => {
        inflight = null
      })
    }
    return inflight
  }
}
