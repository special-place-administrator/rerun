import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-sandbox-route-'))
process.env.RERUN_API_KEY = 'secret'

const { describe, expect, it } = await import('vitest')
const { createServer } = await import('../server.js')

const app = createServer()
const UNAUTHORIZED = 401
const OK = 200

describe('GET /sandbox', () => {
    it('needs the API key', async () => {
        expect((await app.request('/sandbox')).status).toBe(UNAUTHORIZED)
    })

    it('reports a pending selftest before the first check', async () => {
        const res = await app.request('/sandbox', { headers: { Authorization: 'Bearer secret' } })
        expect(res.status).toBe(OK)
        expect(await res.json()).toEqual({ available: false, code: 'selftest_pending', reason: 'the sandbox selftest has not run', checkedAt: null })
    })

    it('leaves /health without a sandbox field', async () => {
        const res = await app.request('/health')
        expect(res.status).toBe(OK)
        expect(Object.keys((await res.json()) as Record<string, unknown>).filter(key => key.toLowerCase().includes('sandbox'))).toEqual([])
    })
})
