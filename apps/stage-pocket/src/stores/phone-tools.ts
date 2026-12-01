import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useLlmToolsetPromptsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/toolset-prompts'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { TOOL_ICONS } from '@proj-airi/stage-ui/tools/icons'
import { createPhoneTools, PHONE_TOOLSET_PROMPT } from '@proj-airi/stage-ui/tools/phone'
import { defineStore } from 'pinia'

import { phoneDriver } from '../modules/phone-control'

const TOOL_ID_PREFIX = 'pocket:'
const PROMPT_PROVIDER = 'pocket-phone'

/** Gives the character the phone tools: contacts, calls, text messages, and music. */
export const usePhoneToolsStore = defineStore('pocket-phone-tools', () => {
  const llmToolsStore = useLlmToolsStore()
  const toolsetPromptsStore = useLlmToolsetPromptsStore()
  const chatStore = useChatStore()

  // Counts the messages that the user sends. A call or a text waits for a message after the one that asked for it.
  let userTurn = 0
  let stopCounting: (() => void) | undefined

  async function register() {
    const tools = await createPhoneTools({ driver: phoneDriver, userTurn: () => userTurn })

    llmToolsStore.addTools(...tools.map(tool => ({
      ...tool,
      icon: TOOL_ICONS.phone,
      id: `${TOOL_ID_PREFIX}${tool.function.name}`,
    })))
    toolsetPromptsStore.registerToolsetPrompts(PROMPT_PROVIDER, [{ id: 'phone', title: 'Phone', content: PHONE_TOOLSET_PROMPT }])

    stopCounting ??= chatStore.onBeforeMessageComposed(async () => {
      userTurn += 1
    })
  }

  return { register }
})
