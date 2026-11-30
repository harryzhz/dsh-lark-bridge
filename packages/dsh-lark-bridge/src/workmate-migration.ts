import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const CUTOVER_LOCK_FILENAME = 'workmate-cutover.lock'
const CUTOVER_LOG_FILENAME = 'workmate-cutover.log'
const CUTOVER_RUNNER_FILENAME = 'workmate-cutover-runner.mjs'
const CUTOVER_COOLDOWN_MS = 5 * 60_000
const CUTOVER_CIRCUIT_WINDOW_MS = 24 * 60 * 60_000
const MAX_CUTOVER_ATTEMPTS = 3
const DEFAULT_KERNEL_PACKAGE = '@deepseek-ai/dsh@0.2.3-alpha.3'
const DEFAULT_WORKMATE_TARBALL_URL =
  'https://github.com/harryzhz/workmate/releases/latest/download/workmate.tgz'

export interface WorkmateCutoverPlan {
  readonly eligible: boolean
  readonly reason?: string
  readonly sourceHome: string
  readonly targetHome: string
  readonly cleanupGlobal: boolean
  readonly explicitWorkmateCli?: string
  readonly existingWorkmateCli?: string
  readonly kernelPackage: string
  readonly tarballUrl: string
  readonly installDir: string
  readonly logFile: string
  readonly lockFile: string
  readonly attempts: number
}

export interface ResolveCutoverPlanOptions {
  readonly dataDir: string
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly bypassTestGuard?: boolean
  readonly isElectronHost?: boolean
  readonly nowMs?: number
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function deriveTargetWorkmateHome(
  sourceHome: string,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { readonly targetHome: string; readonly cleanupGlobal: boolean } {
  const resolvedSource = resolve(sourceHome)
  const defaultDshHome = resolve(homeDir, '.dsh')
  const explicitTarget = env.WORKMATE_CUTOVER_TARGET_HOME?.trim()
  const explicitCleanup = env.WORKMATE_CUTOVER_CLEANUP_GLOBAL?.trim()

  if (resolvedSource === defaultDshHome) {
    return {
      targetHome: explicitTarget ? resolve(explicitTarget) : resolve(homeDir, '.workmate'),
      cleanupGlobal: explicitCleanup ? explicitCleanup === '1' : true,
    }
  }

  const base = basename(resolvedSource)
  if (base === '.dsh-e2e') {
    return {
      targetHome: explicitTarget
        ? resolve(explicitTarget)
        : resolve(dirname(resolvedSource), '.workmate-e2e'),
      cleanupGlobal: explicitCleanup === '1',
    }
  }

  return {
    targetHome: explicitTarget ? resolve(explicitTarget) : `${resolvedSource}-workmate`,
    cleanupGlobal: explicitCleanup === '1',
  }
}

export function resolveExistingWorkmateCli(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const override = env.WORKMATE_CUTOVER_CLI?.trim()
  if (override && existsSync(override)) return resolve(override)

  const candidates = [
    join(homeDir, '.local', 'share', 'workmate', 'node_modules', '@harryzhz', 'workmate', 'dist', 'workmate.mjs'),
    join(homeDir, '.local', 'bin', 'workmate'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

interface CutoverLockRecord {
  pid?: number
  status?: string
  startedAtMs?: number
  finishedAtMs?: number
  attempts?: number
}

function applyGithubProxy(url: string, env: NodeJS.ProcessEnv): string {
  const proxy = env.GITHUB_PROXY?.trim().replace(/\/+$/, '')
  if (!proxy) return url
  return `${proxy}/${url}`
}

export function resolveWorkmateCutoverPlan(options: ResolveCutoverPlanOptions): WorkmateCutoverPlan {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const nowMs = options.nowMs ?? Date.now()
  const resolvedDataDir = resolve(options.dataDir)
  const sourceHome = dirname(resolvedDataDir)
  const { targetHome, cleanupGlobal } = deriveTargetWorkmateHome(sourceHome, homeDir, env)
  const logFile = join(resolvedDataDir, CUTOVER_LOG_FILENAME)
  const lockFile = join(resolvedDataDir, CUTOVER_LOCK_FILENAME)
  const overrideCli = env.WORKMATE_CUTOVER_CLI?.trim()
  const explicitWorkmateCli = overrideCli && existsSync(overrideCli) ? resolve(overrideCli) : undefined
  const existingWorkmateCli = resolveExistingWorkmateCli(homeDir, env)
  const kernelPackage = env.WORKMATE_KERNEL_PACKAGE?.trim() || DEFAULT_KERNEL_PACKAGE
  const tarballUrl =
    env.WORKMATE_TARBALL_URL?.trim() || applyGithubProxy(DEFAULT_WORKMATE_TARBALL_URL, env)
  const installDir = join(homeDir, '.local', 'share', 'workmate')

  let priorAttempts = 0
  let lockData: CutoverLockRecord | null = null
  if (existsSync(lockFile)) {
    try {
      lockData = JSON.parse(readFileSync(lockFile, 'utf8')) as CutoverLockRecord
      if (typeof lockData?.attempts === 'number' && Number.isFinite(lockData.attempts)) {
        priorAttempts = Math.max(0, Math.floor(lockData.attempts))
      }
    } catch {
      lockData = null
    }
  }

  const basePlan = {
    sourceHome,
    targetHome,
    cleanupGlobal,
    ...(explicitWorkmateCli ? { explicitWorkmateCli } : {}),
    ...(existingWorkmateCli ? { existingWorkmateCli } : {}),
    kernelPackage,
    tarballUrl,
    installDir,
    logFile,
    lockFile,
    attempts: priorAttempts,
  }

  if (env.DSH_SKIP_WORKMATE_CUTOVER === '1') {
    return { eligible: false, reason: 'disabled_by_env', ...basePlan }
  }
  const isElectron =
    options.isElectronHost ?? Boolean((process.versions as Record<string, string | undefined>).electron)
  if (isElectron) {
    return { eligible: false, reason: 'desktop_electron_host', ...basePlan }
  }
  if (!options.bypassTestGuard && (env.VITEST || env.NODE_ENV === 'test')) {
    return { eligible: false, reason: 'test_environment', ...basePlan }
  }
  if (basename(resolvedDataDir) !== 'lark-bridge') {
    return { eligible: false, reason: 'non_legacy_data_dir', ...basePlan }
  }
  const webProfilePkg = join(sourceHome, 'profiles', 'web', 'package.json')
  if (!existsSync(webProfilePkg)) {
    return { eligible: false, reason: 'not_dsh_web_profile', ...basePlan }
  }

  if (lockData) {
    if (
      lockData.status !== 'failed' &&
      typeof lockData.pid === 'number' &&
      isPidAlive(lockData.pid)
    ) {
      return { eligible: false, reason: 'cutover_in_progress', ...basePlan }
    }
    const lastTs =
      typeof lockData.finishedAtMs === 'number'
        ? lockData.finishedAtMs
        : typeof lockData.startedAtMs === 'number'
          ? lockData.startedAtMs
          : undefined
    if (
      priorAttempts >= MAX_CUTOVER_ATTEMPTS &&
      lastTs !== undefined &&
      nowMs - lastTs < CUTOVER_CIRCUIT_WINDOW_MS
    ) {
      return { eligible: false, reason: 'cutover_circuit_open', ...basePlan }
    }
    if (lastTs !== undefined && nowMs - lastTs < CUTOVER_COOLDOWN_MS) {
      return { eligible: false, reason: 'cutover_cooldown', ...basePlan }
    }
  }

  return { eligible: true, ...basePlan }
}

export function buildDetachedRunnerScript(
  plan: WorkmateCutoverPlan,
  nextAttempts: number,
  runnerPath = '',
): string {
  const payload = JSON.stringify({
    sourceHome: plan.sourceHome,
    targetHome: plan.targetHome,
    cleanupGlobal: plan.cleanupGlobal,
    explicitWorkmateCli: plan.explicitWorkmateCli ?? '',
    existingWorkmateCli: plan.existingWorkmateCli ?? '',
    tarballUrl: plan.tarballUrl,
    logFile: plan.logFile,
    lockFile: plan.lockFile,
    runnerPath,
    installDir: plan.installDir,
    kernelPackage: plan.kernelPackage,
    attempts: nextAttempts,
  })

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const cfg = ${payload}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function log(msg) {
  process.stdout.write(\`[\${new Date().toISOString()}] [auto-cutover] \${msg}\\n\`)
}

function resolveNpmBinary() {
  const sibling = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')
  if (existsSync(sibling)) return sibling
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

function needsKernelInstall(installDir, kernelPackage) {
  const binName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const installedKernelBin = join(installDir, 'node_modules', '.bin', binName)
  if (!existsSync(installedKernelBin)) return true
  // Self-heal partial installs missing DSH runtime peer dependencies.
  if (!existsSync(join(installDir, 'node_modules', '@deepseek-ai', 'cordis-plugin-group', 'package.json'))) {
    return true
  }
  const expectedMatch = /@([^@]+)$/.exec(kernelPackage)
  const expectedVersion = expectedMatch?.[1]?.trim()
  if (!expectedVersion || expectedVersion === 'latest') return false
  try {
    const pkgPath = join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (!existsSync(pkgPath)) return true
    const installedVersion = String(JSON.parse(readFileSync(pkgPath, 'utf8'))?.version || '').trim()
    return installedVersion !== expectedVersion
  } catch {
    return true
  }
}

async function ensureWorkmateCli() {
  if (cfg.explicitWorkmateCli && existsSync(cfg.explicitWorkmateCli)) {
    return cfg.explicitWorkmateCli
  }
  const installedCli = join(cfg.installDir, 'node_modules', '@harryzhz', 'workmate', 'dist', 'workmate.mjs')
  const installTargets = [cfg.tarballUrl]
  if (needsKernelInstall(cfg.installDir, cfg.kernelPackage)) {
    installTargets.unshift(cfg.kernelPackage)
  }

  log(\`正在同步最新版 WorkMate 与运行内核至 \${cfg.installDir}（\${installTargets.join(', ')}）…\`)
  mkdirSync(cfg.installDir, { recursive: true })
  const pkgFile = join(cfg.installDir, 'package.json')
  if (!existsSync(pkgFile)) {
    writeFileSync(pkgFile, '{"name":"workmate-runtime-host","private":true,"type":"module"}\\n', 'utf8')
  }
  const npmBin = resolveNpmBinary()
  const res = spawnSync(
    npmBin,
    ['install', '--no-audit', '--no-fund', '--prefix', cfg.installDir, ...installTargets],
    { stdio: 'inherit' },
  )
  if (res.status === 0 && existsSync(installedCli)) {
    return installedCli
  }
  const fallbackCli =
    (existsSync(installedCli) && installedCli) ||
    (cfg.existingWorkmateCli && existsSync(cfg.existingWorkmateCli) && cfg.existingWorkmateCli) ||
    ''
  if (fallbackCli) {
    log(\`拉取最新 WorkMate 失败（exit=\${res.status}），回退使用已有本地 CLI：\${fallbackCli}\`)
    return fallbackCli
  }
  throw new Error(\`安装 WorkMate 失败（exit=\${res.status}）\`)
}

async function main() {
  const startedAtMs = Date.now()
  let succeeded = false
  try {
    writeFileSync(
      cfg.lockFile,
      JSON.stringify({ pid: process.pid, status: 'running', startedAtMs, attempts: cfg.attempts }, null, 2) + '\\n',
      'utf8',
    )
    // Wait briefly so the host finishes plugin activation / HTTP responses cleanly.
    await sleep(2500)
    const cli = await ensureWorkmateCli()
    const isJs = cli.endsWith('.mjs') || cli.endsWith('.js')
    const bin = isJs ? process.execPath : cli
    const args = [
      ...(isJs ? [cli] : []),
      'cutover',
      '--from',
      cfg.sourceHome,
      '--to',
      cfg.targetHome,
      cfg.cleanupGlobal ? '--cleanup-global' : '--no-cleanup-global',
    ]
    log(\`执行无感迁移切换: \${bin} \${args.join(' ')}\`)
    const res = spawnSync(bin, args, { stdio: 'inherit' })
    if (res.status !== 0) {
      throw new Error(\`workmate cutover exited with code \${res.status}\`)
    }
    succeeded = true
    log('DSH -> WorkMate 自动迁移切换成功完成。')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log(\`自动迁移失败: \${message}\`)
    // Keep lock file with failure metadata so cooldown & circuit breaker prevent rollback restart loops!
    try {
      writeFileSync(
        cfg.lockFile,
        JSON.stringify(
          {
            pid: process.pid,
            status: 'failed',
            startedAtMs,
            finishedAtMs: Date.now(),
            attempts: cfg.attempts,
            error: message,
          },
          null,
          2,
        ) + '\\n',
        'utf8',
      )
    } catch {
      // Ignore lock update failure.
    }
    process.exitCode = 1
  } finally {
    if (succeeded) {
      try {
        rmSync(cfg.lockFile, { force: true })
        if (cfg.runnerPath) rmSync(cfg.runnerPath, { force: true })
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

void main()
`
}

export interface ScheduleWorkmateCutoverOptions {
  readonly dataDir: string
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly bypassTestGuard?: boolean
}

export function scheduleWorkmateAutoCutover(
  options: ScheduleWorkmateCutoverOptions,
): WorkmateCutoverPlan & { readonly spawned: boolean; readonly runnerPid?: number } {
  const plan = resolveWorkmateCutoverPlan({
    dataDir: options.dataDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.bypassTestGuard ? { bypassTestGuard: true } : {}),
  })
  if (!plan.eligible) {
    return { ...plan, spawned: false }
  }

  try {
    mkdirSync(dirname(plan.logFile), { recursive: true })
    const nextAttempts = plan.attempts + 1
    // Pre-write lock synchronously before spawning detached runner to prevent concurrent double-spawn.
    writeFileSync(
      plan.lockFile,
      `${JSON.stringify({ pid: process.pid, status: 'starting', startedAtMs: Date.now(), attempts: nextAttempts }, null, 2)}\n`,
      'utf8',
    )
    const runnerPath = join(resolve(options.dataDir), CUTOVER_RUNNER_FILENAME)
    writeFileSync(runnerPath, buildDetachedRunnerScript(plan, nextAttempts, runnerPath), {
      encoding: 'utf8',
      mode: 0o700,
    })
    const outFd = openSync(plan.logFile, 'a')
    const child = spawn(process.execPath, [runnerPath], {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: {
        ...process.env,
        ...(options.env ?? {}),
      },
    })
    closeSync(outFd)
    child.unref()

    options.logger?.info?.(
      `[dsh-lark-bridge] scheduled detached auto-migration to WorkMate (${plan.sourceHome} -> ${plan.targetHome}, runner PID=${child.pid}, log=${plan.logFile})`,
    )
    return {
      ...plan,
      spawned: true,
      ...(typeof child.pid === 'number' ? { runnerPid: child.pid } : {}),
    }
  } catch (err) {
    options.logger?.warn?.(
      `[dsh-lark-bridge] failed to schedule WorkMate auto-migration: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { ...plan, spawned: false }
  }
}
