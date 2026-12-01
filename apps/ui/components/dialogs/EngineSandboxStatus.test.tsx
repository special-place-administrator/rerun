// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { classifyChatError, type SandboxReason } from '@moldwright/contracts'
import { ENGLISH_MESSAGES } from '@moldwright/i18n/messages/en'
import { failure } from '@/lib/i18n/action-error'

const mocks = vi.hoisted(() => ({ getEngineSandboxStatusAction: vi.fn() }))

vi.mock('@/app/api/_actions/engine-sandbox.actions', () => ({ getEngineSandboxStatusAction: mocks.getEngineSandboxStatusAction }))

const copy = ENGLISH_MESSAGES.dialogs.engineSandbox
const CHECKED_AT = '2026-12-01T10:00:00.000Z'

async function renderStatus(result: Promise<unknown>): Promise<{ region: Element; unmount: () => void }> {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    mocks.getEngineSandboxStatusAction.mockReturnValue(result)
    const { EngineSandboxStatus } = await import('./EngineSandboxStatus')
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => root.render(createElement(EngineSandboxStatus)))
    return { region: container.querySelector('[role="status"]')!, unmount: () => act(() => root.unmount()) }
}

async function textFor(result: unknown): Promise<string> {
    const { region, unmount } = await renderStatus(Promise.resolve(result))
    const text = region.textContent ?? ''
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    unmount()
    return text
}

describe('EngineSandboxStatus', () => {
    it('shows every sandbox state from GET /sandbox, with a hint keyed on the code and a fallback for unknown codes', async () => {
        const loading = await renderStatus(new Promise(() => {}))
        expect(loading.region.getAttribute('aria-live')).toBe('polite')
        expect(loading.region.textContent).toBe('')
        loading.unmount()

        expect(await textFor(failure('workspaceMachineUnreachable'))).toContain(copy.errors.network)
        expect(await textFor(failure('notAuthenticated'))).toContain(copy.errors.auth)
        expect(await textFor(failure('notAuthorized'))).toContain(copy.errors.auth)
        expect(await textFor(failure('somethingWentWrong'))).toContain(copy.errors.server)

        const available = await textFor({ ok: true, status: { available: true, checkedAt: CHECKED_AT } })
        expect(available).toContain(copy.available)
        expect(available).toContain(copy.availableDescription)

        const reason = 'bwrap exited 1: {weird} <b>text</b>'
        const unavailable = await textFor({ ok: true, status: { available: false, code: 'launcher_missing', reason, checkedAt: CHECKED_AT } })
        expect(unavailable).toContain(copy.unavailable)
        expect(unavailable).toContain(copy.hints.launcher_missing)
        expect(unavailable).toContain(reason)

        const expectChecking = async (code: 'selftest_pending' | 'selftest_running') => {
            const checking = await textFor({ ok: true, status: { available: false, code, reason: 'the selftest is busy', checkedAt: null } })
            expect(checking).toContain(copy.checking)
            expect(checking).toContain(copy.hints[code])
            expect(checking).not.toContain(copy.unavailable)
        }
        await expectChecking('selftest_pending')
        await expectChecking('selftest_running')

        const unknown = await textFor({ ok: true, status: { available: false, code: 'something_new' as SandboxReason, reason: 'a newer engine', checkedAt: CHECKED_AT } })
        expect(unknown).toContain(copy.hints.fallback)
        expect(unknown).toContain('a newer engine')

        expect(classifyChatError('SANDBOX_UNAVAILABLE: the launcher is missing')).toBe('sandbox_unavailable')
        expect(classifyChatError('{"error":"spawn refused","code":"sandbox_unavailable"}')).toBe('sandbox_unavailable')
        expect(classifyChatError('AI_APICallError: Provider returned error')).toBe('provider_error')
    })
})
