// Suggesting the user's next message: the prompt and the clean-up of what
// comes back. Kept free of IO so it can be tested directly; the model call
// lives in `browser/reply-suggestion.ts`.
import { buildSummaryPart } from './prompt-builder'
import { estimatePromptTokens } from './context-usage'

type PromptMessage = { role: 'system' | 'user'; content: string }

/**
 * The model normally *is* the character. Here it has to write for the
 * other side, so the roleplay system prompt ("stay in character…") is
 * deliberately left out and the history is handed over as a labelled
 * transcript rather than as chat turns — as turns, the model would read
 * the user's lines as someone else's and answer them in character.
 */
export const buildSuggestionMessages = (params: {
  /** Character and persona details, as the reply prompt carries them. */
  context: string
  summary?: string
  history: Array<{ role: string; content: string }>
  names: { character: string; user: string }
  /** Prompt budget in tokens; the oldest turns are dropped to fit it. */
  budgetTokens: number
}): PromptMessage[] => {
  const { names } = params
  const instruction = [
    `You help ${names.user} write their next message in an ongoing roleplay with ${names.character}.`,
    `Write only ${names.user}'s next message, in their voice: match the tone, length and formatting of their earlier messages, and respond to what ${names.character} last said or did.`,
    `Never write ${names.character}'s words or actions. No preamble, no name label, no quotation marks around the whole message.`
  ].join('\n')

  const system = [instruction, params.context.trim(), buildSummaryPart(params.summary)]
    .filter((part): part is string => Boolean(part))
    .join('\n\n')

  const render = (history: Array<{ role: string; content: string }>): PromptMessage[] => [
    { role: 'system', content: system },
    {
      role: 'user',
      content: `${history
        .map((m) => `${m.role === 'assistant' ? names.character : names.user}: ${m.content}`)
        .join('\n\n')}\n\nWrite ${names.user}'s next message.`
    }
  ]

  let history = params.history.filter((m) => m.role === 'user' || m.role === 'assistant')
  // Oldest first out, but never the last turn: that is what is being
  // answered.
  while (history.length > 1 && estimatePromptTokens(render(history)) > params.budgetTokens) {
    history = history.slice(1)
  }
  return render(history)
}

/**
 * Strips what models add despite being asked not to: a `Name:` label, a
 * pair of quotes around the whole message, surrounding whitespace.
 */
export const cleanSuggestion = (text: string, userName: string): string => {
  let out = text.trim()
  // `John:`, `**John**:` or `**John:**`
  const label = new RegExp(`^(\\*{0,2})${escapeRegExp(userName)}(?::\\1|\\1\\s*:)\\s*`, 'i')
  out = out.replace(label, '').trim()
  const quoted = /^"([^"]*)"$/.exec(out) ?? /^“([^”]*)”$/.exec(out)
  if (quoted) out = quoted[1].trim()
  return out
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
