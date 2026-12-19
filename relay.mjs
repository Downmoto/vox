// Disposable, single-workspace relay for the Ethos 0.3 integration check.
import { createServer, request } from 'node:http'
import { readFileSync } from 'node:fs'

const files = new Map([
  ['/', ['text/html', readFileSync(new URL('index.html', import.meta.url))]],
  ['/chat.js', ['text/javascript', readFileSync(new URL('chat.js', import.meta.url))]],
])
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

export function relay({ ETHOS_TOKEN, ETHOS_WORKSPACE, ETHOS_SESSION, ETHOS_PORT = '8765' }) {
  if (!ETHOS_TOKEN || !uuid.test(ETHOS_WORKSPACE) || (ETHOS_SESSION && !uuid.test(ETHOS_SESSION))) {
    throw new Error('Set ETHOS_TOKEN and ETHOS_WORKSPACE. Optional ETHOS_SESSION must be a UUID.')
  }
  const workspace = '/v1/workspaces/' + ETHOS_WORKSPACE
  return createServer((req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort
    const origin = req.headers.origin
    const post = req.method === 'POST'
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    if (req.headers.host !== host || ((origin || post) && origin !== 'http://' + host)
        || req.headers['sec-fetch-site'] === 'cross-site') {
      return res.writeHead(403).end()
    }

    const file = files.get(req.url)
    if (req.method === 'GET' && file) {
      return res.writeHead(200, { 'Content-Type': file[0] + '; charset=utf-8' }).end(file[1])
    }
    const list = req.url.match(/^\/sessions(?:\?cursor=([a-f0-9-]+))?$/)
    const route = req.url.match(/^\/sessions\/([a-f0-9-]+)(\/.*)$/)
    const path = route && uuid.test(route[1]) ? route[2] : ''
    const turn = path.match(/^\/turns\/([a-f0-9-]+)(\/events|\/cancel)?$/)
    const validTurn = turn && uuid.test(turn[1])
    const allowed = post
      ? req.url === '/sessions' || path === '/turns' || (validTurn && turn[2] === '/cancel')
      : req.method === 'GET' && ((list && (!list[1] || uuid.test(list[1])))
          || /^\/events(?:\?cursor=\d+)?$/.test(path) || (validTurn && turn[2] !== '/cancel'))
    if (!allowed) return res.writeHead(404).end()

    // Build fresh request headers and keep the Ethos token on the server.
    const headers = { Authorization: 'Bearer ' + ETHOS_TOKEN, 'Content-Type': 'application/json' }
    for (const key of ['idempotency-key', 'last-event-id']) {
      if (req.headers[key]) headers[key] = req.headers[key]
    }
    const upstream = request({
      hostname: '127.0.0.1', port: ETHOS_PORT, method: req.method, path: workspace + req.url, headers,
    }, response => {
      if (list && ETHOS_SESSION) res.setHeader('X-Initial-Session', ETHOS_SESSION)
      res.writeHead(response.statusCode, {
        'Content-Type': response.headers['content-type'] || 'application/json',
      })
      res.flushHeaders()
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    res.on('close', () => upstream.destroy())
    upstream.on('error', () => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    })
    req.pipe(upstream)
  })
}

if (import.meta.main) {
  const server = relay(process.env)
  server.listen(Number(process.env.PORT || 3000), '127.0.0.1', () => {
    console.log('Vox at http://127.0.0.1:' + server.address().port)
  })
}
