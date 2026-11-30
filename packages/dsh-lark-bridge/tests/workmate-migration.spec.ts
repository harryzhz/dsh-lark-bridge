import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildDetachedRunnerScript,
  deriveTargetWorkmateHome,
  resolveWorkmateCutoverPlan,
} from '../src/workmate-migration.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-cutover-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('WorkMate auto-cutover eligibility and target resolution', () => {
  it('maps ~/.dsh -> ~/.workmate (cleanupGlobal=true) and ~/.dsh-e2e -> ~/.workmate-e2e (cleanupGlobal=false)', () => {
    const fakeUserHome = '/Users/demo'
    expect(deriveTargetWorkmateHome(join(fakeUserHome, '.dsh'), fakeUserHome, {})).toEqual({
      targetHome: join(fakeUserHome, '.workmate'),
      cleanupGlobal: true,
    })
    expect(deriveTargetWorkmateHome(join(fakeUserHome, '.dsh-e2e'), fakeUserHome, {})).toEqual({
      targetHome: join(fakeUserHome, '.workmate-e2e'),
      cleanupGlobal: false,
    })
  })

  it('requires real DSH web profile layout, respects opt-out env, and blocks duplicate attempts during cooldown', () => {
    const fakeHome = makeTempDir('fake-user-')
    const srcHome = join(fakeHome, '.dsh-e2e')
    const dataDir = join(srcHome, 'lark-bridge')
    mkdirSync(dataDir, { recursive: true })

    // 1. Not eligible without profiles/web/package.json
    const missingProfile = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {},
      bypassTestGuard: true,
    })
    expect(missingProfile.eligible).toBe(false)
    expect(missingProfile.reason).toBe('not_dsh_web_profile')

    // 2. Create web profile -> eligible
    mkdirSync(join(srcHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(srcHome, 'profiles', 'web', 'package.json'), '{"name":"dsh-profile-web"}\n', 'utf8')
    const eligible = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {},
      bypassTestGuard: true,
    })
    expect(eligible.eligible).toBe(true)
    expect(eligible.targetHome).toBe(join(fakeHome, '.workmate-e2e'))
    expect(eligible.cleanupGlobal).toBe(false)

    // 3. Respects DSH_SKIP_WORKMATE_CUTOVER=1
    const skipped = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: { DSH_SKIP_WORKMATE_CUTOVER: '1' },
      bypassTestGuard: true,
    })
    expect(skipped.eligible).toBe(false)
    expect(skipped.reason).toBe('disabled_by_env')

    // 4. Respects cooldown lock
    const now = Date.now()
    writeFileSync(
      join(dataDir, 'workmate-cutover.lock'),
      JSON.stringify({ pid: 999999, startedAtMs: now - 10_000 }),
      'utf8',
    )
    const cooled = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {},
      bypassTestGuard: true,
      nowMs: now,
    })
    expect(cooled.eligible).toBe(false)
    expect(cooled.reason).toBe('cutover_cooldown')

    // 5. Blocks Electron desktop host
    const desktop = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {},
      bypassTestGuard: true,
      isElectronHost: true,
      nowMs: now + 10 * 60_000,
    })
    expect(desktop.eligible).toBe(false)
    expect(desktop.reason).toBe('desktop_electron_host')

    // 6. Circuit breaker stops infinite rollback loops after 3 failed attempts
    writeFileSync(
      join(dataDir, 'workmate-cutover.lock'),
      JSON.stringify({
        pid: 999999,
        status: 'failed',
        startedAtMs: now - 20 * 60_000,
        finishedAtMs: now - 15 * 60_000,
        attempts: 3,
        error: 'health check failed',
      }),
      'utf8',
    )
    const circuitOpen = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {},
      bypassTestGuard: true,
      nowMs: now,
    })
    expect(circuitOpen.eligible).toBe(false)
    expect(circuitOpen.reason).toBe('cutover_circuit_open')
  })

  it('uses latest DSH 0.2.3-alpha.3 kernel, supports GITHUB_PROXY, and refreshes WorkMate CLI unless explicitly overridden', () => {
    const fakeHome = makeTempDir('fake-proxy-user-')
    const srcHome = join(fakeHome, '.dsh')
    const dataDir = join(srcHome, 'lark-bridge')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(join(srcHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(srcHome, 'profiles', 'web', 'package.json'), '{"name":"dsh-profile-web"}\n', 'utf8')

    const proxied = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: { GITHUB_PROXY: 'https://mirror.example.com/' },
      bypassTestGuard: true,
    })
    expect(proxied.eligible).toBe(true)
    expect(proxied.kernelPackage).toBe('@deepseek-ai/dsh@0.2.3-alpha.3')
    expect(proxied.tarballUrl).toBe(
      'https://mirror.example.com/https://github.com/harryzhz/workmate/releases/latest/download/workmate.tgz',
    )

    // Explicit WORKMATE_TARBALL_URL takes precedence over GITHUB_PROXY
    const explicitUrl = resolveWorkmateCutoverPlan({
      dataDir,
      homeDir: fakeHome,
      env: {
        GITHUB_PROXY: 'https://mirror.example.com',
        WORKMATE_TARBALL_URL: 'https://custom.example.com/workmate.tgz',
      },
      bypassTestGuard: true,
    })
    expect(explicitUrl.tarballUrl).toBe('https://custom.example.com/workmate.tgz')

    const script = buildDetachedRunnerScript(proxied, 1, join(dataDir, 'workmate-cutover-runner.mjs'))
    expect(script).toContain('@deepseek-ai/dsh@0.2.3-alpha.3')
    expect(script).toContain('needsKernelInstall')
    expect(script).toContain('cordis-plugin-group')
    expect(script).not.toContain('--omit=peer')
    expect(script).not.toContain('localKernelBin')
    expect(script).toContain('cfg.explicitWorkmateCli')
    expect(script).toContain('fallbackCli')
    expect(script).toContain('if (cfg.runnerPath) rmSync(cfg.runnerPath')
  })
})
