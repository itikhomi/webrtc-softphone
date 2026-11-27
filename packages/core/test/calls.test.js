import { describe, expect, it } from 'vitest'
import {
  activityFields,
  dialTarget,
  formatDuration,
  headerLines,
  headerMap,
  isHiddenNumber,
  makeCall,
  micReason,
  outcomeOfCause,
  patchCall,
  peerNumber,
  phoneError,
  transferTarget,
} from '../src/calls.js'
import en from '../src/i18n/en.js'

describe('numbers', () => {
  it('peer number is the trimmed user part; withheld numbers are recognized', () => {
    expect(peerNumber(' 15550100 ')).toBe('15550100')
    expect(peerNumber(null)).toBe('')
    expect(peerNumber(1002)).toBe('1002')
    for (const value of ['anonymous', 'Unknown', 'restricted', '', null]) expect(isHiddenNumber(value)).toBe(true)
    expect(isHiddenNumber('1002')).toBe(false)
  })

  it('dial target: E.164, digits with feature codes, SIP URIs; garbage — null', () => {
    expect(dialTarget('+1 (555) 010-0')).toBe('+15550100')
    expect(dialTarget('1002')).toBe('1002')
    expect(dialTarget('*43')).toBe('*43')
    expect(dialTarget('#21#')).toBe('#21#')
    expect(dialTarget('0015550100')).toBe('0015550100')
    expect(dialTarget('sip:echo@pbx.example.com')).toBe('sip:echo@pbx.example.com')
    for (const value of ['', null, 'abc', '1', '+12', '12a4', 'sip:no-host', '+1234567890123456']) expect(dialTarget(value)).toBeNull()
  })

  it('transfer target: short extensions always, long numbers only when known, nothing external', () => {
    expect(transferTarget(' 1002 ')).toBe('1002')
    expect(transferTarget('1234567')).toBeNull()
    expect(transferTarget('1234567', (n) => n === '1234567')).toBe('1234567')
    for (const value of ['+15550100', '*43', 'sip:1002@pbx', '']) expect(transferTarget(value, () => true)).toBeNull()
    expect(transferTarget('1')).toBeNull()
  })
})

describe('call objects', () => {
  it('are frozen; a patch is a new object', () => {
    const call = makeCall({ id: 'c-1', direction: 'in', peer: '1002', headers: { 'X-A': '1' }, startedAt: 'now' })
    expect(call).toMatchObject({ held: false, muted: false, answeredAt: null, consultation: false, data: null, peerName: null })
    expect(Object.isFrozen(call)).toBe(true)
    expect(Object.isFrozen(call.headers)).toBe(true)
    const held = patchCall(call, { held: true })
    expect(held).not.toBe(call)
    expect(held.held).toBe(true)
    expect(call.held).toBe(false)
    expect(patchCall(null, { held: true })).toBeNull()
  })

  it('activity fields: direction, ids, headers and data; empty values are left out', () => {
    const call = makeCall({ id: 'c-1', direction: 'out', peer: '1002', startedAt: 'now', data: { correlationId: 7 } })
    expect(activityFields(call)).toEqual({ callId: 'c-1', direction: 'outbound', peer: '1002', data: { correlationId: 7 } })
    const consultation = makeCall({ id: 'c-2', direction: 'in', peer: '1003', sipCallId: 'x', headers: { 'X-A': '1' }, consultation: true })
    expect(activityFields(consultation)).toEqual({ callId: 'c-2', direction: 'inbound', peer: '1003', sipCallId: 'x', headers: { 'X-A': '1' }, consultation: true })
    expect(activityFields(null)).toEqual({})
  })

  it('custom headers: objects or lines; invalid names and CR/LF are refused', () => {
    expect(headerLines({ 'X-Correlation-Id': 'C-1', 'X-Empty': null })).toEqual(['X-Correlation-Id: C-1', 'X-Empty: '])
    expect(headerLines(['X-Agent: 1001'])).toEqual(['X-Agent: 1001'])
    expect(headerLines(undefined)).toEqual([])
    expect(headerMap(['X-Correlation-Id: C-1', 'X-A:b'])).toEqual({ 'X-Correlation-Id': 'C-1', 'X-A': 'b' })
    expect(() => headerLines({ 'Bad Name': 'x' })).toThrow(TypeError)
    expect(() => headerLines({ 'X-A': 'a\r\nVia: x' })).toThrow(TypeError)
    expect(() => headerLines(['no colon'])).toThrow(TypeError)
  })
})

describe('outcomes and errors', () => {
  it('JsSIP cause → outcome: remote answers vs telephony errors', () => {
    expect(outcomeOfCause('Busy')).toBe('busy')
    expect(outcomeOfCause('Rejected')).toBe('rejected')
    expect(outcomeOfCause('No Answer')).toBe('noAnswer')
    expect(outcomeOfCause('Unavailable')).toBe('noAnswer')
    expect(outcomeOfCause('Canceled')).toBe('canceled')
    expect(outcomeOfCause('Connection Error')).toBe('error')
  })

  it('getUserMedia failure → reason', () => {
    expect(micReason({ name: 'NotAllowedError' })).toBe('mic')
    expect(micReason({ name: 'NotFoundError' })).toBe('micMissing')
    expect(micReason({ name: 'OverconstrainedError' })).toBe('micMissing')
    expect(micReason({ name: 'NotReadableError' })).toBe('micBusy')
    expect(micReason(null)).toBe('mic')
  })

  it('state error by reason: code, reason and message', () => {
    expect(phoneError('micBusy', en)).toEqual({ code: 'mic', reason: 'micBusy', message: 'The microphone is busy' })
    expect(phoneError('disabled', en)).toMatchObject({ code: 'off' })
    expect(phoneError('config', en)).toMatchObject({ code: 'network' })
    expect(phoneError('whatever')).toEqual({ code: 'whatever', reason: 'whatever', message: 'whatever' })
  })

  it('duration: mm:ss, from an hour h:mm:ss', () => {
    expect(formatDuration(75_000)).toBe('01:15')
    expect(formatDuration(3_723_000)).toBe('1:02:03')
    expect(formatDuration(-5)).toBe('00:00')
    expect(formatDuration('x')).toBe('00:00')
  })
})
