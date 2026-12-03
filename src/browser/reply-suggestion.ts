// "Suggest reply": drafts the user's next message from the chat so far.
// It only fills the composer — nothing is saved or sent.
import { getCharacter } from './db/characters'
import { getChat } from './db/chats'
import * as ollama from './llm/ollama'
import {
  buildSystemContent,
  historyAfterSummary,
  renderCharacterTemplate
} from '@shared/prompt-builder'
import {
  resolveChatContextWindowSize,
  resolveChatGenerationParams,
  toOllamaKeepAlive
} from '@shared/chat-settings'
import { buildSuggestionMessages, cleanSuggestion } from '@shared/reply-suggestion'

/** A suggestion is one message; this is plenty and keeps it quick. */
const SUGGESTION_MAX_TOKENS = 300

/** One suggestion per chat at a time, so a send (or typing) can cancel it
 * and free the model for the reply. */
const running = new Map<string, AbortController>()

export const cancelReplySuggestion = (chatId: string): void => {
  running.get(chatId)?.abort()
  running.delete(chatId)
}

/**
 * Returns a draft of the user's next message, or null if it was cancelled
 * or the model gave nothing usable. Throws on real failures (no model,
 * Ollama unreachable): the user pressed the button and is waiting.
 */
export const suggestReply = async (chatId: string): Promise<string | null> => {
  cancelReplySuggestion(chatId)
  const controller = new AbortController()
  running.set(chatId, controller)

  try {
    const chat = await getChat(chatId)
    if (!chat) throw new Error('Chat not found')
    const character = await getCharacter(chat.characterId)
    if (!character) throw new Error('Character not found')

    const modelId = chat.modelId ?? (await ollama.getDefaultModelId())
    if (!modelId) throw new Error('No model available. Start Ollama and pull a model.')

    const persona = chat.persona
    const names = {
      character: character.name,
      // The same name the reply prompt uses, so the model sees one person.
      user: renderCharacterTemplate('{{user}}', character, persona)
    }

    const history = historyAfterSummary(
      chat.messages.filter((m) => m.role !== 'system'),
      chat.summarizedThrough
    ).slice(-resolveChatContextWindowSize(chat))

    const contextTokens = await ollama.getModelContextLength(modelId)
    const params = resolveChatGenerationParams(chat, character)
    const messages = buildSuggestionMessages({
      context: buildSystemContent('', character, persona),
      summary: chat.summary,
      history,
      names,
      budgetTokens: contextTokens - SUGGESTION_MAX_TOKENS - 256
    })

    const result = await ollama.complete(
      {
        modelId,
        messages,
        // The chat's own sampling: a suggestion should sound like the chat.
        temperature: params.temperature,
        topP: params.topP,
        maxTokens: SUGGESTION_MAX_TOKENS,
        keepAlive: toOllamaKeepAlive(params.keepAliveMinutes)
      },
      controller.signal
    )
    if (controller.signal.aborted) return null

    const suggestion = cleanSuggestion(result.content, names.user)
    return suggestion || null
  } catch (err) {
    if (controller.signal.aborted) return null
    throw err
  } finally {
    if (running.get(chatId) === controller) running.delete(chatId)
  }
}
