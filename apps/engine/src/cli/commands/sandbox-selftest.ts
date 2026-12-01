import { runSandboxSelftest } from '../../sandbox/selftest.js'

export async function sandboxSelftestCommand(): Promise<void> {
    const result = await runSandboxSelftest()
    process.stdout.write(result.output.map(line => `${line}\n`).join(''))
    if (result.passed) {
        process.stdout.write('sandbox: available\n')
        return
    }
    process.stdout.write(`sandbox: unavailable: ${result.reason}\n`)
    process.exitCode = 1
}
