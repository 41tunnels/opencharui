// A pulled chat replaces the local one wholesale. It used to be written as a
// delete followed by one transaction per message, so for the length of that
// rewrite the chat read as its oldest messages only — and a message sent in
// that window got a prompt built from them, answering a turn from hundreds
// of messages back. Every pass rewrote the chat at least once, from its own
// push coming straight back, a couple of seconds after each reply landed.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveSettings } from '@browser/db/settings'
import { invalidateOllamaBaseUrl } from '@browser/llm/ollama'
import { saveCharacter } from '@browser/db/characters'
import { addMessage, applySyncedChat, createChat, getMessages } from '@browser/db/chats'
import { chatNamespace } from '@browser/sync/namespaces'
import { syncNow } from '@browser/sync/engine'
import { sha256Hex } from '@browser/sync/hash'
import { safeParseChatSave } from '@shared/chat-schema'
import { createFakeServer, installFetchMock, type FakeServer } from './fake-server'

const LONG_CHAT = 120

beforeEach(async () => {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('opencharui')
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
  invalidateOllamaBaseUrl()
  await saveSettings({ ollamaUrl: 'http://amallo.test', ollamaApiKey: 'k' })
  // Strictly increasing, so message order never depends on random ids.
  let now = 1_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 1))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const seedLongChat = async (): Promise<string> => {
  const character = await saveCharacter({ id: crypto.randomUUID(), name: 'Elara' })
  const chat = await createChat(character.id)
  for (let i = 0; i < LONG_CHAT; i++) {
    await addMessage(chat.id, i % 2 ? 'assistant' : 'user', `turn ${i}`)
  }
  return chat.id
}

/** Reads the chat over and over from the moment the first pull is sent
 * until the pass ends, recording how many messages each read saw. */
const watchDuringPull = (chatId: string): { seen: number[]; stop: () => Promise<void> } => {
  const seen: number[] = []
  let running = false
  let done: Promise<void> = Promise.resolve()
  const routed = globalThis.fetch as typeof fetch
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const res = await routed(input, init)
    if (!running && String(input).includes('/extended/v1/pull')) {
      running = true
      done = (async () => {
        while (running) {
          seen.push((await getMessages(chatId)).length)
          await new Promise((resolve) => setTimeout(resolve, 0))
        }
      })()
    }
    return res
  })
  return {
    seen,
    stop: async () => {
      running = false
      await done
    }
  }
}

const pushAsAnotherDevice = async (
  server: FakeServer,
  chatId: string,
  extra: { role: string; content: string }
): Promise<number> => {
  const stored = server.records.get(`chats:${chatId}`)!
  const base = stored.data as { messages: Record<string, unknown>[] }
  const createdAt = Date.now() + 10_000
  const data = {
    ...(stored.data as Record<string, unknown>),
    messages: [...base.messages, { id: crypto.randomUUID(), chatId, ...extra, createdAt }]
  }
  await server.handlePush({
    records: [
      {
        namespace: 'chats',
        key: chatId,
        hash: await sha256Hex(JSON.stringify(data)),
        updatedAt: createdAt,
        data
      }
    ]
  })
  return base.messages.length + 1
}

describe('applying a pulled chat', () => {
  it('leaves the chat alone when the pull returns this device’s own push', async () => {
    const server = createFakeServer()
    installFetchMock(server)
    const chatId = await seedLongChat()
    await syncNow()

    // A reply lands; the next pass pushes it and pulls the same chat back.
    await addMessage(chatId, 'assistant', 'the reply that just landed')
    const watch = watchDuringPull(chatId)
    const status = await syncNow()
    await watch.stop()

    expect(status.state).toBe('idle')
    expect(watch.seen.length).toBeGreaterThan(0)
    expect(new Set(watch.seen)).toEqual(new Set([LONG_CHAT + 1]))
  })

  it('swaps in a genuinely newer remote chat all at once, never part-way', async () => {
    const server = createFakeServer()
    installFetchMock(server)
    const chatId = await seedLongChat()
    await syncNow()

    const remoteLength = await pushAsAnotherDevice(server, chatId, {
      role: 'assistant',
      content: 'answered elsewhere'
    })
    const watch = watchDuringPull(chatId)
    await syncNow()
    await watch.stop()

    for (const count of watch.seen) expect([LONG_CHAT, remoteLength]).toContain(count)
    const local = await getMessages(chatId)
    expect(local).toHaveLength(remoteLength)
    expect(local.at(-1)?.content).toBe('answered elsewhere')
  })

  it('declines, inside the write, a remote copy that the local chat has outgrown', async () => {
    const server = createFakeServer()
    installFetchMock(server)
    const chatId = await seedLongChat()
    await syncNow()

    // What the engine checked against, then a reply saved before the write.
    const stale = (await chatNamespace.get!(chatId))!
    await addMessage(chatId, 'assistant', 'saved after the check')

    const parsed = safeParseChatSave(stale.data)
    expect(parsed.success).toBe(true)
    const outcome = await applySyncedChat(parsed.data!, stale.updatedAt, stale.updatedAt)

    expect(outcome).toBe('declined')
    const local = await getMessages(chatId)
    expect(local).toHaveLength(LONG_CHAT + 1)
    expect(local.at(-1)?.content).toBe('saved after the check')
    // ...and the namespace hands that back to the engine as a declined apply.
    expect(await chatNamespace.applyData(chatId, stale.data, stale.updatedAt)).toBe('declined')
  })
})
