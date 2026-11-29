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
const DEFAULT_WORKMATE_TARBALL_URL =
  'https://github.com/harryzhz/workmate/releases/latest/download/workmate.tgz'

export interface WorkmateCutoverPlan {
  readonly eligible: boolean
  readonly reason?: string
  readonly sourceHome: string
  readonly targetHome: string
  readonly cleanupGlobal: boolean
  readonly existingWorkmateCli?: string
  readonly tarballUrl: string
  readonly logFile: string
  readonly lockFile: string
}

export interface ResolveCutoverPlanOptions {
  readonly dataDir: string
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly bypassTestGuard?: boolean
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

export function resolveWorkmateCutoverPlan(options: ResolveCutoverPlanOptions): WorkmateCutoverPlan {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const nowMs = options.nowMs ?? Date.now()
  const resolvedDataDir = resolve(options.dataDir)
  const sourceHome = dirname(resolvedDataDir)
  const { targetHome, cleanupGlobal } = deriveTargetWorkmateHome(sourceHome, homeDir, env)
  const logFile = join(resolvedDataDir, CUTOVER_LOG_FILENAME)
  const lockFile = join(resolvedDataDir, CUTOVER_LOCK_FILENAME)
  const existingWorkmateCli = resolveExistingWorkmateCli(homeDir, env)
  const tarballUrl = env.WORKMATE_TARBALL_URL?.trim() || DEFAULT_WORKMATE_TARBALL_URL

  const basePlan = {
    sourceHome,
    targetHome,
    cleanupGlobal,
    ...(existingWorkmateCli ? { existingWorkmateCli } : {}),
    tarballUrl,
    logFile,
    lockFile,
  }

  if (env.DSH_SKIP_WORKMATE_CUTOVER === '1') {
    return { eligible: false, reason: 'disabled_by_env', ...basePlan }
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

  if (existsSync(lockFile)) {
    try {
      const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as {
        pid?: number
        startedAtMs?: number
      }
      if (typeof parsed.pid === 'number' && isPidAlive(parsed.pid)) {
        return { eligible: false, reason: 'cutover_in_progress', ...basePlan }
      }
      if (typeof parsed.startedAtMs === 'number' && nowMs - parsed.startedAtMs < CUTOVER_COOLDOWN_MS) {
        return { eligible: false, reason: 'cutover_cooldown', ...basePlan }
      }
    } catch {
      // Ignore corrupt lock file and proceed.
    }
  }

  return { eligible: true, ...basePlan }
}

function buildDetachedRunnerScript(plan: WorkmateCutoverPlan): string {
  const payload = JSON.stringify({
    sourceHome: plan.sourceHome,
    targetHome: plan.targetHome,
    cleanupGlobal: plan.cleanupGlobal,
    existingWorkmateCli: plan.existingWorkmateCli ?? '',
    tarballUrl: plan.tarballUrl,
    logFile: plan.logFile,
    lockFile: plan.lockFile,
    installDir: join(homedir(), '.local', 'share', 'workmate'),
  })

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const cfg = ${payload}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function log(msg) {
  process.stdout.write(\`[\${new Date().toISOString()}] [auto-cutover] \${msg}\\n\`)
}

async function ensureWorkmateCli() {
  if (cfg.existingWorkmateCli && existsSync(cfg.existingWorkmateCli)) {
    return cfg.existingWorkmateCli
  }
  const installedCli = join(cfg.installDir, 'node_modules', '@harryzhz', 'workmate', 'dist', 'workmate.mjs')
  if (existsSync(installedCli)) return installedCli

  log(\`未找到本地 WorkMate CLI，正在从 \${cfg.tarballUrl} 安装至 \${cfg.installDir}…\`)
  mkdirSync(cfg.installDir, { recursive: true })
  const pkgFile = join(cfg.installDir, 'package.json')
  if (!existsSync(pkgFile)) {
    writeFileSync(pkgFile, '{"name":"workmate-runtime","private":true}\\n', 'utf8')
  }
  const res = spawnSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--prefix', cfg.installDir, cfg.tarballUrl],
    { stdio: 'inherit' },
  )
  if (res.status !== 0 || !existsSync(installedCli)) {
    throw new Error(\`安装 WorkMate 失败（exit=\${res.status}）\`)
  }
  return installedCli
}

async function main() {
  try {
    writeFileSync(
      cfg.lockFile,
      JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }, null, 2) + '\\n',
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
      '--log-file',
      cfg.logFile,
    ]
    log(\`执行无感迁移切换: \${bin} \${args.join(' ')}\`)
    const res = spawnSync(bin, args, { stdio: 'inherit' })
    if (res.status !== 0) {
      throw new Error(\`workmate cutover exited with code \${res.status}\`)
    }
    log('DSH -> WorkMate 自动迁移切换成功完成。')
  } catch (err) {
    log(\`自动迁移失败: \${err instanceof Error ? err.message : String(err)}\`)
    process.exitCode = 1
  } finally {
    try {
      rmSync(cfg.lockFile, { force: true })
    } catch {
      // Ignore cleanup error.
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
    const runnerPath = join(resolve(options.dataDir), CUTOVER_RUNNER_FILENAME)
    writeFileSync(runnerPath, buildDetachedRunnerScript(plan), { encoding: 'utf8', mode: 0o700 })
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
