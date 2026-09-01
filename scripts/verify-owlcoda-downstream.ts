/** Verify that the OwlCoda DSH downstream contains its required patch and a current official base. */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, TextDecoder } from 'node:util'

const FORMAT_VERSION = 1
const MANIFEST_PATH = 'scripts/owlcoda-downstream.manifest.json'
const MAX_GIT_OUTPUT = 64 * 1024 * 1024
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const COMMIT_RE = /^[0-9a-f]{40}$/u
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u

interface UpstreamManifest {
  repository: string
  remote: string
  branch: string
  syncedCommit: string
  syncedVersion: string
}

interface DownstreamManifest {
  repository: string
  remote: string
  requiredPatchCommit: string
  sourceRevision: number
}

interface SyncManifest {
  strategy: 'merge-forward'
  historyRewriteAllowed: false
}

interface PackageFamilyManifest {
  versionRule: 'upstream-version-plus-owlcoda-revision'
  mixedVersionsAllowed: false
}

interface OwlCodaDownstreamManifest {
  schemaVersion: 1
  upstream: UpstreamManifest
  downstream: DownstreamManifest
  sync: SyncManifest
  packageFamily: PackageFamilyManifest
}

interface CommandOptions {
  manifest: string
  head: string
  upstreamRef: string | undefined
  requireSourceVersion: boolean
}

interface GitCommandResult {
  status: number | null
  stdout: Buffer
  stderr: Buffer
  error: Error | undefined
}

export type OwlCodaDownstreamState = 'ready' | 'upstream-advanced' | 'manifest-stale'

export interface OwlCodaDownstreamReport {
  formatVersion: typeof FORMAT_VERSION
  state: OwlCodaDownstreamState
  ready: boolean
  repositoryRoot: string
  manifestPath: string
  input: {
    head: string
    upstreamRef: string
    upstreamRemote: string
    downstreamRemote: string
  }
  repositories: {
    upstream: string
    downstream: string
  }
  resolved: {
    headCommit: string
    upstreamCommit: string
    syncedCommit: string
    requiredPatchCommit: string
    mergeBaseCommit: string
    requiredPatchBaseCommit: string
  }
  versions: {
    upstream: string
    downstreamSource: string
    headRootPackage: string
    sourceVersionMatches: boolean
  }
  commits: {
    upstreamOnly: number
    downstreamOnly: number
  }
  paths: {
    upstreamSinceSync: string[]
    requiredPatch: string[]
    overlapping: string[]
  }
  policy: {
    syncStrategy: 'merge-forward'
    historyRewriteAllowed: false
    mixedPackageVersionsAllowed: false
  }
}

export interface OwlCodaDownstreamCommandResult {
  exitCode: 0 | 2
  output: string
  report: OwlCodaDownstreamReport
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[], label: string): void {
  const actual = Object.keys(record).sort()
  const wanted = [...expected].sort()
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} must contain exactly: ${wanted.join(', ')}`)
  }
}

function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error(`${label}.${key} must be a non-empty normalized string`)
  }
  return value
}

function commitField(record: Record<string, unknown>, key: string, label: string): string {
  const value = stringField(record, key, label)
  if (!COMMIT_RE.test(value)) throw new Error(`${label}.${key} must be a full lowercase Git commit`)
  return value
}

function repositoryField(record: Record<string, unknown>, key: string, label: string): string {
  const value = stringField(record, key, label)
  if (!REPOSITORY_RE.test(value)) throw new Error(`${label}.${key} must be an owner/repository identifier`)
  return value
}

function readManifest(path: string): OwlCodaDownstreamManifest {
  const root = recordOf(JSON.parse(readFileSync(path, 'utf8')) as unknown, 'manifest')
  exactKeys(root, ['schemaVersion', 'upstream', 'downstream', 'sync', 'packageFamily'], 'manifest')
  if (root.schemaVersion !== 1) throw new Error('manifest.schemaVersion must equal 1')

  const upstream = recordOf(root.upstream, 'manifest.upstream')
  exactKeys(upstream, ['repository', 'remote', 'branch', 'syncedCommit', 'syncedVersion'], 'manifest.upstream')
  const downstream = recordOf(root.downstream, 'manifest.downstream')
  exactKeys(
    downstream,
    ['repository', 'remote', 'requiredPatchCommit', 'sourceRevision'],
    'manifest.downstream',
  )
  const sync = recordOf(root.sync, 'manifest.sync')
  exactKeys(sync, ['strategy', 'historyRewriteAllowed'], 'manifest.sync')
  const packageFamily = recordOf(root.packageFamily, 'manifest.packageFamily')
  exactKeys(packageFamily, ['versionRule', 'mixedVersionsAllowed'], 'manifest.packageFamily')

  const sourceRevision = downstream.sourceRevision
  if (!Number.isSafeInteger(sourceRevision) || Number(sourceRevision) < 1) {
    throw new Error('manifest.downstream.sourceRevision must be a positive integer')
  }
  if (sync.strategy !== 'merge-forward') throw new Error('manifest.sync.strategy must equal merge-forward')
  if (sync.historyRewriteAllowed !== false) {
    throw new Error('manifest.sync.historyRewriteAllowed must remain false')
  }
  if (packageFamily.versionRule !== 'upstream-version-plus-owlcoda-revision') {
    throw new Error('manifest.packageFamily.versionRule is unsupported')
  }
  if (packageFamily.mixedVersionsAllowed !== false) {
    throw new Error('manifest.packageFamily.mixedVersionsAllowed must remain false')
  }

  return {
    schemaVersion: 1,
    upstream: {
      repository: repositoryField(upstream, 'repository', 'manifest.upstream'),
      remote: stringField(upstream, 'remote', 'manifest.upstream'),
      branch: stringField(upstream, 'branch', 'manifest.upstream'),
      syncedCommit: commitField(upstream, 'syncedCommit', 'manifest.upstream'),
      syncedVersion: stringField(upstream, 'syncedVersion', 'manifest.upstream'),
    },
    downstream: {
      repository: repositoryField(downstream, 'repository', 'manifest.downstream'),
      remote: stringField(downstream, 'remote', 'manifest.downstream'),
      requiredPatchCommit: commitField(downstream, 'requiredPatchCommit', 'manifest.downstream'),
      sourceRevision: Number(sourceRevision),
    },
    sync: { strategy: 'merge-forward', historyRewriteAllowed: false },
    packageFamily: {
      versionRule: 'upstream-version-plus-owlcoda-revision',
      mixedVersionsAllowed: false,
    },
  }
}

function parseOptions(args: string[]): CommandOptions {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: {
      manifest: { type: 'string', default: MANIFEST_PATH },
      head: { type: 'string', default: 'HEAD' },
      'upstream-ref': { type: 'string' },
      'require-source-version': { type: 'boolean', default: false },
    },
  })
  return {
    manifest: values.manifest,
    head: values.head,
    upstreamRef: values['upstream-ref'],
    requireSourceVersion: values['require-source-version'],
  }
}

function executeGit(root: string, args: string[]): GitCommandResult {
  const result = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
    maxBuffer: MAX_GIT_OUTPUT,
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  }
}

function decode(output: Buffer, context: string): string {
  try {
    return UTF8_DECODER.decode(output)
  } catch {
    throw new Error(`${context}: Git output is not valid UTF-8`)
  }
}

function gitFailure(result: GitCommandResult): string {
  return result.error?.message
    ?? (decode(result.stderr, 'Git failure').trim() || `Git exited with status ${String(result.status)}`)
}

function requireGit(root: string, args: string[], context: string): string {
  const result = executeGit(root, args)
  if (result.status !== 0) throw new Error(`${context}: ${gitFailure(result)}`)
  return decode(result.stdout, context).trim()
}

function resolveCommit(root: string, ref: string, label: string): string {
  const result = executeGit(root, [
    '-c',
    'core.warnAmbiguousRefs=true',
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${ref}^{commit}`,
  ])
  const stderr = decode(result.stderr, `resolve ${label}`)
  if (/\bambiguous\b/iu.test(stderr)) throw new Error(`${label} ${JSON.stringify(ref)} is ambiguous`)
  if (result.status !== 0) throw new Error(`${label} ${JSON.stringify(ref)} does not resolve: ${gitFailure(result)}`)
  const commits = decode(result.stdout, `resolve ${label}`).trim().split(/\r?\n/u).filter(Boolean)
  if (commits.length !== 1 || !COMMIT_RE.test(commits[0] ?? '')) {
    throw new Error(`${label} ${JSON.stringify(ref)} did not resolve to one commit`)
  }
  return commits[0] as string
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  const result = executeGit(root, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error(`cannot compare Git ancestry: ${gitFailure(result)}`)
}

function pathSet(root: string, from: string, to: string, context: string): string[] {
  const result = executeGit(root, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    from,
    to,
    '--',
  ])
  if (result.status !== 0) throw new Error(`${context}: ${gitFailure(result)}`)
  const paths: string[] = []
  let start = 0
  for (let end = 0; end < result.stdout.length; end += 1) {
    if (result.stdout[end] !== 0) continue
    if (end > start) paths.push(decode(result.stdout.subarray(start, end), context))
    start = end + 1
  }
  return [...new Set(paths)].sort()
}

function commitCounts(root: string, upstream: string, head: string): [number, number] {
  const output = requireGit(
    root,
    ['rev-list', '--left-right', '--count', `${upstream}...${head}`],
    'cannot count upstream and downstream commits',
  )
  const match = /^(\d+)\s+(\d+)$/u.exec(output)
  if (match === null) throw new Error('Git returned invalid upstream/downstream commit counts')
  return [Number(match[1]), Number(match[2])]
}

function repositoryFromRemote(url: string): string | undefined {
  const match = /github\.com(?::|\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/u.exec(url)
  return match?.[1]
}

function verifyRemoteRepository(root: string, remote: string, repository: string, label: string): void {
  const remoteUrl = requireGit(
    root,
    ['remote', 'get-url', remote],
    `cannot read ${label} remote ${JSON.stringify(remote)}`,
  )
  if (repositoryFromRemote(remoteUrl)?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error(
      `${label} remote ${JSON.stringify(remote)} resolves to ${JSON.stringify(remoteUrl)}, not ${repository}`,
    )
  }
}

function downstreamSourceVersion(upstreamVersion: string, revision: number): string {
  return upstreamVersion.includes('-')
    ? `${upstreamVersion}.owlcoda.${String(revision)}`
    : `${upstreamVersion}-owlcoda.${String(revision)}`
}

function packageVersionAtCommit(root: string, commit: string): string {
  const content = requireGit(
    root,
    ['show', `${commit}:package.json`],
    'cannot read the root package manifest from the downstream head',
  )
  const manifest = recordOf(JSON.parse(content) as unknown, 'root package manifest')
  return stringField(manifest, 'version', 'root package manifest')
}

function collectReport(options: CommandOptions, cwd: string): OwlCodaDownstreamReport {
  const root = requireGit(cwd, ['rev-parse', '--show-toplevel'], 'cannot locate a Git worktree')
  const manifestPath = resolve(root, options.manifest)
  const manifest = readManifest(manifestPath)
  const upstreamRef = options.upstreamRef
    ?? `refs/remotes/${manifest.upstream.remote}/${manifest.upstream.branch}`

  verifyRemoteRepository(root, manifest.upstream.remote, manifest.upstream.repository, 'upstream')
  verifyRemoteRepository(root, manifest.downstream.remote, manifest.downstream.repository, 'downstream')

  const headCommit = resolveCommit(root, options.head, 'head ref')
  const upstreamCommit = resolveCommit(root, upstreamRef, 'upstream ref')
  const syncedCommit = resolveCommit(root, manifest.upstream.syncedCommit, 'manifest synced commit')
  const requiredPatchCommit = resolveCommit(
    root,
    manifest.downstream.requiredPatchCommit,
    'required patch commit',
  )
  if (!isAncestor(root, syncedCommit, headCommit)) {
    throw new Error('downstream head does not contain the recorded upstream sync commit')
  }
  if (!isAncestor(root, requiredPatchCommit, headCommit)) {
    throw new Error('downstream head does not contain the required OwlCoda patch commit')
  }
  if (!isAncestor(root, syncedCommit, upstreamCommit)) {
    throw new Error('official upstream history no longer contains the recorded sync commit')
  }

  const upstreamIsInHead = isAncestor(root, upstreamCommit, headCommit)
  const state: OwlCodaDownstreamState = upstreamCommit === syncedCommit
    ? 'ready'
    : upstreamIsInHead ? 'manifest-stale' : 'upstream-advanced'
  const [upstreamOnly, downstreamOnly] = commitCounts(root, upstreamCommit, headCommit)
  const mergeBaseCommit = requireGit(
    root,
    ['merge-base', upstreamCommit, headCommit],
    'cannot resolve the upstream/downstream merge base',
  )
  const requiredPatchBaseCommit = requireGit(
    root,
    ['merge-base', upstreamCommit, requiredPatchCommit],
    'cannot resolve the official/required-patch merge base',
  )
  const upstreamSinceSync = pathSet(root, syncedCommit, upstreamCommit, 'cannot inspect upstream paths')
  const requiredPatch = pathSet(
    root,
    requiredPatchBaseCommit,
    requiredPatchCommit,
    'cannot inspect required patch paths',
  )
  const upstreamPathSet = new Set(upstreamSinceSync)
  const expectedSourceVersion = downstreamSourceVersion(
    manifest.upstream.syncedVersion,
    manifest.downstream.sourceRevision,
  )
  const headRootPackageVersion = packageVersionAtCommit(root, headCommit)
  const sourceVersionMatches = headRootPackageVersion === expectedSourceVersion
  if (options.requireSourceVersion && !sourceVersionMatches) {
    throw new Error(
      `downstream release requires root package version ${expectedSourceVersion}, got ${headRootPackageVersion}`,
    )
  }

  return {
    formatVersion: FORMAT_VERSION,
    state,
    ready: state === 'ready',
    repositoryRoot: root,
    manifestPath: options.manifest,
    input: {
      head: options.head,
      upstreamRef,
      upstreamRemote: manifest.upstream.remote,
      downstreamRemote: manifest.downstream.remote,
    },
    repositories: {
      upstream: manifest.upstream.repository,
      downstream: manifest.downstream.repository,
    },
    resolved: {
      headCommit,
      upstreamCommit,
      syncedCommit,
      requiredPatchCommit,
      mergeBaseCommit,
      requiredPatchBaseCommit,
    },
    versions: {
      upstream: manifest.upstream.syncedVersion,
      downstreamSource: expectedSourceVersion,
      headRootPackage: headRootPackageVersion,
      sourceVersionMatches,
    },
    commits: { upstreamOnly, downstreamOnly },
    paths: {
      upstreamSinceSync,
      requiredPatch,
      overlapping: requiredPatch.filter(path => upstreamPathSet.has(path)),
    },
    policy: {
      syncStrategy: manifest.sync.strategy,
      historyRewriteAllowed: manifest.sync.historyRewriteAllowed,
      mixedPackageVersionsAllowed: manifest.packageFamily.mixedVersionsAllowed,
    },
  }
}

/**
 * Render one deterministic downstream status report without fetching or changing Git state.
 * @param args - Command-line arguments after the script path.
 * @param cwd - Directory whose containing Git worktree is inspected.
 * @returns The report and exit code; code 2 means a merge-forward or manifest update is required.
 */
export function inspectOwlCodaDownstream(args: string[], cwd: string): OwlCodaDownstreamCommandResult {
  const options = parseOptions(args)
  const report = collectReport(options, cwd)
  return {
    exitCode: report.ready ? 0 : 2,
    output: `${JSON.stringify(report, null, 2)}\n`,
    report,
  }
}

const entryPath = process.argv[1]
if (entryPath !== undefined && resolve(entryPath) === fileURLToPath(import.meta.url)) {
  try {
    const result = inspectOwlCodaDownstream(process.argv.slice(2), process.cwd())
    process.stdout.write(result.output)
    process.exitCode = result.exitCode
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`verify-owlcoda-downstream: ${message}\n`)
    process.exitCode = 1
  }
}
