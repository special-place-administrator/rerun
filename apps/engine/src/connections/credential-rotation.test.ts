import { mkdtempSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'credential-rotation-'))
process.env.RERUN_API_KEY = ''
const { createConnection, updateConnectionKeys } = await import('./store.js')
const { getConnection } = await import('./registry.js')
const { ensureFreshClaudeToken } = await import('./claude-token.js')
const { ensureCodexAuth, syncCodexAuth } = await import('./codex-auth.js')
const { isCredentialRejected } = await import('./credential-rejections.js')
const { readEnvFile } = await import('../lib/env-file.js')
const { connectionEnvPath, codexAuthPath } = await import('../config/paths.js')

afterEach(() => vi.unstubAllGlobals())

it('keeps a late CLI file write in the retired sign-in home across a reload', async () => {
    const { unloadConnection } = await import('./registry.js')
    const keys = (token: string) => ({ CODEX_OAUTH_TOKEN: token, CODEX_OAUTH_EXPIRES_AT: String(Date.now() + 3600_000) })
    const a = await createConnection({ provider: 'codex', name: 'Fixture', models: [], keys: keys('A') })
    await ensureCodexAuth(a)
    const oldPath = codexAuthPath(a.id, a.codexGeneration)
    const oldAuth = JSON.parse(await readFile(oldPath, 'utf8'))
    await updateConnectionKeys(a.id, { set: keys('B'), remove: [] })
    unloadConnection(a.id)
    const b = await getConnection(a.id)
    await ensureCodexAuth(b)
    oldAuth.tokens.access_token = 'A-cli'
    await writeFile(oldPath, JSON.stringify(oldAuth))
    await syncCodexAuth(b)
    expect(b.env.CODEX_OAUTH_TOKEN).toBe('B')
    expect(JSON.parse(await readFile(codexAuthPath(b.id, b.codexGeneration), 'utf8')).tokens.access_token).toBe('B')
})

it.each([200, 401])('ignores refresh %i when the CLI renews the access token in place', async status => {
    const conn = await createConnection({ provider: 'codex', name: 'Fixture', models: [], keys: { CODEX_OAUTH_TOKEN: 'old', CODEX_OAUTH_REFRESH_TOKEN: 'same-refresh', CODEX_OAUTH_EXPIRES_AT: String(Date.now() + 3600_000) } })
    await ensureCodexAuth(conn)
    const path = codexAuthPath(conn.id, conn.codexGeneration)
    const auth = JSON.parse(await readFile(path, 'utf8'))
    const response = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(() => response.promise))
    conn.env.CODEX_OAUTH_EXPIRES_AT = '1'
    const pending = ensureCodexAuth(conn)
    auth.tokens.access_token = 'cli-current'
    await writeFile(path, JSON.stringify(auth))
    await syncCodexAuth(conn)
    response.resolve(Response.json({ access_token: 'late' }, { status }))
    await pending
    expect(conn.env.CODEX_OAUTH_TOKEN).toBe('cli-current')
    expect(isCredentialRejected(conn.id)).toBe(false)
    expect(JSON.parse(await readFile(path, 'utf8')).tokens.access_token).toBe('cli-current')
})

it('ignores the retired CLI usage and model callbacks', async () => {
    const { claudeContextCapture } = await import('../agents/claude-context.js')
    const { readPlanLimits } = await import('./plan-limits.js')
    const { readCliModels } = await import('./cli-models.js')
    const a = await createConnection({ provider: 'claude', name: 'Fixture', models: [], keys: { CLAUDE_CODE_OAUTH_TOKEN: 'A' } })
    const capture = claudeContextCapture(a)
    await updateConnectionKeys(a.id, { set: { CLAUDE_CODE_OAUTH_TOKEN: 'B' }, remove: [] })
    capture.settings.onQueryCreated?.({
        initializationResult: async () => ({ models: [{ value: 'old-model' }] }),
        getContextUsage: async () => ({}),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits: { five_hour: { utilization: 100 } } }),
    } as unknown as import('ai-sdk-provider-claude-code').Query)
    const stop = capture.settings.hooks!.Stop![0]!.hooks[0]! as () => Promise<unknown>
    await stop()
    expect(readPlanLimits(a.id)).toBeNull()
    expect(readCliModels(a.id)).toBeNull()
})

it.each(['claude', 'opencode'] as const)('rejects superseded %s usage samples', async provider => {
    const { refreshClaudePlanLimits } = await import('./claude-plan-limits.js')
    const { refreshOpencodePlanLimits } = await import('./opencode-plan-limits.js')
    const { readPlanLimits } = await import('./plan-limits.js')
    const read = provider === 'claude' ? refreshClaudePlanLimits : refreshOpencodePlanLimits
    const key = provider === 'claude' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'OPENCODE_API_KEY'
    const a = await createConnection({ provider, name: 'Fixture', models: [], keys: { [key]: 'A', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture' } })
    const called = Promise.withResolvers<void>()
    const late = Promise.withResolvers<Response>()
    const sample = (percent: number) => Response.json(provider === 'claude' ? { five_hour: { utilization: percent } } : { usage: { rolling: { status: 'ok', percent } } })
    vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(() => { called.resolve(); return late.promise }).mockResolvedValueOnce(sample(10)))
    const pending = read(a)
    await called.promise
    await updateConnectionKeys(a.id, { set: { [key]: 'B' }, remove: [] })
    const replacement = read(await getConnection(a.id))
    late.resolve(sample(100))
    await Promise.all([pending, replacement])
    expect(readPlanLimits(a.id)?.windows[0]?.usedPercent).toBe(10)
})

for (const provider of ['claude', 'codex'] as const) {
    const prefix = provider === 'claude' ? 'CLAUDE_CODE_OAUTH_' : 'CODEX_OAUTH_'
    const ensure = provider === 'claude' ? ensureFreshClaudeToken : ensureCodexAuth
    const keys = (gen: string) => ({ [prefix + 'TOKEN']: gen, [prefix + 'REFRESH_TOKEN']: gen + '-refresh', [prefix + 'EXPIRES_AT']: '1' })
    for (const status of [200, 401]) {
        it(`${provider} discards generation A refresh ${status} after rotation to B`, async () => {
            const response = Promise.withResolvers<Response>()
            const called = Promise.withResolvers<void>()
            const fetch = vi.fn().mockImplementationOnce(() => { called.resolve(); return response.promise })
            vi.stubGlobal('fetch', fetch)
            const a = await createConnection({ provider, name: 'Fixture', models: [], keys: keys('A') })
            const pending = ensure(a)
            await called.promise
            await updateConnectionKeys(a.id, { set: keys('B'), remove: [] })
            const b = await getConnection(a.id)
            response.resolve(status === 401 ? Response.json({}, { status }) : Response.json({ access_token: 'A-late', refresh_token: 'A-late-refresh' }))
            await pending
            expect(await readEnvFile(connectionEnvPath(b.id))).toMatchObject(keys('B'))
            expect(b.env).toEqual(keys('B'))
            expect(isCredentialRejected(b.id)).toBe(false)
            if (provider === 'codex') await expect(readFile(codexAuthPath(b.id, b.codexGeneration))).rejects.toMatchObject({ code: 'ENOENT' })
            fetch.mockResolvedValueOnce(Response.json({}, { status: 401 }))
            await ensure(b)
            expect(isCredentialRejected(b.id)).toBe(true)
            fetch.mockResolvedValueOnce(Response.json({ access_token: 'B-fresh', refresh_token: 'B-fresh-refresh', expires_in: 3600 }))
            await ensure(b)
            expect(isCredentialRejected(b.id)).toBe(false)
            expect((await readEnvFile(connectionEnvPath(b.id)))[prefix + 'TOKEN']).toBe('B-fresh')
            if (provider === 'codex') {
                const auth = JSON.parse(await readFile(codexAuthPath(b.id, b.codexGeneration), 'utf8'))
                expect(auth.tokens.access_token).toBe('B-fresh')
                auth.tokens.access_token = 'B-cli'
                await writeFile(codexAuthPath(b.id, b.codexGeneration), JSON.stringify(auth))
                await syncCodexAuth(a)
                expect((await readEnvFile(connectionEnvPath(b.id)))[prefix + 'TOKEN']).toBe('B-fresh')
                await syncCodexAuth(b)
                expect((await readEnvFile(connectionEnvPath(b.id)))[prefix + 'TOKEN']).toBe('B-cli')
            }
        })
    }
}
