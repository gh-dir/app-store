import { createPrivateKey } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { sign } from 'hono/utils/jwt/jwt'
import { db, ensureInstallationsColumn } from '@/lib/db'
import { githubApps, workflowRules } from '@/lib/db/schema'
import { decryptSecret, secretContext } from '@/lib/crypto'

export const DEFAULT_GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
const GITHUB_API_ORIGIN = 'https://api.github.com'

export type ProxyEnv = {
  /** JSON map of GitHub App ID -> AppConfig. */
  GITHUB_APPS?: string
  /** Allowed OIDC issuer. Defaults to GitHub Actions' public issuer. */
  OIDC_ISSUER?: string
  /** Required audience (`aud`) the workflow must request. */
  OIDC_AUDIENCE?: string
  [key: string]: string | undefined
}

export type Permissions = Record<string, 'read' | 'write' | 'admin'>

/** `own` is the calling account. `*` is every installation. A list is account-login globs. */
export type InstallationFilter = 'own' | '*' | string[]

/**
 * Which repositories may run a workflow that matches a rule. `owner` is the account that owns the
 * workflow file. `*` is any repository. A list is `owner/repo` globs. This keeps a reusable workflow
 * that another account can call from handing tokens to that account's code.
 */
export type CallerFilter = 'owner' | '*' | string[]

export type WorkflowRule = {
  /** Pattern for the OIDC `job_workflow_ref` claim (the key in the config map). */
  jobWorkflowRef: string
  /** Repository IDs allowed to run this workflow, matched against the signed OIDC claim. */
  repositoryIds: string[]
  /** `"*"` = every repository in the installation, otherwise repository names. */
  repositories: '*' | string[]
  /** Exact permissions requested for the token, or `*` for every permission the installation has. */
  permissions: Permissions | '*'
  /** Which installations this workflow may list and receive tokens for. Omitted means `own`. */
  installations: InstallationFilter
  /** Repositories allowed to run the workflow. Omitted means `owner`. */
  callers: CallerFilter
}

export type AppConfig = {
  appId: string
  /** Exact refs are checked first, then patterns in config order. Unmatched workflows are denied. */
  workflows: WorkflowRule[]
  /** Overrides the global OIDC_AUDIENCE for this app. */
  audience?: string
  /** Fixed installation to use. */
  installationId?: number
  /** Resolve installation by account (user/org) login. */
  installationOwner?: string
}

export type TokenGrant = {
  repositories: '*' | string[]
  permissions: Permissions | '*'
  installations: InstallationFilter
}

export class ConfigError extends Error {}

/** A failed GitHub API call; `status` 403 means the app is not installed for, or allowed on, the target. */
export class GithubApiError extends Error {
  constructor(
    readonly status: 403 | 502,
    message: string,
  ) {
    super(message)
  }
}

// ---------------------------------------------------------------------------
// Configuration validation (setup UI and GITHUB_APPS env)
// ---------------------------------------------------------------------------

export const WORKFLOW_REF_SHAPE = /^[^/@\s]+\/[^/@\s]+\/.+@.+$/
const REPO_NAME = /^[A-Za-z0-9_.-]+$/
const ACCOUNT_GLOB = /^[A-Za-z0-9*-]+$/
const MAX_ACCOUNT_GLOBS = 20
const MAX_ACCOUNT_GLOB_LENGTH = 64
const CALLER_GLOB = /^[A-Za-z0-9_.*-]+\/[A-Za-z0-9_.*-]+$/
const MAX_CALLER_GLOBS = 20
const MAX_CALLER_GLOB_LENGTH = 140

export function asPermissions(value: unknown, field: string): Permissions | '*' {
  if (value === '*' || value === 'all') return '*'
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new ConfigError(`${field} must be a non-empty object`)
  }
  for (const [name, level] of Object.entries(value)) {
    if (!/^[a-z_]+$/.test(name)) throw new ConfigError(`${field}.${name} is not a valid permission name`)
    if (level !== 'read' && level !== 'write' && level !== 'admin') {
      throw new ConfigError(`${field}.${name} must be read, write, or admin`)
    }
  }
  return value as Permissions
}

export function asRepositories(value: unknown, field: string): '*' | string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`${field} must be ["*"] or a non-empty array of repository names`)
  }
  if (value.includes('*')) {
    if (value.length !== 1) throw new ConfigError(`${field}: "*" cannot be combined with repository names`)
    return '*'
  }
  for (const name of value) {
    if (typeof name !== 'string' || !REPO_NAME.test(name)) {
      throw new ConfigError(`${field} contains an invalid repository name (use the name only, without owner)`)
    }
  }
  return value as string[]
}

export function asRepositoryIds(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`${field} must be a non-empty list of numeric GitHub repository IDs`)
  }
  if (value.some((id) => typeof id !== 'string' || !/^\d+$/.test(id))) {
    throw new ConfigError(`${field} must contain only numeric GitHub repository IDs`)
  }
  return [...new Set(value as string[])]
}

/** `"own"`, `"*"`, or account-login globs. `*` matches any run of characters. Omitted means `own`. */
export function asInstallations(value: unknown, field: string): InstallationFilter {
  if (value === undefined || value === null || value === 'own') return 'own'
  if (value === '*') return '*'
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`${field} must be "own", "*", or a non-empty list of account globs`)
  }
  if (value.length === 1 && value[0] === '*') return '*'
  if (value.length > MAX_ACCOUNT_GLOBS) {
    throw new ConfigError(`${field} allows at most ${MAX_ACCOUNT_GLOBS} account globs`)
  }
  for (const pattern of value) {
    if (typeof pattern !== 'string' || pattern.length > MAX_ACCOUNT_GLOB_LENGTH || !ACCOUNT_GLOB.test(pattern)) {
      throw new ConfigError(
        `${field} contains an invalid account glob (up to ${MAX_ACCOUNT_GLOB_LENGTH} of letters, digits, "-", and *)`,
      )
    }
  }
  return value
}

/** `"owner"`, `"*"`, or `owner/repo` globs. `*` matches within one segment. Omitted means `owner`. */
export function asCallers(value: unknown, field: string): CallerFilter {
  if (value === undefined || value === null || value === 'owner') return 'owner'
  if (value === '*') return '*'
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`${field} must be "owner", "*", or a non-empty list of owner/repo globs`)
  }
  if (value.length === 1 && value[0] === '*') return '*'
  if (value.length > MAX_CALLER_GLOBS) {
    throw new ConfigError(`${field} allows at most ${MAX_CALLER_GLOBS} repository globs`)
  }
  for (const pattern of value) {
    if (typeof pattern !== 'string' || pattern.length > MAX_CALLER_GLOB_LENGTH || !CALLER_GLOB.test(pattern)) {
      throw new ConfigError(`${field} contains an invalid repository glob (use owner/repo, with * as a wildcard)`)
    }
  }
  return value
}

function asWorkflowRules(value: unknown, field: string): WorkflowRule[] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new ConfigError(`${field} must be a non-empty object keyed by job_workflow_ref`)
  }
  return Object.entries(value as Record<string, unknown>).map(([ref, rule]) => {
    const at = `${field}["${ref}"]`
    if (!WORKFLOW_REF_SHAPE.test(ref)) {
      throw new ConfigError(`${at}: key must look like owner/repo/.github/workflows/file.yml@ref`)
    }
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new ConfigError(`${at} must be an object`)
    const r = rule as Record<string, unknown>
    return {
      jobWorkflowRef: ref,
      repositoryIds:
        r.repositoryIds === undefined ? [] : asRepositoryIds(r.repositoryIds, `${at}.repositoryIds`),
      repositories: asRepositories(r.repositories, `${at}.repositories`),
      permissions: asPermissions(r.permissions, `${at}.permissions`),
      installations: asInstallations(r.installations, `${at}.installations`),
      callers: asCallers(r.callers, `${at}.callers`),
    }
  })
}

let cachedEnvApps: { raw: string; apps: Map<string, AppConfig> } | undefined

export function loadApps(env: ProxyEnv): Map<string, AppConfig> {
  const raw = env.GITHUB_APPS
  if (!raw) throw new ConfigError('GITHUB_APPS is not configured')
  if (cachedEnvApps?.raw === raw) return cachedEnvApps.apps

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigError('GITHUB_APPS is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError('GITHUB_APPS must be an object keyed by app ID')
  }

  const apps = new Map<string, AppConfig>()
  for (const [appId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d+$/.test(appId)) throw new ConfigError(`App ID "${appId}" must be numeric`)
    if (!value || typeof value !== 'object') throw new ConfigError(`App ${appId} config must be an object`)
    const v = value as Record<string, unknown>

    const config: AppConfig = {
      appId,
      workflows: asWorkflowRules(v.workflows, `GITHUB_APPS.${appId}.workflows`),
    }
    if (v.audience !== undefined) {
      if (typeof v.audience !== 'string' || !v.audience) throw new ConfigError(`App ${appId} audience must be a string`)
      config.audience = v.audience
    }
    if (v.installationId !== undefined) {
      if (!Number.isSafeInteger(v.installationId) || (v.installationId as number) <= 0) {
        throw new ConfigError(`App ${appId} installationId must be a positive integer`)
      }
      config.installationId = v.installationId as number
    }
    if (v.installationOwner !== undefined) {
      if (typeof v.installationOwner !== 'string' || !/^[A-Za-z0-9-]+$/.test(v.installationOwner)) {
        throw new ConfigError(`App ${appId} installationOwner must be a GitHub login`)
      }
      config.installationOwner = v.installationOwner
    }
    apps.set(appId, config)
  }

  cachedEnvApps = { raw, apps }
  return apps
}

function getPrivateKey(env: ProxyEnv, appId: string): string {
  const key = env[`GITHUB_APP_${appId}_PRIVATE_KEY`]
  if (!key) throw new ConfigError(`GITHUB_APP_${appId}_PRIVATE_KEY is not configured`)
  // Allow keys stored on a single line with literal "\n" separators.
  return key.includes('\\n') ? key.replace(/\\n/g, '\n') : key
}

// ---------------------------------------------------------------------------
// App lookup: setup UI (database) apps take precedence over GITHUB_APPS env apps
// ---------------------------------------------------------------------------

export type ResolvedApp = { config: AppConfig; privateKey: string }

function toWorkflowRule(row: typeof workflowRules.$inferSelect): WorkflowRule {
  return {
    jobWorkflowRef: row.jobWorkflowRef,
    repositoryIds: row.repositoryIds ?? [],
    repositories: row.repositories.includes('*') ? '*' : row.repositories,
    permissions: row.allPermissions ? '*' : row.permissions,
    installations: asInstallations(row.installations ?? 'own', 'installations'),
    callers: asCallers(row.callers ?? 'owner', 'callers'),
  }
}

export async function resolveApp(appId: string, env: ProxyEnv): Promise<ResolvedApp | undefined> {
  if (!/^\d+$/.test(appId)) return undefined

  await ensureInstallationsColumn()
  const [app] = await db.select().from(githubApps).where(eq(githubApps.appId, appId))
  if (app) {
    const rules = await db.select().from(workflowRules).where(eq(workflowRules.appId, appId))
    return {
      config: { appId, workflows: rules.map(toWorkflowRule) },
      privateKey: decryptSecret(app.privateKeyEnc, secretContext(appId, 'private_key')),
    }
  }

  if (env.GITHUB_APPS) {
    const config = loadApps(env).get(appId)
    if (config) return { config, privateKey: getPrivateKey(env, appId) }
  }
  return undefined
}

export type LazyResolvedApp = { config: AppConfig; loadPrivateKey: () => string }

/**
 * Every configured app in a fixed two queries regardless of app count. Private keys are
 * decrypted only on demand, so callers can authorize first and skip work for denied apps.
 */
export async function loadAllApps(env: ProxyEnv): Promise<LazyResolvedApp[]> {
  await ensureInstallationsColumn()
  const [appRows, ruleRows] = await Promise.all([db.select().from(githubApps), db.select().from(workflowRules)])

  const rulesByApp = new Map<string, WorkflowRule[]>()
  for (const row of ruleRows) {
    const list = rulesByApp.get(row.appId) ?? []
    list.push(toWorkflowRule(row))
    rulesByApp.set(row.appId, list)
  }

  const apps = new Map<string, LazyResolvedApp>()
  for (const app of appRows) {
    apps.set(app.appId, {
      config: { appId: app.appId, workflows: rulesByApp.get(app.appId) ?? [] },
      loadPrivateKey: () => decryptSecret(app.privateKeyEnc, secretContext(app.appId, 'private_key')),
    })
  }
  if (env.GITHUB_APPS) {
    for (const [appId, config] of loadApps(env)) {
      if (!apps.has(appId)) apps.set(appId, { config, loadPrivateKey: () => getPrivateKey(env, appId) })
    }
  }
  return [...apps.values()].sort((a, b) => Number(a.config.appId) - Number(b.config.appId))
}

// ---------------------------------------------------------------------------
// GitHub App API
// ---------------------------------------------------------------------------

const GITHUB_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'github-oidc-app-proxy',
}

const pkcs8Cache = new Map<string, { source: string; pem: string }>()

/** GitHub issues PKCS#1 keys; WebCrypto (used by hono/jwt) needs PKCS#8. */
function toPkcs8(appId: string, pem: string): string {
  const hit = pkcs8Cache.get(appId)
  if (hit?.source === pem) return hit.pem
  const converted = createPrivateKey(pem).export({ type: 'pkcs8', format: 'pem' }).toString()
  pkcs8Cache.set(appId, { source: pem, pem: converted })
  return converted
}

export async function createAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return sign({ iat: now - 60, exp: now + 9 * 60, iss: appId }, toPkcs8(appId, privateKeyPem), 'RS256')
}

async function githubFetch(path: string, appJwt: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${GITHUB_API_ORIGIN}${path}`, {
    ...init,
    headers: { ...GITHUB_HEADERS, authorization: `Bearer ${appJwt}`, ...(init.headers ?? {}) },
  })
  if (!res.ok && res.status !== 404) {
    console.error('[gh-proxy] GitHub App request failed', path, res.status, await res.text().catch(() => ''))
    throw new GithubApiError(502, 'GitHub App authentication failed')
  }
  return res
}

async function githubJson<T>(path: string, appJwt: string, init: RequestInit = {}): Promise<T> {
  const res = await githubFetch(path, appJwt, init)
  if (res.status === 404) throw new GithubApiError(403, 'GitHub App is not installed for this target')
  return res.json() as Promise<T>
}

/** Installation id at `path`, or undefined when GitHub answers 404. A 404 is not logged. */
async function readInstallationId(path: string, appJwt: string): Promise<number | undefined> {
  const res = await githubFetch(path, appJwt)
  if (res.status === 404) return undefined
  const body = (await res.json()) as { id: number }
  return body.id
}

/**
 * The app's installation on `login`. Organizations use `/orgs/{org}/installation`;
 * user accounts use `/users/{username}/installation`. Logins are unique across both,
 * so a 404 on the org route is a user account, not a missing org installation.
 */
async function accountInstallationId(appJwt: string, login: string): Promise<number> {
  const encoded = encodeURIComponent(login)
  const org = await readInstallationId(`/orgs/${encoded}/installation`, appJwt)
  if (org !== undefined) return org
  const user = await readInstallationId(`/users/${encoded}/installation`, appJwt)
  if (user !== undefined) return user
  throw new GithubApiError(403, 'GitHub App is not installed for this target')
}

const installationIdCache = new Map<string, { id: number; expiresAt: number }>()

async function resolveInstallationId(app: AppConfig, appJwt: string, callerRepository: string): Promise<number> {
  if (app.installationId) return app.installationId

  const lookupPath = app.installationOwner
    ? `/account/${encodeURIComponent(app.installationOwner)}/installation`
    : `/repos/${callerRepository.split('/').map(encodeURIComponent).join('/')}/installation`
  const cacheKey = `${app.appId}:${lookupPath}`

  const hit = installationIdCache.get(cacheKey)
  if (hit && hit.expiresAt > Date.now()) return hit.id

  const id = app.installationOwner
    ? await accountInstallationId(appJwt, app.installationOwner)
    : await readInstallationId(lookupPath, appJwt)
  if (id === undefined) throw new GithubApiError(403, 'GitHub App is not installed for this target')
  installationIdCache.set(cacheKey, { id, expiresAt: Date.now() + 10 * 60 * 1000 })
  return id
}

export type Installation = {
  id: number
  account: { login: string; type: string } | null
  repository_selection: string
  permissions: Permissions
}

type GithubInstallation = {
  id: number
  account?: { login: string; type: string } | null
  repository_selection: string
  permissions: Permissions
}

function toInstallation(raw: GithubInstallation): Installation {
  return {
    id: raw.id,
    account: raw.account ? { login: raw.account.login, type: raw.account.type } : null,
    repository_selection: raw.repository_selection,
    permissions: raw.permissions,
  }
}

export type ListedInstallation = {
  app_id: string
  installation_id: number
  account: { login: string; type: string } | null
  repository_selection: string
  permissions: Permissions
}

/** One flat row for a matrix: the app id and the installation id, plus the account the installation is on. */
export function listedInstallation(appId: string, installation: Installation): ListedInstallation {
  return {
    app_id: appId,
    installation_id: installation.id,
    account: installation.account,
    repository_selection: installation.repository_selection,
    permissions: installation.permissions,
  }
}

/**
 * `*` matches any run of characters. One forward pass, no regex, so a glob cannot
 * backtrack. Comparison is case-insensitive, like GitHub logins.
 */
function matchesAccountGlob(login: string, pattern: string): boolean {
  const text = login.toLowerCase()
  const glob = pattern.toLowerCase()
  // GitHub account logins are at most 39 characters. Anything longer is not a login we match.
  if (text.length > 39 || glob.length > MAX_ACCOUNT_GLOB_LENGTH) return false
  let textIndex = 0
  let globIndex = 0
  let star = -1
  let mark = 0
  while (textIndex < text.length) {
    if (globIndex < glob.length && glob[globIndex] === text[textIndex]) {
      textIndex++
      globIndex++
    } else if (globIndex < glob.length && glob[globIndex] === '*') {
      star = globIndex
      mark = textIndex
      globIndex++
    } else if (star !== -1) {
      globIndex = star + 1
      mark++
      textIndex = mark
    } else {
      return false
    }
  }
  while (globIndex < glob.length && glob[globIndex] === '*') globIndex++
  return globIndex === glob.length
}

function accountAllowed(filter: InstallationFilter, login: string, callerRepository: string): boolean {
  if (filter === '*') return true
  const account = login.toLowerCase()
  if (!account) return false
  if (filter === 'own') {
    const owner = callerRepository.split('/')[0]?.toLowerCase() ?? ''
    return owner.length > 0 && account === owner
  }
  return filter.some((pattern) => matchesAccountGlob(account, pattern))
}

/**
 * An app pin narrows the set, then the workflow rule does. `own` is the calling
 * account, `*` is every installation, and a list is account-login globs.
 */
function isInstallationAllowed(
  app: AppConfig,
  installation: Installation,
  callerRepository: string,
  filter: InstallationFilter,
): boolean {
  if (app.installationId && installation.id !== app.installationId) return false
  if (
    app.installationOwner &&
    installation.account?.login.toLowerCase() !== app.installationOwner.toLowerCase()
  ) {
    return false
  }
  return accountAllowed(filter, installation.account?.login ?? '', callerRepository)
}

/** Installations the workflow may list and request tokens for. */
export async function listInstallations(
  app: AppConfig,
  privateKeyPem: string,
  callerRepository: string,
  filter: InstallationFilter,
): Promise<Installation[]> {
  const appJwt = await createAppJwt(app.appId, privateKeyPem)
  const all: Installation[] = []
  for (let page = 1; page <= 10; page++) {
    const batch = await githubJson<GithubInstallation[]>(`/app/installations?per_page=100&page=${page}`, appJwt)
    all.push(...batch.map(toInstallation))
    if (batch.length < 100) break
  }
  return all.filter((installation) => isInstallationAllowed(app, installation, callerRepository, filter))
}

const installationCache = new Map<string, { installation: Installation; expiresAt: number }>()

/**
 * Only GitHub's installation facts are cached; the allow check runs against the
 * current app config on every call, so owner/installation pin changes apply immediately.
 */
async function verifyInstallationId(
  app: AppConfig,
  appJwt: string,
  installationId: number,
  callerRepository: string,
  filter: InstallationFilter,
): Promise<number> {
  const cacheKey = `${app.appId}:${installationId}`
  let installation = installationCache.get(cacheKey)
  if (!installation || installation.expiresAt <= Date.now()) {
    const fetched = toInstallation(await githubJson<GithubInstallation>(`/app/installations/${installationId}`, appJwt))
    installation = { installation: fetched, expiresAt: Date.now() + 10 * 60 * 1000 }
    installationCache.set(cacheKey, installation)
  }
  if (!isInstallationAllowed(app, installation.installation, callerRepository, filter)) {
    throw new GithubApiError(403, 'Installation is not allowed for this app')
  }
  return installation.installation.id
}

const tokenCache = new Map<string, { token: string; expiresAt: number; permissions: Permissions }>()

function permissionsKey(permissions: Permissions | '*'): string {
  if (permissions === '*') return '*'
  return Object.keys(permissions)
    .sort()
    .map((name) => `${name}=${permissions[name]}`)
    .join(',')
}

/** Returns a (cached) installation access token for the app with the given grant. */
export async function getInstallationToken(
  app: AppConfig,
  privateKeyPem: string,
  callerRepository: string,
  grant: TokenGrant,
): Promise<string> {
  return (await getInstallationAccessToken(app, privateKeyPem, callerRepository, grant)).token
}

export async function getInstallationAccessToken(
  app: AppConfig,
  privateKeyPem: string,
  callerRepository: string,
  grant: TokenGrant,
  requestedInstallationId?: number,
): Promise<{ token: string; expiresAt: number; permissions: Permissions }> {
  const repositories = grant.repositories === '*' ? undefined : [...grant.repositories].sort()
  const cacheKeyBase = [
    app.appId,
    requestedInstallationId ?? app.installationId ?? app.installationOwner ?? ownerOf(callerRepository),
    repositories?.join(',') ?? '*',
    permissionsKey(grant.permissions),
  ].join(':')

  const appJwt = await createAppJwt(app.appId, privateKeyPem)
  // Authorize the installation before any cache hit so a cached token never outlives a rule or pin change.
  const candidate = requestedInstallationId ?? (await resolveInstallationId(app, appJwt, callerRepository))
  const installationId = await verifyInstallationId(
    app,
    appJwt,
    candidate,
    callerRepository,
    grant.installations,
  )
  const installation = installationCache.get(`${app.appId}:${installationId}`)?.installation
  const unrestricted = grant.permissions === '*'
  const permissions =
    grant.permissions === '*'
      ? (installation?.permissions ?? {})
      : grant.permissions
  const cacheKey = `${cacheKeyBase}:${permissionsKey(unrestricted ? '*' : permissions)}`

  const hit = tokenCache.get(cacheKey)
  if (hit && hit.expiresAt - 60_000 > Date.now()) return hit

  const body: Record<string, unknown> = {}
  if (!unrestricted) body.permissions = permissions
  if (repositories) body.repositories = repositories

  const { token, expires_at } = await githubJson<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`,
    appJwt,
    { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
  )
  const entry = { token, expiresAt: new Date(expires_at).getTime(), permissions }
  tokenCache.set(cacheKey, entry)
  return entry
}
