import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http'
import { connect, createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ info: vi.fn() }))
vi.mock('../lib/logger.js', () => ({ logger: { info: mocks.info } }))

const { startBridgeRelay, startEgressProxy } = await import('./egress-proxy.js')

const SOCKET_MODE = 0o660
const PERMISSION_BITS = 0o777
const SHORT_CONNECT_TIMEOUT_MS = 200
const CONNECT_TIMEOUT_DEADLINE_MS = 2000

const NAMES: Record<string, string[]> = {
    'public.test': ['93.184.216.34'],
    'private.test': ['10.0.0.5'],
    'mixed.test': ['93.184.216.34', '10.0.0.5'],
    'hub.test': ['93.184.216.35'],
    'blackhole.test': ['192.0.2.1'],
    'pin.test': ['127.0.0.1'],
}

async function lookup(host: string): Promise<{ address: string; family: number }[]> {
    const addresses = NAMES[host]
    if (!addresses) throw new Error(`ENOTFOUND ${host}`)
    return addresses.map(address => ({ address, family: 4 }))
}

let dir: string
let socketPath: string
let echo: Server
let echoPort: number
let echoConnections: number
let target: HttpServer
let targetPort: number
let targetRequests: { url: string | undefined; headers: IncomingHttpHeaders }[]
const closers: (() => Promise<void>)[] = []

function listenLocal(server: Server | HttpServer): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

function closeServer(server: Server | HttpServer): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()))
}

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'egress-'))
    socketPath = join(dir, 'egress.sock')
    echoConnections = 0
    const echoSockets = new Set<Socket>()
    echo = createNetServer(socket => {
        echoConnections++
        echoSockets.add(socket)
        socket.on('close', () => echoSockets.delete(socket))
        socket.on('error', () => socket.destroy())
        socket.pipe(socket)
    })
    echo.on('close', () => echoSockets.forEach(socket => socket.destroy()))
    echoPort = await listenLocal(echo)
    targetRequests = []
    target = createHttpServer((req, res) => {
        targetRequests.push({ url: req.url, headers: req.headers })
        if (req.url === '/redirect') res.writeHead(302, { location: '/elsewhere' }).end()
        else res.writeHead(200, { 'content-type': 'text/plain' }).end('hello from target')
    })
    targetPort = await listenLocal(target)
    mocks.info.mockClear()
})

afterEach(async () => {
    await Promise.all(closers.splice(0).map(close => close()))
    target.closeAllConnections()
    await Promise.all([closeServer(echo), closeServer(target)])
    await rm(dir, { recursive: true, force: true })
})

async function proxy(options: Partial<Parameters<typeof startEgressProxy>[0]> = {}) {
    const started = await startEgressProxy({ socketPath, sandbox: 'box-1', lookup, ...options })
    closers.push(started.close)
    return started
}

function exchange(raw: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = connect({ path: socketPath })
        let data = ''
        socket.setEncoding('utf8')
        socket.on('data', chunk => {
            data += chunk
        })
        socket.on('close', () => resolve(data))
        socket.on('error', reject)
        socket.write(raw)
    })
}

function readUntil(socket: Socket, done: (data: string) => boolean): Promise<string> {
    return new Promise((resolve, reject) => {
        let data = ''
        const onData = (chunk: Buffer) => {
            data += chunk.toString('utf8')
            if (!done(data)) return
            socket.off('data', onData)
            resolve(data)
        }
        socket.on('data', onData)
        socket.once('error', reject)
        socket.once('close', () => resolve(data))
    })
}

const connectRequest = (authority: string): string => `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`

async function openTunnel(authority: string): Promise<{ socket: Socket; response: string }> {
    const socket = connect({ path: socketPath })
    closers.push(async () => {
        socket.destroy()
    })
    socket.write(connectRequest(authority))
    const response = await readUntil(socket, data => data.includes('\r\n\r\n'))
    return { socket, response }
}

const statusOf = (response: string): string => response.split(' ')[1] ?? ''

describe('startEgressProxy', () => {
    it.each([
        '127.0.0.1:443',
        'localhost:443',
        '[::1]:443',
        '[::ffff:127.0.0.1]:443',
        '[::ffff:7f00:1]:443',
        '0x7f000001:443',
        '2130706433:443',
        '0177.0.0.1:443',
        '0.0.0.0:443',
        '[::]:443',
        '[::7f00:1]:443',
        '[64:ff9b::a00:1]:443',
        '[2002:a00:1::1]:443',
        '169.254.169.254:443',
        '10.0.0.1:443',
        '172.16.0.1:443',
        '192.168.1.1:443',
        '100.64.0.1:443',
        '192.0.0.1:443',
        '198.18.0.1:443',
        '224.0.0.1:443',
        '[fc00::1]:443',
        '[fe80::1]:443',
        'private.test:443',
        'mixed.test:443',
    ])('refuses CONNECT %s with 403', async authority => {
        await proxy()

        expect(statusOf(await exchange(connectRequest(authority)))).toBe('403')
        expect(echoConnections).toBe(0)
        expect(targetRequests).toHaveLength(0)
    })

    it('logs the decision without headers or paths', async () => {
        await proxy()

        await exchange(connectRequest('10.0.0.1:443'))

        expect(mocks.info).toHaveBeenCalledWith({ sandbox: 'box-1', method: 'CONNECT', host: '10.0.0.1', port: 443, allowed: false }, 'egress')
    })

    it('refuses CONNECT to a public host on a port other than 80 or 443', async () => {
        await proxy()

        expect(statusOf(await exchange(connectRequest('public.test:22')))).toBe('403')
    })

    it('refuses CONNECT to the hub', async () => {
        await proxy({ hubBaseUrl: 'https://hub.test' })

        expect(statusOf(await exchange(connectRequest('hub.test:443')))).toBe('403')
    })

    it('refuses a plain request to a private address without a pin', async () => {
        await proxy()

        const response = await exchange(`GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`)

        expect(statusOf(response)).toBe('403')
        expect(targetRequests).toHaveLength(0)
    })

    it('answers 400 to an https absolute-form request', async () => {
        await proxy()

        expect(statusOf(await exchange('GET https://public.test/ HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n'))).toBe('400')
    })

    it('answers 400 to an origin-form request', async () => {
        await proxy()

        expect(statusOf(await exchange('GET / HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n'))).toBe('400')
    })

    describe('with a pinned origin', () => {
        it('tunnels CONNECT to the pinned origin', async () => {
            await proxy({ pinnedOrigin: `http://127.0.0.1:${echoPort}` })

            const { socket, response } = await openTunnel(`127.0.0.1:${echoPort}`)
            expect(statusOf(response)).toBe('200')

            socket.write('ping through the tunnel')
            expect(await readUntil(socket, data => data.includes('ping through the tunnel'))).toBe('ping through the tunnel')
        })

        it('refuses another port on the pinned address', async () => {
            await proxy({ pinnedOrigin: `http://127.0.0.1:${echoPort}` })

            expect(statusOf(await exchange(connectRequest(`127.0.0.1:${targetPort}`)))).toBe('403')
            expect(targetRequests).toHaveLength(0)
        })

        it('forwards a plain request without proxy credentials', async () => {
            await proxy({ pinnedOrigin: `http://127.0.0.1:${targetPort}` })

            const response = await exchange(`GET http://127.0.0.1:${targetPort}/memories?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nProxy-Authorization: Basic c2VjcmV0\r\nProxy-Connection: keep-alive\r\nConnection: close\r\n\r\n`)

            expect(statusOf(response)).toBe('200')
            expect(response).toContain('hello from target')
            expect(targetRequests).toHaveLength(1)
            expect(targetRequests[0]!.url).toBe('/memories?q=1')
            const sent = Object.keys(targetRequests[0]!.headers)
            expect(sent).not.toContain('authorization')
            expect(sent).not.toContain('cookie')
            expect(sent).not.toContain('proxy-authorization')
            expect(sent).not.toContain('proxy-connection')
            expect(sent.filter(name => name.startsWith('x-rerun'))).toEqual([])
        })

        it('relays a redirect as is', async () => {
            await proxy({ pinnedOrigin: `http://127.0.0.1:${targetPort}` })

            const response = await exchange(`GET http://127.0.0.1:${targetPort}/redirect HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`)

            expect(statusOf(response)).toBe('302')
            expect(response.toLowerCase()).toContain('location: /elsewhere')
            expect(targetRequests).toHaveLength(1)
        })

        it('tunnels CONNECT to the address the pinned name resolved to', async () => {
            await proxy({ pinnedOrigin: `http://pin.test:${echoPort}` })

            const { socket, response } = await openTunnel(`pin.test:${echoPort}`)
            expect(statusOf(response)).toBe('200')

            socket.write('ping through the pinned name')
            expect(await readUntil(socket, data => data.includes('ping through the pinned name'))).toBe('ping through the pinned name')
        })

        it('forwards a plain request to the address the pinned name resolved to', async () => {
            await proxy({ pinnedOrigin: `http://pin.test:${targetPort}` })

            const response = await exchange(`GET http://pin.test:${targetPort}/ HTTP/1.1\r\nHost: pin.test:${targetPort}\r\nConnection: close\r\n\r\n`)

            expect(statusOf(response)).toBe('200')
            expect(response).toContain('hello from target')
            expect(targetRequests).toHaveLength(1)
        })

        it('refuses a pinned name that does not resolve', async () => {
            await proxy({ pinnedOrigin: `http://nowhere.test:${echoPort}` })

            const { response } = await openTunnel(`nowhere.test:${echoPort}`)

            expect(statusOf(response)).toBe('403')
            expect(echoConnections).toBe(0)
            expect(mocks.info).toHaveBeenCalledWith({ sandbox: 'box-1', method: 'CONNECT', host: 'nowhere.test', port: echoPort, allowed: false }, 'egress')
        })

        it('lets the hub check win over the pin', async () => {
            await proxy({ pinnedOrigin: `http://127.0.0.1:${targetPort}`, hubBaseUrl: `http://127.0.0.1:${targetPort}` })

            const response = await exchange(`GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`)

            expect(statusOf(response)).toBe('403')
            expect(targetRequests).toHaveLength(0)
        })
    })

    it('answers 503 past maxConnections', async () => {
        await proxy({ pinnedOrigin: `http://127.0.0.1:${echoPort}`, maxConnections: 1 })

        const first = await openTunnel(`127.0.0.1:${echoPort}`)
        expect(statusOf(first.response)).toBe('200')

        expect(statusOf(await exchange(connectRequest(`127.0.0.1:${echoPort}`)))).toBe('503')
    })

    it('gives up on a slow connect', async () => {
        await proxy({ connectTimeoutMs: SHORT_CONNECT_TIMEOUT_MS })
        const started = Date.now()

        const response = await exchange(connectRequest('blackhole.test:443'))

        expect(['502', '504']).toContain(statusOf(response))
        expect(Date.now() - started).toBeLessThan(CONNECT_TIMEOUT_DEADLINE_MS)
    })

    it('listens with mode 0660 and removes the socket on close', async () => {
        const { close } = await proxy()

        expect((await stat(socketPath)).mode & PERMISSION_BITS).toBe(SOCKET_MODE)

        await close()
        expect(existsSync(socketPath)).toBe(false)
    })
})

describe('startBridgeRelay', () => {
    it('pipes the unix socket to the loopback port and removes the socket on close', async () => {
        const { close } = await startBridgeRelay({ socketPath, port: echoPort })
        closers.push(close)

        expect((await stat(socketPath)).mode & PERMISSION_BITS).toBe(SOCKET_MODE)
        const socket = connect({ path: socketPath })
        socket.write('bearer and bytes')
        expect(await readUntil(socket, data => data.includes('bearer and bytes'))).toBe('bearer and bytes')
        socket.destroy()

        await close()
        expect(existsSync(socketPath)).toBe(false)
    })
})
