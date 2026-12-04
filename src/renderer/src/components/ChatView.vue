<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, nextTick } from 'vue'
import type { Character, Message, Persona } from '@shared/types'
import {
  computeContextUsage,
  formatContextUsageLabel,
  formatTokenSpeed,
  estimateTokenCount
} from '@shared/context-usage'
import { editableAssistantMessageIds } from '@shared/message-editing'
import FormattedMessageText from '@renderer/components/FormattedMessageText.vue'

const props = defineProps<{
  chatId: string
  messages: Message[]
  character?: Character
  persona?: Persona
  characterName?: string
  globalSystemPrompt: string
  chatSystemPrompt?: string
  contextWindowSize: number
  modelContextTokens: number
  streamingText: string
  thinkingText: string
  isGenerating: boolean
  /** A history compaction pass is running for this chat. */
  isCompacting: boolean
  compactionProgress?: { done: number; total: number } | null
  /** A reply suggestion is being drafted for this chat. */
  isSuggesting?: boolean
  summary?: string
  summarizedThrough?: string
  error: string | null
}>()

const emit = defineEmits<{
  send: [content: string]
  typing: []
  abort: []
  regenerate: []
  regenerateMultiple: [count: number]
  variationPrev: [messageId: string]
  variationNext: [messageId: string]
  editUserSave: [content: string]
  editAssistantSave: [messageId: string, content: string]
  deleteMessage: [messageId: string]
  suggest: []
  cancelSuggest: []
}>()

const input = ref('')
const composerEl = ref<HTMLTextAreaElement | null>(null)

// "Suggest" drafts the user's next message. It is offered only on an empty
// composer — once the user has started writing, the draft is theirs — and
// only once the character has said something to answer.
const canSuggest = computed(
  () =>
    !input.value.trim() &&
    !props.isGenerating &&
    props.messages.some((message) => message.role === 'assistant')
)

// Typing while a suggestion is on its way means the user no longer wants it.
watch(input, (draft) => {
  if (draft.trim() && props.isSuggesting) emit('cancelSuggest')
})

const onSuggestClick = () => {
  if (props.isSuggesting) emit('cancelSuggest')
  else emit('suggest')
}

defineExpose({
  /** Puts a suggestion in the composer, unless the user has started typing
   * in the meantime. Never sends. */
  fillSuggestion: (text: string) => {
    if (input.value.trim()) return
    input.value = text
    void nextTick(() => {
      const el = composerEl.value
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
  }
})
const scrollRef = ref<HTMLElement | null>(null)
const editTextareaEl = ref<HTMLTextAreaElement | null>(null)
const editingMessageId = ref<string | null>(null)
const editingMessageRole = ref<Message['role'] | null>(null)
const editDraft = ref('')
const editBubbleWidth = ref<number | null>(null)
const editBubbleHeight = ref<number | null>(null)
const bubbleRefs = new Map<string, HTMLElement>()
const generationStartedAt = ref<number | null>(null)
const lastTokenSpeedByChat = ref<Record<string, string>>({})
/** null = viewing the in-progress regeneration; number = saved variation index */
const regenerationPreviewIndex = ref<number | null>(null)

const lastAssistantMessageId = computed(() => {
  for (let index = props.messages.length - 1; index >= 0; index -= 1) {
    if (props.messages[index]?.role === 'assistant') {
      return props.messages[index].id
    }
  }
  return null
})

const lastUserMessageId = computed(() => {
  for (let index = props.messages.length - 1; index >= 0; index -= 1) {
    if (props.messages[index]?.role === 'user') {
      return props.messages[index].id
    }
  }
  return null
})

const editableAssistantIds = computed(() =>
  editableAssistantMessageIds(props.messages, props.summarizedThrough)
)

const isRegeneratingLastAssistant = computed(() => {
  if (!props.isGenerating) return false
  const lastMessage = props.messages[props.messages.length - 1]
  return lastMessage?.role === 'assistant' && lastMessage.id === lastAssistantMessageId.value
})

const contextUsage = computed(() => {
  if (!props.character) return null

  return computeContextUsage({
    chat: { systemPrompt: props.chatSystemPrompt },
    globalSystemPrompt: props.globalSystemPrompt,
    character: props.character,
    persona: props.persona,
    messages: props.messages,
    historyWindow: props.contextWindowSize,
    modelContextTokens: props.modelContextTokens,
    draftInput: input.value,
    summary: props.summary,
    summarizedThrough: props.summarizedThrough
  })
})

const contextUsageLabel = computed(() =>
  contextUsage.value ? formatContextUsageLabel(contextUsage.value) : null
)

const compactionPercent = computed(() => {
  const p = props.compactionProgress
  if (!p || p.total <= 0) return '0%'
  return `${Math.round((p.done / p.total) * 100)}%`
})

const compactionTitle = computed(() => {
  const p = props.compactionProgress
  return p
    ? `Folded ${p.done} of ${p.total} older messages into the story so far`
    : 'Folding older turns into the story-so-far summary'
})

const contextUsageClass = computed(() => {
  const percent = contextUsage.value?.percent ?? 0
  // No red: the number itself is the signal. The palette's warn step marks a
  // nearly-full context and copper marks the hard limit.
  if (percent >= 90) return 'ui-text-accent'
  if (percent >= 70) return 'ui-text-warn'
  return 'ui-text-subtle'
})

const liveTokenSpeedLabel = computed(() => {
  if (!props.isGenerating || generationStartedAt.value === null) return null
  return formatTokenSpeed(
    estimateTokenCount(props.streamingText),
    Date.now() - generationStartedAt.value
  )
})

const tokenSpeedLabel = computed(
  () => liveTokenSpeedLabel.value ?? lastTokenSpeedByChat.value[props.chatId] ?? null
)

watch(liveTokenSpeedLabel, (label) => {
  if (!label) return
  lastTokenSpeedByChat.value = { ...lastTokenSpeedByChat.value, [props.chatId]: label }
})

watch(
  () => props.isGenerating,
  (isGenerating) => {
    generationStartedAt.value = null
    if (!isGenerating) return
    if (props.streamingText.length > 0) {
      generationStartedAt.value = Date.now()
    }
  }
)

watch(
  () => props.streamingText,
  (streamingText) => {
    if (props.isGenerating && generationStartedAt.value === null && streamingText.length > 0) {
      generationStartedAt.value = Date.now()
    }
  }
)

// A thinking model streams reasoning for seconds before any reply text, so
// this is the only sign of life until then. Elapsed time is worth showing:
// without it a long reasoning pass is indistinguishable from a stall.
const isThinking = computed(() => props.isGenerating && props.thinkingText.length > 0)

const thinkingStartedAt = ref<number | null>(null)
const thinkingElapsed = ref(0)
let thinkingTimer: ReturnType<typeof setInterval> | undefined

watch(isThinking, (thinking) => {
  clearInterval(thinkingTimer)
  if (!thinking) {
    thinkingStartedAt.value = null
    thinkingElapsed.value = 0
    return
  }
  thinkingStartedAt.value = Date.now()
  thinkingElapsed.value = 0
  thinkingTimer = setInterval(() => {
    if (thinkingStartedAt.value === null) return
    thinkingElapsed.value = Math.floor((Date.now() - thinkingStartedAt.value) / 1000)
  }, 1000)
})

onUnmounted(() => clearInterval(thinkingTimer))

watch(
  () => props.chatId,
  () => {
    generationStartedAt.value = null
    regenerationPreviewIndex.value = null
  }
)

watch(isRegeneratingLastAssistant, () => {
  regenerationPreviewIndex.value = null
})

// Compaction is triggered by typing rather than by sending: a
// summarisation pass is a full model call, and the pause between
// keystrokes is the one moment in a chat when nobody is waiting on it.
// `compactIfDue` is cheap when nothing is due and joins a pass already
// running, so there is nothing to guard beyond the debounce.
const TYPING_COMPACTION_DEBOUNCE_MS = 800
let typingTimer: ReturnType<typeof setTimeout> | undefined

const cancelTypingTimer = () => {
  clearTimeout(typingTimer)
  typingTimer = undefined
}

watch(input, (draft) => {
  cancelTypingTimer()
  if (!draft.trim() || props.isGenerating) return
  typingTimer = setTimeout(() => emit('typing'), TYPING_COMPACTION_DEBOUNCE_MS)
})

onUnmounted(cancelTypingTimer)

// --- following the newest content -----------------------------------------
//
// The view "follows" while the reader sits at the very bottom: new messages,
// a reply that is still streaming and a viewport resize (rotating a phone,
// the mobile keyboard, the URL bar) all keep the latest line in view. Any
// upward scroll stops following, so a reply can be read from the top while
// it is still being written, and the jump button brings the reader back.
//
// Stopping is keyed on the scroll *direction*, not on a distance threshold:
// a wheel or touch scroll moves a few pixels per frame, and a "within N px
// counts as the bottom" rule would snap each of those first frames back
// down while tokens arrive, so the reader could never get away.

/** Below this distance from the bottom the reader is at the bottom; only
 * absorbs sub-pixel rounding of scrollTop on high-DPI screens. */
const BOTTOM_EPSILON_PX = 2

const following = ref(true)
let lastScrollTop = 0
let observedWidth = 0
let observedHeight = 0
const contentRef = ref<HTMLElement | null>(null)

const pinToBottom = () => {
  const el = scrollRef.value
  if (!el) return
  el.scrollTop = el.scrollHeight
  lastScrollTop = el.scrollTop
}

/** Scrolls to the bottom once the DOM has caught up, unless the reader has
 * scrolled away in the meantime. */
const scrollToBottom = async () => {
  await nextTick()
  requestAnimationFrame(() => {
    if (following.value) pinToBottom()
  })
}

/** Back to the bottom and following again: the jump button, a sent message,
 * opening a chat. */
const jumpToBottom = () => {
  following.value = true
  pinToBottom()
  void scrollToBottom()
}

const restoreScroll = async (scrollTop: number) => {
  await nextTick()
  requestAnimationFrame(() => {
    if (scrollRef.value) {
      scrollRef.value.scrollTop = scrollTop
    }
  })
}

const preservedScrollTop = ref<number | null>(null)

const onScroll = () => {
  const el = scrollRef.value
  if (!el) return
  const scrollTop = el.scrollTop
  const scrolledUp = scrollTop < lastScrollTop
  lastScrollTop = scrollTop
  // A scroll caused by the resize itself (the browser clamping scrollTop)
  // arrives before the ResizeObserver; it says nothing about where the
  // reader wants to be.
  if (el.clientWidth !== observedWidth || el.clientHeight !== observedHeight) return
  if (el.scrollHeight - scrollTop - el.clientHeight <= BOTTOM_EPSILON_PX) {
    following.value = true
  } else if (scrolledUp) {
    following.value = false
  }
}

// One observer for both elements: the scroller changing size (rotation,
// keyboard) and the message column growing (streamed tokens, a new
// message, the thinking indicator). Runs after layout and before paint, so
// a followed reply never shows a frame with its last line cut off.
const resizeObserver =
  typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(() => {
        const el = scrollRef.value
        if (!el) return
        observedWidth = el.clientWidth
        observedHeight = el.clientHeight
        if (following.value && preservedScrollTop.value === null) pinToBottom()
      })

onMounted(() => {
  const el = scrollRef.value
  if (!el) return
  observedWidth = el.clientWidth
  observedHeight = el.clientHeight
  resizeObserver?.observe(el)
  if (contentRef.value) resizeObserver?.observe(contentRef.value)
})

onUnmounted(() => resizeObserver?.disconnect())

// Opening a chat starts at its latest message. Everything after that is the
// observer's job, so streaming no longer drags a reader who scrolled up.
watch(
  () => props.chatId,
  () => jumpToBottom(),
  { immediate: true, flush: 'post' }
)

// Without ResizeObserver the content watch is the only way to follow.
watch(
  () => [props.messages.length, props.streamingText, props.isGenerating] as const,
  () => {
    if (resizeObserver || preservedScrollTop.value !== null) return
    void scrollToBottom()
  },
  { flush: 'post' }
)

watch(
  () => props.messages,
  () => {
    if (preservedScrollTop.value === null) return
    const scrollTop = preservedScrollTop.value
    preservedScrollTop.value = null
    void restoreScroll(scrollTop)
  },
  { flush: 'post' }
)

watch(
  () => [lastUserMessageId.value, lastAssistantMessageId.value],
  () => {
    // A reply landing while the last message is being edited leaves that
    // message editable, so keep the draft; close it only once the message
    // can no longer be edited (deleted, or no longer the latest).
    const id = editingMessageId.value
    if (!id) return
    const message = props.messages.find((m) => m.id === id)
    if (!message || !canEditMessage(message)) cancelEdit()
  }
)

const submit = () => {
  const text = input.value.trim()
  if (!text || props.isGenerating) return
  cancelTypingTimer()
  input.value = ''
  // The reader just wrote this; show it and follow the reply.
  jumpToBottom()
  emit('send', text)
}

const onKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    submit()
  }
}

const variationCount = (message: Message): number => {
  return message.variations?.length ?? 1
}

const variationIndex = (message: Message): number => {
  return message.activeVariationIndex ?? 0
}

const variationLabel = (message: Message): string => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    const savedCount = variationCount(message)
    const index =
      regenerationPreviewIndex.value === null ? savedCount : regenerationPreviewIndex.value
    return `${index + 1} / ${savedCount + 1}`
  }
  return `${variationIndex(message) + 1} / ${variationCount(message)}`
}

const canGoPrev = (message: Message): boolean => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    if (regenerationPreviewIndex.value === null) {
      return variationCount(message) > 0
    }
    return regenerationPreviewIndex.value > 0
  }
  return variationIndex(message) > 0
}

const canGoNext = (message: Message): boolean => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    return regenerationPreviewIndex.value !== null
  }
  return variationIndex(message) < variationCount(message) - 1
}

const goVariationPrev = (message: Message) => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    if (regenerationPreviewIndex.value === null) {
      regenerationPreviewIndex.value = variationCount(message) - 1
      return
    }
    regenerationPreviewIndex.value -= 1
    return
  }
  emit('variationPrev', message.id)
}

const goVariationNext = (message: Message) => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    if (regenerationPreviewIndex.value === null) return
    if (regenerationPreviewIndex.value >= variationCount(message) - 1) {
      regenerationPreviewIndex.value = null
    } else {
      regenerationPreviewIndex.value += 1
    }
    return
  }
  emit('variationNext', message.id)
}

const isLatestAssistantMessage = (message: Message): boolean => {
  return message.role === 'assistant' && message.id === lastAssistantMessageId.value
}

const isLatestUserMessage = (message: Message): boolean => {
  return message.role === 'user' && message.id === lastUserMessageId.value
}

const canEditMessage = (message: Message): boolean => {
  return isLatestUserMessage(message) || editableAssistantIds.value.has(message.id)
}

const isEditingMessage = (message: Message): boolean => {
  return editingMessageId.value === message.id
}

const setBubbleRef = (el: Element | { $el?: Element } | null, messageId: string) => {
  if (el instanceof HTMLElement) {
    bubbleRefs.set(messageId, el)
  } else {
    bubbleRefs.delete(messageId)
  }
}

const setEditTextareaRef = (el: Element | { $el?: Element } | null) => {
  editTextareaEl.value = el instanceof HTMLTextAreaElement ? el : null
}

const editBubbleStyle = (message: Message): Record<string, string> | undefined => {
  if (!isEditingMessage(message)) return undefined
  if (!editBubbleWidth.value || !editBubbleHeight.value) return undefined
  return {
    width: `${editBubbleWidth.value}px`,
    height: `${editBubbleHeight.value}px`,
    minHeight: `${editBubbleHeight.value}px`
  }
}

const resizeEditTextarea = () => {
  const textarea = editTextareaEl.value
  if (!textarea || !editBubbleHeight.value) return

  const paddingY = 24
  const neededBubbleHeight = textarea.scrollHeight + paddingY
  if (neededBubbleHeight > editBubbleHeight.value) {
    editBubbleHeight.value = neededBubbleHeight
  }
}

const startEdit = async (message: Message) => {
  if (!canEditMessage(message)) return
  if (props.isGenerating && !isLatestUserMessage(message)) return

  const bubble = bubbleRefs.get(message.id)
  if (!bubble) return

  editBubbleWidth.value = bubble.offsetWidth
  editBubbleHeight.value = bubble.offsetHeight
  editDraft.value = message.content
  editingMessageId.value = message.id
  editingMessageRole.value = message.role

  await nextTick()
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      resizeEditTextarea()
      editTextareaEl.value?.focus()
    })
  })
}

const cancelEdit = () => {
  editingMessageId.value = null
  editingMessageRole.value = null
  editDraft.value = ''
  editBubbleWidth.value = null
  editBubbleHeight.value = null
  editTextareaEl.value = null
}

const saveEdit = () => {
  const text = editDraft.value.trim()
  if (!text || !editingMessageRole.value) return
  if (props.isGenerating && editingMessageRole.value !== 'user') return
  // Saving usually regenerates the latest reply; follow it like a sent message.
  jumpToBottom()
  const role = editingMessageRole.value
  const messageId = editingMessageId.value
  cancelEdit()
  if (role === 'user') {
    emit('editUserSave', text)
  } else if (role === 'assistant' && messageId) {
    emit('editAssistantSave', messageId, text)
  }
}

const onEditKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    saveEdit()
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    cancelEdit()
  }
}

const showMessageActions = (message: Message): boolean => {
  if (isEditingMessage(message)) return false
  if (props.isGenerating) {
    return isLatestUserMessage(message) || isLatestAssistantMessage(message)
  }
  return true
}

const messageDisplayContent = (message: Message): string => {
  if (isRegeneratingLastAssistant.value && isLatestAssistantMessage(message)) {
    if (regenerationPreviewIndex.value !== null) {
      const variations = message.variations ?? [message.content]
      return variations[regenerationPreviewIndex.value] ?? message.content
    }
    return props.streamingText || message.content
  }
  return message.content
}

const isStreamingInMessage = (message: Message): boolean => {
  return (
    isRegeneratingLastAssistant.value &&
    isLatestAssistantMessage(message) &&
    regenerationPreviewIndex.value === null &&
    props.streamingText.length > 0
  )
}

const requestDelete = (message: Message) => {
  if (props.isGenerating) return
  if (!confirm('Delete this message? This cannot be undone.')) return
  if (isEditingMessage(message)) cancelEdit()
  preservedScrollTop.value = scrollRef.value?.scrollTop ?? 0
  emit('deleteMessage', message.id)
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <div class="relative flex min-h-0 flex-1 flex-col">
      <div
        ref="scrollRef"
        class="min-h-0 flex-1 overflow-y-auto px-3 py-4 md:px-6 md:py-6"
        @scroll.passive="onScroll"
      >
        <div
          v-if="messages.length === 0 && !streamingText"
          class="flex h-full items-center justify-center"
        >
          <p class="ui-text-muted">
            Start a conversation{{ characterName ? ` with ${characterName}` : '' }}
          </p>
        </div>

        <div ref="contentRef" class="mx-auto flex max-w-3xl flex-col gap-4">
          <div
            v-for="message in messages"
            :key="message.id"
            class="group flex"
            :class="message.role === 'user' ? 'justify-end' : 'justify-start'"
          >
            <div class="max-w-[80%]">
              <div
                :ref="(el) => setBubbleRef(el, message.id)"
                class="px-4 py-3 text-sm leading-relaxed"
                style="border-radius: var(--radius-3)"
                :class="[
                  message.role === 'user'
                    ? 'chat-bubble-user border border-transparent bg-strong text-page'
                    : 'chat-bubble-assistant ui-raised border border-hairline bg-card text-body',
                  isEditingMessage(message) ? 'flex flex-col' : ''
                ]"
                :style="editBubbleStyle(message)"
              >
                <p
                  v-if="message.role === 'assistant' && !isEditingMessage(message)"
                  class="ui-mono-sm ui-text-accent mb-1.5"
                >
                  {{ characterName }}
                </p>
                <textarea
                  v-if="isEditingMessage(message)"
                  :ref="setEditTextareaRef"
                  v-model="editDraft"
                  autofocus
                  class="m-0 min-h-0 w-full flex-1 resize-none border-0 bg-transparent p-0 text-sm leading-relaxed outline-none focus:ring-0"
                  @input="resizeEditTextarea"
                  @keydown="onEditKeydown"
                />
                <FormattedMessageText v-else :content="messageDisplayContent(message)" />
                <span v-if="isStreamingInMessage(message)" class="animate-pulse">▍</span>
              </div>

              <div class="mt-2 min-h-8">
                <div
                  v-if="isEditingMessage(message)"
                  class="flex items-center gap-2"
                  :class="message.role === 'user' ? 'justify-end' : 'justify-start'"
                >
                  <button type="button" class="ui-micro" @click="cancelEdit">Cancel</button>
                  <button
                    type="button"
                    class="ui-btn-primary px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-40"
                    :disabled="!editDraft.trim()"
                    @click="saveEdit"
                  >
                    Save
                  </button>
                </div>
                <div
                  v-else-if="showMessageActions(message)"
                  class="ui-hover-reveal flex flex-wrap items-center gap-2 transition-opacity duration-150"
                  :class="message.role === 'user' ? 'justify-end' : 'justify-start'"
                >
                  <button
                    v-if="canEditMessage(message)"
                    type="button"
                    class="ui-micro disabled:cursor-not-allowed disabled:opacity-35"
                    :disabled="isGenerating && !isLatestUserMessage(message)"
                    @click="startEdit(message)"
                  >
                    Edit
                  </button>
                  <template v-if="isLatestAssistantMessage(message)">
                    <button
                      type="button"
                      class="ui-micro disabled:cursor-not-allowed disabled:opacity-35"
                      :disabled="isGenerating"
                      @click="emit('regenerate')"
                    >
                      Regenerate
                    </button>
                    <button
                      type="button"
                      class="ui-micro disabled:cursor-not-allowed disabled:opacity-35"
                      :disabled="isGenerating"
                      title="Regenerate 3 times"
                      @click="emit('regenerateMultiple', 3)"
                    >
                      ×3
                    </button>
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        class="ui-micro disabled:cursor-not-allowed disabled:opacity-35"
                        :disabled="!canGoPrev(message)"
                        title="Previous variation"
                        @click="goVariationPrev(message)"
                      >
                        ←
                      </button>
                      <span class="ui-mono-sm ui-text-subtle min-w-[3rem] text-center tabular-nums">
                        {{ variationLabel(message) }}
                      </span>
                      <button
                        type="button"
                        class="ui-micro disabled:cursor-not-allowed disabled:opacity-35"
                        :disabled="!canGoNext(message)"
                        title="Next variation"
                        @click="goVariationNext(message)"
                      >
                        →
                      </button>
                    </div>
                  </template>
                  <button
                    type="button"
                    class="ui-micro ui-micro-danger disabled:cursor-not-allowed disabled:opacity-35"
                    :disabled="isGenerating"
                    @click="requestDelete(message)"
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="isThinking && !streamingText && !isRegeneratingLastAssistant"
            class="flex justify-start"
          >
            <div
              class="chat-bubble-assistant ui-raised max-w-[80%] border border-hairline bg-card px-4 py-3 text-sm leading-relaxed text-body"
              style="border-radius: var(--radius-3)"
            >
              <p v-if="characterName" class="ui-mono-sm ui-text-accent mb-1.5">
                {{ characterName }}
              </p>
              <p class="ui-mono ui-text-muted flex items-center gap-2">
                <span class="animate-pulse">thinking</span>
                <span v-if="thinkingElapsed > 0" class="tabular-nums">{{ thinkingElapsed }}s</span>
              </p>
            </div>
          </div>

          <div v-if="streamingText && !isRegeneratingLastAssistant" class="flex justify-start">
            <div
              class="chat-bubble-assistant ui-raised max-w-[80%] border border-hairline bg-card px-4 py-3 text-sm leading-relaxed text-body"
              style="border-radius: var(--radius-3)"
            >
              <p v-if="characterName" class="ui-mono-sm ui-text-accent mb-1.5">
                {{ characterName }}
              </p>
              <FormattedMessageText :content="streamingText" /><span class="animate-pulse">▍</span>
            </div>
          </div>
        </div>
      </div>

      <button
        v-if="!following"
        type="button"
        class="ui-btn-outline ui-raised absolute bottom-3 right-3 flex h-9 w-9 items-center justify-center rounded-full bg-card md:bottom-4 md:right-6"
        title="Scroll to latest message"
        aria-label="Scroll to latest message"
        @click="jumpToBottom"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          class="h-5 w-5"
          aria-hidden="true"
        >
          <path stroke-linecap="round" stroke-linejoin="round" d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </div>

    <div
      v-if="error"
      class="ui-mono border-t border-hairline bg-inset px-3 py-2.5 text-accent md:px-6"
    >
      {{ error }}
    </div>

    <div class="shrink-0 border-t border-hairline px-3 py-3 md:px-6 md:py-4">
      <div class="mx-auto flex max-w-3xl flex-col items-stretch gap-2 md:flex-row">
        <div class="relative flex min-h-0 min-w-0 flex-1 self-stretch">
          <textarea
            ref="composerEl"
            v-model="input"
            class="ui-input h-full max-h-48 min-h-[44px] w-full resize-none overflow-y-auto px-4 py-3 text-sm"
            :class="{ 'pr-32': canSuggest || isSuggesting }"
            :placeholder="characterName ? `Message ${characterName}...` : 'Type a message...'"
            @keydown="onKeydown"
          />
          <button
            v-if="canSuggest || isSuggesting"
            type="button"
            class="ui-btn-ghost absolute bottom-[7px] right-2 flex h-[30px] items-center gap-1.5 px-2.5 text-xs"
            :class="{ 'animate-pulse': isSuggesting }"
            :title="
              isSuggesting
                ? 'Cancel the suggestion'
                : 'Draft your next message from the conversation so far. It is not sent.'
            "
            :aria-label="isSuggesting ? 'Cancel suggestion' : 'Suggest my next message'"
            @click="onSuggestClick"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.75"
              class="h-4 w-4"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M12 3v3m0 12v3M3 12h3m12 0h3M6.3 6.3l2.1 2.1m7.2 7.2 2.1 2.1m0-11.4-2.1 2.1m-7.2 7.2-2.1 2.1"
              />
            </svg>
            {{ isSuggesting ? 'Suggesting…' : 'Suggest' }}
          </button>
        </div>
        <div
          class="flex shrink-0 flex-row items-center justify-between gap-2 md:flex-col md:items-end md:justify-between md:gap-1.5 md:self-stretch"
        >
          <div
            v-if="tokenSpeedLabel || contextUsageLabel || isCompacting"
            class="ui-mono-sm flex flex-row items-center gap-2 tabular-nums md:flex-col md:items-end md:gap-1"
          >
            <div
              v-if="isCompacting"
              class="flex flex-col items-end gap-0.5"
              :title="compactionTitle"
            >
              <p class="ui-text-subtle animate-pulse">
                {{
                  compactionProgress
                    ? `compressing ${compactionProgress.done}/${compactionProgress.total}`
                    : 'compressing...'
                }}
              </p>
              <div
                v-if="compactionProgress && compactionProgress.total > 0"
                class="ui-progress-track h-0.5 w-20 overflow-hidden rounded-full"
                role="progressbar"
                aria-label="History compression"
                :aria-valuenow="compactionProgress.done"
                :aria-valuemax="compactionProgress.total"
              >
                <div
                  class="ui-progress-fill h-full transition-[width]"
                  :style="{ width: compactionPercent }"
                />
              </div>
            </div>
            <p v-if="tokenSpeedLabel" class="ui-text-subtle" title="Estimated output speed">
              {{ tokenSpeedLabel }}
            </p>
            <p
              v-if="contextUsageLabel"
              :class="contextUsageClass"
              :title="`${contextUsage?.usedTokens.toLocaleString()} / ${contextUsage?.limitTokens.toLocaleString()} estimated tokens`"
            >
              {{ contextUsageLabel }}
            </p>
          </div>
          <div class="ml-auto flex items-center gap-2 md:ml-0">
            <button
              v-if="isGenerating"
              type="button"
              class="ui-btn-danger h-[38px] shrink-0 px-4 text-sm"
              @click="emit('abort')"
            >
              Stop
            </button>
            <button
              type="button"
              class="ui-btn-primary h-[38px] shrink-0 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-40"
              :disabled="!input.trim() || isGenerating"
              @click="submit"
            >
              Send
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
