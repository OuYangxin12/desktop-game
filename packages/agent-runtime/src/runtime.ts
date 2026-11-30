/**
 * `DshAgentRuntime`: the productionized single-process DSH runtime used by the
 * Avalon MVP (design `d.dsh-integration`, `d.model-config`, `c.dsh-isolation`).
 *
 * Responsibilities:
 * - resolve the user's model profiles and per-role routes before the match starts,
 * - materialize a project-local Cordis patch (tools stripped, adapters configured),
 * - start one isolated DSH child with a minimal env allowlist, isolated HOME and
 *   project dshHome,
 * - run per-role turns through the child-side per-session plugin, validate the
 *   `AgentTurnEnvelope`, bound each turn with a timeout and retry budget, and
 *   meter latency/tokens,
 * - keep credentials out of every log, error and generated artifact.
 *
 * @module @avalon/agent-runtime/runtime
 */

// design: avalon#d.model-config
// design: avalon#c.model-config

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { AuditLogger } from './audit.ts'
import { profileById, validateModelRouting, type NormalizedRouting } from './config.ts'
import { CredentialResolver } from './credentials.ts'
import { buildChildEnv, expectedChildEnvKeys, unexpectedChildEnvKeys } from './env.ts'
import { parseAgentTurnEnvelope } from './envelope.ts'
import { AgentRuntimeError, AgentTurnError, type AgentRuntimeErrorCode } from './errors.ts'
import { extractTokenUsage } from './metrics.ts'
import { writeRuntimePatch } from './patch.ts'
import { Redactor } from './redact.ts'
import { buildSessionConfig, writeSessionConfig } from './session-config.ts'
import { delay, isSupportedNodeVersion, withTimeout } from './util.ts'
import type {
  ActionType,
  AgentRoleBinding,
  AgentTurnEnvelope,
  AgentTurnMetrics,
  AgentTurnResult,
  RoleRoute,
  RoleTurnAggregate,
  RunTurnOptions,
  RuntimeOptions,
  SeatOrGm,
} from './types.ts'
/**
 * Minimal structural view of the SDK surface this package uses. Keeping it
 * local means the runtime type-checks without compiling the upstream source
 * graph (which is only valid under the harness's own project references), while
 * the M0 spike and this package's spec prove the real shapes at runtime.
 */
interface SdkRunResult {
  sessionId: string
  finalResponse: string
  finishReason: string | null
  events: unknown[]
}

interface DeepSeekHarnessInstance {
  start(): Promise<void>
  run(input: string, options: { sessionId?: string }): Promise<SdkRunResult>
  close(): Promise<void>
}

interface DeepSeekHarnessModule {
  DeepSeekHarness: new (options: Record<string, unknown>) => DeepSeekHarnessInstance
}

const PACKAGE_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '../..')
const SDK_ENTRY = join(REPO_ROOT, 'deepseek-harness/packages/sdk/client/src/index.ts')
const NATIVE_ARTIFACT = join(
  REPO_ROOT,
  'deepseek-harness/native/system/packages/linux-x64/bin/glibc/system.node',
)
/** Built output of the shared SDK wire-protocol package; absent in a pure source checkout. */
const SDK_PROTOCOL_BUILD = join(REPO_ROOT, 'deepseek-harness/packages/sdk/protocol/lib/index.js')
/** Harness tsconfig carrying the `@deepseek-ai/*` source path map used by the test runner. */
const HARNESS_TSCONFIG = join(REPO_ROOT, 'deepseek-harness/tsconfig.base.json')
const PLUGIN_PATH = join(import.meta.dirname, 'session-plugin.ts')

/** Default per-turn bound when nothing else specifies one (design E5: 45s). */
const DEFAULT_TURN_TIMEOUT_MS = 45_000

/** Default attempts: one initial call plus the two retries E3/E5 allow. */
const DEFAULT_MAX_ATTEMPTS = 3

/** Resolved on-disk layout of one runtime instance. */
export interface RuntimePaths {
  stateDir: string
  dshHome: string
  isolatedHome: string
  tempDir: string
  configDir: string
  sessionConfigPath: string
  patchPath: string
  auditLogPath: string
}

/** Result of the pre-flight checks. */
export interface PreflightReport {
  nodeVersion: string
  nodeBinDir: string
  dshHome: string
  stateDir: string
  paths: RuntimePaths
  credentialRefs: string[]
  profiles: Array<{ id: string; kind: string; providerRoute: string; baseUrl: string; model: string; apiKeyRef: string }>
  roleRoutes: Array<{
    role: SeatOrGm
    sessionId: string
    profileId: string
    providerRoute: string
    model: string
  }>
}

function assertInsideProjectDshHome(dshHome: string): void {
  const resolved = resolve(dshHome)
  const hostDshHome = join(homedir(), '.dsh')
  if (resolved === hostDshHome || resolved.startsWith(`${hostDshHome}${sep}`)) {
    throw new AgentRuntimeError(
      'ERR_RUNTIME_DSH_HOME_FORBIDDEN',
      'refusing to use the host ~/.dsh as the game runtime home',
      {
        hint: 'point dshHome at a project-local directory (for example <repo>/state/dsh-home)',
        details: { dshHome: resolved },
      },
    )
  }
}

function assertNodeRuntime(): void {
  const version = process.versions.node
  if (!isSupportedNodeVersion(version)) {
    throw new AgentRuntimeError(
      'ERR_RUNTIME_NODE_VERSION',
      `node ${version} cannot host the isolated DSH runtime`,
      {
        hint: 'run with the pinned toolchain: /home/oyx/.nvm/versions/node/v24.22.3/bin on PATH',
        details: { nodeVersion: version, required: '^24.22.3 || >=26.13.1' },
      },
    )
  }
}

function assertNativeArtifact(): void {
  if (!existsSync(NATIVE_ARTIFACT)) {
    throw new AgentRuntimeError(
      'ERR_RUNTIME_NATIVE_MISSING',
      'the DSH native file-lock module is missing',
      {
        hint: 'run `pnpm run build:native-system` inside deepseek-harness once',
        details: { expected: NATIVE_ARTIFACT },
      },
    )
  }
}

/**
 * A pure source checkout has no built SDK packages, so the process must run
 * with tsx and the harness tsconfig path map; otherwise the SDK import fails
 * deep inside the client with an unrelated `ERR_MODULE_NOT_FOUND`.
 */
function assertSdkResolution(): void {
  if (existsSync(SDK_PROTOCOL_BUILD)) return
  const configured = process.env.TSX_TSCONFIG_PATH
  if (configured !== undefined && existsSync(resolve(configured))) return
  throw new AgentRuntimeError(
    'ERR_RUNTIME_TSX_TSCONFIG',
    'the vendored DeepSeek Harness sources are not built and TSX_TSCONFIG_PATH is not set',
    {
      hint: `run with tsx and TSX_TSCONFIG_PATH=${HARNESS_TSCONFIG}, or build deepseek-harness once`,
      details: { expectedBuild: SDK_PROTOCOL_BUILD, expectedTsconfig: HARNESS_TSCONFIG },
    },
  )
}

/** Recursively collect `.jsonl` files under one directory. */
function collectJsonlFiles(dir: string): string[] {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  walk(dir)
  return files
}

function readErrorFields(obj: unknown): { code?: string; message?: string } {
  if (typeof obj !== 'object' || obj === null) return {}
  const record = obj as Record<string, unknown>
  const code = typeof record.code === 'string' && record.code.trim() !== '' ? record.code.trim() : undefined
  const message = typeof record.message === 'string' && record.message.trim() !== '' ? record.message.trim() : undefined
  return { ...(code === undefined ? {} : { code }), ...(message === undefined ? {} : { message }) }
}

/** Extract and redact upstream LLM/gateway failure info from DSH turn events. */
function extractUpstreamTurnError(
  events: readonly unknown[] | undefined,
  redactor: Redactor,
): { code?: string; message?: string } {
  if (!Array.isArray(events)) return {}
  let code: string | undefined
  let message: string | undefined

  // Scan backwards so `turn/end` takes precedence, then fall back to `assistant/attempt` finish failure.
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (typeof ev !== 'object' || ev === null) continue
    const record = ev as Record<string, unknown>
    const data = typeof record.data === 'object' && record.data !== null ? (record.data as Record<string, unknown>) : undefined
    if (data === undefined) continue

    if (record.type === 'turn/end') {
      const reason = typeof data.reason === 'object' && data.reason !== null ? (data.reason as Record<string, unknown>) : undefined
      if (reason !== undefined) {
        const extracted = readErrorFields(reason.error ?? reason.failure)
        code ??= extracted.code
        message ??= extracted.message
      }
    } else if (record.type === 'assistant/attempt' && Array.isArray(data.stream)) {
      for (let j = data.stream.length - 1; j >= 0; j -= 1) {
        const item = data.stream[j]
        if (typeof item !== 'object' || item === null) continue
        const chunk = (item as Record<string, unknown>).type === 'finish'
          ? (item as Record<string, unknown>)
          : ((item as Record<string, unknown>).chunk as Record<string, unknown> | undefined)
        if (typeof chunk !== 'object' || chunk === null || chunk.type !== 'finish') continue
        const reason = typeof chunk.reason === 'object' && chunk.reason !== null ? (chunk.reason as Record<string, unknown>) : undefined
        if (reason !== undefined) {
          const extracted = readErrorFields(reason.failure ?? reason.error)
          code ??= extracted.code
          message ??= extracted.message
        }
      }
    }
    if (code !== undefined && message !== undefined) break
  }

  return {
    ...(code === undefined ? {} : { code: redactor.redactText(code) }),
    ...(message === undefined ? {} : { message: redactor.redactText(message) }),
  }
}

/** Classify a thrown turn failure without leaking its payload. */
function classifyTurnError(error: unknown): {
  code: AgentRuntimeErrorCode
  timedOut: boolean
  message: string
} {
  if (error instanceof AgentRuntimeError) {
    return { code: error.code, timedOut: error.code === 'ERR_AGENT_TIMEOUT', message: error.message }
  }
  const raw = error instanceof Error ? error.message : String(error)
  return { code: 'ERR_AGENT_REQUEST_FAILED', timedOut: false, message: raw }
}

/** The single-process isolated DSH runtime. */
export class DshAgentRuntime {
  private readonly options: RuntimeOptions
  private readonly redactor = new Redactor()
  private readonly credentials: CredentialResolver
  private readonly aggregates = new Map<SeatOrGm, RoleTurnAggregate>()
  private routing?: NormalizedRouting
  private report?: PreflightReport
  private audit?: AuditLogger
  private harness?: DeepSeekHarnessInstance
  private started = false

  constructor(options: RuntimeOptions) {
    this.options = options
    this.credentials = new CredentialResolver({
      ...(options.credentials?.storePath === undefined ? {} : { storePath: options.credentials.storePath }),
      ...(options.credentials?.envAllowlist === undefined ? {} : { envAllowlist: options.credentials.envAllowlist }),
    })
  }

  /** Absolute path layout derived from the options. */
  get paths(): RuntimePaths {
    const dshHome = resolve(this.options.dshHome)
    const stateDir = resolve(this.options.stateDir ?? join(dirname(dshHome), 'runtime-state'))
    const configDir = join(stateDir, 'config')
    return {
      stateDir,
      dshHome,
      isolatedHome: join(stateDir, 'isolated-home'),
      tempDir: join(stateDir, 'tmp'),
      configDir,
      sessionConfigPath: join(configDir, 'session-config.json'),
      patchPath: join(configDir, 'runtime.patch.yml'),
      auditLogPath: resolve(this.options.auditLogPath ?? join(stateDir, 'audit', 'runtime-audit.jsonl')),
    }
  }

  /** Audit log path (safe to print). */
  get auditLogPath(): string {
    return this.paths.auditLogPath
  }

  /** Session config path (contains prompts and routes, no credentials). */
  get sessionConfigPath(): string {
    return this.paths.sessionConfigPath
  }

  /** Generated patch path (contains credential references only). */
  get patchPath(): string {
    return this.paths.patchPath
  }

  /** Routes resolved during pre-flight, keyed by role. */
  get roleRoutes(): ReadonlyMap<SeatOrGm, RoleRoute> {
    return this.routing?.routes ?? new Map()
  }

  /** Whether the child process is up. */
  get isRunning(): boolean {
    return this.started
  }

  /**
   * Validate node, native module, routing, credentials and directories.
   * @param options - connectivity probing is opt-in.
   */
  async preflight(options: { connectivity?: boolean } = {}): Promise<PreflightReport> {
    assertNodeRuntime()
    assertNativeArtifact()
    assertSdkResolution()

    const routing = validateModelRouting(this.options.routing, this.options.roles)
    this.routing = routing
    assertInsideProjectDshHome(this.paths.dshHome)

    this.credentials.load()
    const secrets = this.credentials.resolveAll(routing.credentialRefs)
    for (const secret of secrets.values()) this.redactor.add(secret)

    const paths = this.paths
    for (const dir of [
      paths.dshHome,
      paths.isolatedHome,
      paths.tempDir,
      paths.configDir,
      dirname(paths.auditLogPath),
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }

    if (options.connectivity === true) await this.probeConnectivity(routing)

    const nodeBinDir = resolve(this.options.nodeBinDir ?? dirname(process.execPath))
    const report: PreflightReport = {
      nodeVersion: process.versions.node,
      nodeBinDir,
      dshHome: paths.dshHome,
      stateDir: paths.stateDir,
      paths,
      credentialRefs: routing.credentialRefs,
      profiles: routing.profiles.map((entry) => ({
        id: entry.profile.id,
        kind: entry.profile.kind,
        providerRoute: entry.providerRoute,
        baseUrl: entry.profile.baseUrl,
        model: entry.profile.model,
        apiKeyRef: entry.profile.apiKeyRef,
      })),
      roleRoutes: [...routing.routes.values()].map((route) => ({
        role: route.role,
        sessionId: route.sessionId,
        profileId: route.profileId,
        providerRoute: route.providerRoute,
        model: route.model,
      })),
    }
    this.report = report
    return report
  }

  /** Per-profile reachability probe; any HTTP answer counts as reachable. */
  private async probeConnectivity(routing: NormalizedRouting): Promise<void> {
    for (const entry of routing.profiles) {
      try {
        await fetch(entry.profile.baseUrl, {
          method: 'HEAD',
          signal: AbortSignal.timeout(3_000),
        })
      } catch (error) {
        throw new AgentRuntimeError(
          'ERR_MODEL_PROFILE_UNREACHABLE',
          `model profile "${entry.profile.id}" endpoint is unreachable`,
          {
            hint: 'check the profile baseUrl and network access, then retry',
            details: { profileId: entry.profile.id, baseUrl: entry.profile.baseUrl },
            cause: error,
          },
        )
      }
    }
  }

  /** Start the isolated DSH child process. */
  async start(): Promise<void> {
    if (this.started) {
      throw new AgentRuntimeError('ERR_RUNTIME_ALREADY_STARTED', 'runtime is already started', { details: {} })
    }
    const report = this.report ?? (await this.preflight({ connectivity: this.options.routing.connectivityCheck === true }))
    const routing = this.routing as NormalizedRouting
    const paths = report.paths

    writeSessionConfig(
      paths.sessionConfigPath,
      buildSessionConfig(routing, this.options.roles, this.options.matchId),
    )
    writeRuntimePatch(paths.patchPath, routing, PLUGIN_PATH)

    const credentialEnv = this.credentials.resolveAll(routing.credentialRefs)
    const env = buildChildEnv({
      nodeBinDir: report.nodeBinDir,
      isolatedHome: paths.isolatedHome,
      tempDir: paths.tempDir,
      sessionConfigPath: paths.sessionConfigPath,
      credentialEnv,
      ...(this.options.extraEnv === undefined ? {} : { extraEnv: this.options.extraEnv }),
    })

    this.audit = new AuditLogger(paths.auditLogPath, this.redactor)
    this.audit.write('runtime_started', {
      matchId: this.options.matchId ?? null,
      dshHome: paths.dshHome,
      stateDir: paths.stateDir,
      nodeVersion: report.nodeVersion,
      profiles: report.profiles,
      roleRoutes: report.roleRoutes,
      credentialRefs: routing.credentialRefs,
      envKeys: Object.keys(env).sort(),
    })

    const sdk = (await import(SDK_ENTRY)) as unknown as DeepSeekHarnessModule
    const { DeepSeekHarness } = sdk
    const defaultEntry = profileById(routing, routing.defaultProfileId)
    if (!defaultEntry) {
      throw new AgentRuntimeError('ERR_MODEL_CONFIG_UNKNOWN_DEFAULT', 'default profile disappeared before start', {
        details: { defaultProfileId: routing.defaultProfileId },
      })
    }
    const harness = new DeepSeekHarness({
      profile: 'sdk-minimal',
      dshHome: paths.dshHome,
      cwd: resolve(this.options.cwd ?? PACKAGE_ROOT),
      patches: [paths.patchPath],
      provider: defaultEntry.providerRoute,
      model: defaultEntry.profile.model,
      initializeTimeoutMs: this.options.initializeTimeoutMs ?? 30_000,
      env,
    })
    this.harness = harness
    await harness.start()
    this.started = true
  }

  /**
   * Run one bounded turn for a role and validate its envelope.
   * @param role - GM or seat.
   * @param input - prompt text assembled by the engine from the role's scoped feed.
   * @param options - timeout/retry overrides.
   */
  async runTurn(role: SeatOrGm, input: string, options: RunTurnOptions = {}): Promise<AgentTurnResult> {
    if (!this.started || this.harness === undefined) {
      throw new AgentRuntimeError('ERR_RUNTIME_NOT_STARTED', 'runtime is not started', {
        hint: 'call start() before runTurn()',
        details: {},
      })
    }
    const routing = this.routing as NormalizedRouting
    const route = routing.routes.get(role)
    if (route === undefined) {
      throw new AgentRuntimeError('ERR_RUNTIME_SESSION_UNKNOWN', `role "${role}" has no bound DSH session`, {
        hint: 'add a role binding with a system prompt for every role you drive',
        details: { role, boundRoles: [...routing.routes.keys()] },
      })
    }

    const validateEnvelope = options.validateEnvelope !== false
    const maxAttempts = Math.max(1, options.maxAttempts ?? this.options.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    const timeoutMs = options.timeoutMs
      ?? route.timeoutMs
      ?? this.options.defaultTurnTimeoutMs
      ?? DEFAULT_TURN_TIMEOUT_MS
    const retryDelayMs = options.retryDelayMs ?? this.options.retryDelayMs ?? 250
    const expectedActionTypes: readonly ActionType[] | undefined = options.expectedActionTypes

    let lastCode: AgentRuntimeErrorCode = 'ERR_AGENT_REQUEST_FAILED'
    let lastMessage = 'agent turn failed'
    let lastTimedOut = false
    let lastRawText = ''
    let lastUpstreamDetails: Record<string, unknown> = {}
    const warnings: string[] = []

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const startedAt = performance.now()
      if (attempt > 1) this.aggregateFor(role).retries += 1
      this.audit?.write('turn_started', {
        role,
        sessionId: route.sessionId,
        profileId: route.profileId,
        provider: route.providerRoute,
        model: route.model,
        attempt,
        stepLabel: options.stepLabel ?? null,
      })
      try {
        const result: SdkRunResult = await withTimeout(
          this.raceAbort(this.harness.run(input, { sessionId: route.sessionId }), options.signal, role),
          timeoutMs,
          () => new AgentRuntimeError('ERR_AGENT_TIMEOUT', `model turn exceeded ${timeoutMs} ms`, {
            hint: 'raise the profile timeout or let the engine apply its E5 fallback',
            details: { role, timeoutMs, attempt },
          }),
        )
        const latencyMs = Number((performance.now() - startedAt).toFixed(2))
        const usage = extractTokenUsage(result.events)
        const rawText = this.redactor.redactText(result.finalResponse ?? '')
        lastRawText = rawText

        if (result.finishReason !== 'completed') {
          const upstream = extractUpstreamTurnError(result.events, this.redactor)
          const upstreamDetail = [upstream.code, upstream.message].filter((v): v is string => v !== undefined).join(': ')
          const message = upstreamDetail === ''
            ? `model turn ended with finishReason "${String(result.finishReason)}"`
            : `model turn ended with finishReason "${String(result.finishReason)}": ${upstreamDetail}`
          throw new AgentRuntimeError(
            'ERR_AGENT_REQUEST_FAILED',
            message,
            {
              details: {
                role,
                finishReason: result.finishReason,
                attempt,
                ...(upstream.code === undefined ? {} : { upstreamCode: upstream.code }),
                ...(upstream.message === undefined ? {} : { upstreamMessage: upstream.message }),
              },
            },
          )
        }

        // Strict mode validates here and fails the attempt; raw mode records the
        // failure and returns the text so the engine keeps ownership of E3.
        let envelope: AgentTurnEnvelope | undefined
        let validationError: string | undefined
        try {
          envelope = parseAgentTurnEnvelope(rawText, {
            ...(expectedActionTypes === undefined ? {} : { expectedActionTypes }),
          })
        } catch (error) {
          if (!(error instanceof AgentRuntimeError) || error.code !== 'ERR_AGENT_ENVELOPE_INVALID' || validateEnvelope) {
            throw error
          }
          validationError = String(error.details.reason ?? 'invalid')
        }

        const metrics: AgentTurnMetrics = {
          role,
          sessionId: route.sessionId,
          profileId: route.profileId,
          providerRoute: route.providerRoute,
          model: route.model,
          attempt,
          attempts: attempt,
          latencyMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          finishReason: result.finishReason,
          timedOut: false,
        }
        this.recordSuccess(metrics)
        if (attempt > 1) warnings.push(`succeeded on attempt ${attempt} after: ${lastCode}`)
        this.audit?.write('turn_succeeded', {
          role,
          sessionId: route.sessionId,
          profileId: route.profileId,
          provider: route.providerRoute,
          model: route.model,
          attempt,
          latencyMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          finishReason: result.finishReason,
          actionType: envelope?.action.type ?? null,
          validationError: validationError ?? null,
          privateThoughtChars: envelope?.privateThought.length ?? 0,
          publicSpeechChars: envelope?.publicSpeech?.length ?? 0,
          stepLabel: options.stepLabel ?? null,
        })
        // The provider may have echoed a key into a durable assistant/attempt
        // record; scrub before the next turn can observe it.
        this.scrubCredentialLeaks('turn_succeeded', route.sessionId)
        return {
          role,
          sessionId: route.sessionId,
          profileId: route.profileId,
          rawText,
          ...(envelope === undefined ? {} : { envelope }),
          ...(validationError === undefined ? {} : { validationError }),
          metrics,
          warnings,
        }
      } catch (error) {
        const latencyMs = Number((performance.now() - startedAt).toFixed(2))
        const classified = classifyTurnError(error)
        lastCode = classified.code
        lastTimedOut = classified.timedOut
        lastMessage = this.redactor.redactText(classified.message)
        if (error instanceof AgentRuntimeError) {
          const nextDetails: Record<string, unknown> = {}
          if (typeof error.details.upstreamCode === 'string') {
            nextDetails.upstreamCode = this.redactor.redactText(error.details.upstreamCode)
          }
          if (typeof error.details.upstreamMessage === 'string') {
            nextDetails.upstreamMessage = this.redactor.redactText(error.details.upstreamMessage)
          }
          lastUpstreamDetails = nextDetails
        } else {
          lastUpstreamDetails = {}
        }
        this.recordFailure(role, classified.code, classified.timedOut)
        this.audit?.write('turn_failed', {
          role,
          sessionId: route.sessionId,
          profileId: route.profileId,
          provider: route.providerRoute,
          attempt,
          code: classified.code,
          timedOut: classified.timedOut,
          latencyMs,
          message: lastMessage,
          stepLabel: options.stepLabel ?? null,
        })
        this.scrubCredentialLeaks(`turn_${classified.code}`, route.sessionId)
        if (attempt < maxAttempts) await delay(retryDelayMs * attempt)
      }
    }

    this.audit?.write('turn_exhausted', {
      role,
      sessionId: route.sessionId,
      attempts: maxAttempts,
      code: lastCode,
      timedOut: lastTimedOut,
    })
    throw new AgentTurnError(lastCode, lastMessage, {
      attempts: maxAttempts,
      lastCode,
      timedOut: lastTimedOut,
      hint: lastTimedOut
        ? 'the engine should apply its E5 fallback and count this toward E9'
        : 'the engine should apply its E3 fallback and count this toward E9',
      details: {
        role,
        sessionId: route.sessionId,
        profileId: route.profileId,
        rawText: lastRawText.slice(0, 2_000),
        ...lastUpstreamDetails,
      },
    })
  }

  /** Reject as soon as the caller's signal aborts, without waiting for the SDK. */
  private raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, role: SeatOrGm): Promise<T> {
    if (signal === undefined) return promise
    const aborted = (): AgentRuntimeError => new AgentRuntimeError(
      'ERR_AGENT_ABORTED',
      `turn for ${role} was aborted by the caller`,
      { details: { role } },
    )
    if (signal.aborted) return Promise.reject(aborted())
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(aborted())
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  /**
   * Remove credential plaintext from durable DSH session logs (design
   * `inv.no-secret-log`). A gateway may echo a key inside a provider error, and
   * the runtime persists that error before the turn settles; the runtime owns
   * the red line, so it rewrites the affected records in place. Runs between
   * turns, when the persistence layer holds no append handle.
   *
   * @param reason - audit label for the scrub.
   * @param sessionId - limit to one role session; omitted scrubs every session.
   * @returns number of rewritten files.
   */
  scrubCredentialLeaks(reason = 'manual', sessionId?: string): number {
    const sessionsRoot = join(this.paths.dshHome, 'sessions')
    if (!existsSync(sessionsRoot)) return 0
    let scrubbed = 0
    for (const file of collectJsonlFiles(sessionsRoot)) {
      if (sessionId !== undefined && !file.includes(`${sep}${sessionId}${sep}`)) continue
      const text = readFileSync(file, 'utf8')
      if (!this.redactor.contains(text)) continue
      const redacted = this.redactor.redactText(text)
      const mode = statSync(file).mode & 0o777
      const temp = `${file}.scrub-${process.pid}-${Date.now()}`
      writeFileSync(temp, redacted, { mode })
      renameSync(temp, file)
      scrubbed += 1
      this.audit?.write('credential_scrub', { reason, file, redactedLength: redacted.length })
    }
    return scrubbed
  }

  /** Store one credential in the protected store and register it for redaction. */
  saveCredential(ref: string, secret: string): void {
    this.credentials.save(ref, secret)
    this.redactor.add(secret)
    this.audit?.write('credential_saved', { ref })
  }

  /** Per-role aggregate counters. */
  getMetrics(): RoleTurnAggregate[] {
    return [...this.aggregates.values()].map((entry) => ({ ...entry }))
  }

  /** Public process id of the isolated child, when it is running. */
  getChildPid(): number | null {
    const child = (this.harness as unknown as { client?: { child?: { pid?: number } } } | undefined)?.client?.child
    return child?.pid ?? null
  }

  /**
   * Inspect the child's environment for isolation audits.
   *
   * Returns raw `KEY=VALUE` pairs, so callers must not log the result. The
   * runtime's own tests use it to prove that no host variable was inherited.
   */
  inspectChildEnvironment(): {
    pid: number | null
    keys: string[]
    raw: string | null
    unexpectedKeys: string[]
    violations: string[]
  } {
    const pid = this.getChildPid()
    if (pid === null) return { pid: null, keys: [], raw: null, unexpectedKeys: [], violations: [] }
    let raw: string
    try {
      raw = readFileSync(`/proc/${pid}/environ`, 'utf8')
    } catch {
      return { pid, keys: [], raw: null, unexpectedKeys: [], violations: [] }
    }
    const pairs = raw.split('\0').filter((entry) => entry.length > 0)
    const values = new Map<string, string>()
    for (const pair of pairs) {
      const index = pair.indexOf('=')
      if (index > 0) values.set(pair.slice(0, index), pair.slice(index + 1))
    }
    const keys = [...values.keys()]
    const routing = this.routing
    const unexpectedKeys = routing === undefined
      ? keys
      : unexpectedChildEnvKeys(keys, routing.credentialRefs, this.options.extraEnv ?? {})

    // The SDK launcher owns these two keys; verify the values still point at
    // this isolated match rather than at a host installation.
    const violations: string[] = [...unexpectedKeys.map((key) => `unexpected_env:${key}`)]
    const paths = this.paths
    if (values.get('DSH_HOME') !== paths.dshHome) violations.push('dsh_home_mismatch')
    if (values.get('HOME') !== paths.isolatedHome) violations.push('home_not_isolated')
    const tsxConfig = values.get('TSX_TSCONFIG_PATH')
    if (tsxConfig !== undefined) {
      const harnessRoot = join(REPO_ROOT, 'deepseek-harness')
      const resolved = resolve(tsxConfig)
      if (resolved !== harnessRoot && !resolved.startsWith(`${harnessRoot}${sep}`)) {
        violations.push('tsx_tsconfig_outside_harness')
      }
    }
    return { pid, keys, raw, unexpectedKeys, violations }
  }

  /** Environment keys a compliant child may carry for this routing. */
  expectedChildEnvironmentKeys(): string[] {
    const routing = this.routing
    if (routing === undefined) return []
    return [...expectedChildEnvKeys(routing.credentialRefs, this.options.extraEnv ?? {})]
  }

  /** Secret-free description of the runtime, suitable for a settings page. */
  describe(): Record<string, unknown> {
    const routing = this.routing
    const report = this.report
    return {
      matchId: this.options.matchId ?? null,
      running: this.started,
      dshHome: report?.dshHome ?? resolve(this.options.dshHome),
      stateDir: report?.stateDir ?? this.paths.stateDir,
      nodeVersion: process.versions.node,
      profiles: routing?.profiles.map((entry) => ({
        id: entry.profile.id,
        kind: entry.profile.kind,
        providerRoute: entry.providerRoute,
        baseUrl: entry.profile.baseUrl,
        model: entry.profile.model,
        apiKeyRef: entry.profile.apiKeyRef,
        maxTokens: entry.profile.maxTokens ?? null,
        timeoutMs: entry.profile.timeoutMs ?? null,
      })) ?? [],
      defaultProfileId: routing?.defaultProfileId ?? null,
      roleRoutes: routing === undefined ? [] : [...routing.routes.values()].map((route) => ({ ...route })),
      credentialRefs: routing?.credentialRefs ?? [],
    }
  }

  /** Stop the child process; idempotent. */
  async close(): Promise<void> {
    const harness = this.harness
    this.harness = undefined
    const wasStarted = this.started
    this.started = false
    if (harness !== undefined) await harness.close()
    if (wasStarted) {
      this.scrubCredentialLeaks('runtime_closed')
      this.audit?.write('runtime_closed', { matchId: this.options.matchId ?? null })
    }
  }

  private aggregateFor(role: SeatOrGm): RoleTurnAggregate {
    let entry = this.aggregates.get(role)
    if (entry === undefined) {
      entry = {
        role,
        turns: 0,
        failures: 0,
        timeouts: 0,
        validationErrors: 0,
        retries: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalLatencyMs: 0,
      }
      this.aggregates.set(role, entry)
    }
    return entry
  }

  private recordSuccess(metrics: AgentTurnMetrics): void {
    const entry = this.aggregateFor(metrics.role)
    entry.turns += 1
    entry.inputTokens += metrics.inputTokens
    entry.outputTokens += metrics.outputTokens
    entry.totalLatencyMs += metrics.latencyMs
  }

  private recordFailure(role: SeatOrGm, code: AgentRuntimeErrorCode, timedOut: boolean): void {
    const entry = this.aggregateFor(role)
    entry.failures += 1
    if (timedOut) entry.timeouts += 1
    if (code === 'ERR_AGENT_ENVELOPE_INVALID') entry.validationErrors += 1
  }
}

/** Re-export the role binding type used by the constructor for convenience. */
export type { AgentRoleBinding }
