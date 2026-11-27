import { describe, expect, it } from 'vitest'
import { createCallAudio } from '../src/audio.js'
import { FakeMediaStream, deferred, delayReplace, fakeAudioContextFactory, fakeAudioElement, fakeSender, fakeTrack } from './fakes.js'

function harness({ context = {}, noContext = false, sending, createAudio = fakeAudioElement } = {}) {
  const elements = []
  const contexts = fakeAudioContextFactory(context)
  const waits = []
  const sound = createCallAudio({
    createAudio: () => {
      const element = createAudio(elements.length)
      elements.push(element)
      return element
    },
    createContext: noContext ? () => null : contexts.create,
    MediaStreamClass: FakeMediaStream,
    sending,
    wait: (ms) =>
      new Promise((resolve) => {
        waits.push({ ms, resolve })
      }),
  })
  const remote = { id: 'remote-1' }
  return { sound, elements, contexts: contexts.contexts, waits, remote, ctx: () => contexts.contexts.at(-1) }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('remote audio', () => {
  it('while play() of the boosted output is pending or rejected, the direct output stays audible; the slider retries', async () => {
    const gate = deferred()
    const boosted = fakeAudioElement()
    boosted.play.mockReturnValueOnce(gate.promise)
    const h = harness({ createAudio: (index) => (index ? boosted : fakeAudioElement()) })
    await h.sound.playRemote(h.remote)
    const pending = h.sound.setSpeaker(1.5)
    await tick()
    expect(boosted.play).toHaveBeenCalledTimes(1)
    expect(h.elements[0].muted).toBe(false)
    gate.reject(new Error('autoplay'))
    await pending
    expect(h.sound.boosting).toBe(false)
    expect(boosted.srcObject).toBeNull()
    expect(h.ctx().sources[0].disconnect).toHaveBeenCalled()
    expect(h.elements[0]).toMatchObject({ muted: false, volume: 1 })
    await h.sound.setSpeaker(1.6)
    expect(boosted.play).toHaveBeenCalledTimes(2)
    expect(h.elements[0].muted).toBe(true)
  })

  it('0% → 150% immediately restores direct 100%, even while resume() waits for a gesture', async () => {
    const h = harness({ context: { state: 'suspended', resumes: false } })
    await h.sound.playRemote(h.remote)
    await h.sound.setSpeaker(0)
    const pending = h.sound.setSpeaker(1.5)
    expect(h.elements[0].volume).toBe(1)
    h.waits[0].resolve()
    await pending
    expect(h.elements[0]).toMatchObject({ muted: false, volume: 1 })
  })

  it('after the context wakes up, both saved levels come back without touching the sliders', async () => {
    const h = harness()
    const sender = fakeSender()
    const raw = sender.track
    await h.sound.playRemote(h.remote)
    await h.sound.setSpeaker(1.5)
    await h.sound.setMic(sender, 0.75)
    const ctx = h.ctx()
    ctx.setState('interrupted')
    await tick()
    expect(sender.track).toBe(raw)
    expect(h.elements[0]).toMatchObject({ muted: false, volume: 1 })
    ctx.setState('running')
    await tick()
    expect(h.elements[0].muted).toBe(true)
    expect(sender.track).not.toBe(raw)
    expect(ctx.gains.slice(2).map((node) => node.gain.value).sort()).toEqual([0.75, 1.5])
  })

  it('a system output chosen while the headset setSinkId is in flight is applied last', async () => {
    const h = harness()
    await h.sound.playRemote(h.remote)
    const [element] = h.elements
    const gate = deferred()
    element.setSinkId.mockImplementationOnce(async (id) => {
      await gate.promise
      element.sinkId = id
    })
    h.sound.setSink('headset')
    h.sound.setSink('headset')
    h.sound.setSink('')
    gate.resolve()
    await tick()
    expect(element.setSinkId.mock.calls).toEqual([['headset'], ['']])
    expect(element.sinkId).toBe('')
  })

  it('the boosted output waits for the speaker selection and, if it fails, starts after the switch to the system default', async () => {
    const select = deferred()
    const fallback = deferred()
    const boosted = fakeAudioElement()
    boosted.setSinkId.mockReturnValueOnce(select.promise).mockReturnValueOnce(fallback.promise)
    const h = harness({ createAudio: (index) => (index ? boosted : fakeAudioElement()) })
    h.sound.setSink('headset')
    await h.sound.playRemote(h.remote)
    const pending = h.sound.setSpeaker(1.5)
    await tick()
    expect(boosted.setSinkId).toHaveBeenCalledWith('headset')
    expect(boosted.play).not.toHaveBeenCalled()
    select.reject(new Error('unplugged'))
    await tick()
    expect(boosted.setSinkId).toHaveBeenLastCalledWith('')
    expect(boosted.play).not.toHaveBeenCalled()
    fallback.resolve()
    await pending
    expect(boosted.play).toHaveBeenCalledTimes(1)
    expect(h.elements[0].muted).toBe(true)
  })

  it('100% and below — the plain path: stream in <audio>, volume via element.volume, no WebAudio', async () => {
    const h = harness()
    await h.sound.playRemote(h.remote)
    const [element] = h.elements
    expect(element).toMatchObject({ srcObject: h.remote, volume: 1, muted: false })
    expect(element.play).toHaveBeenCalled()
    await h.sound.setSpeaker(0.4)
    expect(element.volume).toBe(0.4)
    expect(h.contexts).toHaveLength(0)
    expect(h.elements).toHaveLength(1)
  })

  it('above 100% — WebAudio gain into a second <audio>; the original plays muted (otherwise Chrome gives silence)', async () => {
    const h = harness()
    h.sound.setSink('spk-1')
    await h.sound.setSpeaker(1.5)
    await h.sound.playRemote(h.remote)
    const [element, boosted] = h.elements
    expect(h.ctx().createMediaStreamSource).toHaveBeenCalledWith(h.remote)
    expect(h.ctx().gains[0].gain.value).toBe(1.5)
    expect(element).toMatchObject({ srcObject: h.remote, muted: true })
    expect(boosted).toMatchObject({ srcObject: h.ctx().destinations[0].stream, muted: false, volume: 1 })
    expect(boosted.setSinkId).toHaveBeenCalledWith('spk-1')
    expect(boosted.play).toHaveBeenCalled()
    expect(h.sound.boosting).toBe(true)
  })

  it('while WebAudio is waking up, audio already plays on the direct path at 100%', async () => {
    const h = harness({ context: { state: 'suspended', resumes: false } })
    await h.sound.setSpeaker(1.8)
    const routed = h.sound.playRemote(h.remote)
    const [element] = h.elements
    expect(element).toMatchObject({ srcObject: h.remote, muted: false, volume: 1 })
    // the context did not start within RESUME_MS — stay on the direct path, not in silence
    h.waits[0].resolve()
    await routed
    expect(element.muted).toBe(false)
    expect(h.sound.boosting).toBe(false)
    expect(h.elements).toHaveLength(1)
  })

  it('slider mid-call: within the boost range only the gain changes; below 100% — back to the direct path', async () => {
    const h = harness()
    await h.sound.playRemote(h.remote)
    await h.sound.setSpeaker(1.2)
    await h.sound.setSpeaker(2)
    expect(h.ctx().gains).toHaveLength(1)
    expect(h.ctx().gains[0].gain.value).toBe(2)
    await h.sound.setSpeaker(0.8)
    const [element, boosted] = h.elements
    expect(element).toMatchObject({ srcObject: h.remote, muted: false, volume: 0.8 })
    expect(boosted.srcObject).toBeNull()
    expect(boosted.pause).toHaveBeenCalled()
    expect(h.ctx().sources[0].disconnect).toHaveBeenCalled()
    expect(h.sound.boosting).toBe(false)
  })

  it('AudioContext fell asleep mid-call — back to the direct path (100%), not silence', async () => {
    const h = harness()
    await h.sound.setSpeaker(1.5)
    await h.sound.playRemote(h.remote)
    h.ctx().setState('suspended')
    const [element] = h.elements
    expect(element).toMatchObject({ muted: false, volume: 1 })
    expect(h.sound.boosting).toBe(false)
  })

  it('a browser without WebAudio — boost above 100% silently becomes 100%', async () => {
    const h = harness({ noContext: true })
    await h.sound.setSpeaker(2)
    await h.sound.playRemote(h.remote)
    expect(h.elements).toHaveLength(1)
    expect(h.elements[0]).toMatchObject({ muted: false, volume: 1 })
  })

  it("choosing 'default' after a headset calls setSinkId(''); default from the start — no call", async () => {
    const h = harness()
    await h.sound.playRemote(h.remote)
    const [element] = h.elements
    expect(element.setSinkId).not.toHaveBeenCalled()
    h.sound.setSink('spk-1')
    await h.sound.setSink('')
    expect(element.setSinkId.mock.calls).toEqual([['spk-1'], ['']])
  })

  it('end of call: elements are silent and released, graphs torn down, context closed', async () => {
    const h = harness()
    await h.sound.setSpeaker(1.5)
    await h.sound.playRemote(h.remote)
    const ctx = h.ctx()
    h.sound.reset()
    expect(h.elements.every((element) => element.srcObject === null)).toBe(true)
    expect(ctx.close).toHaveBeenCalled()
    expect(h.sound.boosting).toBe(false)
  })

  it('an optional log receives a warning when the speaker graph cannot be built', async () => {
    const warn = []
    const contexts = fakeAudioContextFactory()
    const sound = createCallAudio({
      createAudio: fakeAudioElement,
      createContext: () => {
        const ctx = contexts.create()
        ctx.createGain = () => {
          throw new Error('no gain')
        }
        return ctx
      },
      MediaStreamClass: FakeMediaStream,
      log: { warn: (...args) => warn.push(args) },
    })
    await sound.setSpeaker(1.5)
    await sound.playRemote({ id: 'remote-1' })
    expect(sound.boosting).toBe(false)
    expect(warn).toHaveLength(1)
  })
})

describe('microphone sensitivity', () => {
  it('in mute mode the source track stays disabled until replaceTrack completes', async () => {
    const h = harness({ sending: () => false })
    const sender = fakeSender()
    const raw = sender.track
    raw.enabled = false
    const gate = delayReplace(sender)
    const pending = h.sound.setMic(sender, 1.5)
    await tick()
    expect(sender.track).toBe(raw)
    expect(raw.enabled).toBe(false)
    gate.resolve()
    await pending
    expect(raw.enabled).toBe(true)
    expect(sender.track.enabled).toBe(false)
  })

  it('a failed replacement keeps the mute that the SIP library set while waiting', async () => {
    let sending = true
    const h = harness({ sending: () => sending })
    const sender = fakeSender()
    const raw = sender.track
    const gate = delayReplace(sender)
    const pending = h.sound.setMic(sender, 1.5)
    await tick()
    sending = false
    raw.enabled = false
    gate.reject(new Error('closed'))
    await expect(pending).rejects.toThrow('closed')
    expect(sender.track).toBe(raw)
    expect(raw.enabled).toBe(false)
    expect(h.sound.micBoosting).toBe(false)
  })

  it('hang-up during a failed replacement closes both of our microphones and both graphs', async () => {
    const h = harness()
    const sender = fakeSender()
    const first = fakeTrack()
    const second = fakeTrack()
    await h.sound.replaceMic(sender, first, 1.5)
    const ctx = h.ctx()
    const gate = delayReplace(sender)
    const pending = h.sound.replaceMic(sender, second, 1.5)
    await tick()
    h.sound.reset()
    gate.reject(new Error('closed'))
    await expect(pending).rejects.toThrow('closed')
    for (const track of [first, second, ...ctx.destinations.map((d) => d.track)]) expect(track.stop).toHaveBeenCalled()
    for (const source of ctx.sources) expect(source.disconnect).toHaveBeenCalled()
  })

  it('a sleep event queued behind a replacement brings back the new microphone, even if the previous one is already stopped', async () => {
    const h = harness({ context: { resumes: false } })
    const sender = fakeSender()
    const raw = sender.track
    await h.sound.setMic(sender, 1.5)
    const next = fakeTrack()
    const gate = delayReplace(sender)
    const pending = h.sound.replaceMic(sender, next, 1.5)
    h.ctx().setState('interrupted')
    await tick()
    h.waits.forEach(({ resolve }) => resolve())
    gate.resolve()
    await pending
    await tick()
    expect(raw.stop).toHaveBeenCalled()
    expect(sender.track).toBe(next)
    expect(next.stop).not.toHaveBeenCalled()
  })

  it('a slider move queued behind a device switch sets the latest gain on the new microphone', async () => {
    const h = harness()
    const sender = fakeSender()
    await h.sound.setMic(sender, 1.5)
    const next = fakeTrack()
    const gate = delayReplace(sender)
    const pending = h.sound.replaceMic(sender, next, 1.5)
    const adjusted = h.sound.setMic(sender, 0.6)
    await tick()
    gate.resolve()
    await Promise.all([pending, adjusted])
    expect(sender.track).toBe(h.ctx().destinations.at(-1).track)
    expect(h.ctx().gains.at(-1).gain.value).toBe(0.6)
  })

  it("100% — the SIP library's track is left alone", async () => {
    const h = harness()
    const sender = fakeSender()
    await h.sound.setMic(sender, 1)
    expect(sender.replaceTrack).not.toHaveBeenCalled()
    expect(h.contexts).toHaveLength(0)
  })

  it('not 100% — the track goes through the gain (replaceTrack); back to 100% — the original track, graph torn down', async () => {
    const h = harness()
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    await h.sound.setMic(sender, 1.6)
    const ctx = h.ctx()
    const processed = ctx.destinations[0].track
    expect(ctx.createMediaStreamSource.mock.calls[0][0].getAudioTracks()).toEqual([raw])
    expect(ctx.gains[0].gain.value).toBe(1.6)
    expect(sender.track).toBe(processed)
    await h.sound.setMic(sender, 0.5)
    expect(sender.replaceTrack).toHaveBeenCalledTimes(1) // only the gain changed
    expect(ctx.gains[0].gain.value).toBe(0.5)
    await h.sound.setMic(sender, 1)
    expect(sender.track).toBe(raw)
    expect(processed.stop).toHaveBeenCalled()
    expect(raw.stop).not.toHaveBeenCalled() // the SIP library stops its own track
    expect(h.sound.micBoosting).toBe(false)
  })

  it('mute survives the swap: the flag sits on the track being sent, the gain source is always enabled', async () => {
    let sending = false
    const h = harness({ sending: () => sending })
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    raw.enabled = false // SIP mute: track.enabled = false on the track being sent
    await h.sound.setMic(sender, 1.5)
    expect(sender.track.enabled).toBe(false)
    expect(raw.enabled).toBe(true)
    sender.track.enabled = true // SIP unmute
    sending = true
    await h.sound.setMic(sender, 1)
    expect(sender.track).toBe(raw)
    expect(raw.enabled).toBe(true)
  })

  it('WebAudio did not start — the microphone stays as is (not silence)', async () => {
    const h = harness({ context: { state: 'suspended', resumes: false } })
    const raw = fakeTrack()
    const sender = fakeSender(raw)
    const applied = h.sound.setMic(sender, 1.5)
    await tick()
    h.waits[0].resolve()
    await applied
    expect(sender.replaceTrack).not.toHaveBeenCalled()
    expect(sender.track).toBe(raw)
  })

  it('AudioContext fell asleep mid-call — the original track goes back to the sender', async () => {
    const h = harness()
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    await h.sound.setMic(sender, 1.5)
    h.ctx().setState('interrupted')
    await tick()
    expect(sender.track).toBe(raw)
  })

  it('microphone switch mid-call: the new track goes through the same gain, the previous one is stopped; at the end of the call — the new one too', async () => {
    const h = harness()
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    await h.sound.setMic(sender, 1.5)
    const next = fakeTrack('audio', 'headset')
    await h.sound.replaceMic(sender, next, 1.5)
    const ctx = h.ctx()
    expect(ctx.createMediaStreamSource.mock.calls[1][0].getAudioTracks()).toEqual([next])
    expect(sender.track).toBe(ctx.destinations[1].track)
    expect(raw.stop).toHaveBeenCalled()
    expect(ctx.destinations[0].track.stop).toHaveBeenCalled()
    h.sound.reset()
    expect(next.stop).toHaveBeenCalled()
    expect(ctx.close).toHaveBeenCalled()
  })

  it('microphone switch at 100% in the middle of mute — the new track is disabled, like the previous one', async () => {
    const h = harness({ sending: () => false })
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    const next = fakeTrack('audio', 'headset')
    await h.sound.replaceMic(sender, next, 1)
    expect(sender.track).toBe(next)
    expect(next.enabled).toBe(false)
    expect(raw.stop).toHaveBeenCalled()
    expect(h.contexts).toHaveLength(0)
  })

  it('replaceTrack rejected during a microphone switch — the new track is stopped, the error propagates, the previous one stays', async () => {
    const h = harness()
    const raw = fakeTrack('audio', 'raw')
    const sender = fakeSender(raw)
    sender.replaceTrack.mockRejectedValueOnce(new Error('closed'))
    const next = fakeTrack('audio', 'headset')
    await expect(h.sound.replaceMic(sender, next, 1)).rejects.toThrow('closed')
    expect(next.stop).toHaveBeenCalled()
    expect(raw.stop).not.toHaveBeenCalled()
    expect(sender.track).toBe(raw)
    // the queue is not stuck: the next change goes through
    await h.sound.setMic(sender, 1.5)
    expect(sender.track).not.toBe(raw)
  })

  it('rapid slider moves do not build two graphs', async () => {
    const h = harness()
    const sender = fakeSender()
    await Promise.all([h.sound.setMic(sender, 1.2), h.sound.setMic(sender, 1.4), h.sound.setMic(sender, 1.6)])
    expect(h.ctx().destinations).toHaveLength(1)
    expect(h.ctx().gains[0].gain.value).toBe(1.6)
    expect(sender.replaceTrack).toHaveBeenCalledTimes(1)
  })

  it('the call ended while waiting for WebAudio — no swap', async () => {
    const h = harness({ context: { state: 'suspended', resumes: false } })
    const sender = fakeSender()
    const applied = h.sound.setMic(sender, 1.5)
    await tick()
    h.sound.reset()
    h.waits[0].resolve()
    await applied
    expect(sender.replaceTrack).not.toHaveBeenCalled()
  })
})
