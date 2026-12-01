import type { LookupAddress } from 'node:dns'
import { chmod, rm } from 'node:fs/promises'
import { STATUS_CODES, createServer as createHttpServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { logger } from '../lib/logger.js'
import { addressesOf, publicAddressesOf } from '../lib/public-fetch.js'

const DEFAULT_MAX_CONNECTIONS = 32
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_IDLE_TIMEOUT_MS = 120_000
const SOCKET_MODE = 0o660
const HTTP_PORT = 80
const HTTPS_PORT = 443
const BAD_REQUEST = 400
const FORBIDDEN = 403
const BAD_GATEWAY = 502
const SERVICE_UNAVAILABLE = 503
const GATEWAY_TIMEOUT = 504
const LOOPBACK = '127.0.0.1'
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

type EgressProxyOptions = {
    socketPath: string
    sandbox: string
    hubBaseUrl?: string
    pinnedOrigin?: string
    maxConnections?: number
    connectTimeoutMs?: number
    idleTimeoutMs?: number
    lookup?: (host: string) => Promise<LookupAddress[]>
}

type Closable = { close: () => Promise<void> }

type Upstream = { host: string; port: number }

const effectivePort = (url: URL): number => Number(url.port) || (url.protocol === 'https:' ? HTTPS_PORT : HTTP_PORT)

function parseConnectAuthority(authority: string | undefined): URL | null {
    if (!authority || !/:\d+$/.test(authority)) return null
    try {
        const url = new URL(`http://${authority}`)
        return url.username || url.password || url.pathname !== '/' || url.search || url.hash ? null : url
    } catch {
        return null
    }
}

function parseForwardTarget(rawUrl: string | undefined): URL | null {
    try {
        const url = new URL(rawUrl ?? '')
        return url.protocol === 'http:' ? url : null
    } catch {
        return null
    }
}

function withoutHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
    const named = String(headers.connection ?? '').toLowerCase().split(',').map(token => token.trim())
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name) && !named.includes(name)))
}

function track(sockets: Set<Socket>, socket: Socket): void {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
}

function pipeBothWays(a: Socket, b: Socket): void {
    a.on('error', () => a.destroy()).on('close', () => b.destroy())
    b.on('error', () => b.destroy()).on('close', () => a.destroy())
    a.pipe(b).pipe(a)
}

function connectUpstream({ host, port }: Upstream, timeoutMs: number): Promise<Socket | number> {
    return new Promise(resolve => {
        const socket = connect({ host, port })
        const timer = setTimeout(() => {
            socket.destroy()
            resolve(GATEWAY_TIMEOUT)
        }, timeoutMs)
        socket.once('connect', () => {
            clearTimeout(timer)
            resolve(socket)
        })
        socket.once('error', () => {
            clearTimeout(timer)
            resolve(BAD_GATEWAY)
        })
    })
}

function refuseTunnel(socket: Socket, status: number): void {
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function refuseRequest(res: ServerResponse, status: number): void {
    res.writeHead(status, { connection: 'close', 'content-length': 0 }).end()
}

async function listenOnSocket(server: Server, socketPath: string, sockets: Set<Socket>): Promise<Closable> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
            server.off('error', reject)
            resolve()
        })
    })
    await chmod(socketPath, SOCKET_MODE)
    return {
        close: async () => {
            const closed = new Promise<void>(resolve => server.close(() => resolve()))
            for (const socket of sockets) socket.destroy()
            await closed
            await rm(socketPath, { force: true })
        },
    }
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<Closable> {
    const { socketPath, sandbox, maxConnections = DEFAULT_MAX_CONNECTIONS, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, lookup } = options
    const hubHost = options.hubBaseUrl ? new URL(options.hubBaseUrl).hostname : undefined
    const pin = options.pinnedOrigin ? new URL(options.pinnedOrigin) : undefined
    const sockets = new Set<Socket>()
    const overLimit = new WeakSet<Socket>()
    let admitted = 0

    async function vet(method: string, url: URL, tunnel: boolean): Promise<Upstream | null> {
        const port = effectivePort(url)
        const upstream = await upstreamOf(url, port, tunnel)
        logger.info({ sandbox, method, host: url.hostname, port, allowed: upstream !== null }, 'egress')
        return upstream
    }

    async function upstreamOf(url: URL, port: number, tunnel: boolean): Promise<Upstream | null> {
        if (url.hostname === hubHost) return null
        if (pin && pin.hostname === url.hostname && effectivePort(pin) === port && (tunnel || pin.protocol === 'http:')) {
            const [first] = await addressesOf(url.hostname, lookup).catch(() => [])
            return first ? { host: first.address, port } : null
        }
        if (tunnel ? port !== HTTPS_PORT && port !== HTTP_PORT : port !== HTTP_PORT) return null
        const addresses = await publicAddressesOf(url.hostname, lookup)
        return addresses ? { host: addresses[0]!.address, port } : null
    }

    async function handleConnect(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
        if (overLimit.has(socket)) return refuseTunnel(socket, SERVICE_UNAVAILABLE)
        const url = parseConnectAuthority(req.url)
        if (!url) return refuseTunnel(socket, BAD_REQUEST)
        const target = await vet('CONNECT', url, true)
        if (!target) return refuseTunnel(socket, FORBIDDEN)
        const upstream = await connectUpstream(target, connectTimeoutMs)
        if (typeof upstream === 'number') return refuseTunnel(socket, upstream)
        track(sockets, upstream)
        if (socket.destroyed) return void upstream.destroy()
        upstream.setTimeout(idleTimeoutMs, () => upstream.destroy())
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        pipeBothWays(socket, upstream)
    }

    async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (overLimit.has(req.socket)) return refuseRequest(res, SERVICE_UNAVAILABLE)
        const url = parseForwardTarget(req.url)
        if (!url) return refuseRequest(res, BAD_REQUEST)
        const target = await vet(req.method ?? 'GET', url, false)
        if (!target) return refuseRequest(res, FORBIDDEN)
        const upstream = await connectUpstream(target, connectTimeoutMs)
        if (typeof upstream === 'number') return refuseRequest(res, upstream)
        track(sockets, upstream)
        upstream.setTimeout(idleTimeoutMs, () => upstream.destroy())
        res.on('close', () => upstream.destroy())
        const forwarded = request({ createConnection: () => upstream, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...withoutHopByHop(req.headers), host: url.host } })
        forwarded.on('response', response => {
            res.writeHead(response.statusCode ?? BAD_GATEWAY, response.statusMessage, withoutHopByHop(response.headers))
            response.pipe(res)
        })
        forwarded.on('error', () => (res.headersSent ? res.destroy() : refuseRequest(res, BAD_GATEWAY)))
        req.pipe(forwarded)
    }

    const server = createHttpServer()
    server.on('connection', (socket: Socket) => {
        track(sockets, socket)
        socket.on('error', () => socket.destroy())
        socket.setTimeout(idleTimeoutMs, () => socket.destroy())
        if (admitted >= maxConnections) return overLimit.add(socket)
        admitted++
        socket.on('close', () => admitted--)
    })
    server.on('connect', (req: IncomingMessage, socket: Socket, head: Buffer) => {
        handleConnect(req, socket, head).catch(() => socket.destroy())
    })
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
        handleRequest(req, res).catch(() => res.destroy())
    })
    return listenOnSocket(server, socketPath, sockets)
}

export async function startBridgeRelay({ socketPath, port }: { socketPath: string; port: number }): Promise<Closable> {
    const sockets = new Set<Socket>()
    const server = createServer(client => {
        const upstream = connect({ host: LOOPBACK, port })
        track(sockets, client)
        track(sockets, upstream)
        pipeBothWays(client, upstream)
    })
    return listenOnSocket(server, socketPath, sockets)
}
