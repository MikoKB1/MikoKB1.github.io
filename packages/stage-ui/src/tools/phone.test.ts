import type { Tool } from '@xsai/shared-chat'

import type { PhoneDriver } from './phone'

import { addMinutes } from 'date-fns'
import { describe, expect, it, vi } from 'vitest'

import { createPhoneTools } from './phone'

const toolOptions = {} as Parameters<Tool['execute']>[1]

function createDriver(contacts: { name: string, numbers: string[] }[] = []) {
  return {
    findContacts: vi.fn(async () => contacts),
    placeCall: vi.fn(async () => {}),
    sendSms: vi.fn(async () => {}),
    playMusic: vi.fn(async () => {}),
    playLocalMusic: vi.fn(async () => ({ title: 'Song', artist: 'Artist' })),
    controlMusic: vi.fn(async () => {}),
    setFlashlight: vi.fn(async () => {}),
  } satisfies PhoneDriver
}

async function setup(contacts?: { name: string, numbers: string[] }[]) {
  const driver = createDriver(contacts)
  const state = { turn: 1, time: new Date('2026-01-01T10:00:00Z') }
  const tools = await createPhoneTools({ driver, userTurn: () => state.turn, now: () => state.time })
  const run = (name: string, input: unknown) => {
    const found = tools.find(item => item.function.name === name)
    if (!found)
      throw new Error(`No tool ${name}`)
    return found.execute(input, toolOptions)
  }
  return { driver, state, run }
}

describe('phone tools', () => {
  it('does not call until the user answers in a new message', async () => {
    const { driver, state, run } = await setup([{ name: 'Mom', numbers: ['+1 555 010 0100'] }])

    const prepared = await run('prepare_call', { contact: 'Mom' }) as { status: string, actionId: string, number: string }
    expect(prepared).toMatchObject({ status: 'needs_confirmation', number: '+15550100100' })

    const early = await run('confirm_phone_action', { actionId: prepared.actionId })
    expect(early).toMatchObject({ status: 'rejected' })
    expect(driver.placeCall).not.toHaveBeenCalled()

    state.turn += 1
    expect(await run('confirm_phone_action', { actionId: prepared.actionId })).toEqual({ status: 'done' })
    expect(driver.placeCall).toHaveBeenCalledExactlyOnceWith('+15550100100')
  })

  it('sends the text that the first step kept and runs it only once', async () => {
    const { driver, state, run } = await setup()

    const prepared = await run('prepare_sms', { contact: '555-0100', text: ' hello ' }) as { actionId: string }
    state.turn += 1
    await run('confirm_phone_action', { actionId: prepared.actionId })
    expect(driver.sendSms).toHaveBeenCalledExactlyOnceWith('5550100', 'hello')

    expect(await run('confirm_phone_action', { actionId: prepared.actionId })).toMatchObject({ status: 'rejected' })
    expect(driver.sendSms).toHaveBeenCalledTimes(1)
  })

  it('rejects an expired action and an action with another id', async () => {
    const { driver, state, run } = await setup()

    const prepared = await run('prepare_call', { contact: '5550100' }) as { actionId: string }
    state.turn += 1
    expect(await run('confirm_phone_action', { actionId: 'action-99' })).toMatchObject({ status: 'rejected' })

    state.time = addMinutes(state.time, 3)
    expect(await run('confirm_phone_action', { actionId: prepared.actionId })).toMatchObject({ status: 'rejected' })
    expect(driver.placeCall).not.toHaveBeenCalled()
  })

  it('keeps only the latest prepared action', async () => {
    const { driver, state, run } = await setup()

    const first = await run('prepare_call', { contact: '5550100' }) as { actionId: string }
    await run('prepare_call', { contact: '5550199' })
    state.turn += 1

    expect(await run('confirm_phone_action', { actionId: first.actionId })).toMatchObject({ status: 'rejected' })
    expect(driver.placeCall).not.toHaveBeenCalled()
  })

  it('asks the user when a name matches more than one number or nothing', async () => {
    const many = await setup([{ name: 'Sam', numbers: ['5550101', '5550102'] }])
    expect(await many.run('prepare_call', { contact: 'Sam' })).toMatchObject({ status: 'ambiguous' })

    const none = await setup([])
    expect(await none.run('prepare_call', { contact: 'Nobody' })).toEqual({ status: 'not_found' })
    expect(await none.run('prepare_sms', { contact: 'Nobody', text: 'hi' })).toEqual({ status: 'not_found' })
  })

  it('refuses an empty message and reports driver failures', async () => {
    const { driver, state, run } = await setup()
    expect(await run('prepare_sms', { contact: '5550100', text: '   ' })).toMatchObject({ status: 'failed' })

    driver.placeCall.mockRejectedValueOnce(new Error('Permission denied'))
    const prepared = await run('prepare_call', { contact: '5550100' }) as { actionId: string }
    state.turn += 1
    expect(await run('confirm_phone_action', { actionId: prepared.actionId })).toEqual({ status: 'failed', reason: 'Permission denied' })
  })

  it('plays a local song and reports when none is found', async () => {
    const { driver, run } = await setup()

    expect(await run('play_local_music', { query: 'song' })).toEqual({ status: 'done', title: 'Song', artist: 'Artist' })
    expect(driver.playLocalMusic).toHaveBeenCalledWith('song')

    driver.playLocalMusic.mockRejectedValueOnce(new Error('No song matches'))
    expect(await run('play_local_music', { query: 'nothing' })).toEqual({ status: 'failed', reason: 'No song matches' })
  })

  it('turns the flashlight on and reports a failure', async () => {
    const { driver, run } = await setup()

    expect(await run('set_flashlight', { on: true })).toEqual({ status: 'done', on: true })
    expect(driver.setFlashlight).toHaveBeenCalledWith(true)

    driver.setFlashlight.mockRejectedValueOnce(new Error('This phone has no flashlight.'))
    expect(await run('set_flashlight', { on: false })).toEqual({ status: 'failed', reason: 'This phone has no flashlight.' })
  })

  it('plays and controls music without a confirmation', async () => {
    const { driver, run } = await setup()

    expect(await run('play_music', { query: 'some song' })).toEqual({ status: 'done' })
    expect(await run('control_music', { action: 'next' })).toEqual({ status: 'done' })
    expect(driver.playMusic).toHaveBeenCalledWith('some song')
    expect(driver.controlMusic).toHaveBeenCalledWith('next')
  })
})
