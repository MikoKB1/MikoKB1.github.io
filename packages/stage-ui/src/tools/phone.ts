import type { Tool } from '@xsai/shared-chat'

import { errorMessageFrom } from '@moeru/std'
import { tool } from '@xsai/tool'
import { addMinutes, isAfter } from 'date-fns'
import { boolean, description, picklist, pipe, strictObject, string } from 'valibot'

export const FIND_CONTACT_TOOL_NAME = 'find_contact'
export const PREPARE_CALL_TOOL_NAME = 'prepare_call'
export const PREPARE_SMS_TOOL_NAME = 'prepare_sms'
export const CONFIRM_PHONE_ACTION_TOOL_NAME = 'confirm_phone_action'
export const PLAY_MUSIC_TOOL_NAME = 'play_music'
export const PLAY_LOCAL_MUSIC_TOOL_NAME = 'play_local_music'
export const CONTROL_MUSIC_TOOL_NAME = 'control_music'
export const SET_FLASHLIGHT_TOOL_NAME = 'set_flashlight'

export const MUSIC_ACTIONS = ['play', 'pause', 'next', 'previous'] as const
export type MusicAction = typeof MUSIC_ACTIONS[number]

export interface PhoneContact {
  name: string
  numbers: string[]
}

/** The phone functions that the app provides. The native app implements them. Tests use a fake. */
export interface PhoneDriver {
  findContacts: (query: string) => Promise<PhoneContact[]>
  placeCall: (number: string) => Promise<void>
  sendSms: (number: string, text: string) => Promise<void>
  playMusic: (query: string) => Promise<void>
  /** Plays a song that is stored on the phone. An empty query picks a random song. */
  playLocalMusic: (query: string) => Promise<{ title: string, artist: string }>
  controlMusic: (action: MusicAction) => Promise<void>
  setFlashlight: (on: boolean) => Promise<void>
}

export interface PhoneToolsOptions {
  driver: PhoneDriver
  /** Counts the messages that the user has sent. A call or a text waits for a later message than the one that asked for it. */
  userTurn: () => number
  /** Returns the current time. Tests replace it. */
  now?: () => Date
}

interface PendingAction {
  id: string
  turn: number
  expiresAt: Date
  run: () => Promise<void>
}

const PENDING_LIFETIME_MINUTES = 2
const NUMBER_PATTERN = /^\+?\d{3,15}$/

/** Removes spaces, dashes, dots, and brackets from a phone number. */
function normalizeNumber(value: string) {
  return value.replace(/[\s\-.()]/g, '')
}

/**
 * Creates the tools that let the character use the phone.
 *
 * A call or a text takes two steps, and the code enforces them:
 * - `prepare_call` and `prepare_sms` find the number and keep the action. They do not call or send.
 * - `confirm_phone_action` runs the kept action. It works only after the user sends another message.
 *   It runs the number and the text that the first step kept, so the model cannot change them in between.
 * Music does not need a confirmation.
 */
export async function createPhoneTools(options: PhoneToolsOptions): Promise<Tool[]> {
  const { driver, userTurn } = options
  const now = options.now ?? (() => new Date())
  let pending: PendingAction | undefined
  let counter = 0

  async function resolveNumber(contact: string) {
    const direct = normalizeNumber(contact)
    if (NUMBER_PATTERN.test(direct))
      return { status: 'resolved' as const, name: direct, number: direct }

    const matches = (await driver.findContacts(contact)).filter(match => match.numbers.length > 0)
    if (matches.length === 0)
      return { status: 'not_found' as const }

    const candidates = matches.flatMap(match => match.numbers.map(number => ({ name: match.name, number: normalizeNumber(number) })))
    if (candidates.length === 1)
      return { status: 'resolved' as const, ...candidates[0] }

    return { status: 'ambiguous' as const, options: candidates }
  }

  function keep(run: () => Promise<void>, summary: Record<string, string>) {
    counter += 1
    pending = {
      id: `action-${counter}`,
      turn: userTurn(),
      expiresAt: addMinutes(now(), PENDING_LIFETIME_MINUTES),
      run,
    }
    return {
      status: 'needs_confirmation' as const,
      actionId: pending.id,
      ...summary,
      nextStep: 'Tell the user who you will contact, and the text for a message. Ask the user to confirm. Stop and wait. Call confirm_phone_action only after the user answers in a new message.',
    }
  }

  const contactField = pipe(string(), description('A contact name, or a phone number in digits.'))

  return Promise.all([
    tool({
      name: FIND_CONTACT_TOOL_NAME,
      description: 'Search the phone contacts by name. Returns each match with its phone numbers.',
      parameters: strictObject({
        name: pipe(string(), description('Part of the contact name.')),
      }),
      execute: async ({ name }) => {
        try {
          return { status: 'ok' as const, contacts: await driver.findContacts(name) }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The contact search failed' }
        }
      },
    }),
    tool({
      name: PREPARE_CALL_TOOL_NAME,
      description: 'Get ready to call a person. This does not call. The user must confirm first.',
      parameters: strictObject({ contact: contactField }),
      execute: async ({ contact }) => {
        try {
          const target = await resolveNumber(contact)
          if (target.status !== 'resolved')
            return target
          return keep(() => driver.placeCall(target.number), { action: 'call', to: target.name, number: target.number })
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The call was not prepared' }
        }
      },
    }),
    tool({
      name: PREPARE_SMS_TOOL_NAME,
      description: 'Get ready to send a text message. This does not send. The user must confirm first.',
      parameters: strictObject({
        contact: contactField,
        text: pipe(string(), description('The full text of the message.')),
      }),
      execute: async ({ contact, text }) => {
        try {
          const message = text.trim()
          if (!message)
            return { status: 'failed' as const, reason: 'The message is empty' }
          const target = await resolveNumber(contact)
          if (target.status !== 'resolved')
            return target
          return keep(() => driver.sendSms(target.number, message), { action: 'text', to: target.name, number: target.number, text: message })
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The message was not prepared' }
        }
      },
    }),
    tool({
      name: CONFIRM_PHONE_ACTION_TOOL_NAME,
      description: 'Run a prepared call or text. Use it only after the user has confirmed in a new message.',
      parameters: strictObject({
        actionId: pipe(string(), description('The actionId from prepare_call or prepare_sms.')),
      }),
      execute: async ({ actionId }) => {
        const action = pending
        if (!action || action.id !== actionId)
          return { status: 'rejected' as const, reason: 'There is no prepared action with this id. Prepare it again.' }
        if (isAfter(now(), action.expiresAt)) {
          pending = undefined
          return { status: 'rejected' as const, reason: 'The prepared action expired. Prepare it again.' }
        }
        if (userTurn() <= action.turn)
          return { status: 'rejected' as const, reason: 'The user has not answered yet. Ask the user to confirm, then wait for the reply.' }

        pending = undefined
        try {
          await action.run()
          return { status: 'done' as const }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The phone action failed' }
        }
      },
    }),
    tool({
      name: PLAY_MUSIC_TOOL_NAME,
      description: 'Search and play a song, an artist, or a playlist in the music app. Use it when play_local_music finds nothing.',
      parameters: strictObject({
        query: pipe(string(), description('The song, artist, or playlist to search and play.')),
      }),
      execute: async ({ query }) => {
        try {
          await driver.playMusic(query)
          return { status: 'done' as const }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The music did not start' }
        }
      },
    }),
    tool({
      name: PLAY_LOCAL_MUSIC_TOOL_NAME,
      description: 'Play a song that is stored on the phone, by title, artist, or album. Use an empty query to play any song.',
      parameters: strictObject({
        query: pipe(string(), description('Words from the title, the artist, or the album. Can be empty.')),
      }),
      execute: async ({ query }) => {
        try {
          const song = await driver.playLocalMusic(query)
          return { status: 'done' as const, ...song }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'No song on the phone was played' }
        }
      },
    }),
    tool({
      name: CONTROL_MUSIC_TOOL_NAME,
      description: 'Play, pause, or skip the music that is playing now.',
      parameters: strictObject({
        action: pipe(picklist(MUSIC_ACTIONS), description('What to do with the music.')),
      }),
      execute: async ({ action }) => {
        try {
          await driver.controlMusic(action)
          return { status: 'done' as const }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The music control failed' }
        }
      },
    }),
    tool({
      name: SET_FLASHLIGHT_TOOL_NAME,
      description: 'Turn the flashlight of the phone on or off.',
      parameters: strictObject({
        on: pipe(boolean(), description('True to turn the flashlight on. False to turn it off.')),
      }),
      execute: async ({ on }) => {
        try {
          await driver.setFlashlight(on)
          return { status: 'done' as const, on }
        }
        catch (error) {
          return { status: 'failed' as const, reason: errorMessageFrom(error) ?? 'The flashlight did not change' }
        }
      },
    }),
  ])
}

/** Tells the character how to use the phone tools. */
export const PHONE_TOOLSET_PROMPT = [
  'You can use the phone of the user with tools.',
  'To call or text, first use prepare_call or prepare_sms. Then say to the user who you will contact, and the text of a message, and ask for a yes. Stop and wait.',
  'Use confirm_phone_action only after the user answers in a new message, and only if the answer is yes.',
  'If a name matches more than one number, ask the user which one to use. Never guess a number.',
  'Use set_flashlight to turn the flashlight on or off.',
  'For music, first use play_local_music. If it finds no song, use play_music. Use control_music to pause, resume, or skip.',
].join(' ')
