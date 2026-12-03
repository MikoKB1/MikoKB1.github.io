import type { MusicAction, PhoneContact, PhoneDriver } from '@proj-airi/stage-ui/tools/phone'

import { registerPlugin } from '@capacitor/core'

interface PhoneControlPlugin {
  findContacts: (options: { query: string }) => Promise<{ contacts: PhoneContact[] }>
  placeCall: (options: { number: string }) => Promise<void>
  sendSms: (options: { number: string, text: string }) => Promise<void>
  playMusic: (options: { query: string }) => Promise<void>
  playLocalMusic: (options: { query: string }) => Promise<{ title: string, artist: string }>
  controlMusic: (options: { action: MusicAction }) => Promise<void>
  setFlashlight: (options: { on: boolean }) => Promise<void>
}

/** The native Android plugin for contacts, calls, text messages, and music. */
const PhoneControl = registerPlugin<PhoneControlPlugin>('PhoneControl')

/** The phone functions of the native Android app. */
export const phoneDriver: PhoneDriver = {
  findContacts: async query => (await PhoneControl.findContacts({ query })).contacts,
  placeCall: number => PhoneControl.placeCall({ number }),
  sendSms: (number, text) => PhoneControl.sendSms({ number, text }),
  playMusic: query => PhoneControl.playMusic({ query }),
  playLocalMusic: query => PhoneControl.playLocalMusic({ query }),
  controlMusic: action => PhoneControl.controlMusic({ action }),
  setFlashlight: on => PhoneControl.setFlashlight({ on }),
}
