/** Focused Git-graph coverage for the OwlCoda downstream synchronization verifier. */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { inspectOwlCodaDownstream } from './verify-owlcoda-downstream.ts'

interface Fixture {
  root: string
  base: string
  patch: string
}

const fixtureRoots: string[] = []

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function commit(root: string, path: string, content: string, message: string): string {
  write(join(root, path), content)
  git(root, ['add', '--', path])
  git(root, ['commit', '-m', message])
  return git(root, ['rev-parse', 'HEAD'])
}

function writeManifest(root: string, base: string, patch: string): void {
  write(join(root, 'scripts/owlcoda-downstream.manifest.json'), `${JSON.stringify({
    schemaVersion: 1,
    upstream: {
      repository: 'deepseek-ai/deepseek-harness',
      remote: 'upstream',
      branch: 'master',
      syncedCommit: base,
      syncedVersion: '0.1.2-alpha.3',
    },
    downstream: {
      repository: 'yeemio/deepseek-harness',
      remote: 'fork',
      requiredPatchCommit: patch,
      sourceRevision: 4,
    },
    sync: { strategy: 'merge-forward', historyRewriteAllowed: false },
    packageFamily: {
      versionRule: 'upstream-version-plus-owlcoda-revision',
      mixedVersionsAllowed: false,
    },
  }, null, 2)}\n`)
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dsh-owlcoda-downstream-'))
  fixtureRoots.push(root)
  const hooks = join(root, '.test-hooks')
  mkdirSync(hooks)
  git(root, ['init', '--initial-branch=master'])
  git(root, ['config', 'user.email', 'downstream@example.com'])
  git(root, ['config', 'user.name', 'Downstream Tests'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  git(root, ['config', 'core.hooksPath', hooks])
  write(join(root, 'package.json'), '{"version":"0.1.2-alpha.3"}\n')
  write(join(root, 'shared.ts'), 'export const value = 1\n')
  git(root, ['add', '--', 'package.json', 'shared.ts'])
  git(root, ['commit', '-m', 'official base'])
  const base = git(root, ['rev-parse', 'HEAD'])
  git(root, ['remote', 'add', 'upstream', 'https://github.com/deepseek-ai/deepseek-harness.git'])
  git(root, ['remote', 'add', 'fork', 'https://github.com/yeemio/deepseek-harness.git'])
  git(root, ['update-ref', 'refs/remotes/upstream/master', base])
  git(root, ['switch', '-c', 'downstream'])
  const patch = commit(root, 'patch.ts', 'export const patch = true\n', 'required patch')
  writeManifest(root, base, patch)
  return { root, base, patch }
}

function repositoryState(root: string): Record<string, string> {
  return {
    head: git(root, ['rev-parse', 'HEAD']),
    refs: git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    status: git(root, ['status', '--porcelain=v2', '--branch']),
  }
}

describe('verify-owlcoda-downstream', () => {
  it('accepts the exact synced upstream and required downstream patch without changing Git state', () => {
    const { root, base, patch } = fixture()
    const before = repositoryState(root)

    const result = inspectOwlCodaDownstream([], root)

    expect(result.exitCode).toBe(0)
    expect(result.report.state).toBe('ready')
    expect(result.report.ready).toBe(true)
    expect(result.report.resolved).toMatchObject({
      upstreamCommit: base,
      syncedCommit: base,
      requiredPatchCommit: patch,
    })
    expect(result.report.versions.downstreamSource).toBe('0.1.2-alpha.3.owlcoda.4')
    expect(result.report.versions).toMatchObject({
      headRootPackage: '0.1.2-alpha.3',
      sourceVersionMatches: false,
    })
    expect(result.report.commits).toEqual({ upstreamOnly: 0, downstreamOnly: 1 })
    expect(result.report.paths.overlapping).toEqual([])
    expect(repositoryState(root)).toEqual(before)
  })

  it('reports a fresh official commit and every path overlapping the required patch', () => {
    const { root, base, patch } = fixture()
    git(root, ['switch', '-c', 'overlapping-patch', base])
    commit(root, 'shared.ts', 'export const value = 2\n', 'downstream shared change')
    const overlappingPatch = git(root, ['rev-parse', 'HEAD'])
    writeManifest(root, base, overlappingPatch)
    git(root, ['add', 'scripts/owlcoda-downstream.manifest.json'])
    git(root, ['commit', '-m', 'record overlapping patch'])
    const downstreamHead = git(root, ['rev-parse', 'HEAD'])
    git(root, ['switch', '-c', 'official-next', base])
    const officialNext = commit(root, 'shared.ts', 'export const value = 3\n', 'official shared change')
    git(root, ['update-ref', 'refs/remotes/upstream/master', officialNext])
    git(root, ['switch', '--detach', downstreamHead])

    const result = inspectOwlCodaDownstream([], root)

    expect(result.exitCode).toBe(2)
    expect(result.report.state).toBe('upstream-advanced')
    expect(result.report.commits.upstreamOnly).toBe(1)
    expect(result.report.paths.upstreamSinceSync).toEqual(['shared.ts'])
    expect(result.report.paths.requiredPatch).toEqual(['shared.ts'])
    expect(result.report.paths.overlapping).toEqual(['shared.ts'])
    expect(result.report.resolved.requiredPatchCommit).toBe(overlappingPatch)
    expect(patch).not.toBe(overlappingPatch)
  })

  it('requires the manifest to adopt an official commit already merged into the downstream', () => {
    const { root, base } = fixture()
    const downstreamBranch = git(root, ['branch', '--show-current'])
    git(root, ['switch', '-c', 'official-next', base])
    const officialNext = commit(root, 'official.ts', 'export const official = true\n', 'official next')
    git(root, ['update-ref', 'refs/remotes/upstream/master', officialNext])
    git(root, ['switch', downstreamBranch])
    git(root, ['merge', '--no-ff', '--no-edit', 'refs/remotes/upstream/master'])

    const result = inspectOwlCodaDownstream([], root)

    expect(result.exitCode).toBe(2)
    expect(result.report.state).toBe('manifest-stale')
    expect(result.report.commits.upstreamOnly).toBe(0)
    expect(result.report.resolved.upstreamCommit).toBe(officialNext)
    expect(result.report.resolved.syncedCommit).toBe(base)
  })

  it('keeps the required patch path set stable after adopting a newer official base', () => {
    const { root, base, patch } = fixture()
    const downstreamBranch = git(root, ['branch', '--show-current'])
    git(root, ['switch', '-c', 'official-next', base])
    const officialNext = commit(root, 'official.ts', 'export const official = true\n', 'official next')
    git(root, ['update-ref', 'refs/remotes/upstream/master', officialNext])
    git(root, ['switch', downstreamBranch])
    git(root, ['merge', '--no-ff', '--no-edit', 'refs/remotes/upstream/master'])
    writeManifest(root, officialNext, patch)

    const result = inspectOwlCodaDownstream([], root)

    expect(result.exitCode).toBe(0)
    expect(result.report.state).toBe('ready')
    expect(result.report.resolved.requiredPatchBaseCommit).toBe(base)
    expect(result.report.paths.requiredPatch).toEqual(['patch.ts'])
    expect(result.report.paths.upstreamSinceSync).toEqual([])
  })

  it('rejects a downstream head that drops the required patch ancestry', () => {
    const { root, base } = fixture()
    git(root, ['switch', '--detach', base])

    expect(() => inspectOwlCodaDownstream([], root))
      .toThrow('downstream head does not contain the required OwlCoda patch commit')
  })

  it('blocks release preflight until the package family carries the downstream source version', () => {
    const { root } = fixture()

    expect(() => inspectOwlCodaDownstream(['--require-source-version'], root))
      .toThrow('downstream release requires root package version 0.1.2-alpha.3.owlcoda.4')
  })
})
