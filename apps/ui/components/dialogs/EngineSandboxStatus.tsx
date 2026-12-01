'use client'

import { getEngineSandboxStatusAction } from '@/app/api/_actions/engine-sandbox.actions'
import { PanelRow } from '@/components/ui/panel-row'
import { SkeletonList } from '@/components/ui/skeleton'
import { useSandboxHint } from '@/hooks/useSandboxHint'
import { AlertTriangleIcon, Loader2Icon, LockKeyholeIcon, ShieldAlertIcon, ShieldCheckIcon, UnplugIcon } from '@/lib/icons'
import type { ActionFailure, ErrorCode } from '@/lib/i18n/action-error'
import type { SandboxStatus } from '@moldwright/contracts'
import { fullDateTime } from '@moldwright/i18n/format'
import { Badge, type BadgeTone } from '@moldwright/ui/primitives'
import { useLocale, useTranslations } from 'next-intl'
import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react'

const POLL_MS = 5000

type LoadError = 'network' | 'auth' | 'server' | 'noMachine'
type View = { state: 'loading' } | { state: 'loaded'; status: SandboxStatus } | { state: 'failed'; error: LoadError }
type StatusResult = Awaited<ReturnType<typeof getEngineSandboxStatusAction>>
type StatusIconType = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>

const AUTH_CODES: ReadonlySet<ErrorCode> = new Set(['notAuthenticated', 'notMember', 'notAuthorized'])

const ERROR_ICONS: Record<LoadError, StatusIconType> = {
    network: UnplugIcon,
    auth: LockKeyholeIcon,
    server: AlertTriangleIcon,
    noMachine: AlertTriangleIcon,
}

function loadErrorOf(result: ActionFailure): LoadError {
    if (result.code === 'workspaceMachineUnreachable') return 'network'
    if (result.code === 'noMachineYet') return 'noMachine'
    if (result.code && AUTH_CODES.has(result.code)) return 'auth'
    return 'server'
}

function StatusRow({ icon: StatusIcon, spin = false, tone, label, children }: { icon: StatusIconType; spin?: boolean; tone: BadgeTone; label: string; children: ReactNode }) {
    const t = useTranslations('dialogs.engineSandbox')
    return (
        <PanelRow
            leading={<StatusIcon aria-hidden="true" className={spin ? 'size-4 shrink-0 animate-spin text-muted-foreground' : 'size-4 shrink-0 text-muted-foreground'} />}
            title={t('title')}
            meta={
                <Badge tone={tone} size="xs" glow={false}>
                    {label}
                </Badge>
            }
        >
            <div className="space-y-1 text-xs text-muted-foreground">{children}</div>
        </PanelRow>
    )
}

function LoadedRow({ status }: { status: SandboxStatus }) {
    const t = useTranslations('dialogs.engineSandbox')
    const hint = useSandboxHint()
    const locale = useLocale()
    const checkedAt = status.checkedAt && <p>{t('checkedAt', { time: fullDateTime(status.checkedAt, locale) })}</p>

    if (status.available) {
        return (
            <StatusRow icon={ShieldCheckIcon} tone="green" label={t('available')}>
                <p>{t('availableDescription')}</p>
                {checkedAt}
            </StatusRow>
        )
    }
    if (status.checkedAt === null) {
        return (
            <StatusRow icon={Loader2Icon} spin tone="cyan" label={t('checking')}>
                <p>{hint(status.code)}</p>
            </StatusRow>
        )
    }
    return (
        <StatusRow icon={ShieldAlertIcon} tone="red" label={t('unavailable')}>
            <p>{hint(status.code)}</p>
            <p className="break-words">{t('detail', { reason: status.reason })}</p>
            {checkedAt}
        </StatusRow>
    )
}

export function EngineSandboxStatus() {
    const t = useTranslations('dialogs.engineSandbox')
    const [view, setView] = useState<View>({ state: 'loading' })

    const apply = useCallback((result: StatusResult) => setView(result.ok ? { state: 'loaded', status: result.status } : { state: 'failed', error: loadErrorOf(result) }), [])
    const applyUnreachable = useCallback(() => setView({ state: 'failed', error: 'network' }), [])

    useEffect(() => {
        let live = true
        const load = async () => {
            try {
                const result = await getEngineSandboxStatusAction()
                if (live) apply(result)
            } catch {
                if (live) applyUnreachable()
            }
        }
        void load()
        const timer = setInterval(() => void load(), POLL_MS)
        return () => {
            live = false
            clearInterval(timer)
        }
    }, [apply, applyUnreachable])

    let body: ReactNode
    if (view.state === 'loading') body = <SkeletonList rows={1} />
    else if (view.state === 'loaded') body = <LoadedRow status={view.status} />
    else
        body = (
            <StatusRow icon={ERROR_ICONS[view.error]} tone="neutral" label={t('unknown')}>
                <p>{t(`errors.${view.error}`)}</p>
            </StatusRow>
        )

    return (
        <div role="status" aria-live="polite">
            {body}
        </div>
    )
}
