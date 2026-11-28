import { z } from 'zod'
import { runGoalRecordSchema } from './run-goal.js'

export const runStatusSchema = z.enum(['running', 'done', 'error', 'cancelled'])

export const runSchema = z.object({
    id: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
    status: runStatusSchema,
    stepCount: z.number(),
    usageJson: z.string().nullable(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    triggerSource: z.string().nullable(),
    triggerSlug: z.string().nullable(),
    costMicros: z.number().nullable(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    cachedInputTokens: z.number().nullable(),
    reasoningTokens: z.number().nullable(),
    totalTokens: z.number().nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    error: z.string().nullable(),
    errorCode: z.string().nullable().optional(),
    initiatorAgentId: z.string().nullable().optional(),
    initiatorRunId: z.string().nullable().optional(),
    initiatorSessionId: z.string().nullable().optional(),
    initiatorUserId: z.string().nullable().optional(),
    jobRef: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    copyIndex: z.number().int().nullable().optional(),
    goal: runGoalRecordSchema.nullable().optional(),
    compactions: z.number().int().nullable().optional(),
    compactSummaryChars: z.number().int().nullable().optional(),
    compactAtTokens: z.number().int().nullable().optional(),
    handoverPath: z.string().nullable().optional(),
})
export type Run = z.infer<typeof runSchema>

export const runsListSchema = z.object({ runs: z.array(runSchema) })

export const runDetailSchema = runSchema.extend({ output: z.string().nullable().optional() })
export type RunDetail = z.infer<typeof runDetailSchema>

export const runStepSchema = z.object({
    id: z.string(),
    runId: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
    stepNumber: z.number(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    finishReason: z.string().nullable(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    cachedInputTokens: z.number().nullable(),
    reasoningTokens: z.number().nullable(),
    totalTokens: z.number().nullable(),
    cacheWriteTokens: z.number().nullable().optional(),
    costMicros: z.number().nullable().optional(),
    toolCallCount: z.number(),
    textLength: z.number(),
    durationMs: z.number().nullable(),
    createdAt: z.string(),
})
export type RunStep = z.infer<typeof runStepSchema>

export const runStepsListSchema = z.object({ steps: z.array(runStepSchema) })
export type RunStepsList = z.infer<typeof runStepsListSchema>

export const toolCallSchema = z.object({
    id: z.string(),
    runId: z.string(),
    agentId: z.string(),
    sessionId: z.string(),
    stepNumber: z.number(),
    toolCallId: z.string().nullable(),
    toolName: z.string(),
    inputJson: z.string().nullable(),
    resultJson: z.string().nullable(),
    isError: z.number(),
    durationMs: z.number().nullable(),
    createdAt: z.string(),
})
export type ToolCall = z.infer<typeof toolCallSchema>

export const toolCallsListSchema = z.object({ tools: z.array(toolCallSchema) })
export type ToolCallsList = z.infer<typeof toolCallsListSchema>
