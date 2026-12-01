import { z } from 'zod'
import { factoryProjectItemSchema } from './factory-projects.js'

export const factoryJobStateSchema = z.enum([
    'waiting', 'queued', 'building', 'review_wait', 'reviewing', 'fix_wait', 'fixing', 'checks', 'proof_wait', 'proving',
    'merged', 'rejected', 'blocked', 'failed', 'returned', 'superseded', 'unsolvable', 'cancelled',
])

export const factoryWorkerTypeSchema = z.enum(['coder', 'reviewer', 'researcher', 'designer'])

export const factoryDepartmentSchema = z.enum(['design', 'database', 'engine', 'backend', 'frontend', 'tooling', 'docs'])

export const factoryEpicKindSchema = z.enum(['feature', 'review_fix', 'fix', 'upgrade', 'refactor', 'research', 'other'])

const isoTime = z.string().max(40).datetime({ offset: true })
const count = z.number().int().min(0)

const factoryHistoryEntrySchema = z.object({
    state: factoryJobStateSchema,
    at: isoTime,
    reason: z.string().max(300).nullable(),
    runId: z.string().max(64).nullable(),
})

const factoryRunSchema = z.object({
    stage: z.string().max(20),
    coworkerId: z.string().max(64),
    status: z.string().max(20),
    startedAt: isoTime,
    endedAt: isoTime.nullable(),
    tokensIn: count,
    tokensOut: count,
    cacheRead: count.optional(),
    runId: z.string().max(64).nullable(),
})

export const factoryJobSchema = z.object({
    issue: z.number().int().positive(),
    title: z.string().max(256),
    state: factoryJobStateSchema,
    enteredAt: isoTime,
    pr: z.number().int().positive().nullable(),
    round: z.number().int().min(1).max(9).nullable(),
    coworker: z.string().max(64).nullable(),
    copy: z.number().int().min(1).max(32).nullable(),
    steps: count.nullable(),
    tokensIn: count.nullable(),
    tokensOut: count.nullable(),
    parent: z.number().int().positive().nullable(),
    dependsOn: z.array(z.number().int().positive()).max(20),
    waitingOn: z.array(z.number().int().positive()).max(20).optional(),
    closedOutside: z.literal(true).optional(),
    reason: z.string().max(300).nullable(),
    history: z.array(factoryHistoryEntrySchema).max(30).optional(),
    runs: z.array(factoryRunSchema).max(12).optional(),
    department: factoryDepartmentSchema.optional(),
    departments: z.array(factoryDepartmentSchema).max(6).optional(),
})

export const factoryEpicSchema = z.object({
    issue: z.number().int().positive(),
    title: z.string().max(256),
    kind: factoryEpicKindSchema,
})

export const factoryHoldSchema = z.object({ kind: z.string().max(40), until: isoTime })

export const factoryPoolSchema = z.object({
    type: factoryWorkerTypeSchema,
    coworkers: z.array(z.object({ name: z.string().max(64), id: z.string().max(64).optional(), runs: z.number().int().min(1).max(32), out: z.number().int().min(0).max(32) })).max(20),
})

export const factoryPlanningSchema = z.object({
    parent: z.number().int().positive().nullable(),
    title: z.string().max(256),
    coworkers: z.array(z.object({ id: z.string().max(64), name: z.string().max(64), runId: z.string().max(64), startedAt: isoTime, steps: count.nullable() })).max(8),
    children: count,
    filed: count,
})

export const factoryBarWindowSchema = z.object({
    solved: count,
    solvedGreen: count,
    tokensPerIssue: z.number().min(0).nullable(),
    firstPassYield: z.number().min(0).max(1).nullable(),
    escaped: count,
    costPerIssue: z.number().min(0).nullable().optional(),
})

const factoryCostRowSchema = z.object({
    name: z.string().max(64),
    runs: count,
    tokens: count,
    units: z.number().min(0),
    unitsPerIssue: z.number().min(0).nullable(),
}).strict()

const factoryCostSchema = z.object({
    perIssue: z.number().min(0).nullable(),
    byStation: z.array(factoryCostRowSchema).max(12),
    byModel: z.array(factoryCostRowSchema).max(12),
    byThinking: z.array(factoryCostRowSchema).max(6),
    unweighed: z.array(z.string().max(64)).max(12),
    calibration: z.object({
        state: z.enum(['uncalibrated', 'calibrated']),
        unitsPerPlanPercent: z.number().min(0).nullable(),
    }).strict(),
}).strict()

const factoryMachineReadingSchema = z.object({
    name: z.string().max(64),
    value: z.union([z.number(), z.string().max(64)]).nullable(),
    reason: z.string().max(120).nullable(),
    source: z.enum(['keeper', 'factory', 'dispatcher']),
}).strict()

const factoryMachineSchema = z.object({
    fileMadeAt: isoTime.nullable(),
    fileAgeS: z.number().min(0).nullable(),
    fresh: z.boolean(),
    engine: z.enum(['running', 'down', 'unknown']),
    skippedTicks: count,
    readings: z.array(factoryMachineReadingSchema).max(200),
    housekeeping: z.array(z.object({ cmd: z.string().max(40), rc: z.number().int(), s: count }).strict()).max(10),
}).strict()

export const factoryDigestSchema = z.object({
    stations: z.array(z.object({
        station: z.string().max(20),
        queue: count,
        oldestWaitS: count,
        serviceS: z.number().min(0).nullable(),
        inUse: count,
    })).max(12),
    threads: z.array(z.object({
        parent: z.number().int().positive(),
        done: count,
        total: count,
        chain: count,
        blockedBy: z.array(z.number().int().positive()).max(20),
    })).max(50),
    anomalies: z.array(z.object({
        kind: z.enum(['past_clock', 'repeat_block', 'proof_fail_rate', 'budget_burn', 'rework']),
        issue: z.number().int().positive().nullable(),
        detail: z.string().max(200),
    })).max(50),
    measures: z.object({
        mergedPerHour: z.number().min(0),
        leadTimeS: z.number().min(0).nullable(),
        firstPassYield: z.number().min(0).max(1).nullable(),
        fixRounds: z.number().min(0).nullable(),
        blocks: z.object({ blocked: count, rejected: count, failed: count, returned: count }),
        tokensPerMerged: z.number().min(0).nullable(),
        reworkPerSolved: z.number().min(0).nullable().optional(),
        reworkUnitsPerSolved: z.number().min(0).nullable().optional(),
    }),
    bar: z.object({ day: factoryBarWindowSchema, week: factoryBarWindowSchema }).optional(),
    cost: factoryCostSchema.optional(),
    causes: z.object({
        groups: z.array(z.object({
            group: z.string().max(80),
            events: count,
            rate: z.number().min(0).nullable(),
            state: z.enum(['open', 'changed', 'kept']),
        })).max(20),
        changes: z.array(z.object({
            issue: z.number().int().positive(),
            group: z.string().max(80),
            kind: z.enum(['repo', 'instructions']),
            before: z.number().min(0).nullable(),
            after: z.number().min(0).nullable(),
            verdict: z.enum(['kept', 'revert', 'dropped', 'inconclusive']).nullable(),
            revert: z.number().int().positive().nullable(),
        })).max(20),
    }).optional(),
    issues: z.object({
        open: z.object({ P0: count, P1: count, P2: count, P3: count, none: count }).strict(),
        classifiedToday: count,
        joinedToday: count,
    }).strict().optional(),
    machine: factoryMachineSchema.optional(),
    planners: z.array(z.object({
        planner: z.string().max(64),
        cut: count,
        merged: count,
        firstPass: count,
        firstPassYield: z.number().min(0).max(1).nullable(),
        stopped: count,
        replans: count,
    })).max(20).optional(),
})

export const factoryRunStatsSchema = z.object({
    since: isoTime,
    finished: count,
    errors: count,
    avgRunS: z.number().min(0).nullable(),
}).strict()

export const factoryPlanSchema = z.object({
    weekUsedPercent: z.number().min(0).max(100).nullable(),
    weekResetsAt: isoTime.nullable(),
    signInMinutes: z.number().min(0).nullable(),
}).strict()

export const FACTORY_REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/

export const factoryProbeCodeSchema = z.enum(['bad_path', 'no_root', 'outside_root', 'not_found', 'not_git', 'no_github_remote', 'bad_root', 'unknown'])

export const factoryProjectsSchema = z.object({
    repos: z.array(z.string().max(201)).max(300),
    ready: z.array(z.object({
        repo: z.string().max(201),
        passed: z.boolean(),
        lines: z.array(z.object({ name: z.string().max(40), ok: z.boolean(), why: z.string().max(500) })).max(20),
        at: isoTime,
    })).max(20),
    probes: z.array(z.object({
        path: z.string().max(4096),
        ok: z.boolean(),
        code: z.union([factoryProbeCodeSchema, z.literal('')]).catch('unknown'),
        message: z.string().max(200),
        repo: z.string().max(201),
    })).max(10),
    owners: z.array(z.string().max(100)).max(20).optional(),
    items: z.array(factoryProjectItemSchema).max(1000).optional(),
})

export const FACTORY_CONTROL_STATES = ['RUNNING', 'PAUSED', 'DRAINING', 'STOPPED'] as const
export const FACTORY_CONTROL_DEFAULT = 'PAUSED'
export const FACTORY_WIRE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/
export const FACTORY_CONNECTIONS_OFF_MAX = 50
export const FACTORY_ORDER_KINDS = ['issue', 'all_issues', 'feature', 'bug'] as const
export const FACTORY_ORDER_ISSUES_MAX = 200
export const FACTORY_ORDER_TEXT_MAX = 4000
export const FACTORY_QUEUE_CLEAR_MAX = 500
export const FACTORY_QUEUE_CLEAR_WAIT_S = 180
export const FACTORY_MAX_GHOSTS_FALLBACK = 32
export const FACTORY_POOL_DEFAULT = 1
export const FACTORY_SEATS_DEFAULT = 1
export const FACTORY_STATIONS_MAX = 20

export const factoryControlStateSchema = z.enum(FACTORY_CONTROL_STATES)
export const factoryOrderKindSchema = z.enum(FACTORY_ORDER_KINDS)

const issueNumber = z.number().int().positive()
const wireText = z.string().max(200).nullable()

export const factoryControlSchema = z.object({
    state: factoryControlStateSchema,
    by: wireText,
    at: wireText,
    applied_request_id: z.string().datetime({ offset: true }).nullish().catch(null),
})

export const factoryProvidersSchema = z.object({
    off: z.array(z.string().max(64)).max(FACTORY_CONNECTIONS_OFF_MAX),
    enabled: z.array(z.string().max(64)).max(200),
})

const seat = z.number().int().min(1)

export const factoryThrottleSchema = z.object({
    max_ghosts: seat.optional().catch(undefined),
    ghosts_running: count.optional().catch(undefined),
    max_ghosts_ceiling: count.optional().catch(undefined),
    stations: z.record(z.string().max(64), z.object({ max: seat.optional().catch(undefined), running: count.optional().catch(undefined) }))
        .refine(stations => Object.keys(stations).length <= FACTORY_STATIONS_MAX)
        .optional().catch(undefined),
})

export const factoryStationSeatsSchema = z.record(z.string().max(64), seat.catch(FACTORY_POOL_DEFAULT))

export const factoryWorkOrderReportSchema = z.object({
    id: z.string().max(64).nullable(),
    repo: z.string().max(201).nullable(),
    kind: factoryOrderKindSchema.nullable().catch(null),
    issues: z.array(issueNumber).max(FACTORY_ORDER_ISSUES_MAX),
    text: z.string().max(FACTORY_ORDER_TEXT_MAX).nullable(),
    by: wireText,
    at: wireText,
    current: issueNumber.nullable(),
    done: z.array(issueNumber).max(FACTORY_ORDER_ISSUES_MAX),
    skipped: z.array(issueNumber).max(FACTORY_ORDER_ISSUES_MAX),
    halted: issueNumber.nullable(),
    wait: z.string().max(300).nullable(),
})

export const factoryQueueClearReportSchema = z.object({
    id: z.string().max(64),
    repo: z.string().max(201),
    outcome: z.enum(['cleared', 'wrong_project', 'expired']).default('cleared'),
    cleared: z.array(issueNumber).max(FACTORY_QUEUE_CLEAR_MAX),
    kept: z.array(issueNumber).max(FACTORY_QUEUE_CLEAR_MAX),
    at: wireText,
})
export const factorySnapshotSchema = z.object({
    version: z.literal(1),
    madeAt: isoTime,
    beat: count,
    repo: z.string().max(200),
    jobs: z.array(factoryJobSchema).max(300),
    epics: z.array(factoryEpicSchema).max(50).optional(),
    planning: z.array(factoryPlanningSchema).max(5).optional(),
    digest: factoryDigestSchema.optional(),
    runStats: factoryRunStatsSchema.optional(),
    plan: factoryPlanSchema.optional(),
    machine: factoryMachineSchema.optional(),
    holds: z.array(factoryHoldSchema).max(10),
    pools: z.array(factoryPoolSchema).max(8),
    endedToday: z.object({ merged: count, rejected: count, blocked: count, failed: count, returned: count }),
    finishing: z.array(z.object({ repo: z.string().max(201), jobs: count })).max(10).optional().catch(undefined),
    projects: factoryProjectsSchema.optional().catch(undefined),
    control: factoryControlSchema.optional().catch(undefined),
    providers: factoryProvidersSchema.optional().catch(undefined),
    work_order: factoryWorkOrderReportSchema.optional().catch(undefined),
    queue_clear: factoryQueueClearReportSchema.optional().catch(undefined),
    throttle: factoryThrottleSchema.optional().catch(undefined),
})

export function factoryStationNames(snapshot: FactorySnapshot | null | undefined): string[] {
    const reported = Object.keys(snapshot?.throttle?.stations ?? {})
    return reported.length > 0 ? reported : [...new Set(snapshot?.pools.map(p => p.type) ?? [])]
}

export const factoryGhostCeiling = (snapshot: FactorySnapshot | null | undefined): number =>
    snapshot?.throttle?.max_ghosts_ceiling ?? FACTORY_MAX_GHOSTS_FALLBACK

export const FACTORY_SNAPSHOT_MAX_BYTES = 256 * 1024

export type FactoryJobState = z.infer<typeof factoryJobStateSchema>
export type FactoryWorkerType = z.infer<typeof factoryWorkerTypeSchema>
export type FactoryDepartment = z.infer<typeof factoryDepartmentSchema>
export type FactoryEpicKind = z.infer<typeof factoryEpicKindSchema>
export type FactoryEpic = z.infer<typeof factoryEpicSchema>
export type FactoryJob = z.infer<typeof factoryJobSchema>
export type FactoryPlanning = z.infer<typeof factoryPlanningSchema>
export type FactoryHold = z.infer<typeof factoryHoldSchema>
export type FactoryPool = z.infer<typeof factoryPoolSchema>
export type FactoryRunStats = z.infer<typeof factoryRunStatsSchema>
export type FactoryPlan = z.infer<typeof factoryPlanSchema>
export type FactoryMachineReading = z.infer<typeof factoryMachineReadingSchema>
export type FactoryMachine = z.infer<typeof factoryMachineSchema>
export type FactorySnapshot = z.infer<typeof factorySnapshotSchema>
export type FactoryProjects = z.infer<typeof factoryProjectsSchema>
export type FactoryProbeCode = z.infer<typeof factoryProbeCodeSchema>
export type FactoryControlState = z.infer<typeof factoryControlStateSchema>
export type FactoryOrderKind = z.infer<typeof factoryOrderKindSchema>
export type FactoryThrottle = z.infer<typeof factoryThrottleSchema>
