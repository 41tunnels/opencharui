// Rolling compaction: folds a chat's older turns into a "story so far"
// block so the prompt stops growing with the conversation.
//
// The policy lives in `@shared/compaction`; this module is the part that
// touches the model and the database.
//
// Compaction runs *while the user types* (see `chat.compactIfDue` in
// api.ts), not in front of the reply — a summarisation pass is a full
// non-streaming model call, and paying for it during dead time is the
// whole point. `awaitCompaction` is what the generation path uses to join
// a pass that is still running instead of building a prompt from a summary
// that is about to change.
import { getCharacter } from './db/characters'
import { getChat, getMessages, saveChatSummary } from './db/chats'
import { getSettings } from './db/settings'
import { emit } from './events'
import * as ollama from './llm/ollama'
import { buildSummaryInstruction, planCompaction, renderFoldedTranscript } from '@shared/compaction'
import { estimatePromptTokens, estimateTokenCount } from '@shared/context-usage'
import {
  resolveChatContextWindowSize,
  resolveChatGenerationParams,
  toOllamaKeepAlive
} from '@shared/chat-settings'
import type { AppSettings } from '@shared/types'

export interface CompactionResult {
  folded: number
  keptVerbatim: number
  summaryChars: number
}

/** One pass per chat at a time, rebuilds included. An automatic caller
 * joins whatever is running rather than starting a duplicate model call —
 * the typing trigger fires repeatedly, and the send path awaits whatever it
 * finds here. Entries never reject: a failed pass resolves to null. */
const inFlight = new Map<string, Promise<CompactionResult | null>>()

/** Chats whose running pass should stop after the chunk it is on: a send
 * is waiting. Catching up a long backlog can take many calls, and the
 * user's reply should not queue behind all of them — the next typing
 * pause carries on from wherever this pass stopped. */
const yieldRequested = new Set<string>()

/** Runs `task` after whatever pass is already running for the chat, and
 * registers it so sends wait for it too. A rebuild used to run outside
 * this map, so an automatic pass started just before it could land
 * afterwards and overwrite the rebuilt summary. */
const runExclusive = (
  chatId: string,
  task: () => Promise<CompactionResult | null>
): Promise<CompactionResult | null> => {
  const previous = inFlight.get(chatId)
  const run = previous ? previous.then(task) : task()
  const tracked = run.catch(() => null)
  inFlight.set(chatId, tracked)
  void tracked.then(() => {
    if (inFlight.get(chatId) === tracked) {
      inFlight.delete(chatId)
      yieldRequested.delete(chatId)
    }
  })
  return run
}

const summaryParams = (settings: AppSettings) => ({
  temperature: settings.compactionTemperature,
  topP: settings.compactionTopP
})

/** Thrown when the model ran out of tokens before finishing the summary. */
class SummaryTruncatedError extends Error {}

/**
 * One summarisation call. A summary that hits the token cap is cut off at
 * its end — and the end is where the newest events were just folded in,
 * so saving it would quietly drop them (and every later pass would carry
 * the loss forward). It is retried once with twice the room, then refused.
 */
const summarise = async (
  params: Omit<Parameters<typeof ollama.complete>[0], 'maxTokens'>,
  maxTokens: number
): Promise<string> => {
  let result = await ollama.complete({ ...params, maxTokens })
  if (result.truncated) {
    console.warn(`[chat] summary hit the ${maxTokens}-token cap; retrying with ${maxTokens * 2}`)
    result = await ollama.complete({ ...params, maxTokens: maxTokens * 2 })
  }
  if (result.truncated) {
    throw new SummaryTruncatedError(
      `The summary did not fit in ${maxTokens * 2} tokens. Raise "Max tokens" under History compression in Settings.`
    )
  }
  return result.content
}

type FoldMessage = { id: string; role: string; content: string }

/** Room kept free of transcript besides the reply: chat-template wrapping
 * and the estimate's own error. */
const PROMPT_SLACK_TOKENS = 256

/**
 * Folds `fold` into `previousSummary`, in as many calls as it takes to keep
 * each one inside the model's context window, saving after every chunk.
 *
 * A single call used to carry the whole un-summarised backlog. On a long
 * chat — the first pass, a rebuild, or a chat that fell behind — that
 * overflowed the context: Ollama cut the prompt (often the instruction and
 * the existing summary with it) or the call failed outright, nothing was
 * saved, and the next typing pause started the same doomed pass again.
 * Saving per chunk means progress sticks even if a later chunk fails.
 */
const foldInChunks = async (options: {
  chatId: string
  modelId: string
  fold: FoldMessage[]
  previousSummary: string | undefined
  /** The summary the chat holds right now, to detect a change made while
   * a call was running (a clear, a manual edit). */
  storedSummary: string | undefined
  storedThrough: string | undefined
  names: { character: string; user: string }
  settings: AppSettings
  keepAlive: ReturnType<typeof toOllamaKeepAlive>
}): Promise<{ folded: number; summary: string } | null> => {
  const { chatId, modelId, settings, names } = options
  const contextTokens = await ollama.getModelContextLength(modelId)
  // The retry in `summarise` may double the reply budget.
  const replyTokens = settings.compactionMaxTokens * 2

  let summary = options.previousSummary
  let storedSummary = options.storedSummary
  let storedThrough = options.storedThrough
  let remaining = options.fold
  let folded = 0
  const total = remaining.length
  const progress = () => emit('chat:compacting', { chatId, active: true, done: folded, total })
  progress()

  while (remaining.length > 0) {
    const instruction = buildSummaryInstruction(settings.compactionPrompt, summary)
    const budget =
      contextTokens -
      replyTokens -
      estimatePromptTokens([{ role: 'system', content: instruction }]) -
      PROMPT_SLACK_TOKENS

    // Oldest first, as many as fit — and always at least one, since a
    // single message too big to fit cannot be split here anyway.
    let take = 0
    let used = 0
    for (const message of remaining) {
      // +1 for the blank line between turns.
      const cost = estimateTokenCount(renderFoldedTranscript([message], names)) + 1
      if (take > 0 && used + cost > budget) break
      used += cost
      take++
    }
    const chunk = remaining.slice(0, take)

    let next: string
    try {
      next = await summarise(
        {
          modelId,
          messages: [
            { role: 'system', content: instruction },
            { role: 'user', content: renderFoldedTranscript(chunk, names) }
          ],
          ...summaryParams(settings),
          keepAlive: options.keepAlive
        },
        settings.compactionMaxTokens
      )
      if (!next.trim()) throw new Error('The model returned an empty summary')
    } catch (err) {
      // Earlier chunks are already saved; report them rather than nothing.
      if (folded === 0) throw err
      console.warn(`[chat] stopped after folding ${folded} messages:`, err)
      break
    }

    // The call takes seconds to minutes. If the user cleared or edited the
    // summary meanwhile, or deleted the turn this chunk folds through,
    // what came back is built on a state that no longer exists — writing
    // it would silently undo their change.
    const through = chunk[chunk.length - 1].id
    const current = await getChat(chatId)
    if (
      !current ||
      current.summary !== storedSummary ||
      current.summarizedThrough !== storedThrough ||
      !current.messages.some((m) => m.id === through)
    ) {
      throw new ChatChangedError('The chat changed while its summary was being written')
    }

    await saveChatSummary(chatId, next, through)
    summary = next.trim()
    storedSummary = summary
    storedThrough = through
    folded += chunk.length
    remaining = remaining.slice(take)
    progress()
    if (remaining.length > 0) {
      console.log(`[chat] folded ${chunk.length} messages; ${remaining.length} more to go`)
      if (yieldRequested.has(chatId)) break
    }
  }

  return summary ? { folded, summary } : null
}

class ChatChangedError extends Error {}

/**
 * Compacts `chatId` if enough messages have accrued since the last pass,
 * and returns what it did (or null if it did nothing). Failures are
 * reported as null rather than thrown: a summary that could not be written
 * is a missed optimisation, and must not cost the user their message.
 */
export const compactChatIfDue = (chatId: string): Promise<CompactionResult | null> => {
  return inFlight.get(chatId) ?? runExclusive(chatId, () => runCompaction(chatId))
}

/**
 * Folds everything but the most recent turns into the existing summary
 * now, without waiting for a whole block — backs "Compress now" in chat
 * settings. Unlike `rebuildChatSummary` it builds on the summary already
 * there, so it only reads the turns not yet covered. Runs after any pass
 * already in flight, and throws: the user asked and is waiting.
 */
export const compactChatNow = (chatId: string): Promise<CompactionResult | null> => {
  return runExclusive(chatId, () => runCompaction(chatId, { manual: true }))
}

/** Resolves once no compaction is in flight for `chatId`. Never starts
 * one — the typing trigger owns that decision. */
export const awaitCompaction = async (chatId: string): Promise<void> => {
  const running = inFlight.get(chatId)
  if (!running) return
  yieldRequested.add(chatId)
  await running
}

const runCompaction = async (
  chatId: string,
  options: { manual?: boolean } = {}
): Promise<CompactionResult | null> => {
  const manual = options.manual ?? false
  try {
    const chat = await getChat(chatId)
    if (!chat) throw new Error('Chat not found')

    const character = await getCharacter(chat.characterId)
    if (!character) throw new Error('Character not found')

    const settings = await getSettings()
    const history = (await getMessages(chatId)).filter((m) => m.role !== 'system')

    // A pointer to a message that is gone (deleted, or replaced by a sync)
    // means nobody knows which turns the old summary covers. The plan then
    // folds the whole history again — so it must not also carry the old
    // summary forward, or every event in it ends up in the new one twice.
    const pointerValid =
      !!chat.summarizedThrough && history.some((m) => m.id === chat.summarizedThrough)

    const plan = planCompaction({
      messages: history,
      summarizedThrough: chat.summarizedThrough,
      // A manual pass folds whatever there is; only the kept turns wait.
      interval: manual ? 1 : settings.compactionInterval,
      keepRecent: settings.compactionKeepRecent,
      historyWindow: resolveChatContextWindowSize(chat)
    })
    if (!plan) return null

    const modelId = chat.modelId ?? (await ollama.getDefaultModelId())
    if (!modelId) throw new Error('No model available. Start Ollama and pull a model.')

    // Progress is announced from inside the fold, only once there is
    // really a pass to run: the typing trigger calls in on every keystroke
    // pause, and most of those do nothing.
    let result: { folded: number; summary: string } | null
    try {
      result = await foldInChunks({
        chatId,
        modelId,
        fold: plan.fold,
        previousSummary: pointerValid ? chat.summary : undefined,
        storedSummary: chat.summary,
        storedThrough: chat.summarizedThrough,
        names: { character: character.name, user: chat.persona?.name ?? 'User' },
        settings,
        // Compaction runs before the reply is even requested, so honour
        // the chat's keep-alive here: it leaves the model warm for the
        // turn the user is in the middle of typing.
        keepAlive: toOllamaKeepAlive(resolveChatGenerationParams(chat, character).keepAliveMinutes)
      })
    } finally {
      emit('chat:compacting', { chatId, active: false })
    }
    if (!result) return null

    console.log(
      `[chat] compacted ${result.folded} messages into a ${result.summary.length}-char summary, ${plan.keeping} kept verbatim`
    )
    return {
      folded: result.folded,
      keptVerbatim: plan.keeping,
      summaryChars: result.summary.length
    }
  } catch (err) {
    if (manual) {
      if (err instanceof ChatChangedError) {
        throw new Error('The chat changed while it was being compressed. Try again.')
      }
      throw err
    }
    console.warn('[chat] compaction skipped:', err)
    return null
  }
}

/**
 * Rebuilds a chat's summary from scratch, ignoring the interval — backs
 * the "rebuild" action in chat settings, and the recovery path when a
 * summary has drifted. Throws, unlike the automatic path: here the user
 * asked for it and is waiting for the result.
 */
export const rebuildChatSummary = (chatId: string): Promise<CompactionResult | null> => {
  return runExclusive(chatId, () => runRebuild(chatId))
}

const runRebuild = async (chatId: string): Promise<CompactionResult | null> => {
  const chat = await getChat(chatId)
  if (!chat) throw new Error('Chat not found')
  if (!chat.modelId) throw new Error('This chat has no model selected')

  const character = await getCharacter(chat.characterId)
  if (!character) throw new Error('Character not found')

  const settings = await getSettings()
  const history = (await getMessages(chatId)).filter((m) => m.role !== 'system')
  const plan = planCompaction({
    messages: history,
    summarizedThrough: undefined,
    // Forces a plan whenever there is anything at all to fold.
    interval: 1,
    keepRecent: settings.compactionKeepRecent,
    historyWindow: resolveChatContextWindowSize(chat)
  })
  if (!plan) return null

  let result: { folded: number; summary: string } | null
  try {
    result = await foldInChunks({
      chatId,
      modelId: chat.modelId,
      fold: plan.fold,
      previousSummary: undefined,
      storedSummary: chat.summary,
      storedThrough: chat.summarizedThrough,
      names: { character: character.name, user: chat.persona?.name ?? 'User' },
      settings,
      keepAlive: toOllamaKeepAlive(resolveChatGenerationParams(chat, character).keepAliveMinutes)
    })
  } catch (err) {
    if (err instanceof ChatChangedError) {
      throw new Error('The chat changed while the summary was being rebuilt. Try again.')
    }
    throw err
  } finally {
    emit('chat:compacting', { chatId, active: false })
  }
  if (!result) throw new Error('The model returned an empty summary')

  return { folded: result.folded, keptVerbatim: plan.keeping, summaryChars: result.summary.length }
}

/** Drops the summary; the chat goes back to sending its history verbatim. */
export const clearChatSummary = async (chatId: string): Promise<void> => {
  await saveChatSummary(chatId, '', undefined)
}
