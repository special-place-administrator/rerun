import { z } from 'zod'

export const SANDBOX_UNAVAILABLE = 'SANDBOX_UNAVAILABLE'

export const sandboxReasonSchema = z.enum(['selftest_pending', 'selftest_running', 'launcher_missing', 'launcher_refused', 'selftest_failed', 'coworker_absent', 'permissions_not_prepared', 'secrets_visible', 'data_dir_unsupported'])
export type SandboxReason = z.infer<typeof sandboxReasonSchema>

export const sandboxStatusSchema = z.union([
    z.object({ available: z.literal(true), checkedAt: z.string() }).strict(),
    z.object({ available: z.literal(false), code: z.enum(['selftest_pending', 'selftest_running']), reason: z.string(), checkedAt: z.null() }).strict(),
    z.object({ available: z.literal(false), code: sandboxReasonSchema.exclude(['selftest_pending', 'selftest_running']), reason: z.string(), checkedAt: z.string() }).strict(),
])
export type SandboxStatus = z.infer<typeof sandboxStatusSchema>
