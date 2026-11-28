'use client'

import type { FactoryJobState, FactorySnapshot } from '@moldwright/contracts'
import { useTranslations } from 'next-intl'
import { useRef, useState, type RefObject } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useWorkspaceSettingsStore } from '@/stores/workspace-settings.store'

// Terminal jobs also have a reason, but it is not a dispatch wait.
const WAIT_STATES: ReadonlySet<FactoryJobState> = new Set(['waiting', 'queued', 'review_wait', 'fix_wait', 'checks', 'proof_wait'])
const UNKNOWN_INVENTORY = new Set(['connection list unreadable: re-checks next tick', 'coworker connection unknown: re-checks next tick'])

export function FactoryProviderRecovery({ jobs, returnFocus }: { jobs?: FactorySnapshot['jobs']; returnFocus: RefObject<HTMLDivElement | null> }) {
    const t = useTranslations('factory.providerRecovery')
    const settings = useWorkspaceSettingsStore(s => s.panel)
    const openWorkspacePanel = useWorkspaceSettingsStore(s => s.openWorkspacePanel)
    const [dismissed, setDismissed] = useState(false)
    const heading = useRef<HTMLHeadingElement>(null)
    const previousFocus = useRef<HTMLElement | null>(null)
    const openSettingsOnClose = useRef(false)

    const waits = new Set(jobs?.flatMap(job => WAIT_STATES.has(job.state) && job.reason ? [job.reason] : []))
    const working = waits.has('no working provider')
    const blocked = working || waits.has('no enabled provider')
    // A successful snapshot without a provider wait ends the incident. An
    // unreadable inventory cannot establish recovery or start a new incident.
    if (dismissed && jobs && !blocked && ![...UNKNOWN_INVENTORY].some(reason => waits.has(reason))) setDismissed(false)

    return (
        <Dialog asSheet={false} open={blocked && !dismissed && settings === null} onOpenChange={open => { if (!open) setDismissed(true) }}>
            <DialogContent showCloseButton={false}
                onOpenAutoFocus={event => {
                    event.preventDefault()
                    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
                    heading.current?.focus()
                }}
                onCloseAutoFocus={event => {
                    event.preventDefault()
                    if (openSettingsOnClose.current) {
                        openSettingsOnClose.current = false
                        openWorkspacePanel('ai_providers')
                        return
                    }
                    if (useWorkspaceSettingsStore.getState().panel !== null) return
                    const previous = previousFocus.current
                    if (previous?.isConnected && previous !== document.body) previous.focus()
                    else returnFocus.current?.focus()
                }}>
                <DialogHeader>
                    <DialogTitle ref={heading} tabIndex={-1}>{t(working ? 'workingTitle' : 'enabledTitle')}</DialogTitle>
                    <DialogDescription>{t(working ? 'workingDescription' : 'enabledDescription')}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <DialogClose asChild><Button type="button" variant="outline">{t('dismiss')}</Button></DialogClose>
                    <Button type="button" onClick={() => { openSettingsOnClose.current = true; setDismissed(true) }}>{t('openProviders')}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}