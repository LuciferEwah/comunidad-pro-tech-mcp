import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createBridge, DEFAULT_URL, fetchCatalog, parseArgs } from '../src/bridge.mjs'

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

  it('prioriza flags CLI sobre env', () => {
    const res = parseArgs(
      ['--token', 'cpt_live_cli', '--url=https://cli.test/api/mcp/', '--codemode', '--info'],
      { COMUNIDAD_API_TOKEN: 'cpt_live_env' },
    )
    assert.equal(res.token, 'cpt_live_cli')
    assert.equal(res.url, 'https://cli.test/api/mcp')
    assert.equal(res.codemode, true)
    assert.equal(res.info, true)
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
      version: '1.0.0',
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

describe('fetchCatalog', () => {
  it('consulta el catálogo público con GET', async () => {
    const info = await fetchCatalog('https://app.test/api/mcp', async () =>
      new Response(JSON.stringify({ name: 'comunidad-pro-tech', tools: ['condo_me'] }), { status: 200 }),
    )
    assert.equal(info.name, 'comunidad-pro-tech')
    assert.deepEqual(info.tools, ['condo_me'])
  })
})
