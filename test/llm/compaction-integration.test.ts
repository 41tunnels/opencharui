// Rolling compaction end to end: a chat that has piled up enough turns
// gets its older ones folded into a summary while the user types, and the
// next reply is generated from that summary plus the recent turns rather
// than the whole history.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendUserMessage } from '@browser/chat-generation'
import { compactChatIfDue, compactChatNow, rebuildChatSummary } from '@browser/chat-compaction'
import { subscribe } from '@browser/events'
import { saveCharacter } from '@browser/db/characters'
import {
  addMessage,
  createChat,
  deleteChatMessage,
  getChat,
  saveChat,
  saveChatSummary,
  setChatModel
} from '@browser/db/chats'
import { saveSettings } from '@browser/db/settings'
import { invalidateOllamaBaseUrl } from '@browser/llm/ollama'
import { DEFAULT_COMPACTION_KEEP_RECENT } from '@shared/compaction'

const SUMMARY_TEXT = 'They met at the pool. She promised to bring peach preserves.'

interface Recorded {
  stream: boolean
  messages: Array<{ role: string; content: string }>
  options?: Record<string, unknown>
}

/** Answers /api/ps, streams a reply for the visible generation, and returns
 * a canned summary for the non-streaming call. `delaySummaryMs` holds the
 * summary open so a send can be raced against it. */
const stubOllama = (
  options: { contextTokens?: number; delaySummaryMs?: number; truncateSummaries?: number } = {}
) => {
  let truncationsLeft = options.truncateSummaries ?? 0
  // Roomy by default so one pass is one call; the chunking test shrinks it.
  const contextTokens = options.contextTokens ?? 131072
  const calls: Recorded[] = []
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/ps')) {
      return new Response(
        JSON.stringify({ models: [{ name: 'test-model', context_length: contextTokens }] }),
        { status: 200 }
      )
    }

    const body = JSON.parse((init?.body as string) ?? '{}')
    calls.push({ stream: Boolean(body.stream), messages: body.messages, options: body.options })

    if (!body.stream) {
      if (options.delaySummaryMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delaySummaryMs))
      }
      const truncated = truncationsLeft > 0
      if (truncated) truncationsLeft--
      return new Response(
        JSON.stringify({
          message: { content: truncated ? 'They met at the po' : SUMMARY_TEXT },
          done_reason: truncated ? 'length' : 'stop'
        }),
        { status: 200 }
      )
    }

    const line = JSON.stringify({ message: { content: 'A reply.' }, done: true }) + '\n'
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(line))
          controller.close()
        }
      }),
      { status: 200 }
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  return { calls }
}

async function makeChatWithHistory(messageCount: number): Promise<string> {
  const character = await saveCharacter({
    id: crypto.randomUUID(),
    name: 'Elara',
    description: 'A shy cousin'
  } as Parameters<typeof saveCharacter>[0])
  const chat = await createChat(character.id)
  await setChatModel(chat.id, 'test-model', 'ollama')

  for (let i = 0; i < messageCount; i++) {
    await addMessage(chat.id, i % 2 === 0 ? 'user' : 'assistant', `turn ${i} ` + 'x'.repeat(800))
  }
  return chat.id
}

beforeEach(async () => {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('opencharui')
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
  await saveSettings({ ollamaUrl: 'http://ollama.test' })
  invalidateOllamaBaseUrl()
})

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateOllamaBaseUrl()
})

describe('a chat with enough history to compress', () => {
  it('folds the old turns away and generates from the summary', async () => {
    const { calls } = stubOllama()
    const chatId = await makeChatWithHistory(120)

    // What the composer does on a pause in typing.
    const result = await compactChatIfDue(chatId)
    expect(result).not.toBeNull()

    // The summary was written and recorded against the last folded turn.
    const compacted = await getChat(chatId)
    expect(compacted!.summary).toBe(SUMMARY_TEXT)
    expect(compacted!.summarizedThrough).toBeTruthy()
    expect(compacted!.summarizedAt).toBeGreaterThan(0)
    expect(result!.keptVerbatim).toBe(DEFAULT_COMPACTION_KEEP_RECENT)

    await sendUserMessage(chatId, 'What happens next?', { onChunk: () => {} })

    const summarising = calls.filter((c) => !c.stream)
    const generating = calls.filter((c) => c.stream)
    expect(summarising).toHaveLength(1)
    expect(generating).toHaveLength(1)

    // The reply was generated from the summary plus the recent turns: the
    // character block first, then the recap as its own system message.
    const prompt = generating[0].messages
    expect(prompt[0].role).toBe('system')
    expect(prompt[0].content).not.toContain(SUMMARY_TEXT)
    expect(prompt[1].role).toBe('system')
    expect(prompt[1].content).toContain(SUMMARY_TEXT)
    expect(prompt.some((m) => m.content.startsWith('turn 0 '))).toBe(false)
    // Recent turns survive verbatim, and so does the message just sent.
    expect(prompt.length).toBeLessThanOrEqual(DEFAULT_COMPACTION_KEEP_RECENT + 4)
    expect(prompt.at(-1)).toEqual({ role: 'user', content: 'What happens next?' })

    // The raw history is untouched — compaction only changes what is sent.
    const chat = await getChat(chatId)
    expect(chat!.messages.length).toBeGreaterThan(120)
  })

  it('leaves a chat alone until a whole block has piled up', async () => {
    const { calls } = stubOllama({ contextTokens: 65536 })
    const chatId = await makeChatWithHistory(10)

    expect(await compactChatIfDue(chatId)).toBeNull()
    await sendUserMessage(chatId, 'Hello', { onChunk: () => {} })

    expect((await getChat(chatId))!.summary).toBeUndefined()
    expect(calls.filter((c) => !c.stream)).toHaveLength(0)
    expect(calls[0].messages.some((m) => m.content.startsWith('turn 0 '))).toBe(true)
  })

  it('makes a send wait for a compaction that is still running', async () => {
    // Typing fast enough to hit Send mid-pass must not build a prompt from
    // a summary that is about to change — and must not start a second one.
    const { calls } = stubOllama({ delaySummaryMs: 30 })
    const chatId = await makeChatWithHistory(120)

    const compacting = compactChatIfDue(chatId)
    await sendUserMessage(chatId, 'What happens next?', { onChunk: () => {} })
    await compacting

    expect(calls.filter((c) => !c.stream)).toHaveLength(1)
    const prompt = calls.find((c) => c.stream)!.messages
    expect(prompt[1].content).toContain(SUMMARY_TEXT)
  })

  it('joins a pass already in flight rather than starting a second', async () => {
    const { calls } = stubOllama({ delaySummaryMs: 30 })
    const chatId = await makeChatWithHistory(120)

    const results = await Promise.all([
      compactChatIfDue(chatId),
      compactChatIfDue(chatId),
      compactChatIfDue(chatId)
    ])

    expect(calls.filter((c) => !c.stream)).toHaveLength(1)
    expect(results.every((r) => r?.folded === results[0]?.folded)).toBe(true)
  })

  it('summarises with the prompt and sampling from settings', async () => {
    const { calls } = stubOllama()
    await saveSettings({
      compactionPrompt: 'Just list the facts.',
      compactionInterval: 4,
      compactionKeepRecent: 2,
      compactionTemperature: 0.05,
      compactionTopP: 0.5,
      compactionMaxTokens: 128
    })
    const chatId = await makeChatWithHistory(6)

    const result = await compactChatIfDue(chatId)

    expect(result).toEqual({ folded: 4, keptVerbatim: 2, summaryChars: SUMMARY_TEXT.length })
    const summarising = calls.find((c) => !c.stream)!
    expect(summarising.messages[0].content).toBe('Just list the facts.')
    expect(summarising.options).toMatchObject({
      temperature: 0.05,
      top_p: 0.5,
      num_predict: 128
    })
  })

  it('still answers when summarising fails', async () => {
    // A summary that could not be written is a missed optimisation, not a
    // reason to lose the message.
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/ps')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'test-model', context_length: 8192 }] }),
          { status: 200 }
        )
      }
      const body = JSON.parse((init?.body as string) ?? '{}')
      if (!body.stream) return new Response('upstream exploded', { status: 500 })
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ message: { content: 'Still here.' }, done: true }) + '\n'
              )
            )
            controller.close()
          }
        }),
        { status: 200 }
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const chatId = await makeChatWithHistory(120)
    expect(await compactChatIfDue(chatId)).toBeNull()
    await expect(
      sendUserMessage(chatId, 'What happens next?', { onChunk: () => {} })
    ).resolves.toBeTruthy()

    const chat = await getChat(chatId)
    expect(chat!.summary).toBeUndefined()
    expect(chat!.messages.at(-1)!.content).toBe('Still here.')
  })

  it('sends every turn the summary does not cover, even before a full block', async () => {
    // With the defaults the first pass used to wait for 40 messages while
    // the prompt carried only the last 20 — the turns in between reached
    // the model through neither.
    const { calls } = stubOllama()
    const chatId = await makeChatWithHistory(21)

    expect(await compactChatIfDue(chatId)).not.toBeNull()
    await sendUserMessage(chatId, 'Go on', { onChunk: () => {} })

    const prompt = calls.find((c) => c.stream)!.messages
    expect(prompt[1].content).toContain(SUMMARY_TEXT)
    const chat = (await getChat(chatId))!
    const through = chat.messages.findIndex((m) => m.id === chat.summarizedThrough)
    // Every message after the summary's end is in the prompt.
    for (const m of chat.messages.slice(through + 1, -2)) {
      expect(prompt.some((p) => p.content === m.content)).toBe(true)
    }
  })

  it('throws away a pass whose summary was cleared while it ran', async () => {
    stubOllama({ delaySummaryMs: 30 })
    const chatId = await makeChatWithHistory(60)
    await compactChatIfDue(chatId)
    expect((await getChat(chatId))!.summary).toBe(SUMMARY_TEXT)

    for (let i = 0; i < 20; i++) await addMessage(chatId, 'user', `more ${i}`)
    const pass = compactChatIfDue(chatId)
    await saveChatSummary(chatId, '', undefined)

    expect(await pass).toBeNull()
    expect((await getChat(chatId))!.summary).toBeUndefined()
  })

  it('runs a rebuild after an automatic pass instead of racing it', async () => {
    const { calls } = stubOllama({ delaySummaryMs: 20 })
    const chatId = await makeChatWithHistory(60)

    const auto = compactChatIfDue(chatId)
    const rebuilt = await rebuildChatSummary(chatId)
    await auto

    expect(rebuilt).not.toBeNull()
    // The rebuild ran second and saw the fresh state: it never carries an
    // existing summary, and its result is the one that stuck.
    const summarising = calls.filter((c) => !c.stream)
    expect(summarising).toHaveLength(2)
    expect(summarising[1].messages[0].content).not.toContain('EXISTING SUMMARY')
    expect((await getChat(chatId))!.summary).toBe(SUMMARY_TEXT)
  })

  it('retries a summary cut off by the token cap, and refuses one cut off twice', async () => {
    const { calls } = stubOllama({ truncateSummaries: 1 })
    const chatId = await makeChatWithHistory(60)

    expect(await compactChatIfDue(chatId)).not.toBeNull()
    const summarising = calls.filter((c) => !c.stream)
    expect(summarising.map((c) => c.options?.num_predict)).toEqual([1024, 2048])
    expect((await getChat(chatId))!.summary).toBe(SUMMARY_TEXT)

    vi.unstubAllGlobals()
    stubOllama({ truncateSummaries: 4 })
    const other = await makeChatWithHistory(60)
    expect(await compactChatIfDue(other)).toBeNull()
    expect((await getChat(other))!.summary).toBeUndefined()
    await expect(rebuildChatSummary(other)).rejects.toThrow(/Max tokens/)
  })
})

describe('a backlog bigger than the model can read at once', () => {
  it('folds it in chunks that each fit the context, saving as it goes', async () => {
    // 110 turns of ~200 tokens against an 8k window: one call would have
    // overflowed, failed or come back from a truncated prompt, and nothing
    // was ever saved — the composer said "compressing" and the story so
    // far never moved.
    const { calls } = stubOllama({ contextTokens: 8192 })
    const chatId = await makeChatWithHistory(120)

    const result = await compactChatIfDue(chatId)

    const summarising = calls.filter((c) => !c.stream)
    expect(summarising.length).toBeGreaterThan(1)
    for (const call of summarising) {
      const chars = call.messages.reduce((n, m) => n + m.content.length, 0)
      expect(chars / 4).toBeLessThan(8192)
    }
    // Every chunk after the first carries the summary written so far.
    expect(summarising[0].messages[0].content).not.toContain('EXISTING SUMMARY')
    expect(summarising[1].messages[0].content).toContain(SUMMARY_TEXT)
    expect(result!.folded).toBe(120 - DEFAULT_COMPACTION_KEEP_RECENT)

    const chat = (await getChat(chatId))!
    const through = chat.messages.findIndex((m) => m.id === chat.summarizedThrough)
    expect(chat.messages.length - (through + 1)).toBe(DEFAULT_COMPACTION_KEEP_RECENT)
  })

  it('rebuilds a long chat in chunks instead of overflowing', async () => {
    const { calls } = stubOllama({ contextTokens: 8192 })
    const chatId = await makeChatWithHistory(120)

    const result = await rebuildChatSummary(chatId)

    expect(calls.filter((c) => !c.stream).length).toBeGreaterThan(1)
    expect(result!.folded).toBe(120 - DEFAULT_COMPACTION_KEEP_RECENT)
    expect((await getChat(chatId))!.summary).toBe(SUMMARY_TEXT)
  })

  it('lets a send cut a long catch-up short after the current chunk', async () => {
    const { calls } = stubOllama({ contextTokens: 8192, delaySummaryMs: 20 })
    const chatId = await makeChatWithHistory(120)

    const pass = compactChatIfDue(chatId)
    await sendUserMessage(chatId, 'Hello?', { onChunk: () => {} })
    const result = await pass

    // Stopped early, with what it did fold saved...
    expect(result!.folded).toBeLessThan(120 - DEFAULT_COMPACTION_KEEP_RECENT)
    expect((await getChat(chatId))!.summary).toBe(SUMMARY_TEXT)
    // ...and the reply was built on that summary.
    const prompt = calls.find((c) => c.stream)!.messages
    expect(prompt[1].content).toContain(SUMMARY_TEXT)
  })
})

describe('progress and manual compression', () => {
  it('reports progress after every chunk, then ends', async () => {
    stubOllama({ contextTokens: 8192 })
    const chatId = await makeChatWithHistory(120)
    const events: Array<{ active: boolean; done?: number; total?: number }> = []
    const unsubscribe = subscribe('chat:compacting', (e) => events.push(e))

    await compactChatIfDue(chatId)
    unsubscribe()

    const total = 120 - DEFAULT_COMPACTION_KEEP_RECENT
    expect(events[0]).toEqual({ chatId, active: true, done: 0, total })
    const dones = events.filter((e) => e.active).map((e) => e.done!)
    expect(dones.length).toBeGreaterThan(2)
    expect([...dones].sort((a, b) => a - b)).toEqual(dones)
    expect(dones.at(-1)).toBe(total)
    expect(events.at(-1)).toEqual({ chatId, active: false })
  })

  it('compresses now without waiting for a whole block, building on the summary', async () => {
    const { calls } = stubOllama()
    const chatId = await makeChatWithHistory(60)
    await compactChatIfDue(chatId)
    for (let i = 0; i < 5; i++) await addMessage(chatId, 'user', `more ${i}`)

    // Five new messages: far below a block, so the automatic pass waits...
    expect(await compactChatIfDue(chatId)).toBeNull()
    // ...but the button folds them straight away, into the existing notes.
    const result = await compactChatNow(chatId)
    expect(result!.folded).toBe(5)
    expect(result!.keptVerbatim).toBe(DEFAULT_COMPACTION_KEEP_RECENT)
    expect(calls.filter((c) => !c.stream).at(-1)!.messages[0].content).toContain('EXISTING SUMMARY')
  })

  it('says so when there is nothing to compress', async () => {
    stubOllama()
    const chatId = await makeChatWithHistory(DEFAULT_COMPACTION_KEEP_RECENT)
    expect(await compactChatNow(chatId)).toBeNull()
  })

  it('reports a manual failure instead of swallowing it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/ps')
          ? new Response(JSON.stringify({ models: [{ name: 'test-model', context_length: 8192 }] }))
          : new Response('upstream exploded', { status: 500 })
      )
    )
    const chatId = await makeChatWithHistory(40)
    await expect(compactChatNow(chatId)).rejects.toThrow(/upstream exploded/)
  })
})

describe('keeping the summary pointer intact', () => {
  it('survives saving the chat from the raw JSON editor', async () => {
    const chatId = await makeChatWithHistory(4)
    const chat = (await getChat(chatId))!
    await saveChatSummary(chatId, 'Notes.', chat.messages[1].id)
    const withSummary = (await getChat(chatId))!

    const { character: _c, persona: _p, ...json } = withSummary
    await saveChat(json)

    const saved = (await getChat(chatId))!
    expect(saved.summary).toBe('Notes.')
    expect(saved.summarizedThrough).toBe(chat.messages[1].id)
  })

  it('moves back to the previous message when the last summarised one is deleted', async () => {
    const chatId = await makeChatWithHistory(6)
    const chat = (await getChat(chatId))!
    await saveChatSummary(chatId, 'Notes.', chat.messages[3].id)

    await deleteChatMessage(chatId, chat.messages[3].id)
    expect((await getChat(chatId))!.summarizedThrough).toBe(chat.messages[2].id)
  })

  it('drops the summary when every summarised message is gone', async () => {
    const chatId = await makeChatWithHistory(4)
    const chat = (await getChat(chatId))!
    await saveChatSummary(chatId, 'Notes.', chat.messages[0].id)

    await deleteChatMessage(chatId, chat.messages[0].id)
    const after = (await getChat(chatId))!
    expect(after.summary).toBeUndefined()
    expect(after.summarizedThrough).toBeUndefined()
  })
})
