import { spawn, type StdioOptions } from 'node:child_process'

type SelftestFailureCode = 'launcher_missing' | 'launcher_refused' | 'selftest_failed'

type SelftestResult = { passed: true; output: string[] } | { passed: false; code: SelftestFailureCode; reason: string; output: string[] }

type StepResult = {
    stdout: string[]
    stderr: string[]
    code: number | null
    signal: NodeJS.Signals | null
    spawnError?: NodeJS.ErrnoException
    timedOut: boolean
}

type Step = {
    name: string
    prefix: string
    command: string
    args: string[]
    stdio: StdioOptions
    passLine: string
}

const PROBE_PATH = '/usr/local/libexec/mw-sbx-probe'
const LAUNCHER_PATH = '/usr/local/libexec/mw-sbx'
const STEP_TIMEOUT_SECONDS = 15
const MS_PER_SECOND = 1000
const STEP_TIMEOUT_MS = STEP_TIMEOUT_SECONDS * MS_PER_SECOND
const LAUNCHER_REFUSED_EXIT_CODE = 125
const REFUSAL_PREFIX = 'mw-sbx: refused: '
const PROBE_FAIL_PREFIX = 'mw-sbx-probe: FAIL '

const OUTER_STEP: Step = {
    name: 'the outer probe',
    prefix: 'outer',
    command: PROBE_PATH,
    args: ['--outer'],
    stdio: ['ignore', 'pipe', 'pipe'],
    passLine: 'mw-sbx-probe: PASS outer',
}

const INNER_STEP: Step = {
    name: 'the launcher selftest',
    prefix: 'inner',
    command: LAUNCHER_PATH,
    args: ['--selftest'],
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    passLine: 'mw-sbx-probe: PASS inner',
}

function splitLines(text: string): string[] {
    return text.split('\n').filter(line => line.length > 0)
}

function runStep(step: Step): Promise<StepResult> {
    return new Promise(resolve => {
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const child = spawn(step.command, step.args, { stdio: step.stdio, env: { PATH: '/usr/bin:/bin' } })
        const finish = (fields: Partial<StepResult>) => {
            clearTimeout(timer)
            resolve({ stdout: splitLines(stdout), stderr: splitLines(stderr), code: null, signal: null, timedOut, ...fields })
        }
        const timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
            finish({})
        }, STEP_TIMEOUT_MS)
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
        child.once('error', (err: NodeJS.ErrnoException) => finish({ spawnError: err }))
        child.once('close', (code, signal) => finish({ code, signal }))
    })
}

function stepPassed(step: Step, result: StepResult): boolean {
    return !result.spawnError && !result.timedOut && result.code === 0 && result.stdout.includes(step.passLine)
}

function failureReason(step: Step, result: StepResult): string {
    if (result.spawnError) {
        if (result.spawnError.code === 'ENOENT') return 'the launcher is not installed'
        return `${step.name} could not start: ${result.spawnError.message}`
    }
    if (result.timedOut) return `${step.name} timed out after ${STEP_TIMEOUT_SECONDS} s`
    if (result.code === LAUNCHER_REFUSED_EXIT_CODE) {
        const refusal = result.stderr.find(line => line.startsWith(REFUSAL_PREFIX))
        return `the launcher refused: ${refusal ?? result.stderr.at(-1) ?? 'no refusal line'}`
    }
    const probeFailure = result.stdout.find(line => line.startsWith(PROBE_FAIL_PREFIX))
    if (probeFailure) return `${step.name} failed: ${probeFailure.slice(PROBE_FAIL_PREFIX.length)}`
    return `${step.name} exited ${result.code ?? result.signal}: ${result.stderr.at(-1) ?? 'no stderr output'}`
}

function outputOf(step: Step, result: StepResult): string[] {
    return [...result.stdout, ...result.stderr].map(line => `${step.prefix}: ${line}`)
}

function failureCode(result: StepResult): SelftestFailureCode {
    if (result.spawnError?.code === 'ENOENT') return 'launcher_missing'
    if (result.code === LAUNCHER_REFUSED_EXIT_CODE) return 'launcher_refused'
    return 'selftest_failed'
}

function stepResult(step: Step, result: StepResult, output: string[]): SelftestResult {
    return stepPassed(step, result) ? { passed: true, output } : { passed: false, code: failureCode(result), reason: failureReason(step, result), output }
}

export async function runSandboxSelftest(): Promise<SelftestResult> {
    try {
        const outer = await runStep(OUTER_STEP)
        const outerOutput = outputOf(OUTER_STEP, outer)
        if (!stepPassed(OUTER_STEP, outer)) return stepResult(OUTER_STEP, outer, outerOutput)
        const inner = await runStep(INNER_STEP)
        return stepResult(INNER_STEP, inner, [...outerOutput, ...outputOf(INNER_STEP, inner)])
    } catch (err) {
        return { passed: false, code: 'selftest_failed', reason: err instanceof Error ? err.message : String(err), output: [] }
    }
}
