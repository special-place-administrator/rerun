import { spawn, type StdioOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, chown, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { COWORKER_GID, engineUid } from '../datadir/coworker-user.js'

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
    env?: Record<string, string>
    refusal?: { stderrPrefix: string; forbiddenLine: string }
}

const PROBE_PATH = '/usr/local/libexec/mw-sbx-probe'
const LAUNCHER_PATH = '/usr/local/libexec/mw-sbx'
const VERIFY_PATH = '/usr/local/libexec/mw-sbx-verify'
const ECHO_PATH = '/bin/echo'
const VERIFY_REFUSAL_PREFIX = 'mw-sbx: refused: verify: '
const SWAP_OK_MARKER = 'MW-SWAP-OK'
const SWAP_RAN_MARKER = 'MW-SWAP-RAN'
const BIND_FD_UNSUPPORTED = /^bwrap: Unknown option --(ro-)?bind-fd/
const STEP_TIMEOUT_SECONDS = 15
const MS_PER_SECOND = 1000
const STEP_TIMEOUT_MS = STEP_TIMEOUT_SECONDS * MS_PER_SECOND
const LAUNCHER_REFUSED_EXIT_CODE = 125
const REFUSAL_PREFIX = 'mw-sbx: refused: '
const PROBE_FAIL_PREFIX = 'mw-sbx-probe: FAIL '
const EGRESS_ROOT = '/run/mw-sbx'
const EGRESS_SOCKET_NAME = 'egress.sock'
const EGRESS_DIR_MODE = 0o750
const EGRESS_SOCKET_MODE = 0o660
const SELFTEST_SUFFIX_BYTES = 8
const WORK_ROOT = '/data/work'
const WT_ROOT = join(WORK_ROOT, 'wt')
const WT_PARENT_MODE = 0o750
const WT_DIR_MODE = 0o770
const WT_FILE_MODE = 0o660
const GIT_CONFIG_CONTENT = '[core]\n'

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
    env: { LD_PRELOAD: '/nonexistent.so' },
}

function socketStep(dir: string, socketPath: string): Step {
    return {
        name: 'the unix socket step',
        prefix: 'socket',
        command: LAUNCHER_PATH,
        args: ['--', PROBE_PATH, '--connect', socketPath],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: 'mw-sbx-probe: PASS connect',
        env: { MW_SBX_SPEC: `ro ${dir}` },
    }
}

function gitWorktreeStep(wt: string): Step {
    return {
        name: 'the git worktree step',
        prefix: 'gitwt',
        command: LAUNCHER_PATH,
        args: ['--', PROBE_PATH, '--git-wt', wt],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: 'mw-sbx-probe: PASS git-wt',
        env: { MW_SBX_SPEC: `rw ${wt}\nrw ${wt}/.git\nro ${wt}/.git/config\ncwd ${wt}` },
    }
}

type SwapCase = { name: string; flag: 'ro' | 'rw'; id: string; dest: string; refused: boolean }

function swapStep(wt: string, swap: SwapCase): Step {
    const marker = swap.refused ? SWAP_RAN_MARKER : SWAP_OK_MARKER
    return {
        name: `the swapped dest step (${swap.name})`,
        prefix: 'swap',
        command: LAUNCHER_PATH,
        args: ['--', VERIFY_PATH, '1', swap.flag, swap.id, swap.dest, '--', ECHO_PATH, marker],
        stdio: ['ignore', 'pipe', 'pipe'],
        passLine: marker,
        env: { MW_SBX_SPEC: `rw ${wt}` },
        refusal: swap.refused ? { stderrPrefix: VERIFY_REFUSAL_PREFIX, forbiddenLine: marker } : undefined,
    }
}

function splitLines(text: string): string[] {
    return text.split('\n').filter(line => line.length > 0)
}

function runStep(step: Step): Promise<StepResult> {
    return new Promise(resolve => {
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const child = spawn(step.command, step.args, { stdio: step.stdio, env: { PATH: '/usr/bin:/bin', ...step.env } })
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
    if (step.refusal) {
        const { stderrPrefix, forbiddenLine } = step.refusal
        return !result.spawnError && !result.timedOut && result.code === LAUNCHER_REFUSED_EXIT_CODE
            && result.stderr.some(line => line.startsWith(stderrPrefix)) && !result.stdout.includes(forbiddenLine)
    }
    return !result.spawnError && !result.timedOut && result.code === 0 && result.stdout.includes(step.passLine)
}

function failureReason(step: Step, result: StepResult): string {
    if (result.spawnError) {
        if (result.spawnError.code === 'ENOENT') return 'the launcher is not installed'
        return `${step.name} could not start: ${result.spawnError.message}`
    }
    if (result.timedOut) return `${step.name} timed out after ${STEP_TIMEOUT_SECONDS} s`
    const bindFd = result.stderr.find(line => BIND_FD_UNSUPPORTED.test(line))
    if (bindFd) return `the image's bwrap does not support --bind-fd: ${bindFd}`
    if (step.refusal) return `${step.name} was not refused by the verifier: exit ${result.code ?? result.signal}: ${result.stderr.at(-1) ?? 'no stderr output'}`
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

function failureCode(step: Step, result: StepResult): SelftestFailureCode {
    if (result.spawnError?.code === 'ENOENT') return 'launcher_missing'
    if (result.code === LAUNCHER_REFUSED_EXIT_CODE && !step.refusal) return 'launcher_refused'
    return 'selftest_failed'
}

function stepResult(step: Step, result: StepResult, output: string[]): SelftestResult {
    return stepPassed(step, result) ? { passed: true, output } : { passed: false, code: failureCode(step, result), reason: failureReason(step, result), output }
}

function errnoCode(err: unknown): string {
    return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : 'unknown error'
}

function setupFailed(reason: string, err: unknown): SelftestResult {
    return { passed: false, code: 'selftest_failed', reason: `${reason} (${errnoCode(err)})`, output: [] }
}

function listen(socketPath: string): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createServer(connection => {
            connection.once('error', () => connection.destroy())
            connection.end('k')
        })
        server.once('error', reject)
        server.listen(socketPath, () => resolve(server))
    })
}

async function runSocketStep(): Promise<SelftestResult> {
    const dir = join(EGRESS_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    const socketPath = join(dir, EGRESS_SOCKET_NAME)
    let server: Server | undefined
    try {
        try {
            const uid = engineUid()
            await mkdir(dir, { mode: EGRESS_DIR_MODE })
            await chmod(dir, EGRESS_DIR_MODE)
            await chown(dir, uid, COWORKER_GID)
            server = await listen(socketPath)
            await chmod(socketPath, EGRESS_SOCKET_MODE)
            await chown(socketPath, uid, COWORKER_GID)
        } catch (err) {
            return setupFailed('the egress socket dir is not usable', err)
        }
        const step = socketStep(dir, socketPath)
        const result = await runStep(step)
        return stepResult(step, result, outputOf(step, result))
    } finally {
        server?.close()
        await rm(dir, { recursive: true, force: true })
    }
}

async function setCoworkerGroup(path: string, mode: number, uid: number): Promise<void> {
    await chmod(path, mode)
    await chown(path, uid, COWORKER_GID)
}

async function ensureWorkParent(path: string, uid: number): Promise<void> {
    try {
        await mkdir(path, { mode: WT_PARENT_MODE })
    } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return
        throw err
    }
    await setCoworkerGroup(path, WT_PARENT_MODE, uid)
}

async function prepareGitWorktree(wt: string): Promise<void> {
    const uid = engineUid()
    await ensureWorkParent(WORK_ROOT, uid)
    await ensureWorkParent(WT_ROOT, uid)
    const gitDir = join(wt, '.git')
    const config = join(gitDir, 'config')
    await mkdir(wt, { mode: WT_DIR_MODE })
    await setCoworkerGroup(wt, WT_DIR_MODE, uid)
    await mkdir(gitDir, { mode: WT_DIR_MODE })
    await setCoworkerGroup(gitDir, WT_DIR_MODE, uid)
    await writeFile(config, GIT_CONFIG_CONTENT, { mode: WT_FILE_MODE, flag: 'wx' })
    await setCoworkerGroup(config, WT_FILE_MODE, uid)
}

async function runGitWorktreeStep(): Promise<SelftestResult> {
    const wt = join(WT_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    try {
        try {
            await prepareGitWorktree(wt)
        } catch (err) {
            return setupFailed('the git worktree selftest dir could not be prepared', err)
        }
        const step = gitWorktreeStep(wt)
        const result = await runStep(step)
        return stepResult(step, result, outputOf(step, result))
    } finally {
        await rm(wt, { recursive: true, force: true })
    }
}

async function prepareSwapWorktree(wt: string): Promise<void> {
    const uid = engineUid()
    await ensureWorkParent(WORK_ROOT, uid)
    await ensureWorkParent(WT_ROOT, uid)
    await mkdir(wt, { mode: WT_DIR_MODE })
    await setCoworkerGroup(wt, WT_DIR_MODE, uid)
    await mkdir(join(wt, 'real'), { mode: WT_DIR_MODE })
    await setCoworkerGroup(join(wt, 'real'), WT_DIR_MODE, uid)
    await symlink('real', join(wt, 'link'))
}

async function swapCases(wt: string): Promise<SwapCase[]> {
    const seg = await stat(wt, { bigint: true })
    const real = await stat(join(wt, 'real'), { bigint: true })
    const segId = `${seg.dev}:${seg.ino}`
    const realId = `${real.dev}:${real.ino}`
    return [
        { name: 'control', flag: 'rw', id: segId, dest: wt, refused: false },
        { name: 'swapped inode', flag: 'rw', id: `${seg.dev}:${seg.ino + 1n}`, dest: wt, refused: true },
        { name: 'symlink dest', flag: 'rw', id: realId, dest: join(wt, 'link'), refused: true },
        { name: 'not a mount root', flag: 'rw', id: realId, dest: join(wt, 'real'), refused: true },
        { name: 'rw mount checked as ro', flag: 'ro', id: segId, dest: wt, refused: true },
    ]
}

async function runSwapStep(): Promise<SelftestResult> {
    const wt = join(WT_ROOT, `selftest-${process.pid}-${randomBytes(SELFTEST_SUFFIX_BYTES).toString('hex')}`)
    try {
        let cases: SwapCase[]
        try {
            await prepareSwapWorktree(wt)
            cases = await swapCases(wt)
        } catch (err) {
            return setupFailed('the swapped dest selftest dir could not be prepared', err)
        }
        const output: string[] = []
        for (const swap of cases) {
            const step = swapStep(wt, swap)
            const result = await runStep(step)
            output.push(...outputOf(step, result))
            if (!stepPassed(step, result)) return stepResult(step, result, output)
        }
        return { passed: true, output }
    } finally {
        await rm(wt, { recursive: true, force: true })
    }
}

export async function runSandboxSelftest(): Promise<SelftestResult> {
    try {
        const outer = await runStep(OUTER_STEP)
        const outerOutput = outputOf(OUTER_STEP, outer)
        if (!stepPassed(OUTER_STEP, outer)) return stepResult(OUTER_STEP, outer, outerOutput)
        const inner = await runStep(INNER_STEP)
        const innerOutput = [...outerOutput, ...outputOf(INNER_STEP, inner)]
        if (!stepPassed(INNER_STEP, inner)) return stepResult(INNER_STEP, inner, innerOutput)
        const socket = await runSocketStep()
        const socketOutput = [...innerOutput, ...socket.output]
        if (!socket.passed) return { ...socket, output: socketOutput }
        const gitWorktree = await runGitWorktreeStep()
        const gitWorktreeOutput = [...socketOutput, ...gitWorktree.output]
        if (!gitWorktree.passed) return { ...gitWorktree, output: gitWorktreeOutput }
        const swap = await runSwapStep()
        return { ...swap, output: [...gitWorktreeOutput, ...swap.output] }
    } catch (err) {
        return { passed: false, code: 'selftest_failed', reason: err instanceof Error ? err.message : String(err), output: [] }
    }
}
