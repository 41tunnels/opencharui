// "Suggest" drafts the user's next message. The model normally plays the
// character, so the prompt has to make it write for the other side.
import { describe, expect, it } from 'vitest'
import { buildSuggestionMessages, cleanSuggestion } from '@shared/reply-suggestion'

const names = { character: 'Elara', user: 'John' }

const history = [
  { role: 'user', content: 'Hi there.' },
  { role: 'assistant', content: 'Oh! You startled me.' },
  { role: 'system', content: 'ignored' }
]

describe('buildSuggestionMessages', () => {
  const build = (overrides: Partial<Parameters<typeof buildSuggestionMessages>[0]> = {}) =>
    buildSuggestionMessages({
      context: 'Character name: Elara',
      history,
      names,
      budgetTokens: 100_000,
      ...overrides
    })

  it('asks for the user’s next message, not the character’s', () => {
    const [system, user] = build()
    expect(system.role).toBe('system')
    expect(system.content).toMatch(/John's next message/)
    expect(system.content).toMatch(/Never write Elara's words/)
    expect(user.content.endsWith("Write John's next message.")).toBe(true)
  })

  it('hands over the history as a labelled transcript, without system turns', () => {
    const [, user] = build()
    expect(user.content).toContain('John: Hi there.\n\nElara: Oh! You startled me.')
    expect(user.content).not.toContain('ignored')
  })

  it('includes the story so far when the chat has one', () => {
    const [system] = build({ summary: 'They met at the pool.' })
    expect(system.content).toContain('They met at the pool.')
  })

  it('drops the oldest turns to fit the budget, but keeps the last one', () => {
    const long = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `turn ${i} ${'x'.repeat(400)}`
    }))
    const [, user] = build({ history: long, budgetTokens: 1000 })
    expect(user.content).not.toContain('turn 0 ')
    expect(user.content).toContain('turn 39 ')

    const [, tiny] = build({ history: long, budgetTokens: 1 })
    expect(tiny.content).toContain('turn 39 ')
  })
})

describe('cleanSuggestion', () => {
  it('strips a name label the model added anyway', () => {
    expect(cleanSuggestion('John: Let us go.', 'John')).toBe('Let us go.')
    expect(cleanSuggestion('**John:** Let us go.', 'John')).toBe('Let us go.')
  })

  it('unwraps a message quoted as a whole', () => {
    expect(cleanSuggestion('  "Let us go."  ', 'John')).toBe('Let us go.')
    expect(cleanSuggestion('“Let us go.”', 'John')).toBe('Let us go.')
  })

  it('leaves quotes inside the message alone', () => {
    const text = '*I smile.* "Shall we?" *I offer my hand.*'
    expect(cleanSuggestion(text, 'John')).toBe(text)
  })

  it('treats the name as text, not a pattern', () => {
    expect(cleanSuggestion('J.R.: Hello', 'J.R.')).toBe('Hello')
  })
})
