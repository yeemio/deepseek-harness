# Agent Note: Causal admission for ordinary Composer prompts

Status: implemented

English | [中文](2026-08-31-causal-composer-prompt-admission.zh.md)

## Problem

An extension could observe an ordinary browser prompt only after Session Controller had delegated its `UserMessage` to the Agent. The extension could not validate the exact serialized Client content, bind the exact Host-created message before inbox insertion, or refuse delivery without racing Agent execution. The prompt response also acknowledged acceptance without identifying the accepted message, and the ordinary Composer exposed only waking Queue and Steer delivery even though Agent already supports non-waking context injection.

## Decision

The ordinary Composer dispatches the awaited `conversation/prompt-submit` Client waterfall after serialization and before `SessionFace.prompt()`. Its frozen payload carries the target Session, existing `SessionRequestId`, frozen ordered content, delivery mode, and one `AbortSignal` that spans the remaining admission. A listener may reject or abort the submission; the Client then abandons its local echo and never calls the prompt Remote. Slash commands and direct subagent continuations do not use this waterfall.

Session Controller dispatches the awaited, Agent-scoped `session/prompt-pre-delegate` waterfall after it creates the exact frozen `UserMessage` and before it calls an Agent delivery method. The payload carries the Agent and its Session, complete validated prompt request, exact message, and admission signal. Listener rejection or cancellation prevents `followup()`, `steer()`, and `inject()`, so no Agent inbox splice or turn starts from that prompt.

The prompt Remote returns `{ accepted: true, requestId, messageId }` only after the selected Agent delivery method accepts the exact message. The request identity is the existing `SessionRequestId`; the change does not add a second correlation identity. Queue maps to `Agent.followup()`, Steer maps to `Agent.steer()`, and Inject maps to `Agent.inject()` without fallback or inference.

The public `inputActions.inject()` action submits the current ordinary draft as explicit non-waking context. Keyboard policy remains the closed Queue-or-Steer choice, and the default `inputActions.submit()` action remains Queue, so adding an integration action does not change existing gestures.

## Verification

Session Controller tests pin exact request, signal, frozen message, receipt identities, one-to-one delivery mapping, and zero Agent inbox or Session-log effect after listener rejection or cancellation. Conversation orchestration tests pin the serialized Client payload, pre-Remote ordering, echo abandonment, explicit Inject, and unchanged default Queue submission.

## Alternatives considered

**Observe a Session event after delegation.** Rejected because the Agent may already have spliced the inbox or started a turn before policy runs, so a later observer cannot provide admission authority.

**Add another prompt-submission identity.** Rejected because `SessionRequestId` already correlates the Client echo, prompt request, queue projection, and durable user source; another identifier would create reconciliation without adding information.

**Replace the stock Composer or add a slash command.** Rejected because an integration can enforce its policy through the generic awaited events while the ordinary Composer remains the interaction owner.

**Make Inject a keyboard preference.** Rejected because Inject does not wake execution and therefore is not interchangeable with the existing Busy Enter Queue-or-Steer policy.

## Consequences

An integration can bind or refuse the exact ordinary input at both Client and Host admission boundaries without private imports or Agent-loop changes. The waterfalls add only listener latency when extensions register them; with no listener, the existing submission path and gestures remain unchanged. A listener that performs durable coordination owns its own idempotency and failure vocabulary, while DSH owns only the awaited ordering, cancellation, exact identities, and Agent delivery result.
