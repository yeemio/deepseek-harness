# Agent Note: 普通 Composer prompt 的因果准入

Status: implemented

[English](2026-08-31-causal-composer-prompt-admission.md) | 中文

## 问题

扩展只能在 Session Controller 已把普通浏览器 prompt 的 `UserMessage` 交给 Agent 后观察它。扩展无法验证 Client 序列化后的精确内容、在写入 inbox 前绑定 Host 创建的精确消息，也无法在不与 Agent 执行竞态的情况下拒绝交付。prompt 响应只确认接纳而不标识已接纳的消息；普通 Composer 也只公开会唤醒执行的 Queue 与 Steer 交付，而 Agent 已支持不唤醒执行的上下文注入。

## 决定

普通 Composer 在序列化之后、调用 `SessionFace.prompt()` 之前分派 awaited `conversation/prompt-submit` Client waterfall。其冻结 payload 携带目标 Session、现有 `SessionRequestId`、冻结且有序的内容、交付模式，以及覆盖剩余准入流程的同一个 `AbortSignal`。listener 可以拒绝或中止提交；Client 随后放弃本地回显，并且绝不调用 prompt Remote。slash command 与 direct subagent continuation 不使用该 waterfall。

Session Controller 在创建精确且冻结的 `UserMessage` 之后、调用 Agent 交付方法之前，分派 awaited、Agent-scoped `session/prompt-pre-delegate` waterfall。payload 携带 Agent 及其 Session、完整且已验证的 prompt request、精确消息与准入 signal。listener 拒绝或取消会阻止 `followup()`、`steer()` 和 `inject()`，因此该 prompt 不会触发 Agent inbox splice 或 turn。

只有所选 Agent 交付方法接纳精确消息后，prompt Remote 才返回 `{ accepted: true, requestId, messageId }`。request identity 使用现有 `SessionRequestId`，该变更不增加第二个关联 identity。Queue 映射到 `Agent.followup()`，Steer 映射到 `Agent.steer()`，Inject 映射到 `Agent.inject()`，不存在 fallback 或推断。

公开的 `inputActions.inject()` action 把当前普通草稿作为显式且不唤醒执行的上下文提交。键盘策略仍是封闭的 Queue 或 Steer 选择，默认 `inputActions.submit()` action 仍为 Queue，因此新增 integration action 不改变现有 gesture。

## 验证

Session Controller 测试固定精确 request、signal、冻结消息、receipt identity、一对一交付映射，以及 listener 拒绝或取消后的零 Agent inbox 与 Session log 效果。Conversation orchestration 测试固定序列化 Client payload、Remote 前置顺序、回显放弃、显式 Inject，以及不变的默认 Queue 提交。

## 考虑过的替代方案

**在交付后观察 Session event。**拒绝，因为 Agent 可能已在 policy 运行前 splice inbox 或启动 turn，后置 observer 无法提供准入 authority。

**新增另一个 prompt submission identity。**拒绝，因为 `SessionRequestId` 已关联 Client 回显、prompt request、queue projection 与 durable user source；另一个 identifier 只会增加 reconciliation，不会增加信息。

**替换 stock Composer 或新增 slash command。**拒绝，因为 integration 可以通过通用 awaited event 执行 policy，同时普通 Composer 仍保持 interaction owner 身份。

**把 Inject 设为键盘偏好。**拒绝，因为 Inject 不唤醒执行，因此不能与现有 Busy Enter Queue 或 Steer 策略互换。

## 后果

integration 可以在 Client 与 Host 两个准入边界绑定或拒绝精确普通输入，而无需 private import 或 Agent-loop 变更。只有扩展注册 listener 时 waterfall 才增加 listener latency；没有 listener 时，既有提交路径与 gesture 保持不变。执行 durable coordination 的 listener 拥有自己的幂等与失败词汇，DSH 只拥有 awaited ordering、取消、精确 identity 与 Agent 交付结果。
