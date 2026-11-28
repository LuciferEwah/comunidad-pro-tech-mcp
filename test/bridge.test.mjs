import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBridge, DEFAULT_URL, fetchCatalog, parseArgs } from '../src/bridge.mjs'
import {
  clearStoredAuth,
  createOAuthTokenProvider,
  generatePkce,
  loadStoredAuth,
  refreshOAuthToken,
  saveStoredAuth,
} from '../src/oauth.mjs'

describe('parseArgs', () => {
  it('usa defaults y variables de entorno', () => {
    const res = parseArgs([], {
      COMUNIDAD_API_TOKEN: 'cpt_live_env',
      COMUNIDAD_API_URL: 'https://custom.test/api/mcp/',
      COMUNIDAD_MCP_MODE: 'codemode',
    })
    assert.equal(res.token, 'cpt_live_env')
    assert.equal(res.url, 'https://custom.test/api/mcp')
    assert.equal(res.codemode, true)
  })

  it('prioriza flags CLI sobre env, incluyendo --login y --logout', () => {
    const res = parseArgs(
      ['--token', 'cpt_live_cli', '--url=https://cli.test/api/mcp/', '--codemode', '--info', '--login', '--logout'],
      { COMUNIDAD_API_TOKEN: 'cpt_live_env' },
    )
    assert.equal(res.token, 'cpt_live_cli')
    assert.equal(res.url, 'https://cli.test/api/mcp')
    assert.equal(res.codemode, true)
    assert.equal(res.info, true)
    assert.equal(res.login, true)
    assert.equal(res.logout, true)
  })

  it('usa DEFAULT_URL si no se pasa URL', () => {
    const res = parseArgs([], {})
    assert.equal(res.url, DEFAULT_URL)
  })
})

describe('createBridge', () => {
  it('devuelve error -32001 si falta el token en requests con id', async () => {
    const bridge = createBridge({ token: '' })
    const res = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    assert.equal(res.id, 1)
    assert.equal(res.error.code, -32001)
    assert.match(res.error.message, /COMUNIDAD_API_TOKEN/)
  })

  it('ignora líneas vacías y notificaciones (sin stdout)', async () => {
    const bridge = createBridge({ token: '' })
    assert.equal(await bridge.handleLine('   '), null)
    assert.equal(
      await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })),
      null,
    )
  })

  it('devuelve Parse error (-32700) para JSON inválido', async () => {
    const bridge = createBridge({ token: 'cpt_live_ok' })
    const res = await bridge.handleLine('{bad json')
    assert.equal(res.error.code, -32700)
    assert.equal(res.id, null)
  })

  it('captura Mcp-Session-Id en initialize y lo reenvía en tools/list', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { ok: true } }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'sess-123',
        },
      })
    }

    const bridge = createBridge({
      url: 'https://app.test/api/mcp',
      token: 'cpt_live_123',
      codemode: true,
      fetchImpl,
      version: '1.1.0',
    })

    const r1 = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    assert.equal(r1.result.ok, true)
    assert.equal(bridge.getSessionId(), 'sess-123')
    assert.equal(calls[0].headers.Authorization, 'Bearer cpt_live_123')
    assert.equal(calls[0].headers['X-MCP-Mode'], 'codemode')
    assert.equal(calls[0].headers['Mcp-Session-Id'], undefined)

    const r2 = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))
    assert.equal(r2.result.ok, true)
    assert.equal(calls[1].headers['Mcp-Session-Id'], 'sess-123')
  })

  it('reintenta una vez con forceRefresh cuando getToken recibe 401', async () => {
    const seenTokens = []
    const bridge = createBridge({
      url: 'https://app.test/api/mcp',
      getToken: async ({ forceRefresh }) => (forceRefresh ? 'cpt_oa_fresh' : 'cpt_oa_stale'),
      fetchImpl: async (_url, init) => {
        seenTokens.push(init.headers.Authorization)
        if (init.headers.Authorization === 'Bearer cpt_oa_stale') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 9, error: { code: -32001, message: 'Expired' } }), {
            status: 401,
          })
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 9, result: { ok: true } }), { status: 200 })
      },
    })

    const res = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }))
    assert.equal(res.result.ok, true)
    assert.deepEqual(seenTokens, ['Bearer cpt_oa_stale', 'Bearer cpt_oa_fresh'])
  })

  it('envuelve errores de red y respuestas no JSON en errores JSON-RPC válidos', async () => {
    const failBridge = createBridge({
      token: 'cpt_live_123',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const errRes = await failBridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }))
    assert.equal(errRes.id, 7)
    assert.equal(errRes.error.code, -32603)
    assert.match(errRes.error.message, /ECONNREFUSED/)

    const badHtmlBridge = createBridge({
      token: 'cpt_live_123',
      fetchImpl: async () => new Response('<html>502</html>', { status: 502 }),
    })
    const htmlRes = await badHtmlBridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }))
    assert.equal(htmlRes.id, 8)
    assert.equal(htmlRes.error.code, -32603)
    assert.match(htmlRes.error.message, /HTTP 502/)
  })
})

describe('oauth', () => {
  it('genera PKCE S256 válido', () => {
    const { codeVerifier, codeChallenge } = generatePkce()
    assert.ok(codeVerifier.length >= 43)
    assert.ok(codeChallenge.length >= 43)
    assert.notEqual(codeVerifier, codeChallenge)
  })

  it('guarda, carga, refresca y borra tokens cuando vence el refresh de 15 días', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cpt-mcp-oauth-'))
    const storePath = path.join(dir, 'tokens.json')
    const url = 'https://app.test/api/mcp'
    try {
      saveStoredAuth(
        url,
        {
          clientId: 'cli-1',
          tokenEndpoint: 'https://app.test/oauth/token',
          accessToken: 'cpt_oa_old',
          refreshToken: 'ref_1',
          expiresAt: Date.now() + 3600_000,
        },
        storePath,
      )
      assert.equal(loadStoredAuth(url, storePath).accessToken, 'cpt_oa_old')

      const provider = createOAuthTokenProvider({
        url,
        storePath,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              access_token: 'cpt_oa_new',
              refresh_token: 'ref_2',
              expires_in: 3600,
            }),
            { status: 200 },
          ),
      })

      assert.equal(await provider({ forceRefresh: false }), 'cpt_oa_old')
      assert.equal(await provider({ forceRefresh: true }), 'cpt_oa_new')
      assert.equal(loadStoredAuth(url, storePath).refreshToken, 'ref_2')

      // Cuando el refresh vence (15 días) el servidor responde 400 invalid_grant → limpia la sesión local.
      const expired = await refreshOAuthToken({
        url,
        stored: loadStoredAuth(url, storePath),
        storePath,
        fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
      })
      assert.equal(expired, null)
      assert.equal(loadStoredAuth(url, storePath), null)
      assert.equal(clearStoredAuth(url, storePath), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('fetchCatalog', () => {
  it('consulta el catálogo público con GET', async () => {
    const info = await fetchCatalog('https://app.test/api/mcp', async () =>
      new Response(JSON.stringify({ name: 'comunidad-pro-tech', tools: ['condo_me'] }), { status: 200 }),
    )
    assert.equal(info.name, 'comunidad-pro-tech')
    assert.deepEqual(info.tools, ['condo_me'])
  })
})
