import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-agent-registry-'))
process.env.RERUN_API_KEY = ''

const { vi } = await import('vitest')
const released = vi.hoisted(() => [] as Array<{ agentId: string; keep?: string[] }>)
vi.mock('../tools/mcp-pool.js', () => ({ releaseAgentMcp: (agentId: string, keep?: string[]) => released.push({ agentId, keep }) }))
vi.mock('./loader.js', async importOriginal => {
    const actual = await importOriginal<typeof import('./loader.js')>()
    return { ...actual, loadAgentFromDisk: vi.fn(actual.loadAgentFromDisk) }
})

const { beforeEach, describe, expect, it } = await import('vitest')
const { mkdir, rm } = await import('node:fs/promises')
const { agentDir } = await import('../config/paths.js')
const { writeAgentConfig } = await import('./config-write.js')
const { agentConfigSchema } = await import('./types.js')
const { activeAgentCount, clearAgentCache, getAgent, reloadAgent, unloadAgent } = await import('./registry.js')
const { loadAgentFromDisk } = await import('./loader.js')
const { loadAgentFromDisk: loadActualAgent } = await vi.importActual<typeof import('./loader.js')>('./loader.js')
const load = vi.mocked(loadAgentFromDisk)

async function agentOnDisk(id: string, name = id) {
    await mkdir(agentDir(id), { recursive: true })
    await writeAgentConfig(id, agentConfigSchema.parse({ name }))
}

async function writeMcpConfig(id: string, enabled: string[], disabled: string[] = []) {
    const mcpServers = [...enabled, ...disabled].map(name => ({
        name,
        url: `https://${name}.example.invalid/mcp`,
        disabledReason: disabled.includes(name) ? 'stdio_runtime_unpinned' : undefined,
    }))
    await writeAgentConfig(id, agentConfigSchema.parse({ name: id, mcpServers }))
}

function deferred() {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((ok, fail) => {
        resolve = ok
        reject = fail
    })
    return { promise, resolve, reject }
}

function pauseNextLoad() {
    const captured = deferred()
    const resume = deferred()
    load.mockImplementationOnce(async id => {
        const snapshot = await loadActualAgent(id)
        captured.resolve()
        await resume.promise
        return snapshot
    })
    return { captured: captured.promise, finish: resume.resolve, fail: resume.reject }
}

beforeEach(() => {
    clearAgentCache()
    released.length = 0
    load.mockReset()
})

describe('agent registry', () => {
    it('hands out one cached instance per agent', async () => {
        await agentOnDisk('one')
        const first = await getAgent('one')
        expect(await getAgent('one')).toBe(first)
        expect(activeAgentCount()).toBe(1)
    })

    it('404s on an agent with no config', async () => {
        await expect(getAgent('ghost')).rejects.toMatchObject({ status: 404, message: 'agent not found' })
        expect(activeAgentCount()).toBe(0)
    })

    it('rereads the disk after an unload or a reload', async () => {
        await agentOnDisk('two', 'Before')
        const before = await getAgent('two')

        await writeAgentConfig('two', agentConfigSchema.parse({ name: 'After' }))
        expect((await getAgent('two')).config.name).toBe('Before')

        const reloaded = await reloadAgent('two')
        expect(reloaded.config.name).toBe('After')
        expect(reloaded).not.toBe(before)

        unloadAgent('two')
        expect(activeAgentCount()).toBe(0)
        expect(await getAgent('two')).not.toBe(reloaded)
    })

    it('clears every agent at once', async () => {
        await agentOnDisk('a')
        await agentOnDisk('b')
        await getAgent('a')
        await getAgent('b')
        expect(activeAgentCount()).toBe(2)
        clearAgentCache()
        expect(activeAgentCount()).toBe(0)
    })

    it.each(['before', 'after'] as const)('rejects the old snapshot when it finishes %s the replacement', async order => {
        const id = 'cleared-' + order
        await agentOnDisk(id, 'Before')
        const oldLoad = pauseNextLoad()
        const old = getAgent(id).catch((error: unknown) => error)
        await oldLoad.captured
        expect(activeAgentCount()).toBe(0)

        clearAgentCache()
        await agentOnDisk(id, 'After')
        const newLoad = pauseNextLoad()
        const replacement = getAgent(id)
        await newLoad.captured

        if (order === 'before') {
            oldLoad.finish()
            await old
        }
        const joined = order === 'before' ? getAgent(id) : undefined
        newLoad.finish()
        const current = await replacement
        if (order === 'after') oldLoad.finish()

        expect(await old).toMatchObject({ status: 409 })
        if (joined) expect(await joined).toBe(current)
        expect(current.config.name).toBe('After')
        expect(await getAgent(id)).toBe(current)
        expect(await getAgent(id)).toBe(current)
        expect(activeAgentCount()).toBe(1)
        expect(load).toHaveBeenCalledTimes(2)
    })

    it('only releases dropped MCP servers for the current reload', async () => {
        const id = 'reloaded'
        const config = (name: string) => agentConfigSchema.parse({ name, mcpServers: [{ name, url: 'https://example.invalid/mcp' }] })
        await agentOnDisk(id)
        await writeAgentConfig(id, config('old'))
        const oldLoad = pauseNextLoad()
        const old = reloadAgent(id).catch((error: unknown) => error)
        await oldLoad.captured

        await writeAgentConfig(id, config('current'))
        const current = await reloadAgent(id)
        oldLoad.finish()
        const obsolete = await old

        expect(released).toEqual([{ agentId: id, keep: ['current'] }])
        expect(obsolete).toMatchObject({ status: 409 })
        expect(await getAgent(id)).toBe(current)
    })

    it.each(['before', 'after'] as const)('reconciles a cleared reload when the obsolete load finishes %s the replacement', async order => {
        const id = 'reconcile-cleared-' + order
        await agentOnDisk(id)
        await writeMcpConfig(id, ['removed', 'retained'])
        await getAgent(id)
        await writeMcpConfig(id, ['obsolete', 'retained'])
        const obsoleteLoad = pauseNextLoad()
        const obsolete = reloadAgent(id).catch((error: unknown) => error)
        await obsoleteLoad.captured

        clearAgentCache()
        await writeMcpConfig(id, ['retained', 'added'], ['disabled'])
        const currentLoad = pauseNextLoad()
        const replacement = getAgent(id)
        await currentLoad.captured

        if (order === 'before') {
            obsoleteLoad.finish()
            expect(await obsolete).toMatchObject({ status: 409 })
            expect(activeAgentCount()).toBe(0)
            expect(released).toEqual([])
        }
        const joined = getAgent(id)
        currentLoad.finish()
        const current = await replacement
        expect(await joined).toBe(current)
        if (order === 'after') obsoleteLoad.finish()
        expect(await obsolete).toMatchObject({ status: 409 })
        expect(await getAgent(id)).toBe(current)
        expect(load).toHaveBeenCalledTimes(3)
        const expected = [{ agentId: id, keep: ['retained', 'added'] }]
        expect(released).toEqual(expected)

        clearAgentCache()
        expect(await getAgent(id)).not.toBe(current)
        expect(released).toEqual(expected)
    })

    it('retries reconciliation after repeated load failures without affecting another ID', async () => {
        const id = 'reconcile-retry'
        const other = 'reconcile-independent'
        await agentOnDisk(id)
        await agentOnDisk(other)
        await writeMcpConfig(id, ['obsolete'])
        await writeMcpConfig(other, ['other'])
        const first = new Error('reload failed')
        load.mockRejectedValueOnce(first)
        await expect(reloadAgent(id)).rejects.toBe(first)

        clearAgentCache()
        expect((await getAgent(other)).id).toBe(other)
        expect(released).toEqual([])
        const second = new Error('replacement failed')
        load.mockRejectedValueOnce(second)
        await expect(getAgent(id)).rejects.toBe(second)
        expect(released).toEqual([])

        await writeMcpConfig(id, [])
        const current = await getAgent(id)
        expect(await getAgent(id)).toBe(current)
        expect(released).toEqual([{ agentId: id, keep: [] }])
    })

    it('does not publish an unloaded snapshot even when its config is still on disk', async () => {
        const id = 'unloaded'
        await agentOnDisk(id, 'Before')
        const oldLoad = pauseNextLoad()
        const old = reloadAgent(id).catch((error: unknown) => error)
        await oldLoad.captured

        unloadAgent(id)
        oldLoad.finish()
        const obsolete = await old

        expect(activeAgentCount()).toBe(0)
        expect(released).toEqual([{ agentId: id, keep: undefined }])
        expect(obsolete).toMatchObject({ status: 409 })
        await agentOnDisk(id, 'After')
        expect((await getAgent(id)).config.name).toBe('After')
        expect(released).toEqual([{ agentId: id, keep: undefined }])
    })

    it.each(['lookup', 'publication', 'load failure'] as const)('discards reconciliation for a deleted agent observed at %s', async observedBy => {
        const id = 'reconcile-deleted-' + observedBy
        await agentOnDisk(id)
        await writeMcpConfig(id, ['deleted'])
        const held = pauseNextLoad()
        const old = reloadAgent(id).catch((error: unknown) => error)
        await held.captured
        await rm(agentDir(id), { recursive: true })

        if (observedBy === 'lookup') await expect(getAgent(id)).rejects.toMatchObject({ status: 404 })
        if (observedBy === 'load failure') {
            const missing = new Error('config disappeared during load')
            held.fail(missing)
            expect(await old).toBe(missing)
        } else {
            held.finish()
            expect(await old).toMatchObject({ status: 404 })
        }
        expect(activeAgentCount()).toBe(0)

        await agentOnDisk(id, 'Recreated')
        expect((await getAgent(id)).config.name).toBe('Recreated')
        expect(released).toEqual([])
    })

    it('does not resurrect an agent deleted while loading', async () => {
        const id = 'deleted'
        await agentOnDisk(id)
        const suspended = pauseNextLoad()
        const old = getAgent(id).catch((error: unknown) => error)
        await suspended.captured
        await rm(agentDir(id), { recursive: true })
        suspended.finish()

        expect(await old).toMatchObject({ status: 404 })
        expect(activeAgentCount()).toBe(0)
        await expect(getAgent(id)).rejects.toMatchObject({ status: 404 })
    })

    it('does not serve a cached agent loaded between unload and disk deletion', async () => {
        const id = 'deleting'
        await agentOnDisk(id)
        unloadAgent(id)
        await getAgent(id)
        expect(activeAgentCount()).toBe(1)
        await rm(agentDir(id), { recursive: true })

        await expect(getAgent(id)).rejects.toMatchObject({ status: 404 })
        expect(activeAgentCount()).toBe(0)
    })

    it('keeps a replacement pending when the superseded load rejects', async () => {
        const id = 'obsolete-failure'
        await agentOnDisk(id)
        const previous = pauseNextLoad()
        const old = getAgent(id).catch((error: unknown) => error)
        await previous.captured
        clearAgentCache()
        const next = pauseNextLoad()
        const current = getAgent(id)
        await next.captured

        previous.fail(new Error('obsolete load failed'))
        await old
        const joined = getAgent(id)
        next.finish()

        expect(await joined).toBe(await current)
        expect(load).toHaveBeenCalledTimes(2)
    })

    it('shares a pending failure for one ID, lets other IDs load, and retries the failed ID', async () => {
        const id = 'retry'
        await agentOnDisk(id)
        await agentOnDisk('independent')
        const held = pauseNextLoad()
        const first = getAgent(id).catch((error: unknown) => error)
        const joined = getAgent(id).catch((error: unknown) => error)
        await held.captured
        expect((await getAgent('independent')).id).toBe('independent')
        expect(activeAgentCount()).toBe(1)

        const failure = new Error('current load failed')
        held.fail(failure)
        expect(await first).toBe(failure)
        expect(await joined).toBe(failure)
        expect(activeAgentCount()).toBe(1)
        expect((await getAgent(id)).id).toBe(id)
        expect(activeAgentCount()).toBe(2)
        expect(load.mock.calls.map(([id]) => id)).toEqual([id, 'independent', id])
    })

    it('closes the MCP connections of servers the agent dropped on reload, and all of them on unload', async () => {
        await mkdir(agentDir('mcp'), { recursive: true })
        await writeAgentConfig('mcp', agentConfigSchema.parse({ name: 'mcp', mcpServers: [{ name: 'gh', url: 'https://gh.example/mcp' }] }))
        await reloadAgent('mcp')
        unloadAgent('mcp')
        expect(released).toEqual([
            { agentId: 'mcp', keep: ['gh'] },
            { agentId: 'mcp', keep: undefined },
        ])
    })
})
