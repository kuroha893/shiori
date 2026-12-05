// fetch_page for Gemini CLI, as a stdio MCP server Shiori registers in its own Gemini settings. It stands in for
// the CLI's web_fetch, which refuses every page behind Clash's fake-ip DNS: it keeps the same refusal of local and
// internal hosts, except 198.18.0.0/15, a range reserved for benchmarking that fake-ip hands out for public names.
// Run by the node Gemini CLI itself runs on (Node 20 or later), with no packages: pages go through the proxy in
// HTTPS_PROXY / HTTP_PROXY by a CONNECT tunnel of its own, since older Node's fetch ignores those variables.
import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { isIP } from 'node:net'
import { createInterface } from 'node:readline'

const MAX_CHARS = 60_000
const MAX_REDIRECTS = 5
const MAX_BYTES = 8 * 1024 * 1024
const TIMEOUT = 20_000
const HEADERS = { 'user-agent': 'Mozilla/5.0 (Macintosh) Shiori', accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'accept-encoding': 'gzip, deflate, br' }

function v4(a) {
  const p = a.split('.').map(Number)
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0
}
const inV4 = (a, base, bits) => (v4(a) >>> (32 - bits)) === (v4(base) >>> (32 - bits))

/** Fake-ip answers are public sites behind the proxy. */
const isFakeIp = (a) => isIP(a) === 4 && inV4(a, '198.18.0.0', 15)

function isInternal(a) {
  if (isIP(a) === 4) {
    return [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]].some(([b, n]) => inV4(a, b, n))
  }
  const x = a.toLowerCase()
  const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isInternal(mapped[1])
  return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x)
}

async function refusal(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http and https pages can be fetched'
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return 'local hosts are not fetched'
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((r) => r.address)
  if (!addrs.length) return 'the host does not resolve'
  if (addrs.some((a) => isInternal(a) && !isFakeIp(a))) return 'internal addresses are not fetched'
  return undefined
}

function pageText(html) {
  return html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

/** Whether a host is listed in NO_PROXY. */
function bypass(host) {
  const list = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  return list.some((e) => e === '*' || host === e.replace(/^\./, '') || host.endsWith(e.startsWith('.') ? e : `.${e}`))
}

/** The socket for an https request: through the proxy's CONNECT tunnel when there is one. */
function tunnel(url, proxy) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: `${url.hostname}:${url.port || 443}`, headers: { host: `${url.hostname}:${url.port || 443}` }, timeout: TIMEOUT })
    req.on('connect', (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(new Error(`proxy answered ${res.statusCode}`))))
    req.on('timeout', () => req.destroy(new Error('proxy timed out')))
    req.on('error', reject)
    req.end()
  })
}

/** One GET, no redirects followed: { status, headers, body } with the body decoded to text. */
async function get(url) {
  const raw = url.protocol === 'https:' ? (process.env.HTTPS_PROXY ?? process.env.https_proxy) : (process.env.HTTP_PROXY ?? process.env.http_proxy)
  const proxy = raw && !bypass(url.hostname) ? new URL(raw) : undefined
  let options
  if (url.protocol === 'https:') {
    const socket = proxy ? await tunnel(url, proxy) : undefined
    options = { host: url.hostname, port: url.port || 443, path: url.pathname + url.search, headers: HEADERS, servername: url.hostname, ...(socket ? { createConnection: () => tls.connect({ socket, servername: url.hostname }) } : {}) }
  } else {
    options = proxy
      ? { host: proxy.hostname, port: proxy.port || 80, path: url.href, headers: { ...HEADERS, host: url.host } }
      : { host: url.hostname, port: url.port || 80, path: url.pathname + url.search, headers: HEADERS }
  }
  const lib = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request({ ...options, method: 'GET', timeout: TIMEOUT }, (res) => {
      const enc = String(res.headers['content-encoding'] ?? '')
      const stream = enc.includes('br') ? res.pipe(zlib.createBrotliDecompress()) : enc.includes('gzip') ? res.pipe(zlib.createGunzip()) : enc.includes('deflate') ? res.pipe(zlib.createInflate()) : res
      const chunks = []
      let size = 0
      stream.on('data', (c) => {
        size += c.length
        if (size > MAX_BYTES) return req.destroy(new Error('page too large'))
        chunks.push(c)
      })
      stream.on('end', () => {
        const charset = String(res.headers['content-type'] ?? '').match(/charset=([\w-]+)/i)?.[1] ?? 'utf-8'
        let body
        try {
          body = new TextDecoder(charset).decode(Buffer.concat(chunks))
        } catch {
          body = Buffer.concat(chunks).toString('utf8')
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
      })
      stream.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end()
  })
}

async function fetchPage(raw) {
  let url = new URL(raw)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const why = await refusal(url)
    if (why) return { error: `${url.href}: ${why}` }
    const res = await get(url)
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      url = new URL(res.headers.location, url)
      continue
    }
    if (res.status < 200 || res.status >= 300) return { error: `${url.href}: HTTP ${res.status}` }
    const type = String(res.headers['content-type'] ?? '')
    if (!/text|html|xml|json/.test(type)) return { error: `${url.href}: not a text page (${type})` }
    const text = /html/.test(type) ? pageText(res.body) : res.body
    return { text: `URL: ${url.href}\n\n${text.slice(0, MAX_CHARS)}${text.length > MAX_CHARS ? '\n\n[truncated]' : ''}` }
  }
  return { error: 'too many redirects' }
}

const TOOL = {
  name: 'fetch_page',
  description: 'Fetch a public web page by its URL and return its text. Use it to read a page found by search.',
  inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The full http(s) URL' } }, required: ['url'] }
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
createInterface({ input: process.stdin }).on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id === undefined) return
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shiori', version: '0.1.0' } } })
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: [TOOL] } })
  if (m.method === 'tools/call' && m.params?.name === 'fetch_page') {
    let r
    try { r = await fetchPage(m.params.arguments?.url) } catch (e) { r = { error: String(e.message ?? e) } }
    return send({ id: m.id, result: { content: [{ type: 'text', text: r.text ?? r.error }], isError: !!r.error } })
  }
  if (m.method === 'ping') return send({ id: m.id, result: {} })
  send({ id: m.id, error: { code: -32601, message: 'method not found' } })
})
