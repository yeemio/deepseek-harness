// @vitest-environment jsdom
// ConversationController scope addressing over the runtime's real scope tag:
// TestSessions mints tagged scopes through the production createScope, so the
// service's scopeOf/binding path runs against production resolution (no local
// tag probe).
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { makeTranslate, RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { QueuedMessage } from '@deepseek-ai/dsh-api-session-controller/client'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController, UnsupportedImageMediaTypeError } from '../src/client/service.ts'
import { zh } from '../src/client/locales.ts'

async function bench() {
  const runtime = await SlotTestRuntime.create()
  const prompt = vi.fn((_content: unknown, _mode: string) => (
    Promise.resolve({ ok: true as const, value: { accepted: true as const } })
  ))
  const updateQueue = vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
  const cancel = vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } }))
  const loadOlder = vi.fn(() => Promise.resolve())
  await runtime.sessions.add({
    id: 's1',
    session: { prompt, updateQueue, cancel, loadOlder },
  })
  // config.input is required (the apply shares its hub with the inject
  // factories); the bench passes its own instance explicitly.
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  const fiber = runtime.ctx.plugin(ConversationController, {
    input: hub,
    blocks: new ComposerBlockRegistry(),
  })
  await fiber.await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const scoped = runtime.sessions.scope('s1')!.get('conversation') as ConversationController
  const shell = hub.shellFor(runtime.sessions.binding('s1')!)
  return { runtime, fiber, root, scoped, hub, shell, prompt, updateQueue, cancel, loadOlder }
}

describe('ConversationController', () => {
  it('routes operations through the public Session binding', async () => {
    const b = await bench()
    await b.scoped.send('hello')
    await b.scoped.updateQueue('item-1' as never, { kind: 'remove' })
    await b.scoped.cancel()
    await b.scoped.loadOlder()
    expect(b.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }], 'queue')
    expect(b.updateQueue).toHaveBeenCalledWith('item-1', { kind: 'remove' })
    expect(b.cancel).toHaveBeenCalledOnce()
    expect(b.loadOlder).toHaveBeenCalledOnce()
    await b.runtime.dispose()
  })

  it('exposes explicit non-waking inject without changing the default submit action', async () => {
    const b = await bench()
    b.shell.actions.setDraft('context for the next request')
    b.shell.actions.inject()
    await vi.waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
    expect(b.prompt.mock.calls[0]?.[1]).toBe('inject')

    b.shell.actions.setDraft('ordinary message')
    b.shell.actions.submit()
    await vi.waitFor(() => { expect(b.prompt).toHaveBeenCalledTimes(2) })
    expect(b.prompt.mock.calls[1]?.[1]).toBe('queue')
    await b.runtime.dispose()
  })

  it('folds Session business failures into callback rejections', async () => {
    const b = await bench()
    b.prompt.mockResolvedValueOnce({ ok: false, error: new RemoteError('session/agent-busy', 'busy', { reason: 'busy' }) } as never)
    await expect(b.scoped.send('x')).rejects.toThrow('conversation.send failed: session/agent-busy: busy')
    b.cancel.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'nope', {}) } as never)
    await expect(b.scoped.cancel()).rejects.toThrow('conversation.cancel failed: gateway/internal: nope')
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('gateway/internal', 'broken', {}),
    } as never)
    await expect(b.scoped.updateQueue('item-1' as never, { kind: 'steer' }))
      .rejects.toThrow('conversation.updateQueue failed: gateway/internal: broken')
    await b.runtime.dispose()
  })

  it('treats strict-steer races as converged Queue delivery', async () => {
    const b = await bench()
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/steer-unavailable', 'closed', { itemId: 'item-1' as QueuedMessage['id'] }),
    } as never)
    await expect(b.scoped.updateQueue('item-1' as never, { kind: 'steer' })).resolves.toBeUndefined()
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-item-not-found', 'claimed', { itemId: 'item-1' as QueuedMessage['id'] }),
    } as never)
    await expect(b.scoped.updateQueue('item-2' as never, { kind: 'steer' })).resolves.toBeUndefined()
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-item-not-found', 'claimed', { itemId: 'item-1' as QueuedMessage['id'] }),
    } as never)
    await expect(b.scoped.updateQueue('item-3' as never, { kind: 'remove' }))
      .rejects.toThrow('conversation.updateQueue failed: session/queue-item-not-found: claimed')
    await b.runtime.dispose()
  })

  it('releases draft previews when their session scope is disposed', async () => {
    const b = await bench()
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft-1')
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    try {
      const [attachment] = b.root.createDraftImages([
        new File([new Uint8Array(4)], 'a.png', { type: 'image/png' }),
      ])
      if (attachment === undefined) throw new Error('draft attachment missing')
      b.root.input.for(b.runtime.sessions.scope('s1')!).addImages([attachment.id])
      await b.runtime.sessions.remove('s1')
      expect(b.root.draftImages([attachment.id])).toEqual([])
      expect(revoked).toHaveBeenCalledWith('blob:draft-1')
    } finally {
      created.mockRestore()
      revoked.mockRestore()
    }
    await b.runtime.dispose()
  })

  it('releases an image removed from the rail by an unsettled optimistic send', async () => {
    const b = await bench()
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:detached')
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    try {
      const [attachment] = b.root.createDraftImages([
        new File([Uint8Array.of(1)], 'detached.png', { type: 'image/png' }),
      ])
      if (attachment === undefined) throw new Error('draft attachment missing')
      b.shell.addImages([attachment.id])
      b.shell.submit()
      expect(b.shell.snapshot.imageIds).toEqual([])
      await b.runtime.sessions.remove('s1')
      expect(b.root.draftImages([attachment.id])).toEqual([])
      expect(revoked).toHaveBeenCalledWith('blob:detached')
    } finally {
      created.mockRestore()
      revoked.mockRestore()
    }
    await b.runtime.dispose()
  })

  it('validates every MIME type before allocating previews', async () => {
    const b = await bench()
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
    expect(() => b.root.createDraftImages([
      new File([Uint8Array.of(1)], 'valid.png', { type: 'image/png' }),
      new File([Uint8Array.of(2)], 'invalid.svg', { type: 'image/svg+xml' }),
    ])).toThrow(UnsupportedImageMediaTypeError)
    expect(created).not.toHaveBeenCalled()
    created.mockRestore()
    await b.runtime.dispose()
  })

  it('fails loudly from the root scope, on an unbound session, or without Client Sessions', async () => {
    const b = await bench()
    await expect(b.root.send('x')).rejects.toThrow(/requires a session scope/)
    await b.runtime.sessions.remove('s1')
    await expect(b.scoped.send('x')).rejects.toThrow(/resolved no binding/)
    await b.runtime.dispose()
    // No Client Sessions service at all: a bare context lacks the assembled controller.
    const bare = new Context()
    await bare.plugin(ConversationController, {
      input: new InputHub(bare, makeTranslate(zh, {})),
      blocks: new ComposerBlockRegistry(),
    }).await()
    const orphan = bare.get('conversation') as ConversationController
    await expect(orphan.send('x')).rejects.toThrow(/sessions service unavailable/)
  })
})

describe('sendSession submission echo', () => {
  /** Bench with an observable beginSubmission on the session face. */
  async function echoBench() {
    const b = await bench()
    const retire: { onRetire?: ((retirement: unknown) => void) | undefined } = {}
    const abandon = vi.fn()
    const beginSubmission = vi.fn((input: { onRetire?: (retirement: unknown) => void }) => {
      retire.onRetire = input.onRetire
      return { requestId: 'req-echo' as never, abandon }
    })
    await b.runtime.sessions.updateSessionSnapshot('s1', () => {})
    const face = b.runtime.sessions.binding('s1')!.session as unknown as Record<string, unknown>
    face['beginSubmission'] = beginSubmission
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:echo-1')
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    const restore = () => {
      created.mockRestore()
      revoked.mockRestore()
    }
    return { ...b, beginSubmission, abandon, retire, revoked, restore }
  }

  it('registers the echo before serialization and prompts with its identity', async () => {
    const b = await echoBench()
    try {
      const [attachment] = b.root.createDraftImages([
        new File([Uint8Array.of(1, 2, 3)], 'a.png', { type: 'image/png' }),
      ])
      const session = b.runtime.sessions.binding('s1')!.session
      const sending = b.root.sendSession(session, '带图', [attachment!.id], 'queue')
      // Synchronous: the echo is registered before any encoding starts.
      expect(b.beginSubmission).toHaveBeenCalledWith(expect.objectContaining({
        mode: 'queue',
        text: '带图',
        images: [expect.objectContaining({ previewUrl: 'blob:echo-1', name: 'a.png' })],
      }))
      expect(b.prompt).not.toHaveBeenCalled()
      await vi.waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
      expect(b.prompt).toHaveBeenCalledWith(
        [
          { type: 'image', mediaType: 'image/png', data: expect.any(String) as string, name: 'a.png' },
          { type: 'text', text: '带图' },
        ],
        'queue',
        expect.any(AbortSignal),
        'req-echo',
      )
      // The draft stays registered until the echo's observed retirement.
      expect(b.root.draftImages([attachment!.id])).toHaveLength(1)
      b.retire.onRetire?.({ reason: 'observed', attachments: [] })
      await expect(sending).resolves.toEqual({ kind: 'success' })
      expect(b.root.draftImages([attachment!.id])).toEqual([])
      expect(b.revoked).toHaveBeenCalledWith('blob:echo-1')
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('awaits the public submission waterfall with the exact request and serialized content', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      const controller = new AbortController()
      let witnessed: unknown
      b.runtime.ctx.on('conversation/prompt-submit', async (payload, next) => {
        witnessed = payload
        expect(b.prompt).not.toHaveBeenCalled()
        await next()
      })

      await expect(b.root.sendSession(session, 'causal input', [], 'steer', controller.signal))
        .resolves.toEqual({ kind: 'success' })

      expect(witnessed).toMatchObject({
        session,
        requestId: 'req-echo',
        content: [{ type: 'text', text: 'causal input' }],
        mode: 'steer',
        signal: controller.signal,
      })
      expect(b.prompt).toHaveBeenCalledWith(
        [{ type: 'text', text: 'causal input' }],
        'steer',
        controller.signal,
        'req-echo',
      )
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('treats a submission listener that omits next as a veto before the prompt Remote', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      b.runtime.ctx.on('conversation/prompt-submit', async () => {})

      const result = await b.root.sendSession(session, 'vetoed input', [], 'queue')

      expect(b.prompt).not.toHaveBeenCalled()
      expect(b.abandon).toHaveBeenCalledOnce()
      expect(result).toEqual({ kind: 'error' })
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('keeps a settled omit-next veto closed against a captured late continuation', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      let lateNext: (() => Promise<void>) | undefined
      b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
        lateNext = next
      })

      await expect(b.root.sendSession(session, 'closed veto', [], 'queue'))
        .resolves.toEqual({ kind: 'error' })
      expect(b.prompt).not.toHaveBeenCalled()
      expect(b.abandon).toHaveBeenCalledOnce()
      if (lateNext === undefined) throw new Error('submission continuation was not captured')

      await expect(Promise.resolve().then(() => lateNext!())).rejects.toThrow()
      expect(b.prompt).not.toHaveBeenCalled()
      expect(b.abandon).toHaveBeenCalledOnce()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('calls the prompt Remote once when a submission listener calls next twice', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
        await next()
        await next()
      })

      await expect(b.root.sendSession(session, 'single delivery', [], 'queue'))
        .resolves.toEqual({ kind: 'success' })
      expect(b.prompt).toHaveBeenCalledOnce()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('does not let an outer repeated next bypass an inner omit-next veto', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
        await next()
        await next()
      })
      b.runtime.ctx.on('conversation/prompt-submit', async () => {})

      await expect(b.root.sendSession(session, 'stacked veto', [], 'queue'))
        .resolves.toEqual({ kind: 'error' })
      expect(b.prompt).not.toHaveBeenCalled()
      expect(b.abandon).toHaveBeenCalledOnce()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('does not let a queued next outlive an async listener veto', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      const queuedNext = Promise.withResolvers<'resolved' | 'rejected'>()
      b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
        queueMicrotask(() => {
          try {
            void next().then(
              () => { queuedNext.resolve('resolved') },
              () => { queuedNext.resolve('rejected') },
            )
          } catch {
            queuedNext.resolve('rejected')
          }
        })
      })

      await expect(b.root.sendSession(session, 'queued veto bypass', [], 'queue'))
        .resolves.toEqual({ kind: 'error' })
      await expect(queuedNext.promise).resolves.toBe('rejected')
      expect(b.prompt).not.toHaveBeenCalled()
      expect(b.abandon).toHaveBeenCalledOnce()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('passes each delivery mode before image serialization', async () => {
    const b = await echoBench()
    try {
      await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => { draft.running = true })
      const session = b.runtime.sessions.binding('s1')!.session
      await expect(b.root.sendSession(session, '立即纠偏', [], 'steer'))
        .resolves.toEqual({ kind: 'success' })
      expect(b.beginSubmission).toHaveBeenLastCalledWith(expect.objectContaining({
        mode: 'steer',
        text: '立即纠偏',
      }))
      await expect(b.root.sendSession(session, '稍后处理', [], 'queue'))
        .resolves.toEqual({ kind: 'success' })
      expect(b.beginSubmission).toHaveBeenLastCalledWith(expect.objectContaining({
        mode: 'queue',
        text: '稍后处理',
      }))
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it.each(['reject', 'abort'] as const)(
    '%s in the submission waterfall abandons the echo before the prompt Remote',
    async (outcome) => {
      const b = await echoBench()
      try {
        const session = b.runtime.sessions.binding('s1')!.session
        const controller = new AbortController()
        b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
          if (outcome === 'reject') throw new Error('bound admission refused')
          controller.abort(new Error('bound admission cancelled'))
          await next()
        })

        await expect(b.root.sendSession(session, outcome, [], 'queue', controller.signal))
          .rejects.toThrow(outcome === 'reject' ? 'bound admission refused' : 'bound admission cancelled')
        expect(b.abandon).toHaveBeenCalledOnce()
        expect(b.prompt).not.toHaveBeenCalled()
      } finally {
        b.restore()
      }
      await b.runtime.dispose()
    },
  )

  it('returns the committed prompt outcome when a listener throws after next', async () => {
    const b = await echoBench()
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      b.runtime.ctx.on('conversation/prompt-submit', async (_payload, next) => {
        await next()
        throw new Error('post-delivery listener failure')
      })

      await expect(b.root.sendSession(session, 'already delivered', [], 'queue'))
        .resolves.toEqual({ kind: 'success' })
      expect(b.prompt).toHaveBeenCalledOnce()
      expect(b.abandon).not.toHaveBeenCalled()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })
  it('hands the preview URL to the image cache on observed retirement instead of revoking it', async () => {
    const b = await echoBench()
    try {
      const seedImageUrl = vi.fn(() => true)
      b.runtime.ctx.provide('uiConversation')
      b.runtime.ctx.set('uiConversation', { seedImageUrl })
      const [attachment] = b.root.createDraftImages([
        new File([Uint8Array.of(9)], 'seeded.png', { type: 'image/png' }),
      ])
      const session = b.runtime.sessions.binding('s1')!.session
      const sending = b.root.sendSession(session, '', [attachment!.id], 'queue')
      await vi.waitFor(() => { expect(b.prompt).toHaveBeenCalledOnce() })
      const ref = { attachmentId: 'att-1' }
      b.retire.onRetire?.({ reason: 'observed', attachments: [ref] })
      await expect(sending).resolves.toEqual({ kind: 'success' })
      expect(seedImageUrl).toHaveBeenCalledWith('s1', ref, 'blob:echo-1')
      expect(b.root.draftImages([attachment!.id])).toEqual([])
      expect(b.revoked).not.toHaveBeenCalled()
      // Failed retirement keeps nothing to do; a second retire of released ids is a no-op.
      b.retire.onRetire?.({ reason: 'observed', attachments: [ref] })
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('keeps the drafts registered when the echo retires as failed (composer restore path)', async () => {
    const b = await echoBench()
    try {
      b.prompt.mockResolvedValueOnce({
        ok: false, error: new RemoteError('session/attachment-invalid', 'nope', { reason: 'nope' }),
      } as never)
      const [attachment] = b.root.createDraftImages([
        new File([Uint8Array.of(7)], 'kept.png', { type: 'image/png' }),
      ])
      const session = b.runtime.sessions.binding('s1')!.session
      await expect(b.root.sendSession(session, '失败', [attachment!.id], 'queue'))
        .resolves.toEqual({ kind: 'error' })
      b.retire.onRetire?.({ reason: 'failed' })
      expect(b.root.draftImages([attachment!.id])).toHaveLength(1)
      expect(b.revoked).not.toHaveBeenCalled()
    } finally {
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('abandons the echo when encoding fails before the prompt', async () => {
    const b = await echoBench()
    class FailingReader {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      error = new Error('read failed')
      readAsDataURL(): void {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal('FileReader', FailingReader)
    try {
      const [attachment] = b.root.createDraftImages([
        new File([Uint8Array.of(1)], 'broken.png', { type: 'image/png' }),
      ])
      const session = b.runtime.sessions.binding('s1')!.session
      await expect(b.root.sendSession(session, 'x', [attachment!.id], 'queue'))
        .rejects.toThrow('read failed')
      expect(b.abandon).toHaveBeenCalledOnce()
      expect(b.prompt).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('yields through the macrotask fallback where no frame clock exists', async () => {
    const b = await echoBench()
    vi.stubGlobal('requestAnimationFrame', undefined)
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      await expect(b.root.sendSession(session, '纯文本', [], 'queue')).resolves.toEqual({ kind: 'success' })
      expect(b.prompt).toHaveBeenCalledWith(
        [{ type: 'text', text: '纯文本' }], 'queue', expect.any(AbortSignal), 'req-echo',
      )
    } finally {
      vi.unstubAllGlobals()
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('bounds the paint yield when the frame clock is throttled', async () => {
    const b = await echoBench()
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    try {
      const session = b.runtime.sessions.binding('s1')!.session
      const sending = b.root.sendSession(session, '后台标签', [], 'queue')
      expect(b.prompt).not.toHaveBeenCalled()
      await expect(sending).resolves.toEqual({ kind: 'success' })
      expect(b.prompt).toHaveBeenCalledWith(
        [{ type: 'text', text: '后台标签' }], 'queue', expect.any(AbortSignal), 'req-echo',
      )
    } finally {
      vi.unstubAllGlobals()
      b.restore()
    }
    await b.runtime.dispose()
  })

  it('sends a subagent continuation without registering an unobservable echo', async () => {
    const b = await bench()
    const session = b.runtime.sessions.binding('s1')!.session
    const snapshot = session.getSnapshot()
    const beginSubmission = vi.spyOn(session, 'beginSubmission')
    vi.spyOn(session, 'getSnapshot').mockReturnValue({
      ...snapshot,
      subagent: {
        address: { parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' } as never,
      },
    })
    const prompt = vi.spyOn(session, 'prompt').mockResolvedValue({ ok: true, value: { accepted: true } })
    await expect(b.root.sendSession(session, '继续', [], 'queue')).resolves.toEqual({ kind: 'success' })
    expect(beginSubmission).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledWith([{ type: 'text', text: '继续' }], 'queue', undefined)
    await b.runtime.dispose()
  })
})

describe('draft image dimension probe', () => {
  it('fills intrinsic dimensions from the header probe and skips runtimes without Image', async () => {
    const b = await bench()
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:probe')
    class InstantImage {
      onload: (() => void) | null = null
      naturalWidth = 0
      naturalHeight = 0
      set src(_value: string) {
        this.naturalWidth = 640
        this.naturalHeight = 480
        this.onload?.()
      }
    }
    vi.stubGlobal('Image', InstantImage)
    try {
      const [probed] = b.root.createDraftImages([
        new File([Uint8Array.of(1)], 'probed.png', { type: 'image/png' }),
      ])
      expect(probed).toMatchObject({ width: 640, height: 480 })
      vi.stubGlobal('Image', undefined)
      const [unprobed] = b.root.createDraftImages([
        new File([Uint8Array.of(2)], 'unprobed.png', { type: 'image/png' }),
      ])
      expect(unprobed?.width).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
      created.mockRestore()
    }
    await b.runtime.dispose()
  })
})

describe('InputHub queue steering (empty-draft accelerated Enter)', () => {
  const row = (id: string): QueuedMessage => ({
    id: id as never,
    messageId: `message-${id}` as never,
    placement: 'queued',
    content: [{ type: 'text', text: id }],
    preview: id,
    text: id,
  })

  it('steers every queued row in FIFO order and leaves steering rows alone', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.queue = [row('q-1'), { ...row('q-2'), placement: 'steering' }, row('q-3')]
    })
    b.shell.steerQueue()
    await vi.waitFor(() => {
      expect(b.updateQueue).toHaveBeenCalledTimes(2)
    })
    expect(b.updateQueue).toHaveBeenNthCalledWith(1, 'q-1', { kind: 'steer' })
    expect(b.updateQueue).toHaveBeenNthCalledWith(2, 'q-3', { kind: 'steer' })
    expect(b.shell.notices.getSnapshot()).toBeNull()
    await b.runtime.dispose()
  })

  it('converges silently when the turn closes or a row is claimed mid-steer', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.queue = [row('q-1'), row('q-2')]
    })
    // The turn closes before the second row: the flush stops, silently.
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/steer-unavailable', 'closed', { itemId: 'item-1' as QueuedMessage['id'] }),
    } as never)
    b.shell.steerQueue()
    await vi.waitFor(() => { expect(b.updateQueue).toHaveBeenCalledTimes(1) })
    expect(b.shell.notices.getSnapshot()).toBeNull()

    // A row the host already claimed (e.g. a repeated empty-draft chord):
    // the duplicate strict steer is a silent no-op.
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.queue = [row('q-3')]
    })
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('session/queue-item-not-found', 'claimed', { itemId: 'item-1' as QueuedMessage['id'] }),
    } as never)
    b.shell.steerQueue()
    await vi.waitFor(() => { expect(b.updateQueue).toHaveBeenCalledTimes(2) })
    expect(b.shell.notices.getSnapshot()).toBeNull()
    await b.runtime.dispose()
  })

  it('surfaces one notice on a genuine steer failure and stops', async () => {
    const b = await bench()
    await b.runtime.sessions.updateSessionSnapshot('s1', (draft) => {
      draft.queue = [row('q-1'), row('q-2')]
    })
    b.updateQueue.mockResolvedValueOnce({
      ok: false, error: new RemoteError('gateway/internal', 'broken', {}),
    } as never)
    b.shell.steerQueue()
    await vi.waitFor(() => {
      expect(b.shell.notices.getSnapshot()).toEqual(
        expect.objectContaining({ level: 'error', text: '插话发送失败，请重试。' }),
      )
    })
    expect(b.updateQueue).toHaveBeenCalledTimes(1)
    await b.runtime.dispose()
  })

  it('no-ops without queued rows', async () => {
    const b = await bench()
    b.shell.steerQueue()
    expect(b.updateQueue).not.toHaveBeenCalled()
    await b.runtime.dispose()
  })
})
