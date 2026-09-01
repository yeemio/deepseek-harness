# Agent Note: Causal admission for ordinary Composer prompts

Status: implemented

English | [中文](2026-08-31-causal-composer-prompt-admission.zh.md)

## Problem

An extension could observe an ordinary browser prompt only after Session Controller had delegated its `UserMessage` to the Agent. The extension could not validate the exact serialized Client content, bind the exact Host-created message before inbox insertion, or refuse delivery without racing Agent execution. The prompt response also acknowledged acceptance without identifying the accepted message, and the ordinary Composer exposed only waking Queue and Steer delivery even though Agent already supports non-waking context injection.

## Decision

The ordinary Composer dispatches the awaited `conversation/prompt-submit` Client waterfall after serialization and before `SessionFace.prompt()`. Its frozen payload carries the target Session, existing `SessionRequestId`, frozen ordered content, delivery mode, and one `AbortSignal` that spans the remaining admission. The prompt Remote runs only inside the single-start final continuation: omitting `next()`, or rejecting or aborting before that continuation starts, makes the Client abandon its local echo without calling the Remote. Once the continuation starts, its Remote result is authoritative, so a listener failure after `next()` cannot convert an accepted submission into a retryable failure. Slash commands and direct subagent continuations do not use this waterfall.

Session Controller snapshots and deep-freezes the validated prompt request before its first await. A live Agent supplies its Session metadata and model selection directly; a cold Session supplies them through one retained, non-activating Session observation. After creating the exact frozen `UserMessage`, Session Controller dispatches the awaited, unscoped `session/prompt-pre-delegate` waterfall with immutable Session metadata, request, exact message, and admission signal. Agent activation and delivery run only inside the single-start final continuation, and cold resume receives the same signal. Omitting `next()`, or rejecting or cancelling before that continuation starts, therefore causes no Agent resume, publication, inbox splice, turn, or provider call. Once activation and delivery start, their result is authoritative: a later listener failure cannot rewrite completed delivery as a retryable failure, while cancellation still interrupts unfinished cold resume or delivery.

The prompt Remote returns `{ accepted: true, requestId, messageId }` only after the selected Agent delivery method accepts the exact message. The request identity is the existing `SessionRequestId`; the change does not add a second correlation identity. Queue maps to `Agent.followup()`, Steer maps to `Agent.steer()`, and Inject maps to `Agent.inject()` without fallback or inference.

The public `inputActions.inject()` action submits the current ordinary draft as explicit non-waking context. Keyboard policy remains the closed Queue-or-Steer choice, and the default `inputActions.submit()` action remains Queue, so adding an integration action does not change existing gestures.

## Verification

Session Controller tests pin detached deep-frozen request content, immutable request and message identities across caller and listener mutation, one-to-one delivery mapping, zero Agent resume, publication, inbox, or Session-log effect when a cold persisted Session is vetoed or cancelled before release, and cancellation isolation across shared cold resume. Conversation orchestration tests pin the serialized Client payload, pre-Remote ordering, omitted-continuation veto and echo abandonment, post-release result authority, explicit Inject, and unchanged default Queue submission.

## Alternatives considered

**Observe a Session event after delegation.** Rejected because the Agent may already have spliced the inbox or started a turn before policy runs, so a later observer cannot provide admission authority.

**Keep Host admission Agent-scoped.** Rejected because resolving the scope would activate a cold Agent before the listener could refuse it. Immutable persisted Session metadata identifies the target without granting lifecycle authority.

**Add another prompt-submission identity.** Rejected because `SessionRequestId` already correlates the Client echo, prompt request, queue projection, and durable user source; another identifier would create reconciliation without adding information.

**Replace the stock Composer or add a slash command.** Rejected because an integration can enforce its policy through the generic awaited events while the ordinary Composer remains the interaction owner.

**Make Inject a keyboard preference.** Rejected because Inject does not wake execution and therefore is not interchangeable with the existing Busy Enter Queue-or-Steer policy.

## Consequences

An integration can bind or refuse the exact ordinary input at both Client and Host admission boundaries without private imports or Agent-loop changes. Host listeners receive immutable Session metadata rather than a live Agent, so policy cannot depend on activation that it is meant to authorize. The waterfalls add only listener latency when extensions register them; with no listener, the existing submission path and gestures remain unchanged. A listener that performs durable coordination owns its own idempotency and failure vocabulary, while DSH owns only the awaited ordering, cancellation, exact identities, and Agent delivery result.
