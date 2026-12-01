'use client'

import { useErrorText } from '@/hooks/useErrorText'
import { accountLabel } from '@/lib/auth/placeholder-email'
import { enterSandboxAction, switchWorkspaceAction } from '@/app/api/_actions/workspace.actions'
import { AccountDialog } from '@/components/dialogs/AccountDialog'
import { AiProvidersDialog } from '@/components/dialogs/AiProvidersDialog'
import { ApiKeysDialog } from '@/components/dialogs/ApiKeysDialog'
import { ServersDialog } from '@/components/dialogs/ServersDialog'
import { EngineSandboxDialog } from '@/components/dialogs/EngineSandboxDialog'
import { ADMIN_URL } from '@moldwright/cloud/admin'
import { RERUN_CLOUD } from '@moldwright/cloud/edition'
import { SERVERS_ENABLED } from '@moldwright/cloud/servers'
import { CreateWorkspaceDialog } from '@/components/dialogs/CreateWorkspaceDialog'
import { CreditMeter, UpgradePill } from '@moldwright/cloud/billing.client'
import { ExpertProfileDialog } from '@/components/dialogs/ExpertProfileDialog'
import { KnowledgeBaseDialog } from '@/components/dialogs/KnowledgeBaseDialog'
import { PaidAppDialogs, usePaidAppsStore, AppsMenuSection } from '@moldwright/cloud/apps.client'
import { useEnabledPaidApps } from '@/components/layout/FeatureFlagsProvider'
import { WorkspaceMembersDialog } from '@/components/dialogs/WorkspaceMembersDialog'
import { WorkspaceSettingsDialog } from '@/components/dialogs/WorkspaceSettingsDialog'
import { SignInPillButton } from '@/components/layout/SignInPill'
import { ThemeMenuRow } from '@/components/layout/ThemeMenuRow'
import { LanguageMenuRow } from '@/components/layout/LanguageMenuRow'
import { HelpButton, HelpMenuSub } from '@/components/layout/HelpButton'
import { WeeklyRewindMenuItem, WhatsNewMenuItem } from '@/components/layout/ToolbarActions'
import { WorkspacePowerDialog, WorkspacePowerMenuItems, type PowerAction } from '@/components/layout/WorkspacePowerControl'
import { WorkspaceLogoImage, WorkspacePill } from '@moldwright/ui/chrome'
import { Badge } from '@moldwright/ui/primitives'
import { TooltipDisabledReason, TooltipLabeled } from '@/components/ui/tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { activeAgentLimitFor, BILLING_ENABLED, isLifetimePlan, isWorkspaceApiEntitled } from '@moldwright/cloud/billing'
import { useBrainProposalCount } from '@/hooks/useBrainProposalCount'
import { useIsAdmin } from '@/hooks/useIsAdmin'
import { useIsTemplateAuthor } from '@/hooks/useIsTemplateAuthor'
import { useMoldwrightCredit } from '@/hooks/useMoldwrightCredit'
import { useAccountStore } from '@/stores/account.store'
import { useBillingStore } from '@/stores/billing.store'
import { useCreatorStore } from '@/stores/creator.store'
import { useBrainStore } from '@/stores/brain.store'
import { useForemanStore } from '@/stores/foreman.store'
import { useNotificationsStore } from '@/stores/notifications.store'
import { useWorkspaceSettingsStore } from '@/stores/workspace-settings.store'
import { useIsWorkspaceAdmin, useSession } from '@/supabase/session/SessionProvider'
import { BadgeCheck, BellIcon, BrainIcon, CheckIcon, CreditCardIcon, FlaskConical, GaugeIcon, GridIcon, IdCardIcon, KeyIcon, LayersIcon, Loader2Icon, LockKeyholeIcon, LogOutIcon, PlusIcon, ServerIcon, SettingsIcon, ShieldCheckIcon, UserRoundIcon, UsersIcon } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { abortWorkspaceSwitch, beginWorkspaceSwitch, enterActiveWorkspace } from '@/lib/workspace/workspace-switch'
import Link from 'next/link'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { useTranslations } from 'next-intl'

const PRICING_ICONS = ['/pricing/solo.png', '/pricing/team.png', '/pricing/scale.png']

type SessionWorkspace = NonNullable<ReturnType<typeof useSession>['workspace']>

function AdminOnly({ allowed, reason, className = 'flex w-full', children }: { allowed: boolean; reason: string; className?: string; children: ReactNode }) {
    if (allowed) return <>{children}</>
    return (
        <TooltipDisabledReason reason={reason} side="right" className={className}>
            {children}
        </TooltipDisabledReason>
    )
}

type WorkspaceMenuTranslator = ReturnType<typeof useTranslations<'layout.workspaceMenu'>>

function workspaceSummary(workspace: SessionWorkspace, t: WorkspaceMenuTranslator): string {
    if (workspace.is_sandbox) return t('summary.sandbox')
    const trialing = workspace.subscription_status === 'trialing'
    const agents = trialing ? activeAgentLimitFor(workspace.max_agents, workspace.subscription_status) : workspace.max_agents
    const seats = workspace.max_seats == null ? t('summary.unlimitedSeats') : t('summary.seats', { count: workspace.max_seats })
    const limits = agents == null ? t('summary.limitsUnlimited', { seats }) : t('summary.limits', { agents, seats })
    if (trialing) return t('summary.trial', { limits })
    return isLifetimePlan(workspace) ? t('summary.lifetime', { limits }) : limits
}

export function WorkspaceSwitcher({ inline = false, pillClassName }: { inline?: boolean; pillClassName?: string }) {
    const t = useTranslations('layout.workspaceMenu')
    const errorText = useErrorText()
    const { user, workspace, workspaces, session, isAnonymous, signOut } = useSession()
    const openBilling = useBillingStore(s => s.openBilling)
    const paidApps = useEnabledPaidApps()
    const openApp = usePaidAppsStore(s => s.openApp)
    const appAccounts = usePaidAppsStore(s => s.accountCounts)
    const appsRevision = usePaidAppsStore(s => s.revision)
    const refreshAppAccounts = usePaidAppsStore(s => s.refreshAccountCount)
    const openAccount = useAccountStore(s => s.openAccount)
    const isAdmin = useIsAdmin()
    const workspaceAdmin = useIsWorkspaceAdmin()
    const isTemplateAuthor = useIsTemplateAuthor()
    const openCreator = useCreatorStore(s => s.openCreator)
    const setCreateTemplateOpen = useCreatorStore(s => s.setCreateOpen)
    const panel = useWorkspaceSettingsStore(s => s.panel)
    const openWorkspacePanel = useWorkspaceSettingsStore(s => s.openWorkspacePanel)
    const setPanel = useWorkspaceSettingsStore(s => s.setPanel)
    const [serversOpen, setServersOpen] = useState(false)
    const [engineSandboxOpen, setEngineSandboxOpen] = useState(false)
    const [busy, setBusy] = useState(false)
    const [entering, setEntering] = useState(false)
    const [createOpen, setCreateOpen] = useState(false)
    const searchParams = useSearchParams()
    const router = useRouter()
    const pathname = usePathname()
    const membersLinked = searchParams.get('members') === '1'
    const [profileOpen, setProfileOpen] = useState(false)
    const [powerAction, setPowerAction] = useState<PowerAction | null>(null)
    const refreshBrainProposals = useBrainStore(s => s.refreshProposalCount)
    const brainProposals = useBrainProposalCount(Boolean(workspace) && !isAnonymous)
    const guided = useForemanStore(state => state.funnel === 'guided')
    const credit = useMoldwrightCredit()
    const openingGettingStarted = useRef(false)

    const sandbox = workspace?.is_sandbox ?? true
    useEffect(() => {
        if (sandbox) return
        for (const slug of paidApps) refreshAppAccounts(slug).catch(() => {})
    }, [paidApps, sandbox, appsRevision, refreshAppAccounts])
    const appsInMenu = paidApps.filter(slug => (appAccounts[slug] ?? 0) > 0)

    if (!workspace) return null

    if (isAnonymous) {
        return (
            <div className={cn(!inline && 'absolute top-4 left-4 z-40', guided && 'max-md:hidden')}>
                <SignInPillButton />
            </div>
        )
    }

    const isExpert = user?.account_role === 'expert'
    const apiEntitled = isWorkspaceApiEntitled(workspace)
    const regular = workspaces.filter(w => !w.is_sandbox)
    const email = accountLabel(session?.user?.email)

    const sorted = [...regular].sort((a, b) => a.id - b.id)
    const activeIndex = Math.max(0, sorted.findIndex(w => w.id === workspace.id))
    const activeIcon = PRICING_ICONS[activeIndex % PRICING_ICONS.length]

    async function handleSwitch(workspaceId: number) {
        if (busy || workspaceId === workspace?.id) return
        setBusy(true)
        beginWorkspaceSwitch()
        const result = await switchWorkspaceAction(workspaceId)
        if (result.ok) return enterActiveWorkspace()
        abortWorkspaceSwitch()
        toast.error(errorText(result))
        setBusy(false)
    }

    async function handleEnterSandbox() {
        if (busy || entering) return
        setEntering(true)
        beginWorkspaceSwitch()
        const result = await enterSandboxAction()
        if (result.ok) return enterActiveWorkspace()
        abortWorkspaceSwitch()
        toast.error(errorText(result))
        setEntering(false)
    }

    const trialing = workspace.subscription_status === 'trialing'
    const showCredit = !workspace.is_sandbox && credit.budgetMicros > 0 && workspace.subscription_status !== 'past_due'

    const apiKeysItem = (
        <AdminOnly allowed={workspaceAdmin} reason={t('adminOnly.apiKeys')}>
            <DropdownMenuItem disabled={!workspaceAdmin} onSelect={() => (apiEntitled ? openWorkspacePanel('api_keys') : openBilling(undefined, 'api_keys'))} className="gap-2 text-muted-foreground">
                <KeyIcon className="size-4" />
                {t('apiKeys')}
                {!apiEntitled && (
                    <Badge size="xs" tone="brand" glow={false} className="ml-auto font-medium">
                        PRO
                    </Badge>
                )}
            </DropdownMenuItem>
        </AdminOnly>
    )

    const headerSection = (
        <div className="flex flex-col gap-2 p-1.5">
            <div className="flex items-center gap-2">
                <WorkspaceLogoImage src={workspace.icon_url || activeIcon} fallbackSrc={activeIcon} className="size-6 shrink-0 rounded-full object-cover" />
                <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">{workspace.name || t('defaultName')}</div>
                    <div className="truncate text-xs text-muted-foreground">{workspaceSummary(workspace, t)}</div>
                </div>
            </div>
            {showCredit && (
                <CreditMeter
                    usedMicros={credit.usedMicros}
                    wholeMicros={credit.budgetMicros}
                    trial={trialing}
                    onOpen={() => (workspaceAdmin ? openBilling(undefined, 'workspace_menu') : undefined)}
                    onAdd={workspaceAdmin ? () => openBilling(trialing ? undefined : 'credit_pack', 'workspace_menu') : undefined}
                />
            )}
            {!workspace.is_sandbox && (
                <div className="flex gap-1.5">
                    <AdminOnly allowed={workspaceAdmin} reason={t('adminOnly.settings')} className="flex flex-1">
                        <DropdownMenuItem disabled={!workspaceAdmin} onSelect={() => openWorkspacePanel('workspace')} className="h-7 flex-1 justify-center gap-1.5 rounded-md border border-border text-xs text-foreground">
                            <SettingsIcon className="size-3.5" />
                            {t('settings')}
                        </DropdownMenuItem>
                    </AdminOnly>
                    <DropdownMenuItem onSelect={() => openWorkspacePanel('members')} className="h-7 flex-1 justify-center gap-1.5 rounded-md border border-border text-xs text-foreground">
                        <UsersIcon className="size-3.5" />
                        {t('members')}
                    </DropdownMenuItem>
                </div>
            )}
        </div>
    )

    const workspaceItemsSection = (
        <>
            <DropdownMenuItem onSelect={() => openWorkspacePanel('knowledge_base')} className="gap-2 text-muted-foreground">
                <BrainIcon className="size-4" />
                {t('brain')}
                {brainProposals > 0 && (
                    <span className="ml-auto flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] text-white tabular-nums" aria-label={t('brainProposals', { count: brainProposals })}>
                        {brainProposals}
                    </span>
                )}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openWorkspacePanel('ai_providers')} className="gap-2 text-muted-foreground">
                <LockKeyholeIcon className="size-4" />
                {t('aiProviders')}
            </DropdownMenuItem>
            {apiKeysItem}
            {SERVERS_ENABLED && (
                <AdminOnly allowed={workspaceAdmin} reason={t('adminOnly.servers')}>
                    <DropdownMenuItem disabled={!workspaceAdmin} onSelect={() => setServersOpen(true)} className="gap-2 text-muted-foreground">
                        <ServerIcon className="size-4" />
                        {t('servers')}
                    </DropdownMenuItem>
                </AdminOnly>
            )}
            <DropdownMenuItem onSelect={() => setEngineSandboxOpen(true)} className="gap-2 text-muted-foreground">
                <ShieldCheckIcon className="size-4" />
                {t('coworkerSandbox')}
            </DropdownMenuItem>
            {BILLING_ENABLED && !workspace.is_sandbox && (
                <AdminOnly allowed={workspaceAdmin} reason={t('adminOnly.billing')}>
                    <DropdownMenuItem disabled={!workspaceAdmin} onSelect={() => openBilling()} className="gap-2 text-muted-foreground">
                        <CreditCardIcon className="size-4" />
                        {t('billing')}
                    </DropdownMenuItem>
                </AdminOnly>
            )}
            <WhatsNewMenuItem />
            <WeeklyRewindMenuItem />
            {!workspace.is_sandbox && appsInMenu.length > 0 && <AppsMenuSection apps={appsInMenu} onOpen={slug => openApp(slug)} />}
        </>
    )

    const workspacesSection = (
        <>
            {email && <DropdownMenuLabel className="truncate pl-7.5 text-xs font-normal text-muted-foreground">{email}</DropdownMenuLabel>}
            {sorted.map((w, index) => {
                const active = w.id === workspace.id
                const fallbackIcon = PRICING_ICONS[index % PRICING_ICONS.length]
                return (
                    <DropdownMenuItem key={w.id} disabled={busy} onSelect={() => handleSwitch(w.id)} className={cn('gap-2', !active && 'text-muted-foreground')}>
                        <WorkspaceLogoImage src={w.icon_url || fallbackIcon} fallbackSrc={fallbackIcon} className="size-5 shrink-0 rounded-full object-cover" />
                        <span className="flex-1 truncate">{w.name || t('defaultName')}</span>
                        {active && <CheckIcon className="size-4" />}
                    </DropdownMenuItem>
                )
            })}
            <DropdownMenuItem onSelect={() => setCreateOpen(true)} className="gap-2 text-muted-foreground">
                <PlusIcon className="size-4" />
                {t('newWorkspace')}
            </DropdownMenuItem>
        </>
    )

    const templatesMenu = isTemplateAuthor && (
        <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2 text-muted-foreground">
                <LayersIcon className="size-4" />
                {t('templates')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-48">
                <DropdownMenuItem onSelect={() => openCreator()} className="gap-2 text-muted-foreground">
                    <GridIcon className="size-4" />
                    {t('myTemplates')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setCreateTemplateOpen(true)} className="gap-2 text-muted-foreground">
                    <PlusIcon className="size-4" />
                    {t('newTemplate')}
                </DropdownMenuItem>
            </DropdownMenuSubContent>
        </DropdownMenuSub>
    )

    const expertMenu = isExpert && (
        <DropdownMenuSub>
            <DropdownMenuSubTrigger className={cn('gap-2', workspace.is_sandbox ? 'text-primary' : 'text-muted-foreground')}>
                <BadgeCheck className="size-4" />
                {t('expert')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-48">
                <DropdownMenuItem
                    disabled={entering || workspace.is_sandbox}
                    onSelect={() => handleEnterSandbox()}
                    className={cn('gap-2', workspace.is_sandbox ? 'text-primary' : 'text-primary/90 focus:text-primary')}
                >
                    {entering ? <Loader2Icon className="size-4 animate-spin" /> : <FlaskConical className="size-4" />}
                    <span className="flex-1">{entering ? t('preparingSandbox') : t('sandbox')}</span>
                </DropdownMenuItem>
                {user?.expert_profile_id && (
                    <DropdownMenuItem onSelect={() => setProfileOpen(true)} className="gap-2 text-muted-foreground">
                        <IdCardIcon className="size-4" />
                        {t('publicProfile')}
                    </DropdownMenuItem>
                )}
            </DropdownMenuSubContent>
        </DropdownMenuSub>
    )

    const adminMenu = RERUN_CLOUD && isAdmin && (
        <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2 text-muted-foreground">
                <ShieldCheckIcon className="size-4" />
                {t('admin')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-48">
                <DropdownMenuItem asChild className="gap-2 text-muted-foreground">
                    <Link href={`${ADMIN_URL}/admin`}>
                        <GaugeIcon className="size-4" />
                        {t('adminPanel')}
                    </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <WorkspacePowerMenuItems onPick={setPowerAction} />
            </DropdownMenuSubContent>
        </DropdownMenuSub>
    )

    const rolesSection = (templatesMenu || expertMenu || adminMenu) && (
        <>
            {templatesMenu}
            {expertMenu}
            {adminMenu}
        </>
    )

    const footerSection = (
        <>
            <ThemeMenuRow />
            <LanguageMenuRow />
            <DropdownMenuItem onSelect={() => useNotificationsStore.getState().openNotifications()} className="gap-2 text-muted-foreground">
                <BellIcon className="size-4" />
                {t('notifications')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openAccount()} className="gap-2 text-muted-foreground">
                <UserRoundIcon className="size-4" />
                {t('account')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={signOut} className="gap-2 text-muted-foreground">
                <LogOutIcon className="size-4" />
                {t('signOut')}
            </DropdownMenuItem>
        </>
    )

    const helpSection = inline && (
        <>
            <HelpMenuSub onOpenGettingStarted={() => { openingGettingStarted.current = true }} />
            <UpgradePill />
        </>
    )

    const sections = [helpSection, headerSection, workspaceItemsSection, workspacesSection, rolesSection, footerSection].filter(Boolean)
    const workspaceName = workspace.name || t('defaultName')
    const pill = (
        <DropdownMenuTrigger asChild>
            <WorkspacePill className={cn('max-w-full shrink', inline && cn('max-w-56', pillClassName))} name={workspaceName} iconUrl={workspace.icon_url || activeIcon} fallbackIconUrl={activeIcon} stripes={workspace.is_sandbox}
                {...(inline ? { 'aria-label': workspaceName } : {})} />
        </DropdownMenuTrigger>
    )

    return (
        <div className={cn('flex items-center gap-2', inline ? 'min-w-0' : 'absolute top-4 left-4 z-40 max-w-[calc(100%-2*var(--chrome-edge)-var(--chrome-size)-var(--chrome-gap))]')}>
            <DropdownMenu
                onOpenChange={open => {
                    if (!open) return
                    void refreshBrainProposals()
                    if (!workspace.is_sandbox) for (const slug of paidApps) refreshAppAccounts(slug).catch(() => {})
                }}
            >
                <div className="relative min-w-0">
                    {inline ? <TooltipLabeled label={workspaceName} side="bottom">{pill}</TooltipLabeled> : pill}
                    {brainProposals > 0 && <span className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-red-500 ring-2 ring-card" />}
                </div>
                <DropdownMenuContent
                    align="start"
                    side="bottom"
                    className="w-64 max-h-[calc(100dvh-5rem)] overflow-y-auto"
                    onCloseAutoFocus={event => {
                        if (!openingGettingStarted.current) return
                        openingGettingStarted.current = false
                        event.preventDefault()
                    }}
                >
                    {sections.map((section, index) => (
                        <Fragment key={index}>
                            {index > 0 && <DropdownMenuSeparator />}
                            {section}
                        </Fragment>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
            {!inline && (
                <>
                    <HelpButton />
                    <UpgradePill />
                </>
            )}

            <AccountDialog />
            <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} />
            <WorkspaceSettingsDialog open={panel === 'workspace'} onOpenChange={open => setPanel(open ? 'workspace' : null)} fallbackIconUrl={activeIcon} />
            <WorkspaceMembersDialog
                open={panel === 'members' || membersLinked}
                onOpenChange={open => {
                    setPanel(open ? 'members' : null)
                    if (!open && membersLinked) router.replace(pathname, { scroll: false })
                }}
            />
            <ApiKeysDialog open={panel === 'api_keys'} onOpenChange={open => setPanel(open ? 'api_keys' : null)} />
            {SERVERS_ENABLED && <ServersDialog open={serversOpen} onOpenChange={setServersOpen} />}
            <EngineSandboxDialog open={engineSandboxOpen} onOpenChange={setEngineSandboxOpen} />
            <AiProvidersDialog />
            <KnowledgeBaseDialog open={panel === 'knowledge_base'} onOpenChange={open => setPanel(open ? 'knowledge_base' : null)} />
            <PaidAppDialogs apps={paidApps} />
            <WorkspacePowerDialog action={powerAction} onOpenChange={open => setPowerAction(open ? powerAction : null)} />
            {isExpert && <ExpertProfileDialog open={profileOpen} onOpenChange={setProfileOpen} />}
        </div>
    )
}
