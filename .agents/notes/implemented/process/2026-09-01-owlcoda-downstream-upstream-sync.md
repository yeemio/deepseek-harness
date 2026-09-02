# Agent Note: Keep the OwlCoda downstream synchronized with official DSH

Status: implemented

English | [中文](2026-09-01-owlcoda-downstream-upstream-sync.zh.md)

## Problem

OwlCoda needs a small DSH extension seam that is not present in the official source line. Waiting for that seam to appear upstream would stop product integration, while copying selected files or packages without a durable relationship to official DSH would make later security fixes, compatibility changes, and release identity impossible to audit.

A downstream branch is useful only if maintainers can state which official commit it contains, which accepted downstream patch it preserves, what changed on each side, and whether one release mixes packages from different source identities.

## Decision

The OwlCoda DSH source line is a merge-forward downstream of `deepseek-ai/deepseek-harness`. The official repository is the `upstream` remote, the OwlCoda-maintained repository is the `fork` remote, and accepted downstream history is never rebased or force-rewritten.

[`scripts/owlcoda-downstream.manifest.json`](../../../../scripts/owlcoda-downstream.manifest.json) is the machine-readable source identity. It pins the last adopted official commit and version, the accepted downstream patch commit that must remain in ancestry, the downstream source revision, the two repository identities, the merge-forward rule, and the prohibition on mixed package-family versions.

[`scripts/verify-owlcoda-downstream.ts`](../../../../scripts/verify-owlcoda-downstream.ts) is a read-only local verifier. It validates both remotes, resolves every pinned identity to a full commit, checks required ancestry, distinguishes a current downstream from an unmerged official advance and from a merged-but-unrecorded advance, and reports official-only commits, downstream-only commits, changed paths, and the intersection between new official paths and the required downstream patch.

The verifier deliberately does not fetch. Its result describes the named local remote-tracking ref exactly; a synchronization or release workflow fetches the public `upstream` branch and tags immediately before running it, so network freshness and source-graph validation remain separate, observable steps.

## Synchronization contract

A synchronization starts from the last accepted downstream commit, fetches `upstream/master`, and runs the verifier before changing source. An `upstream-advanced` result is the required review input: the reported overlap identifies paths that need semantic conflict review even when Git can merge them automatically.

The new candidate merges the fetched official commit with `--no-ff`. It does not rebase or replay the accepted downstream commits onto a rewritten base. After conflict resolution and the focused tests owned by every touched subsystem, the manifest adopts the exact official commit and version. If the required downstream implementation changed, a separate accepted source commit becomes the new required patch commit and the source revision increases.

The manifest update follows the source or merge commit so it can pin an already existing commit without self-reference. `pnpm run verify-owlcoda-downstream` must then return `ready`, and the previously accepted causal submission-seam checks remain required whenever the synchronization can affect that seam.

If official DSH implements an equivalent public seam, the local delta is removed in a reviewed downstream commit rather than silently abandoned. Contract tests remain until the official behavior has been independently accepted as a replacement, and the manifest then pins the accepted replacement state.

## Release identity and recovery

The downstream source version is the official version plus an `owlcoda` revision. The Alpha 4 revision 2 repository version is `0.1.2-alpha.4.owlcoda.2`, and Python release artifacts use its PEP 440 spelling `0.1.2a4+owlcoda.2`. Every DSH package used by one OwlCoda product candidate comes from one exact downstream commit and one uniform family version; an official package and a downstream package are not combined into one candidate.

`pnpm run release:owlcoda:verify` first requires the root package to carry the manifest's downstream source version, then composes the downstream graph check with the repository's existing DSH release-family version and publish-order checks. It is a preflight only: it does not grant publication authority, create a tag, publish a package, deploy a product, or activate a runtime.

Each accepted package family is immutable. Recovery selects the previously accepted complete family and its source commit instead of rebuilding old version labels or reverting only part of the family.

## Verification

Focused temporary-repository coverage proves that the verifier leaves Git state unchanged, rejects a downstream that lost its required patch ancestry, reports official advances and path overlap, requires a manifest update after an official commit has already been merged, and preserves the downstream patch path set after a newer official base is adopted.

## Alternatives considered

**Wait for official DSH before integrating OwlCoda.** This avoids downstream ownership but leaves the product blocked on an upstream schedule and does not solve the currently missing interception seam.

**Copy source files or mix official and downstream packages.** This looks smaller than a maintained source line but destroys one-to-one source and package identity, makes compatibility failures hard to reproduce, and prevents atomic rollback.

**Replace the official Composer from an external plugin.** The current public surface cannot safely interpose on the stock Composer before prompt dispatch, so a takeover would duplicate upstream UI behavior and create a larger, more fragile fork boundary.

**Rebase a patch stack onto each official release.** A short history is visually tidy, but rewriting accepted commits breaks candidate identity, invalidates prior evidence, and weakens rollback provenance. Merge-forward history keeps both official ancestry and accepted downstream ancestry observable.

**Fetch inside the verifier.** This would make a source-graph report mutate refs and depend on network state. Keeping fetch explicit lets CI and maintainers retain a separate freshness receipt while the verifier remains deterministic and testable.

## Consequences

OwlCoda owns the cost of reviewing each official advance, resolving semantic overlap, re-running affected DSH and OwlCoda acceptance checks, and producing one complete package family before integration. Official updates are therefore not automatic promotion events.

In return, the required extension can move without waiting for upstream while every downstream candidate remains tied to an exact official base, an inspectable local delta, a uniform release identity, and an immutable recovery source.
