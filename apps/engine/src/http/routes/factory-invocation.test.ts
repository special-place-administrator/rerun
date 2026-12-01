import { mkdtempSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const data = mkdtempSync(resolve(tmpdir(), 'factory-invocation-'))
process.env.RERUN_DATA_DIR = data
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'
process.env.RERUN_INSECURE_NO_AUTH = '1'

const { createServer } = await import('../server.js')
const { agentConfigSchema } = await import('../../agents/types.js')
const { writeAgentConfig } = await import('../../agents/config-write.js')
const { agentDir, workspaceDir } = await import('../../config/paths.js')
const { createConnection, updateConnectionKeys } = await import('../../connections/store.js')
const { migrate } = await import('../../db/migrate.js')
const { getRun, listRunsByAgent } = await import('../../db/repos/runs.js')
const { listToolCalls } = await import('../../db/repos/telemetry.js')

const worker = 'factory-worker'
const key = 'synthetic-router-rejected-key'
const routeKey = 'synthetic-custom-route-key'
const originalModel = 'vendor/original'
const fallbackModel = 'supported-fallback'
const requests: { host: string; model: string; connectionKey: string | null }[] = []
let routerStatus = 200
let beforeRouterResponse: (() => Promise<void>) | undefined
let writeThenReject = false
let routerId: string
let fallbackId: string
const app = createServer()

function event(model: string, choices: object[]) {
    return `data: ${JSON.stringify({ id: 'offline', object: 'chat.completion.chunk', created: 1, model, choices })}\n\n`
}

beforeAll(async () => {
    await migrate()
    routerId = (await createConnection({ name: 'Original', provider: 'openrouter', models: [originalModel], keys: { OPENROUTER_API_KEY: key } })).id
    fallbackId = (await createConnection({ name: 'Fallback', provider: 'custom', models: [fallbackModel], baseUrl: 'https://factory-fallback.test/v1', keys: { CUSTOM_API_KEY: routeKey } })).id
    await mkdir(agentDir(worker), { recursive: true })
    await writeAgentConfig(worker, agentConfigSchema.parse({ name: 'Factory worker', model: originalModel, provider: 'openrouter', connectionId: routerId, selfImprovement: { enabled: false } }))
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input)
        if (!['openrouter.ai', 'factory-fallback.test'].includes(url.host)) throw new Error('Unexpected offline fixture host')
        if (url.pathname.endsWith('/models')) return Response.json({ data: [] })
        if (!url.pathname.endsWith('/chat/completions')) throw new Error('Unexpected offline fixture endpoint')
        const { model } = JSON.parse(String(init?.body))
        requests.push({ host: url.host, model, connectionKey: new Headers(init?.headers).get('authorization') })
        if (url.host === 'openrouter.ai') await beforeRouterResponse?.()
        if (url.host === 'openrouter.ai' && writeThenReject && requests.length === 1) {
            const tool = { index: 0, id: 'offline-write', type: 'function', function: { name: 'fs_write', arguments: JSON.stringify({ path: 'fixture.txt', content: 'Side effect' }) } }
            const step = event(model, [{ index: 0, delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: null }])
            const finish = event(model, [{ index: 0, delta: {}, finish_reason: 'tool_calls' }])
            return new Response(`${step}${finish}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.host === 'openrouter.ai' && routerStatus !== 200) {
            return Response.json({ error: { message: routerStatus === 401 ? `Invalid API key ${key}` : 'Synthetic upstream outage', code: routerStatus } }, { status: routerStatus })
        }
        const text = event(model, [{ index: 0, delta: { role: 'assistant', content: 'Offline result' }, finish_reason: null }])
        const finish = event(model, [{ index: 0, delta: {}, finish_reason: 'stop' }])
        return new Response(`${text}${finish}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
})

beforeEach(() => {
    requests.length = 0
    routerStatus = 200
    beforeRouterResponse = undefined
    writeThenReject = false
})

afterAll(async () => {
    vi.unstubAllGlobals()
    await rm(data, { recursive: true, force: true })
})

async function send(override: { connectionId?: string; model?: string }) {
    const response = await app.request(`/agents/${worker}/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Work offline', source: 'api', copyIndex: 1, ...override }),
    })
    const stream = await response.text()
    const runId = response.headers.get('x-run-id')
    if (runId) await expect.poll(async () => (await getRun(worker, runId))?.status).not.toBe('running')
    return { status: response.status, stream, run: runId ? await getRun(worker, runId) : null }
}

async function inventory() {
    const response = await app.request('/connections')
    expect(response.status).toBe(200)
    return (await response.json()).connections
}

describe('Factory account send engine invocation', () => {
    it('uses the selected cross-provider connection and model even with a healthy original pin', async () => {
        const sent = await send({ connectionId: fallbackId, model: fallbackModel })
        expect(sent.run).toMatchObject({ status: 'done', provider: 'custom', model: fallbackModel })
        expect(requests).toEqual([{ host: 'factory-fallback.test', model: fallbackModel, connectionKey: `Bearer ${routeKey}` }])
    })

    it('invokes the supported substituted model instead of replaying an unsupported model-only request', async () => {
        const sent = await send({ model: 'unsupported-model' })
        expect(sent.run).toMatchObject({ status: 'done', provider: 'openrouter', model: originalModel })
        expect(requests).toEqual([{ host: 'openrouter.ai', model: originalModel, connectionKey: `Bearer ${key}` }])
    })

    it('does not mark credentials rejected on an upstream outage or switch providers for an accepted run', async () => {
        routerStatus = 503
        expect((await send({ connectionId: routerId })).run).toMatchObject({ status: 'error', provider: 'openrouter', error: 'The selected provider is temporarily unavailable.' })
        expect(requests.length).toBeGreaterThan(0)
        expect(new Set(requests.map(x => x.host))).toEqual(new Set(['openrouter.ai']))
        expect(await inventory()).toEqual(expect.arrayContaining([expect.objectContaining({ id: routerId, connected: true, credentialRejected: false })]))
    })

    it('rejects an unsupported explicit model without launching either provider', async () => {
        const before = await listRunsByAgent(worker)
        expect(await send({ connectionId: fallbackId, model: originalModel })).toMatchObject({ status: 503, run: null })
        expect(await listRunsByAgent(worker)).toEqual(before)
        expect(requests).toEqual([])
    })

    it('does not replay an accepted turn after a tool has written a file and the next provider step rejects', async () => {
        writeThenReject = true
        routerStatus = 401
        const { run } = await send({ connectionId: routerId })
        expect(run).toMatchObject({ status: 'error', provider: 'openrouter' })
        expect(await readFile(resolve(workspaceDir(worker), 'fixture.txt'), 'utf8')).toBe('Side effect')
        expect((await listToolCalls(worker, run!.id)).map(call => call.toolName)).toEqual(['fs_write'])
        expect(requests.map(x => x.host)).toEqual(['openrouter.ai', 'openrouter.ai'])
        await updateConnectionKeys(routerId, { set: { OPENROUTER_API_KEY: key }, remove: [] })
    })

    it('latches a definite authentication rejection only on the invoked connection and never reruns the accepted turn', async () => {
        routerStatus = 401
        const sent = await send({ connectionId: routerId })
        expect(sent.run).toMatchObject({ status: 'error', provider: 'openrouter', model: originalModel, error: 'Provider credentials were rejected for the selected connection.' })
        const result = await app.request(`/agents/${worker}/runs/${sent.run!.id}`)
        expect(result.status).toBe(200)
        expect(await result.json()).toMatchObject({ id: sent.run!.id, status: 'error', errorCode: 'provider_unauthorized' })
        expect(sent.run?.error).not.toContain(key)
        expect(sent.stream).not.toContain(key)
        expect(requests.map(x => x.host)).toEqual(['openrouter.ai'])
        expect(await inventory()).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: routerId, connected: false, credentialRejected: true }),
            expect.objectContaining({ id: fallbackId, connected: true, credentialRejected: false }),
        ]))
        const runsBefore = await listRunsByAgent(worker)
        const refused = await send({ connectionId: routerId })
        expect(refused).toMatchObject({ status: 503, run: null })
        expect(JSON.parse(refused.stream)).toMatchObject({ code: 'no_usable_connection' })
        expect(await listRunsByAgent(worker)).toEqual(runsBefore)
        expect(requests).toHaveLength(1)

        expect((await send({ connectionId: fallbackId })).run).toMatchObject({ status: 'done', provider: 'custom', model: fallbackModel })
        expect(requests.map(x => x.host)).toEqual(['openrouter.ai', 'factory-fallback.test'])

        await updateConnectionKeys(routerId, { set: { OPENROUTER_API_KEY: 'synthetic-router-rotated-key' }, remove: [] })
        routerStatus = 200
        expect((await send({ connectionId: routerId })).run).toMatchObject({ status: 'done', provider: 'openrouter', model: originalModel })
    })

    it('does not clear the replacement rejection on an obsolete success', async () => {
        beforeRouterResponse = async () => {
            beforeRouterResponse = undefined
            await updateConnectionKeys(routerId, { set: { OPENROUTER_API_KEY: 'synthetic-B' }, remove: [] })
            routerStatus = 401
            expect((await send({ connectionId: routerId })).run?.errorCode).toBe('provider_unauthorized')
            routerStatus = 200
        }
        expect((await send({ connectionId: routerId })).run?.status).toBe('done')
        expect(await inventory()).toEqual(expect.arrayContaining([expect.objectContaining({ id: routerId, connected: false, credentialRejected: true })]))
        await updateConnectionKeys(routerId, { set: { OPENROUTER_API_KEY: key }, remove: [] })
    })

    it('does not quarantine replacement credentials when the old request is rejected late', async () => {
        routerStatus = 401
        beforeRouterResponse = async () => {
            await updateConnectionKeys(routerId, { set: { OPENROUTER_API_KEY: 'synthetic-router-replacement-key' }, remove: [] })
        }
        expect((await send({ connectionId: routerId })).run).toMatchObject({ status: 'error' })
        expect(requests).toHaveLength(1)
        expect(await inventory()).toEqual(expect.arrayContaining([expect.objectContaining({ id: routerId, connected: true, credentialRejected: false })]))
    })
})
