// Registers characters/personas/chats against the generic SyncNamespace
// interface — the only place any of these three entity types is named.
// Adding a fourth synced thing (settings, presets, lorebooks) means adding
// one more entry to NAMESPACES and touching nothing in engine.ts.
import { get, getAll, getAllByIndex } from '../db/index'
import {
  applySyncedCharacter,
  applyCharacterTombstone,
  type StoredCharacter
} from '../db/characters'
import {
  applySyncedPersona,
  applyPersonaTombstone,
  ensureDefaultPersona,
  type StoredPersona
} from '../db/personas'
import { applySyncedChat, applyChatTombstone, chatStamp } from '../db/chats'
import { characterSchema } from '@shared/character-schema'
import { personaSchema } from '@shared/persona-schema'
import { chatSaveSchema, safeParseChatSave } from '@shared/chat-schema'
import type { Chat, Message } from '@shared/types'
import type { LocalRecord, SyncNamespace } from './registry'

const characterRecord = (s: StoredCharacter): LocalRecord => {
  const { updatedAt, ...doc } = s
  return { key: s.id, updatedAt, data: { ...characterSchema.parse(doc), id: s.id } }
}

const personaRecord = (s: StoredPersona): LocalRecord => {
  const { updatedAt, ...doc } = s
  return { key: s.id, updatedAt, data: { ...personaSchema.parse(doc), id: s.id } }
}

const chatRecord = async (chat: Chat): Promise<LocalRecord> => {
  const messages = (await getAllByIndex<Message>('messages', 'byChatId', chat.id)).sort(
    (a, b) => a.createdAt - b.createdAt
  )
  // `lastMessageAt` is DERIVED — recomputed both when listing chats and
  // when applying a synced one. Including it here would make two
  // devices holding identical content produce different hashes and
  // re-push forever. `updatedAt` rides on the envelope, not the hash.
  const { updatedAt, lastMessageAt: _derived, ...rest } = chat
  return {
    // The envelope carries the FOLDED stamp, not `chat.updatedAt` raw:
    // it is the number the server ranks this push by, and it has to be
    // the same one `localStamp` ranks an incoming chat against or the
    // two sides can disagree about which copy is newer and never
    // converge. Safe to widen — `updatedAt` is not part of the hash.
    key: chat.id,
    updatedAt: chatStamp(updatedAt, messages),
    data: chatSaveSchema.parse({ ...rest, messages })
  }
}

export const characterNamespace: SyncNamespace = {
  name: 'characters',
  rank: 10,
  list: async () => (await getAll<StoredCharacter>('characters')).map(characterRecord),
  get: async (key) => {
    const stored = await get<StoredCharacter>('characters', key)
    return stored ? characterRecord(stored) : null
  },
  applyData: (key, data, updatedAt) => applySyncedCharacter(key, data, updatedAt),
  applyDelete: (key) => applyCharacterTombstone(key),
  localStamp: async (key) => (await get<StoredCharacter>('characters', key))?.updatedAt ?? null
}

export const personaNamespace: SyncNamespace = {
  name: 'personas',
  rank: 10,
  list: async () => (await getAll<StoredPersona>('personas')).map(personaRecord),
  get: async (key) => {
    const stored = await get<StoredPersona>('personas', key)
    return stored ? personaRecord(stored) : null
  },
  applyData: (key, data, updatedAt) => applySyncedPersona(key, data, updatedAt),
  applyDelete: (key) => applyPersonaTombstone(key),
  localStamp: async (key) => (await get<StoredPersona>('personas', key))?.updatedAt ?? null,
  // Was the inline `if (collection === 'personas' && changed)` special case
  // in the old device-sync.ts: if the last persona was tombstoned away,
  // keep the app's "at least one persona" invariant intact.
  afterApply: async ({ data, deleted }) => {
    if (data + deleted > 0) await ensureDefaultPersona()
  }
}

export const chatNamespace: SyncNamespace = {
  name: 'chats',
  rank: 20, // after characters/personas: a chat references both
  list: async () => {
    const out: LocalRecord[] = []
    for (const chat of await getAll<Chat>('chats')) out.push(await chatRecord(chat))
    return out
  },
  get: async (key) => {
    const chat = await get<Chat>('chats', key)
    return chat ? chatRecord(chat) : null
  },
  // Normalizes the signature mismatch: applySyncedChat takes a parsed
  // ChatSaveInput and reports applied/declined, unlike the character/persona
  // helpers above, which take (id, data, updatedAt) and return boolean.
  applyData: async (key, data, updatedAt) => {
    const withId = { ...(data as Record<string, unknown>), id: key }
    const parsed = safeParseChatSave(withId)
    if (!parsed.success) {
      console.warn(`[sync] skipped invalid chat ${key}`)
      return false
    }
    // The direction check is repeated inside the write's own transaction:
    // a reply saved after the engine's check must not be overwritten.
    const outcome = await applySyncedChat(
      parsed.data,
      updatedAt,
      chatNamespace.remoteStamp!(parsed.data, updatedAt)
    )
    return outcome === 'applied' ? true : 'declined'
  },
  applyDelete: (key) => applyChatTombstone(key),
  localStamp: async (key) => {
    const chat = await get<Chat>('chats', key)
    if (!chat) return null
    const messages = await getAllByIndex<Message>('messages', 'byChatId', key)
    return chatStamp(chat.updatedAt, messages)
  },
  // A chat pushed by an older client stamped its envelope from
  // `chat.updatedAt` alone, which can sit behind that chat's own newest
  // message. Reading the messages back out of the document keeps such a
  // record from looking staler than it is.
  remoteStamp: (data, updatedAt) => {
    const messages = (data as { messages?: unknown }).messages
    if (!Array.isArray(messages)) return updatedAt
    const timestamps = messages.flatMap((message) => {
      const createdAt = (message as { createdAt?: unknown }).createdAt
      return typeof createdAt === 'number' && Number.isFinite(createdAt) ? [{ createdAt }] : []
    })
    return chatStamp(updatedAt, timestamps)
  }
}

/** The one place namespaces are enumerated. Apply/push order within a pass
 * follows `rank`, not array order — see `registry.ts`. */
export const NAMESPACES: readonly SyncNamespace[] = [characterNamespace, personaNamespace, chatNamespace]
