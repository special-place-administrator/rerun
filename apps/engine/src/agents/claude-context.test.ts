import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Query } from 'ai-sdk-provider-claude-code'
import { claudeContextCapture, handoverNote } from './claude-context.js'
import { forgetPlanLimits, readPlanLimits } from '../connections/plan-limits.js'

const { mkdtempSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { resolve } = await import('node:path')
process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'claude-context-'))
const { createConnection } = await import('../connections/store.js')
const fixture = () => createConnection({ provider: 'claude', name: 'Fixture', models: [], keys: {} }, 'conn')

function fakeQuery(getContextUsage: () => Promise<unknown>): Query {
    return { getContextUsage } as unknown as Query
}

function stopHookOf(capture: ReturnType<typeof claudeContextCapture>): () => Promise<unknown> {
    const matchers = capture.settings.hooks?.Stop ?? []
    return matchers[0]!.hooks[0]! as () => Promise<unknown>
}

describe('claudeContextCapture', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('snapshots the occupancy reported by getContextUsage on Stop', async () => {
        const capture = claudeContextCapture()
        capture.settings.onQueryCreated?.(fakeQuery(async () => ({ totalTokens: 120_000, maxTokens: 200_000 })))
        await expect(stopHookOf(capture)()).resolves.toEqual({ continue: true })
        expect(capture.read()).toEqual({ usedTokens: 120_000, maxTokens: 200_000 })
    })

    it('keeps the run alive and the snapshot empty when getContextUsage rejects', async () => {
        const capture = claudeContextCapture()
        capture.settings.onQueryCreated?.(fakeQuery(async () => Promise.reject(new Error('ProcessTransport is not ready for writing'))))
        await expect(stopHookOf(capture)()).resolves.toEqual({ continue: true })
        expect(capture.read()).toBeUndefined()
    })

    it('stays empty when Stop fires before any query was created', async () => {
        const capture = claudeContextCapture()
        await expect(stopHookOf(capture)()).resolves.toEqual({ continue: true })
        expect(capture.read()).toBeUndefined()
    })

    it('keeps the latest value across successive Stop hooks', async () => {
        const capture = claudeContextCapture()
        const stop = stopHookOf(capture)
        capture.settings.onQueryCreated?.(fakeQuery(async () => ({ totalTokens: 50_000, maxTokens: 200_000 })))
        await stop()
        capture.settings.onQueryCreated?.(fakeQuery(async () => ({ totalTokens: 90_000, maxTokens: 200_000 })))
        await stop()
        expect(capture.read()).toEqual({ usedTokens: 90_000, maxTokens: 200_000 })
    })

    it('rejects snapshots without a positive maxTokens', async () => {
        const capture = claudeContextCapture()
        capture.settings.onQueryCreated?.(fakeQuery(async () => ({ totalTokens: 120_000, maxTokens: 0 })))
        await stopHookOf(capture)()
        expect(capture.read()).toBeUndefined()
    })

    it('times out a hung getContextUsage instead of blocking the turn', async () => {
        vi.useFakeTimers()
        const capture = claudeContextCapture()
        capture.settings.onQueryCreated?.(fakeQuery(() => new Promise(() => {})))
        const pending = stopHookOf(capture)()
        await vi.advanceTimersByTimeAsync(3000)
        await expect(pending).resolves.toEqual({ continue: true })
        expect(capture.read()).toBeUndefined()
    })

    describe('plan limits', () => {
        const PLAN_USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
        const occupancy = async () => ({ totalTokens: 1000, maxTokens: 200_000 })

        afterEach(() => {
            forgetPlanLimits('conn')
        })

        it('records the plan windows of the connection on Stop', async () => {
            const capture = claudeContextCapture(await fixture())
            const query = { getContextUsage: occupancy, [PLAN_USAGE]: async () => ({ rate_limits: { five_hour: { utilization: 42, resets_at: null } } }) }
            capture.settings.onQueryCreated?.(query as unknown as Query)
            await stopHookOf(capture)()
            expect(readPlanLimits('conn')?.windows).toEqual([{ kind: 'session', label: null, usedPercent: 42, resetsAt: null }])
            expect(capture.read()).toEqual({ usedTokens: 1000, maxTokens: 200_000 })
        })

        it('keeps the occupancy when the plan read is gone from the SDK or throws', async () => {
            const renamed = claudeContextCapture(await fixture())
            renamed.settings.onQueryCreated?.(fakeQuery(occupancy))
            await expect(stopHookOf(renamed)()).resolves.toEqual({ continue: true })

            const throwing = claudeContextCapture(await fixture())
            const query = {
                getContextUsage: occupancy,
                [PLAN_USAGE]: () => {
                    throw new Error('not supported')
                },
            }
            throwing.settings.onQueryCreated?.(query as unknown as Query)
            await expect(stopHookOf(throwing)()).resolves.toEqual({ continue: true })

            expect(readPlanLimits('conn')).toBeNull()
            expect(throwing.read()).toEqual({ usedTokens: 1000, maxTokens: 200_000 })
        })
    })
})

describe('claudeContextCapture compaction hook', () => {
    it('reports each compaction with its trigger and the length of its summary', async () => {
        const seen: unknown[] = []
        const capture = claudeContextCapture(undefined, e => seen.push(e))
        const hook = capture.settings.hooks!.PostCompact![0]!.hooks[0]!
        await expect(hook({ hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'x'.repeat(120) })).resolves.toEqual({ continue: true })
        await hook({ hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: 'yy' })
        await hook({})
        expect(seen).toEqual([
            { trigger: 'auto', summaryChars: 120 },
            { trigger: 'manual', summaryChars: 2 },
            { trigger: 'unknown', summaryChars: 0 },
        ])
    })

    it('has no PreCompact hook and no summary in the event without a handover', async () => {
        const seen: unknown[] = []
        const capture = claudeContextCapture(undefined, e => seen.push(e))
        expect(capture.settings.hooks!.PreCompact).toBeUndefined()
        await capture.settings.hooks!.PostCompact![0]!.hooks[0]!({ trigger: 'auto', compact_summary: 'abc' })
        expect(seen).toEqual([{ trigger: 'auto', summaryChars: 3 }])
    })

    it('works without a listener', async () => {
        const hook = claudeContextCapture().settings.hooks!.PostCompact![0]!.hooks[0]!
        await expect(hook({ trigger: 'auto', compact_summary: 'x' })).resolves.toEqual({ continue: true })
    })
})

describe('handoverNote', () => {
    it('names the agent, the run and the compaction, and lists the sections in order', () => {
        const note = handoverNote('Boss', 'run42', 3)
        expect(note.split('\n')).toContain('HANDOVER Boss run42 3')
        const sections = ['Task:', 'Done:', 'Left:', 'Decisions:', 'Open questions:', 'Files:'].map(s => note.indexOf(s))
        expect(sections.every(i => i > 0)).toBe(true)
        expect([...sections].sort((a, b) => a - b)).toEqual(sections)
    })
})

describe('claudeContextCapture handover', () => {
    const handover = { agentName: 'Boss', runId: 'run42' }

    it('steers each compaction with the note, numbering them from 1', async () => {
        const capture = claudeContextCapture(undefined, undefined, handover)
        const pre = capture.settings.hooks!.PreCompact![0]!.hooks[0]!
        await expect(pre({ hook_event_name: 'PreCompact', trigger: 'auto' })).resolves.toEqual({ systemMessage: handoverNote('Boss', 'run42', 1) })
        await expect(pre({ hook_event_name: 'PreCompact', trigger: 'auto' })).resolves.toEqual({ systemMessage: handoverNote('Boss', 'run42', 2) })
    })

    it('hands the summary and the compaction number to the listener', async () => {
        const seen: unknown[] = []
        const capture = claudeContextCapture(undefined, e => seen.push(e), handover)
        await capture.settings.hooks!.PreCompact![0]!.hooks[0]!({ trigger: 'auto' })
        await capture.settings.hooks!.PostCompact![0]!.hooks[0]!({ trigger: 'auto', compact_summary: 'the note' })
        expect(seen).toEqual([{ trigger: 'auto', summaryChars: 8, summary: 'the note', handoverN: 1 }])
    })
})
