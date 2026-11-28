import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { vi } from 'vitest'

process.env.RERUN_DATA_DIR = mkdtempSync(resolve(tmpdir(), 'rerun-loop-paths-'))
process.env.RERUN_API_KEY = ''
process.env.RERUN_LOG_LEVEL = 'fatal'

const { sent, stream, prep, curator, recalls, gate } = vi.hoisted(() => ({
    sent: [] as Array<Record<string, unknown>>,
    stream: { parts: [] as unknown[], turns: [] as unknown[][], calls: [] as Array<Record<string, unknown>>, beforeStream: null as (() => void) | null },
    prep: {
        toolsError: null as Error | null,
        modelError: null as Error | null,
        toolsGate: null as Promise<void> | null,
        closeError: null as Error | null,
        onContext: null as ((ctx: { abortSignal?: AbortSignal }) => void) | null,
        callTargets: [] as string[],
        mcp: null as { tools: Record<string, unknown>; heldBackMcp?: unknown } | null,
    },
    curator: { calls: [] as unknown[][] },
    recalls: [] as string[],
    gate: { real: false },
}))

vi.mock('../agents/availability.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../agents/availability.js')>()
    return { ...actual, isUsable: (...args: Parameters<typeof actual.isUsable>) => !gate.real || actual.isUsable(...args) }
})

vi.mock('../memory/store.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../memory/store.js')>()
    return {
        ...actual,
        recallMemory: async (...args: Parameters<typeof actual.recallMemory>) => {
            recalls.push(args[1])
            return actual.recallMemory(...args)
        },
    }
})

vi.mock('./notify.js', async importOriginal => ({
    ...(await importOriginal<typeof import('./notify.js')>()),
    sendNotification: async (input: Record<string, unknown>) => {
        sent.push(input)
        return { delivered: true }
    },
}))

vi.mock('./curator.js', () => ({
    runCurator: async (...args: unknown[]) => {
        curator.calls.push(args)
    },
}))

vi.mock('../tools/registry.js', async () => {
    const { tool } = await import('ai')
    const { z } = await import('zod')
    const hitl = () => tool({ description: 'hitl', inputSchema: z.record(z.string(), z.unknown()), execute: async () => ({ status: 'delivered' }) })
    return {
        buildTools: async (ctx: { callTargets?: Array<{ id: string }>; abortSignal?: AbortSignal }) => {
            prep.onContext?.(ctx)
            prep.callTargets = (ctx.callTargets ?? []).map(a => a.id)
            if (prep.toolsGate) await prep.toolsGate
            if (prep.toolsError) throw prep.toolsError
            return {
                tools: { ask_user: hitl(), request_approval: hitl(), suggest_service: hitl(), request_secret: hitl(), mcp__rerun__ask_user: hitl(), ...prep.mcp?.tools },
                heldBackMcp: prep.mcp?.heldBackMcp,
                close: async () => {},
            }
        },
    }
})

vi.mock('../agents/providers.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../agents/providers.js')>()
    const { MockLanguageModelV3 } = await import('ai/test')
    const { wrapLanguageModel } = await import('ai')
    const { createQuickRepliesCapture } = await import('../agents/quick-replies-stream.js')
    const { createCardTagGuard } = await import('../agents/card-tag-stream.js')
    return {
        ...actual,
        resolveModel: () => {
            if (prep.modelError) throw prep.modelError
            const replies = createQuickRepliesCapture()
            const model = new MockLanguageModelV3({
                doStream: async options => {
                    stream.calls.push(options as Record<string, unknown>)
                    stream.beforeStream?.()
                    const parts = stream.turns.shift() ?? stream.parts
                    return {
                        stream: new ReadableStream({
                            start(controller) {
                                for (const part of parts) controller.enqueue(part)
                                controller.close()
                            },
                        }),
                    }
                },
            })
            return {
                model: wrapLanguageModel({ model, middleware: [replies.middleware, createCardTagGuard('pathsagent', 'rerun')] }),
                close: async () => {
                    if (prep.closeError) throw prep.closeError
                },
                quickReplies: replies.read,
            }
        },
    }
})

const { afterEach, beforeAll, describe, expect, it } = await import('vitest')
const { mkdir } = await import('node:fs/promises')
const { APICallError, LoadAPIKeyError } = await import('ai')
const { migrate } = await import('../db/migrate.js')
const { agentConfigSchema } = await import('../agents/types.js')
const { writeAgentConfig } = await import('../agents/config-write.js')
const { agentDir } = await import('../config/paths.js')
const { getAgent } = await import('../agents/registry.js')
const { createSession } = await import('../db/repos/sessions.js')
const { getRun, startRun } = await import('../db/repos/runs.js')
const { listMessages } = await import('../db/repos/messages.js')
const { listRunSteps, listToolCalls } = await import('../db/repos/telemetry.js')
const { runAgent } = await import('./loop.js')
const { abortRun, claimSession, sessionClaim } = await import('./run-control.js')
const { insertAgentIndex } = await import('../db/repos/agents.js')
const { createConnection, updateConnectionKeys } = await import('../connections/store.js')
const { clearBoxDefault, writeBoxDefault } = await import('../connections/default.js')
const { isCredentialRejected, recordCredentialRejected } = await import('../connections/credential-rejections.js')
const { armPlanLimitLatch, isPlanLimitLatched } = await import('../connections/plan-limits.js')
const { dynamicTool, jsonSchema } = await import('ai')
const { MCP_CALL_TOOL, MCP_SEARCH_TOOL, mcpSearchTool, mcpToolCatalog } = await import('../tools/mcp-search.js')
const { mcpCallTool } = await import('../tools/mcp-wire.js')

const id = 'pathsagent'
const quietId = 'quietagent'
const offId = 'offagent'
const effortId = 'effortagent'

const usage = { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } }

function textTurn(text: string, providerMetadata?: Record<string, unknown>): unknown[] {
    return [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '0' },
        { type: 'text-delta', id: '0', delta: text },
        { type: 'text-end', id: '0' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage, providerMetadata },
    ]
}

function toolTurn(toolName: string, input: Record<string, unknown>, text = 'Here is what I found so far.', toolCallId = 'call-1'): unknown[] {
    return [
        { type: 'stream-start', warnings: [] },
        ...(text
            ? [
                  { type: 'text-start', id: '0' },
                  { type: 'text-delta', id: '0', delta: text },
                  { type: 'text-end', id: '0' },
              ]
            : []),
        { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
    ]
}

async function run(message: string, opts: { agentId?: string; override?: Record<string, unknown>; trigger?: Record<string, unknown> } = {}) {
    const agentId = opts.agentId ?? id
    const session = await createSession(agentId, message)
    const agent = await getAgent(agentId)
    const started = await runAgent(agent, session.id, message, opts.override as never, undefined, undefined, opts.trigger as never)
    const outcome = await started.settled
    await new Promise(r => setTimeout(r, 10))
    return { started, sessionId: session.id, outcome, agentId }
}

const completions = () => sent.filter(n => ['agent.message.completed', 'agent.schedule.completed', 'agent.trigger.completed'].includes(n.event as string))

describe('run loop paths', () => {
    beforeAll(async () => {
        await migrate()
        await mkdir(agentDir(id), { recursive: true })
        await writeAgentConfig(id, agentConfigSchema.parse({ name: 'paths' }))
        await mkdir(agentDir(quietId), { recursive: true })
        await writeAgentConfig(quietId, agentConfigSchema.parse({ name: 'quiet', selfImprovement: { enabled: false } }))
        await mkdir(agentDir(effortId), { recursive: true })
        await writeAgentConfig(effortId, agentConfigSchema.parse({ name: 'effort', thinkingLevel: 'high', selfImprovement: { enabled: false } }))
        await mkdir(agentDir(offId), { recursive: true })
        await writeAgentConfig(offId, agentConfigSchema.parse({ name: 'off', selfImprovement: { enabled: false }, tools: { quickReplies: false } }))
    })

    afterEach(() => {
        sent.length = 0
        stream.parts = []
        stream.turns = []
        stream.calls = []
        prep.toolsError = null
        prep.modelError = null
        prep.toolsGate = null
        prep.closeError = null
        prep.onContext = null
        prep.mcp = null
        curator.calls = []
        recalls.length = 0
    })

    describe('MCP tools held back', () => {
        type ToolPart = { type: string; toolName: string; input?: unknown; output?: unknown }
        const ran: Array<{ tool: string; args: unknown }> = []
        const sentTools = (call: Record<string, unknown>) => (call.tools as Array<{ name: string }>).map(t => t.name)
        const isToolPart = (part: { type: string }) => part.type === 'tool-call' || part.type === 'tool-result'
        const shownCalls = (call: Record<string, unknown>) => (call.prompt as Array<{ content: unknown }>).flatMap(message => (Array.isArray(message.content) ? (message.content as ToolPart[]).filter(isToolPart) : []))
        const storedCalls = async (sessionId: string) =>
            (await listMessages(id, sessionId)).flatMap(row => {
                const content: unknown = JSON.parse(row.contentJson)
                return Array.isArray(content) ? (content as ToolPart[]).filter(isToolPart) : []
            })

        function holdBackLinear() {
            const names = ['list_issues', 'create_issue', 'list_teams']
            const heldBackMcp = mcpToolCatalog([{ name: 'linear', tools: names.map(name => ({ name, description: `Linear ${name}`, inputSchema: { type: 'object' as const } })) }])
            const mcpTools = Object.fromEntries(
                names.map(name => [
                    `linear_${name}`,
                    dynamicTool({
                        description: `Linear ${name}`,
                        inputSchema: jsonSchema({ type: 'object' }),
                        execute: async args => {
                            ran.push({ tool: name, args })
                            return 'ok'
                        },
                    }),
                ]),
            )
            prep.mcp = { tools: { ...mcpTools, ...mcpSearchTool(heldBackMcp), ...mcpCallTool() }, heldBackMcp }
        }

        const searchThenList = () => [
            toolTurn(MCP_SEARCH_TOOL, { query: 'issue', server: 'linear', limit: 2 }),
            toolTurn(MCP_CALL_TOOL, { tool: 'linear_list_issues', arguments: { teamId: 'abc' } }, 'Reading the issues.', 'call-2'),
            textTurn('There are no new issues.'),
        ]

        afterEach(() => {
            ran.length = 0
        })

        it('sends every tool when the run holds none back', async () => {
            prep.mcp = { tools: { linear_list_issues: dynamicTool({ description: 'x', inputSchema: jsonSchema({ type: 'object' }), execute: async () => 'ok' }) } }
            stream.turns = [textTurn('Nothing to do.')]
            await run('hello')
            expect(sentTools(stream.calls[0])).toContain('linear_list_issues')
        })

        it('stores the last answer of a completed multi-step trigger, not its progress messages', async () => {
            holdBackLinear()
            stream.turns = searchThenList()
            const { started, sessionId, outcome } = await run('read the fixture', { trigger: { source: 'trigger', slug: 'fixture', name: 'Fixture' } })
            expect(outcome.kind).toBe('done')
            expect(JSON.stringify(await listMessages(id, sessionId))).toContain('Reading the issues.')
            expect((await getRun(id, started.runId))?.finalOutput).toBe('There are no new issues.')
        })

        it('sends the same list of tools on every step, whatever a search finds', async () => {
            holdBackLinear()
            stream.turns = searchThenList()
            const { outcome } = await run('any new issue?')

            expect(outcome).toEqual({ kind: 'done' })
            expect(stream.calls).toHaveLength(3)
            const first = sentTools(stream.calls[0])
            expect(first).toEqual(expect.arrayContaining([MCP_SEARCH_TOOL, MCP_CALL_TOOL, 'ask_user']))
            expect(first.filter(name => name.startsWith('linear_'))).toEqual([])
            expect(sentTools(stream.calls[1])).toEqual(first)
            expect(sentTools(stream.calls[2])).toEqual(first)
            expect(ran).toEqual([{ tool: 'list_issues', args: { teamId: 'abc' } }])
        })

        it('stores the call under the name of the tool it ran, and shows the model the call it made', async () => {
            holdBackLinear()
            stream.turns = searchThenList()
            const { sessionId } = await run('any new issue?')

            expect((await storedCalls(sessionId)).map(part => `${part.type}:${part.toolName}`)).toEqual([`tool-call:${MCP_SEARCH_TOOL}`, `tool-result:${MCP_SEARCH_TOOL}`, 'tool-call:linear_list_issues', 'tool-result:linear_list_issues'])
            expect((await storedCalls(sessionId))[2].input).toEqual({ teamId: 'abc' })

            const shown = shownCalls(stream.calls[2])
            expect(shown.map(part => `${part.type}:${part.toolName}`)).toEqual([`tool-call:${MCP_SEARCH_TOOL}`, `tool-result:${MCP_SEARCH_TOOL}`, `tool-call:${MCP_CALL_TOOL}`, `tool-result:${MCP_CALL_TOOL}`])
            expect(shown[2].input).toEqual({ tool: 'linear_list_issues', arguments: { teamId: 'abc' } })
        })

        it('gives the model the schema of what a search finds in its result', async () => {
            holdBackLinear()
            stream.turns = searchThenList()
            await run('any new issue?')

            const result = shownCalls(stream.calls[1]).find(part => part.type === 'tool-result')
            expect(JSON.stringify(result?.output)).toContain('"name":"linear_list_issues","description":"Linear list_issues","inputSchema":{"type":"object"}')
        })

        it('runs a held-back tool called by its own name, or by the name a CLI gave it, the list unchanged', async () => {
            holdBackLinear()
            stream.turns = [toolTurn('linear_list_teams', {}), toolTurn('mcp__linear__list_teams', {}, 'Once more.', 'call-2'), textTurn('Two teams.')]
            await run('which teams?')

            expect(ran).toEqual([
                { tool: 'list_teams', args: {} },
                { tool: 'list_teams', args: {} },
            ])
            expect(sentTools(stream.calls[2])).toEqual(sentTools(stream.calls[0]))
            expect(shownCalls(stream.calls[2]).map(part => part.toolName)).toEqual([MCP_CALL_TOOL, MCP_CALL_TOOL, MCP_CALL_TOOL, MCP_CALL_TOOL])
        })

        it('runs nothing for a call that names no tool of the agent, and says so', async () => {
            holdBackLinear()
            stream.turns = [toolTurn(MCP_CALL_TOOL, { tool: 'linear_delete_everything', arguments: {} }), textTurn('That tool does not exist.')]
            await run('delete everything')

            expect(ran).toEqual([])
            const result = shownCalls(stream.calls[1]).find(part => part.type === 'tool-result')
            expect(result?.toolName).toBe(MCP_CALL_TOOL)
            expect(JSON.stringify(result?.output)).toContain('No tool of your MCP servers is named \\"linear_delete_everything\\"')
        })

        it('sends the same list on the next message, with the earlier calls as the model made them', async () => {
            holdBackLinear()
            stream.turns = searchThenList()
            const first = await run('any new issue?')
            const firstList = sentTools(stream.calls[0])

            holdBackLinear()
            stream.calls = []
            stream.turns = [textTurn('Anything else?')]
            const second = await runAgent(await getAgent(id), first.sessionId, 'thanks')
            await second.settled

            expect(sentTools(stream.calls[0])).toEqual(firstList)
            expect(shownCalls(stream.calls[0]).map(part => part.toolName)).toEqual([MCP_SEARCH_TOOL, MCP_SEARCH_TOOL, MCP_CALL_TOOL, MCP_CALL_TOOL])
        })
    })

    describe('when preparation fails', () => {
        it.each([
            ['building the tools', () => (prep.toolsError = new Error('mcp server refused'))],
            ['resolving the model', () => (prep.modelError = new Error('no credential for provider'))],
        ])('closes the run in error when %s throws', async (_label, arrange) => {
            arrange()
            const session = await createSession(id, 'prep')
            const row = await startRun(id, session.id)
            claimSession(session.id, row.id)

            const error = await runAgent(await getAgent(id), session.id, 'prep', undefined, undefined, row.id).catch(e => e)

            expect(error).toBeInstanceOf(Error)
            const stored = await getRun(id, row.id)
            expect(stored?.status).toBe('error')
            expect(stored?.error).toBe(String(error))
            expect(completions()).toHaveLength(1)
            expect(completions()[0]).toMatchObject({ event: 'agent.message.completed', kind: 'error', runId: row.id, message: `Message failed: ${String(error)}` })
            expect(sessionClaim(session.id)).toBeNull()
            expect(curator.calls).toHaveLength(0)
        })

        it('records a stop during preparation as a cancellation, not a failure', async () => {
            let release!: () => void
            prep.toolsGate = new Promise(r => (release = r))
            prep.toolsError = new Error('torn down')
            const session = await createSession(id, 'stop early')
            const row = await startRun(id, session.id)

            const pending = runAgent(await getAgent(id), session.id, 'stop early', undefined, undefined, row.id).catch(e => e)
            await new Promise(r => setTimeout(r, 20))
            expect(abortRun(row.id)).toBe(true)
            release()

            expect(await pending).toBeInstanceOf(Error)
            expect((await getRun(id, row.id))?.status).toBe('cancelled')
            expect(completions()).toHaveLength(1)
            expect((completions()[0].metadata as Record<string, unknown>).status).toBe('cancelled')
        })
    })

    it('completes a plain turn, keeps both sides of it and announces the answer', async () => {
        stream.parts = textTurn('The invoice is paid.')

        const { started, outcome, sessionId } = await run('is the invoice paid?')

        expect(outcome).toEqual({ kind: 'done' })
        const row = await getRun(id, started.runId)
        expect(row?.status).toBe('done')
        expect(row?.stepCount).toBe(1)
        const stored = await listMessages(id, sessionId)
        expect(stored.map(m => m.role)).toEqual(['user', 'assistant'])
        expect(stored[0].contentJson).toContain('is the invoice paid?')
        expect(stored[1].contentJson).toContain('The invoice is paid.')
        const [completion] = completions()
        expect(completion).toMatchObject({ event: 'agent.message.completed', kind: 'done', message: 'The invoice is paid.', source: null })
        expect(completion.metadata).toMatchObject({ status: 'done', stepCount: 1, costMicros: null })
        expect(sessionClaim(sessionId)).toBeNull()
        expect(await listRunSteps(id, started.runId)).toHaveLength(1)
    })

    it('stores the user turn exactly as it was sent, its context part marked', async () => {
        stream.parts = textTurn('Noted.')

        const { sessionId } = await run('remember this')

        const stored = JSON.parse((await listMessages(id, sessionId))[0].contentJson) as Array<{ type: string; text: string; providerOptions?: unknown }>
        expect(stored).toHaveLength(2)
        expect(stored[0]).toEqual({ type: 'text', text: 'remember this' })
        expect(stored[1].providerOptions).toEqual({ rerun: { context: true } })
        expect(stored[1].text).toMatch(/^<now>\n\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z .*\n<\/now>$/)

        const prompt = stream.calls[0].prompt as Array<{ role: string; content: Array<{ type: string; text?: string; providerOptions?: unknown }> }>
        const sent = prompt[prompt.length - 1]
        expect(sent.role).toBe('user')
        expect(sent.content.map(p => ({ type: p.type, text: p.text, providerOptions: p.providerOptions }))).toEqual(stored.map(p => ({ type: p.type, text: p.text, providerOptions: p.providerOptions })))
    })

    it("names the user in the turn's context when they talk alone with the coworker", async () => {
        stream.parts = textTurn('Noted.')

        const { sessionId } = await run('draft the emails', { trigger: { source: 'chat', author: { id: 'u1', name: 'Yassine' } } })

        const stored = JSON.parse((await listMessages(id, sessionId))[0].contentJson) as Array<{ type: string; text: string }>
        expect(stored[0].text).toBe('draft the emails')
        expect(stored[1].text).toMatch(/^<user>\nYassine: the person you are talking to/)
    })

    it('records the coworker thinking level on each step', async () => {
        stream.parts = textTurn('Done.')
        const withLevel = await run('hello', { agentId: effortId })
        expect((await listRunSteps(effortId, withLevel.started.runId))[0].effort).toBe('high')

        stream.parts = textTurn('Done.')
        const without = await run('hello')
        expect((await listRunSteps(id, without.started.runId))[0].effort).toBeNull()
    })

    it('starts the memory recall before the tools are even built', async () => {
        let release!: () => void
        prep.toolsGate = new Promise(r => (release = r))
        stream.parts = textTurn('ok')

        const pending = run('what did we decide?')
        await new Promise(r => setTimeout(r, 20))
        expect(recalls).toEqual(['what did we decide?'])
        release()

        expect((await pending).outcome).toEqual({ kind: 'done' })
        expect(recalls).toHaveLength(1)
    })

    it('offers every other agent as a call target except delegates', async () => {
        await insertAgentIndex(id, 'paths')
        await insertAgentIndex('peer', 'Peer')
        await insertAgentIndex('helper', 'paths delegate')
        stream.parts = textTurn('ok')

        await run('who can help?')

        expect(prep.callTargets).toEqual(['peer'])
    })

    it('still settles when the model teardown fails', async () => {
        prep.closeError = new Error('cli would not exit')
        stream.parts = textTurn('done anyway')

        const { outcome, sessionId } = await run('close badly')

        expect(outcome.kind).toBe('done')
        expect(sessionClaim(sessionId)).toBeNull()
        expect(completions()).toHaveLength(1)
    })

    it('announces a scheduled run under the schedule event', async () => {
        stream.parts = textTurn('Digest sent.')

        await run('send the digest', { trigger: { source: 'schedule', slug: 'digest', name: 'Morning digest' } })

        expect(completions()[0]).toMatchObject({ event: 'agent.schedule.completed', message: 'Schedule "Morning digest" completed', source: 'schedule' })
    })

    it('stores the OpenRouter cost in micro-dollars', async () => {
        stream.parts = textTurn('cheap', { openrouter: { usage: { cost: 0.0123456 } } })

        const { started } = await run('how much?')

        expect((completions()[0].metadata as Record<string, unknown>).costMicros).toBe(12346)
        expect((await getRun(id, started.runId))?.costMicros).toBe(12346)
    })

    it('stores the OpenCode cost, a Go call at zero', async () => {
        stream.parts = textTurn('paid', { opencode: { billingSource: 'balance', cost: 0.00042 } })
        const { started } = await run('console?')
        expect((await getRun(id, started.runId))?.costMicros).toBe(420)

        stream.parts = textTurn('included', { opencode: { billingSource: 'go', cost: 0 } })
        const second = await run('go?')
        expect((await getRun(id, second.started.runId))?.costMicros).toBe(0)
    })

    it('ignores a cost that is not a finite number', async () => {
        stream.parts = textTurn('free', { openrouter: { usage: { cost: 'n/a' } } })

        await run('how much now?')

        expect((completions()[0].metadata as Record<string, unknown>).costMicros).toBeNull()
    })

    describe('a turn that stops on a question for the user', () => {
        it.each([
            ['ask_user', { question: 'Which color?' }, 'question', 'Which color?'],
            ['ask_user', { questions: JSON.stringify([{ question: 'Which size?' }, { question: 'Which color?' }]) }, 'question', 'Which size? (+1 more)'],
            ['ask_user', {}, 'question', 'The coworker has a question'],
            ['ask_user', { questions: 'not json', question: 'Fallback?' }, 'question', 'Fallback?'],
            ['suggest_service', { services: [{ slug: 'stripe' }, { slug: 'notion' }] }, 'connector', 'Set up stripe (+1 more)'],
            ['suggest_service', { services: [{ slug: 'gmail' }] }, 'connector', 'Set up gmail'],
            ['suggest_service', {}, 'connector', 'Set up an app'],
            ['request_secret', { secrets: [{ key: 'API_KEY', label: 'Stripe key' }] }, 'connector', 'Needs Stripe key'],
            ['request_approval', { approvals: [{ action: 'Send the email' }] }, 'approval', 'Send the email'],
            ['mcp__rerun__ask_user', { question: 'Bridged?' }, 'question', 'Bridged?'],
        ])('%s with %j notifies a %s and sends no completion', async (toolName, input, kind, message) => {
            stream.parts = toolTurn(toolName, input)

            const { started, outcome, sessionId } = await run('help me')

            expect(outcome.kind).toBe('done')
            expect(completions()).toHaveLength(0)
            const notification = sent.find(n => n.event === 'agent.notification')
            expect(notification).toMatchObject({ kind, message, runId: started.runId, sessionId })
            expect(notification?.metadata).toMatchObject({ toolCallId: 'call-1', toolName: toolName.replace('mcp__rerun__', '') })
            expect(curator.calls).toHaveLength(0)
            const stored = JSON.stringify(await listMessages(id, sessionId))
            expect(stored).not.toContain('mcp__rerun__')
            const calls = await listToolCalls(id, started.runId)
            expect(calls).toHaveLength(1)
            expect(calls[0]).toMatchObject({ toolName, isError: 0 })
            expect((await getRun(id, started.runId))?.stepCount).toBe(1)
        })
    })

    it('names the member who sent the message on the question it stops on', async () => {
        stream.parts = toolTurn('ask_user', { question: 'Which color?' })

        await run('help me', { trigger: { source: 'chat', author: { id: 'u1', name: 'Marie' } } })

        expect(sent.find(n => n.event === 'agent.notification')?.metadata).toMatchObject({ toolCallId: 'call-1', toolName: 'ask_user', authorId: 'u1' })
    })

    it('does not turn a trigger waiting for an answer into a receipt', async () => {
        stream.parts = toolTurn('ask_user', { question: 'Which color?' })
        const { started } = await run('help me', { trigger: { source: 'trigger', slug: 'fixture', name: 'Fixture' } })
        expect(await getRun(id, started.runId)).toMatchObject({ status: 'done', finalOutput: null })
    })

    it('leaves the author out of a question raised by a scheduled run', async () => {
        stream.parts = toolTurn('ask_user', { question: 'Which color?' })

        await run('help me', { trigger: { source: 'schedule', slug: 'daily', name: 'Daily' } })

        expect(sent.find(n => n.event === 'agent.notification')?.metadata).not.toHaveProperty('authorId')
    })

    describe('a card that went out without its message', () => {
        it('buys the model one tool-less step to write it, then stops on the card', async () => {
            stream.turns = [toolTurn('ask_user', { question: 'Which color?' }, ''), textTurn('I need the color before I draft anything.')]

            const { started, outcome, sessionId } = await run('help me')

            expect(outcome.kind).toBe('done')
            expect(completions()).toHaveLength(0)
            expect(sent.find(n => n.event === 'agent.notification')).toMatchObject({ kind: 'question', message: 'Which color?', runId: started.runId })
            expect((await getRun(id, started.runId))?.stepCount).toBe(2)
            expect(stream.calls).toHaveLength(2)
            expect(stream.calls[0].toolChoice).not.toEqual({ type: 'none' })
            expect(stream.calls[1].toolChoice).toEqual({ type: 'none' })
            const stored = await listMessages(id, sessionId)
            expect(stored.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
            expect(stored[3].contentJson).toContain('I need the color before I draft anything.')
        })

        it('stops after that step whatever the model does with it', async () => {
            stream.turns = [toolTurn('ask_user', { question: 'Which color?' }, ''), toolTurn('ask_user', { question: 'Which size?' }, '', 'call-2')]

            const { started, outcome } = await run('help me')

            expect(outcome.kind).toBe('done')
            expect((await getRun(id, started.runId))?.stepCount).toBe(2)
            expect(stream.calls).toHaveLength(2)
            const notifications = sent.filter(n => n.event === 'agent.notification')
            expect(notifications).toHaveLength(1)
            expect(notifications[0]).toMatchObject({ kind: 'question', message: 'Which color?', metadata: { toolCallId: 'call-1' } })
        })
    })

    describe('the quick replies block', () => {
        const BLOCK = '<quick_replies>\nFind 100 more\nExport them as CSV\n</quick_replies>'
        const answerOf = async (sessionId: string, agentId = id) => (await listMessages(agentId, sessionId)).filter(m => m.role === 'assistant').at(-1)

        it('stores the message without the block and the replies beside it', async () => {
            stream.parts = textTurn(`Here are your 100 leads.\n${BLOCK}`)

            const { sessionId, started } = await run('find leads')

            const answer = await answerOf(sessionId)
            expect(answer?.contentJson).toBe(JSON.stringify([{ type: 'text', text: 'Here are your 100 leads.' }]))
            expect(JSON.parse(answer?.toolCallsJson ?? 'null')).toEqual([{ toolCallId: expect.any(String), toolName: 'suggest_replies', input: { replies: ['Find 100 more', 'Export them as CSV'] } }])
            expect(started.quickReplies?.()?.replies).toEqual(['Find 100 more', 'Export them as CSV'])
            expect(completions()[0]).toMatchObject({ message: 'Here are your 100 leads.' })
        })

        it('keeps the replies off a turn that ends on a card, and off a coworker with the switch off', async () => {
            stream.parts = toolTurn('ask_user', { question: 'Which one?' }, `Two options.\n${BLOCK}`)
            const card = await run('find leads')
            expect((await answerOf(card.sessionId))?.toolCallsJson).toBeNull()
            expect((await answerOf(card.sessionId))?.contentJson).not.toContain('quick_replies')

            stream.parts = textTurn(`Done.\n${BLOCK}`)
            const off = await run('find leads', { agentId: offId })
            expect(off.outcome).toEqual({ kind: 'done' })
            expect((await answerOf(off.sessionId, offId))?.toolCallsJson).toBeNull()
            expect((await answerOf(off.sessionId, offId))?.contentJson).toBe(JSON.stringify([{ type: 'text', text: 'Done.' }]))
            expect(off.started.quickReplies).toBeUndefined()
        })
    })

    describe('a card written as a tag', () => {
        it('stores the message without the tag, waits on nobody, and completes', async () => {
            stream.parts = textTurn('Which angle do you want?\n\n<ask_user>\n</ask_user>')

            const { sessionId, outcome } = await run('write an article')

            expect(outcome).toEqual({ kind: 'done' })
            const answer = (await listMessages(id, sessionId)).filter(m => m.role === 'assistant').at(-1)
            expect(answer?.contentJson).toBe(JSON.stringify([{ type: 'text', text: 'Which angle do you want?' }]))
            expect(sent.find(n => n.event === 'agent.notification')).toBeUndefined()
            expect(completions()[0]).toMatchObject({ message: 'Which angle do you want?' })
        })
    })

    it('keeps the reason a provider gave for turning the request down', async () => {
        const reason = 'tools.0.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level'
        const refusal = new APICallError({
            message: 'Provider returned error',
            url: 'https://hub.test/api/llm/chat/completions',
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw: JSON.stringify({ message: reason }) } } }),
        })
        stream.parts = [
            { type: 'stream-start', warnings: [] },
            { type: 'error', error: refusal },
        ]

        const { outcome } = await run('refused', { override: { provider: 'rerun' } })

        expect(outcome.errorCode).toBe('provider_refused')
        expect(outcome.error).toBe(`ProviderRefusedError: Provider returned error: ${reason}`)
    })

    describe('a run that failed', () => {
        const failsThenCallsATool = () => [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: '0' },
            { type: 'text-delta', id: '0', delta: 'On it.' },
            { type: 'text-end', id: '0' },
            { type: 'error', error: new Error('Streaming response failed: [500] Internal server error') },
            { type: 'tool-call', toolCallId: 'call-late', toolName: 'probe', input: '{}' },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
        ]
        const probeTool = (execute: () => Promise<unknown>) => ({ tools: { probe: dynamicTool({ description: 'probe', inputSchema: jsonSchema({ type: 'object', properties: {} }), execute }) } })

        it('calls the model no more, though its step ended on a tool call', async () => {
            prep.mcp = probeTool(async () => 'ok')
            stream.turns = [failsThenCallsATool()]
            stream.parts = textTurn('still here')

            const { outcome, started } = await run('go')
            await new Promise(r => setTimeout(r, 50))

            expect(outcome).toMatchObject({ kind: 'error', error: expect.stringContaining('Internal server error') })
            expect((await getRun(id, started.runId))?.status).toBe('error')
            expect(stream.calls).toHaveLength(1)
            expect(completions()).toHaveLength(1)
        })

        it('tells the tools it has in flight to stop', async () => {
            let signal: AbortSignal | undefined
            prep.onContext = ctx => (signal = ctx.abortSignal)
            stream.turns = [failsThenCallsATool()]
            stream.parts = textTurn('still here')

            await run('go')

            expect(signal?.aborted).toBe(true)
        })

        it('leaves the signal of a run that went well alone', async () => {
            let signal: AbortSignal | undefined
            prep.onContext = ctx => (signal = ctx.abortSignal)
            stream.parts = textTurn('done')

            await run('go')

            expect(signal?.aborted).toBe(false)
        })
    })

    describe('a subscription that hit its limit', () => {
        const spent = () => [
            { type: 'stream-start', warnings: [] },
            { type: 'error', error: new Error("You've hit your 5-hour limit") },
        ]
        const anthropicKey = () => createConnection({ name: 'Anthropic', provider: 'anthropic', models: ['claude-sonnet-5'], extraModels: [], keys: { ANTHROPIC_API_KEY: 'sk-ant-api-spent' } })

        it('pauses the schedules of the connection the run billed', async () => {
            const cnx = await anthropicKey()
            stream.parts = spent()

            const { outcome } = await run('spent', { override: { connectionId: cnx.id } })

            expect(outcome.errorCode).toBe('provider_usage_limit')
            expect(isPlanLimitLatched(cnx.id)).toBe(true)
        })

        it('is lifted by a turn that goes through on it', async () => {
            const cnx = await anthropicKey()
            armPlanLimitLatch(cnx.id)
            stream.parts = textTurn('reset already')

            await run('works again', { override: { connectionId: cnx.id } })

            expect(isPlanLimitLatched(cnx.id)).toBe(false)
        })
    })

    describe('a credential the provider turns away', () => {
        const unauthorized = () => [
            { type: 'stream-start', warnings: [] },
            { type: 'error', error: new APICallError({ message: '401 Unauthorized: invalid x-api-key', url: 'https://provider.test', statusCode: 401, requestBodyValues: {} }) },
        ]
        const anthropicKey = () => createConnection({ name: 'Anthropic', provider: 'anthropic', models: ['claude-sonnet-5'], extraModels: [], keys: { ANTHROPIC_API_KEY: 'sk-ant-api-revoked' } })

        it('flags the connection the run billed', async () => {
            const cnx = await anthropicKey()
            stream.parts = unauthorized()

            const { outcome } = await run('revoked', { override: { connectionId: cnx.id } })

            expect(outcome.errorCode).toBe('provider_unauthorized')
            expect(isCredentialRejected(cnx.id)).toBe(true)
        })

        it('is cleared by a turn that goes through on it', async () => {
            const cnx = await anthropicKey()
            recordCredentialRejected(cnx.id)
            stream.parts = textTurn('signed in again')

            await run('works again', { override: { connectionId: cnx.id } })

            expect(isCredentialRejected(cnx.id)).toBe(false)
        })

        it('does not make a connection unavailable from unstructured failure text', async () => {
            const cnx = await anthropicKey()
            stream.parts = [
                { type: 'stream-start', warnings: [] },
                { type: 'error', error: new Error('A tool received 401 Unauthorized from an unrelated service') },
            ]

            await run('tool failed', { override: { connectionId: cnx.id } })

            expect(isCredentialRejected(cnx.id)).toBe(false)
            expect(stream.calls).toHaveLength(1)
        })

        describe('on a Claude sign-in', () => {
            const revoked = () => [
                { type: 'stream-start', warnings: [] },
                { type: 'error', error: new LoadAPIKeyError({ message: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' }) },
            ]
            const claudeSignIn = () =>
                createConnection({
                    name: 'Claude',
                    provider: 'claude',
                    models: ['claude-opus-5-5'],
                    extraModels: [],
                    keys: { CLAUDE_CODE_OAUTH_TOKEN: 'spawn-token', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'refresh-token', CLAUDE_CODE_OAUTH_EXPIRES_AT: String(Date.now() + 8 * 3_600_000) },
                })

            it('reads a 401 on a token renewed mid-run as an interruption, not a signed-out connection', async () => {
                const cnx = await claudeSignIn()
                stream.parts = revoked()
                stream.beforeStream = () => {
                    cnx.env.CLAUDE_CODE_OAUTH_TOKEN = 'renewed-token'
                }

                const { outcome } = await run('renewed under the run', { override: { connectionId: cnx.id } })
                stream.beforeStream = null

                expect(outcome.errorCode).toBe('provider_auth_renewed')
                expect(outcome.error).toContain('interrupted: Claude sign-in renewed during the run')
                expect(isCredentialRejected(cnx.id)).toBe(false)
            })

            it('does not clear the rejection of a token renewed in place', async () => {
                const cnx = await claudeSignIn()
                stream.parts = textTurn('previous sign-in succeeded')
                stream.beforeStream = () => {
                    cnx.env.CLAUDE_CODE_OAUTH_TOKEN = 'renewed-token'
                    recordCredentialRejected(cnx.id)
                }
                try {
                    expect((await run('late success', { override: { connectionId: cnx.id } })).outcome.kind).toBe('done')
                    expect(isCredentialRejected(cnx.id)).toBe(true)
                } finally {
                    stream.beforeStream = null
                }
            })

            it('still flags the connection when the token it ran on is the current one', async () => {
                const cnx = await claudeSignIn()
                stream.parts = revoked()

                const { outcome } = await run('revoked for real', { override: { connectionId: cnx.id } })

                expect(outcome.errorCode).toBe('provider_unauthorized')
                expect(isCredentialRejected(cnx.id)).toBe(true)
            })

            it('keeps a lapsed token whose refresh token Anthropic refused as a signed-out connection', async () => {
                const cnx = await createConnection({
                    name: 'Claude',
                    provider: 'claude',
                    models: ['claude-opus-5-5'],
                    extraModels: [],
                    keys: { CLAUDE_CODE_OAUTH_TOKEN: 'spawn-token', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'dead-refresh-token', CLAUDE_CODE_OAUTH_EXPIRES_AT: String(Date.now() - 1) },
                })
                const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }))
                stream.parts = revoked()

                try {
                    const { outcome } = await run('lapsed and dead', { override: { connectionId: cnx.id } })
                    expect(fetchSpy).toHaveBeenCalled()
                    expect(outcome.errorCode).toBe('provider_unauthorized')
                    expect(isCredentialRejected(cnx.id)).toBe(true)
                } finally {
                    fetchSpy.mockRestore()
                }
            })
        })

        it('leaves the keyless Rerun connection alone, its key is the hub one', async () => {
            stream.parts = unauthorized()

            await run('hub key', { override: { provider: 'rerun' } })

            expect(isCredentialRejected('rerun')).toBe(false)
        })
    })

    describe('the curator', () => {
        it('reviews a finished turn with what was asked and answered', async () => {
            stream.parts = textTurn('Noted, you prefer mornings.')

            const { sessionId } = await run('I prefer mornings')

            expect(curator.calls).toHaveLength(1)
            const [agent, calledSession, userText, assistantText] = curator.calls[0] as [{ id: string }, string, string, string]
            expect(agent.id).toBe(id)
            expect(calledSession).toBe(sessionId)
            expect(userText).toBe('I prefer mornings')
            expect(assistantText).toBe('Noted, you prefer mornings.')
        })

        it('stays out of a failed turn', async () => {
            stream.parts = [
                { type: 'stream-start', warnings: [] },
                { type: 'error', error: new Error('boom') },
            ]

            await run('fail')

            expect(curator.calls).toHaveLength(0)
        })

        it('stays out when the agent has self-improvement off', async () => {
            stream.parts = textTurn('ok')

            await run('remember this', { agentId: quietId })

            expect(curator.calls).toHaveLength(0)
        })

        it('stays out of a turn with no user text', async () => {
            stream.parts = textTurn('ok')

            await run('')

            expect(curator.calls).toHaveLength(0)
        })
    })
})

describe('a run no connection can carry', () => {
    beforeAll(migrate)

    afterEach(async () => {
        gate.real = false
        stream.parts = []
        stream.calls = []
        sent.length = 0
        await clearBoxDefault()
    })

    it('is refused before any model call when neither the pin nor the default can run, and runs once on the default when it is connected again', async () => {
        gate.real = true
        const models = ['claude-sonnet-4-6', 'claude-opus-5-5']
        const own = await createConnection({ name: 'own', provider: 'anthropic', models, extraModels: [], keys: {} })
        const fallback = await createConnection({ name: 'fallback', provider: 'anthropic', models, extraModels: [], keys: {} })
        await mkdir(agentDir('gateagent'), { recursive: true })
        await writeAgentConfig('gateagent', agentConfigSchema.parse({ name: 'gate', connectionId: own.id, provider: 'anthropic', model: 'claude-sonnet-4-6', selfImprovement: { enabled: false } }))
        await writeBoxDefault({ connectionId: fallback.id, model: 'claude-opus-5-5' })
        stream.parts = textTurn('ran')

        await expect(run('anyone there?', { agentId: 'gateagent' })).rejects.toMatchObject({ status: 503, code: 'no_usable_connection' })
        expect(stream.calls).toHaveLength(0)
        expect(completions()).toEqual([expect.objectContaining({ kind: 'error' })])
        sent.length = 0

        await updateConnectionKeys(fallback.id, { set: { ANTHROPIC_API_KEY: 'k' }, remove: [] })
        const { started, outcome } = await run('anyone there now?', { agentId: 'gateagent' })

        expect(outcome).toEqual({ kind: 'done' })
        expect(stream.calls).toHaveLength(1)
        expect(await getRun('gateagent', started.runId)).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5', status: 'done' })
    })
})
