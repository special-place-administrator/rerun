import { runSandboxSelftest, sandboxStatus } from '../../sandbox/selftest.js'

export async function sandboxSelftestCommand(): Promise<void> {
    const { output } = await runSandboxSelftest()
    process.stdout.write(output.map(line => `${line}\n`).join(''))
    const status = sandboxStatus()
    if (status.available) {
        process.stdout.write('sandbox: available\n')
        return
    }
    process.stdout.write(`sandbox: unavailable: ${status.reason}\n`)
    process.exitCode = 1
}
