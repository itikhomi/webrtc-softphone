/**
 * Call audio: speaker volume and microphone sensitivity on top of what the SIP library provides.
 *
 * Speaker. Up to 100% — the plain path: the remote stream plays in an <audio> element, volume is element.volume
 * (capped at 1.0). Above 100% — WebAudio: stream → GainNode → limiter → MediaStreamDestination → a second <audio>
 * (it gets setSinkId, so the selected speaker keeps working). The original <audio> keeps playing, muted: Chrome only
 * feeds a remote WebRTC stream into WebAudio while a media element is playing it (otherwise — silence). There is no
 * gap: until WebAudio wakes up, the plain path plays at 100%.
 *
 * Microphone. 100% — the library's track as is (nothing changes). Otherwise — track → GainNode → limiter → new track,
 * sent with RTCRtpSender.replaceTrack. The gain sits after the browser processing (echo cancellation, noise
 * suppression, autoGainControl): AGC levels the raw signal and does not see our gain, so a loud voice at 200% hits the
 * limiter instead of clipping. Mute and hold are done by the library through track.enabled of whatever track is being
 * sent; after a replacement the session state is read again before the gain source is enabled.
 *
 * Failures are safe: no WebAudio, the context did not start within RESUME_MS or fell asleep during the call — audio
 * takes the plain path at 100% instead of going silent.
 */
export const RESUME_MS = 1_000
const UNITY = 0.001

function defaultContext() {
  const Context = typeof window === 'undefined' ? null : window.AudioContext || window.webkitAudioContext
  return Context ? new Context({ latencyHint: 'interactive' }) : null
}

const defaultStreamClass = () => (typeof MediaStream === 'function' ? MediaStream : null)
const isUnity = (gain) => Math.abs(gain - 1) < UNITY

function quietly(fn) {
  try {
    fn()
  } catch {
    /* already stopped or disconnected */
  }
}

/** source → gain → limiter → MediaStreamDestination. */
function gainChain(context, source, value) {
  const gain = context.createGain()
  gain.gain.value = value
  // Limiter: above 100% a loud voice is held at −3 dB instead of clipping
  const limiter = context.createDynamicsCompressor()
  limiter.threshold.value = -3
  limiter.knee.value = 0
  limiter.ratio.value = 20
  limiter.attack.value = 0.003
  limiter.release.value = 0.25
  const destination = context.createMediaStreamDestination()
  source.connect(gain)
  gain.connect(limiter)
  limiter.connect(destination)
  return {
    stream: destination.stream,
    set(next) {
      // Smoothly (15 ms): a gain jump on the slider is heard as a click
      if (typeof gain.gain.setTargetAtTime === 'function') gain.gain.setTargetAtTime(next, context.currentTime, 0.015)
      else gain.gain.value = next
    },
    dispose() {
      quietly(() => source.disconnect())
      quietly(() => gain.disconnect())
      quietly(() => limiter.disconnect())
    },
  }
}

/**
 * createAudio — <audio> factory (autoplay); createContext — AudioContext or null; sending() — whether the session is
 * currently sending audio (not muted, not on hold); wait(ms) — pause (replaced in tests).
 */
export function createCallAudio({
  createAudio,
  createContext = defaultContext,
  sending = () => true,
  MediaStreamClass = defaultStreamClass(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console,
} = {}) {
  let context = null

  // remote party
  let remote = null
  let speaker = 1
  let sinkId = ''
  const sinks = new WeakMap() // last request and its completion for each <audio>
  let element = null // the remote stream: audible (up to 100%) or muted (source for WebAudio)
  let boosted = null // the stream after the gain
  let speakerChain = null

  // microphone: { sender, raw (track from the microphone), owned (ours — stop at the end), chain, track (after gain) }
  let mic = null
  let micGain = 1
  let micQueue = Promise.resolve()

  // --- WebAudio -------------------------------------------------------------------------------------------------

  function audioContext() {
    if (context && context.state !== 'closed') return context
    try {
      context = createContext?.() ?? null
    } catch {
      context = null
    }
    const own = context
    own?.addEventListener?.('statechange', () => own === context && onContextState())
    return context
  }

  /** A running AudioContext or null: without a user gesture the browser may keep it suspended. */
  async function runningContext() {
    const ctx = audioContext()
    if (!ctx) return null
    if (ctx.state !== 'running') {
      let resumed
      try {
        resumed = Promise.resolve(ctx.resume?.()).catch(() => {})
      } catch {
        resumed = Promise.resolve()
      }
      await Promise.race([resumed, wait(RESUME_MS)])
    }
    return ctx.state === 'running' && ctx === context ? ctx : null
  }

  /** Asleep — plain tracks; awake — the last levels again. The microphone may have changed in the queue. */
  function onContextState() {
    if (context.state === 'running') {
      if (speaker > 1) routeSpeaker().catch(() => {})
    } else if (speakerChain) playDirect()
    if (mic) {
      const sender = mic.sender
      enqueue(() => {
        if (mic?.sender === sender) return routeMic(mic, context?.state === 'running' ? micGain : 1)
      }).catch(() => {})
    }
  }

  // --- remote party ---------------------------------------------------------------------------------------------

  function applySink(target) {
    if (!target || typeof target.setSinkId !== 'function') return
    const previous = sinks.get(target)
    const id = sinkId
    if (id === (previous ? previous.id : target.sinkId || '')) return previous?.done
    // The browser updates sinkId only after switching. The next request runs after the previous one.
    const request = { id }
    sinks.set(target, request)
    async function select() {
      try {
        await target.setSinkId(id)
      } catch {
        if (sinks.get(target) !== request) return
        request.id = null // the next request may retry the selection
        if (!id) return false
        try {
          await target.setSinkId('')
          request.id = ''
        } catch {
          return false
        }
      }
    }
    request.done = previous ? previous.done.then(select) : select()
    return request.done
  }

  function start(target) {
    target.play?.()?.catch?.(() => {
      /* autoplay without a gesture: audio starts after a click (turning the softphone on provides one) */
    })
  }

  function stopBoost() {
    speakerChain?.dispose()
    speakerChain = null
    if (!boosted) return
    quietly(() => boosted.pause?.())
    boosted.srcObject = null
  }

  /** Plain path: the remote stream in <audio>, volume via element.volume (up to 1.0). */
  function playDirect() {
    stopBoost()
    if (!remote) return
    element ??= createAudio()
    if (element.srcObject !== remote) element.srcObject = remote
    element.muted = false
    element.volume = Math.min(1, Math.max(0, speaker))
    applySink(element)
    start(element)
  }

  async function routeSpeaker() {
    if (!remote) return
    if (speaker <= 1) return playDirect()
    element.volume = 1 // the plain path is audible right away, even if it was at 0%
    if (speakerChain) return speakerChain.set(speaker)
    if (element.paused) start(element)
    const stream = remote
    const ctx = await runningContext()
    if (remote !== stream || speaker <= 1) return
    if (speakerChain) return speakerChain.set(speaker)
    if (ctx?.state !== 'running') return
    let chain
    try {
      chain = gainChain(ctx, ctx.createMediaStreamSource(stream), speaker)
    } catch (error) {
      log.warn?.('[softphone] speaker gain:', error?.message || error)
      return
    }
    speakerChain = chain
    boosted ??= createAudio()
    boosted.autoplay = false
    try {
      // While the output is being selected or play() starts, the plain path stays audible.
      applySink(boosted)
      let selection, ready
      do {
        selection = sinks.get(boosted)?.done
        ready = await selection
        if (speakerChain !== chain) return
      } while (selection !== sinks.get(boosted)?.done)
      if (ready === false) return playDirect()
      boosted.srcObject = chain.stream
      boosted.muted = false
      boosted.volume = 1
      await boosted.play()
      if (speakerChain === chain) element.muted = true // Chrome keeps receiving the remote stream through the original element
    } catch {
      if (speakerChain === chain) playDirect()
    }
  }

  /** Remote stream (the 'track' event): audio right away on the plain path, gain above 100% once WebAudio is awake. */
  function playRemote(stream) {
    if (!stream) return Promise.resolve()
    if (remote !== stream) stopBoost()
    remote = stream
    playDirect()
    return routeSpeaker()
  }

  /** Speaker volume (1 = 100%) — immediately, during the call. */
  function setSpeaker(gain) {
    speaker = Math.max(0, Number(gain) || 0)
    if (!remote) return Promise.resolve()
    if (speaker <= 1) {
      playDirect()
      return Promise.resolve()
    }
    return routeSpeaker()
  }

  /** Speaker device (deviceId; '' — the system default). */
  function setSink(id) {
    sinkId = id || ''
    return Promise.all([applySink(element), speakerChain && applySink(boosted)])
  }

  // --- microphone -----------------------------------------------------------------------------------------------

  function enqueue(task) {
    const next = micQueue.then(task)
    micQueue = next.catch(() => {})
    return next
  }

  function micChain(ctx, raw, gain) {
    if (!MediaStreamClass) return null
    try {
      const chain = gainChain(ctx, ctx.createMediaStreamSource(new MediaStreamClass([raw])), gain)
      const track = chain.stream.getAudioTracks?.()[0]
      if (!track) {
        chain.dispose()
        return null
      }
      return {
        raw,
        track,
        set: chain.set,
        dispose() {
          chain.dispose()
          quietly(() => track.stop?.())
        },
      }
    } catch (error) {
      log.warn?.('[softphone] microphone gain:', error?.message || error)
      return null
    }
  }

  /** Send the right track: the original (100%, or WebAudio unavailable) or the same track through the gain. */
  async function routeMic(state, gain) {
    if (!state.raw) return
    if (!isUnity(gain)) {
      if (state.chain) state.chain.set(gain)
      else {
        const ctx = await runningContext()
        if (mic !== state) return
        if (ctx?.state === 'running') state.chain = micChain(ctx, state.raw, gain)
      }
    }
    const target = !isUnity(gain) && state.chain ? state.chain.track : state.raw
    const sender = state.sender
    if (sender.track !== target) {
      // Until replaceTrack completes, the library controls the previous track. On failure its flags are still valid.
      try {
        await sender.replaceTrack(target)
      } catch (error) {
        if (target === state.chain?.track) {
          state.chain.dispose()
          state.chain = null
        }
        throw error
      }
      if (mic !== state) return // the call ended during the replacement
    }
    target.enabled = sending()
    if (target !== state.raw) state.raw.enabled = true // the source is no longer the one being sent
    else {
      state.chain?.dispose()
      state.chain = null
    }
  }

  function bindMic(sender) {
    if (!mic || mic.sender !== sender) mic = { sender, raw: sender.track, owned: false, chain: null }
  }

  /** Microphone sensitivity (1 = 100%) on `sender` — immediately, during the call. */
  function setMic(sender, gain) {
    micGain = gain
    if (!sender?.replaceTrack || (!sender.track && !mic)) return Promise.resolve()
    // 100% and no gain applied yet — leave the library's track alone
    if (isUnity(gain) && mic?.sender !== sender) return Promise.resolve()
    bindMic(sender)
    return enqueue(() => {
      if (mic?.sender === sender) return routeMic(mic, micGain)
    })
  }

  /**
   * The microphone was switched during the call: new track `raw` (ours to stop at the end — the library does not know
   * about it), with the same gain. The previous one is stopped. On failure the previous track stays on the sender, the
   * new one is stopped, and the error is rethrown.
   */
  function replaceMic(sender, raw, gain) {
    micGain = gain
    bindMic(sender)
    return enqueue(async () => {
      if (mic?.sender !== sender) {
        quietly(() => raw.stop())
        return
      }
      const previous = mic
      const next = { sender, raw, owned: true, chain: null }
      mic = next
      try {
        await routeMic(next, micGain)
      } catch (error) {
        if (mic === next) {
          releaseMic(next)
          mic = previous
        } else {
          // reset() already released `next`; the previous microphone stayed ours until the replacement finished.
          releaseMic(previous)
        }
        throw error
      }
      previous.chain?.dispose()
      quietly(() => previous.raw?.stop?.())
    })
  }

  // --- end of call ----------------------------------------------------------------------------------------------

  function releaseMic(state) {
    state.chain?.dispose()
    state.chain = null
    if (state.owned) quietly(() => state.raw.stop())
  }

  /** The call ended: elements are silent, graphs are torn down, our microphone tracks are stopped, the context closed. */
  function reset() {
    remote = null
    stopBoost()
    if (element) {
      quietly(() => element.pause?.())
      element.srcObject = null
    }
    if (mic) {
      releaseMic(mic)
      mic = null
    }
    micQueue = Promise.resolve()
    const ctx = context
    context = null
    if (ctx) quietly(() => ctx.close?.()?.catch?.(() => {}))
  }

  return {
    playRemote,
    setSpeaker,
    setSink,
    setMic,
    replaceMic,
    reset,
    get boosting() {
      return Boolean(speakerChain && element.muted)
    },
    get micBoosting() {
      return Boolean(mic?.chain)
    },
  }
}
