// Run against an isolated Ethos debug build with test-fixtures and a loopback model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { relay } from './relay.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

test('switch sessions, resume, cancel and restore within one workspace', { timeout: 40000 }, async t => {
  const home = mkdtempSync('/tmp/vox-')
  const binary = process.env.ETHOS_BIN || '../ethos/target/debug/ethos'
  const cli = (...args) => execFileSync(binary, ['--home', home, ...args], { encoding: 'utf8' }).trim()
  const reservation = createServer()
  const port = await listen(reservation)
  reservation.close()
  const origin = 'http://127.0.0.1:' + port
  const calls = []
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const bytes of req) raw += bytes
    assert.equal(req.url, '/api/chat')
    calls.push({ body: JSON.parse(raw), res })
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"First "},"done":false}\n')
  })
  const modelPort = await listen(model)
  let browser, server, daemon
  t.after(async () => {
    await browser?.close()
    server?.closeAllConnections()
    server?.close()
    model.closeAllConnections()
    model.close()
    if (daemon && daemon.exitCode === null && !daemon.signalCode) {
      daemon.kill()
      await once(daemon, 'exit')
    }
    rmSync(home, { recursive: true, force: true })
  })
  cli('init')
  const token = cli('api', 'token', 'create')
  const config = home + '/config.toml'
  writeFileSync(config, readFileSync(config, 'utf8').replace('127.0.0.1:8765', '127.0.0.1:' + port)
    + '\n[ollama]\nbase_url = "http://127.0.0.1:' + modelPort + '/v1"\n')
  daemon = spawn(binary, ['--home', home, 'run'], { stdio: 'ignore' })
  async function api(path, body) {
    const res = await fetch(origin + '/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.ok(res.ok, path + ' HTTP ' + res.status)
    return res.json()
  }
  for (let tries = 0; tries < 100; tries++) {
    if ((await api('/health').catch(() => null))?.status.ready) break
    assert.equal(daemon.exitCode, null, 'Ethos exited during startup')
    await delay(50)
  }
  const workspace = await api('/workspaces', { name: 'Test' })
  const root = '/workspaces/' + workspace.id
  const agent = await api(root + '/agents', { name: 'Test', model: 'ollama/fixture', capabilities: [], options: {} })
  const session = await api(root + '/sessions', { agent_id: agent.id })
  const other = await api('/workspaces', { name: 'Other' })
  const otherRoot = '/workspaces/' + other.id
  const otherAgent = await api(otherRoot + '/agents', { name: 'Other', model: 'ollama/fixture', capabilities: [], options: {} })
  const outside = await api(otherRoot + '/sessions', { agent_id: otherAgent.id })
  server = relay({ ETHOS_PORT: port, ETHOS_TOKEN: token, ETHOS_WORKSPACE: workspace.id, ETHOS_SESSION: session.id })
  const cursors = []
  server.on('request', req => {
    if (req.headers['last-event-id']) cursors.push(req.headers['last-event-id'])
  })
  const url = 'http://127.0.0.1:' + await listen(server)
  assert.equal((await fetch(url + '/v1/workspaces')).status, 404)
  assert.equal((await fetch(url + '/sessions/' + outside.id + '/events')).status, 404)
  assert.equal((await fetch(url + '/sessions', { method: 'POST', headers: { Origin: 'https://other.invalid' } })).status, 403)
  browser = await chromium.launch()
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  const traffic = []
  const sequences = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', req => traffic.push(req.url(), req.headers(), req.postData()))
  page.on('response', res => traffic.push(res.headers()))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  cdp.on('Network.eventSourceMessageReceived', event => {
    traffic.push(event.data)
    sequences.push(event.eventId)
  })
  cdp.on('Network.loadingFinished', async ({ requestId }) => {
    const result = await cdp.send('Network.getResponseBody', { requestId }).catch(() => null)
    if (result) traffic.push(result.body)
  })
  await page.goto(url)
  const input = page.getByRole('textbox')
  await page.getByText('Ready', { exact: true }).waitFor()
  const sessions = page.locator('nav button')
  assert.equal(await sessions.count(), 1)
  assert.equal(await sessions.first().getAttribute('title'), session.id)
  await input.fill('Hello <img src=x>')
  await page.getByRole('button', { name: 'Send' }).click()
  await page.getByText('First', { exact: true }).waitFor()
  server.closeAllConnections()
  await page.getByText('Reconnecting…').waitFor()
  await page.getByText('Connected', { exact: true }).waitFor()
  assert.equal(cursors.length, 1)
  assert.match(cursors[0], /^\d+$/)
  assert.ok(traffic.some(value => typeof value === 'string' && /\/turns\/[0-9a-f-]+$/.test(value)))
  calls[0].res.end('{"message":{"content":"reply"},"done":true,"done_reason":"stop","prompt_eval_count":10,"eval_count":2}\n')
  await page.getByText('First reply', { exact: true }).waitFor()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.equal(new Set(sequences).size, sequences.length, 'replayed a delivered event')
  assert.ok(sequences.includes(cursors[0]))
  await input.fill('Next')
  await input.press('Enter')
  await page.getByText('First', { exact: true }).waitFor()
  await input.fill('Unsent draft')
  await page.getByRole('button', { name: 'New session' }).click()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.equal(await sessions.count(), 2)
  assert.equal(await input.inputValue(), '')
  assert.equal(await page.locator('article').count(), 0)
  const created = await api(root + '/sessions/' + await sessions.first().getAttribute('title'))
  assert.equal(created.agent_id, agent.id)
  assert.equal(created.project_id, session.project_id)
  await page.getByTitle(session.id).click()
  await page.getByText('Connected', { exact: true }).waitFor()
  assert.equal(await input.inputValue(), 'Unsent draft')
  await page.getByTitle(created.id).click()
  await page.getByText('Ready', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.equal(await page.locator('article').count(), 0)
  await page.getByTitle(session.id).click()
  await page.getByText('Connected', { exact: true }).waitFor()
  await page.getByText('First', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('Connected', { exact: true }).waitFor()
  await page.getByText('First', { exact: true }).waitFor()
  assert.equal(calls.length, 2)
  assert.ok(calls[1].body.messages.some(m => m.role === 'assistant' && m.content === 'First reply'))
  await page.getByRole('button', { name: 'Stop' }).click()
  await page.getByText('cancelled').waitFor()
  await page.reload()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.deepEqual(await page.locator('.user').allTextContents(), ['Hello <img src=x>', 'Next'])
  assert.deepEqual(await page.locator('.reply').allTextContents(), ['First reply', 'First '])
  assert.equal(await page.locator('img').count(), 0)
  assert.equal(await page.getByText('cancelled').count(), 1)
  await page.setViewportSize({ width: 375, height: 750 })
  await page.getByTitle(created.id).click()
  await page.getByText('Ready', { exact: true }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await input.fill('Separate conversation')
  await input.press('Enter')
  await page.getByText('First', { exact: true }).waitFor()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].body.messages.filter(m => m.role === 'user').map(m => m.content), ['Separate conversation'])
  assert.ok(!calls[2].body.messages.some(m => m.role === 'assistant'))
  await page.getByRole('button', { name: 'Stop' }).click()
  await page.getByText('cancelled').waitFor()
  assert.deepEqual(errors, [])
  assert.ok(!JSON.stringify(traffic).includes(token), 'instance token in browser traffic')
})
