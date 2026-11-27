/**
 * Call quality snapshot from RTCPeerConnection.getStats(), for "I can't hear well" complaints. No personal data:
 * no numbers, IP addresses or ports — only codec, loss, jitter, levels and the path type (host/srflx/relay, udp/tcp).
 *
 * - in — what arrives from the PBX (what the user hears): loss, jitter, jitter buffer, share of concealed audio
 *   (the browser masks lost packets), remote level 0…1;
 * - out — what goes to the PBX (what the other party hears): packets sent, microphone level 0…1, and from the PBX
 *   receiver reports (RTCP RR) — loss and jitter on its side, round-trip time;
 * - path — the selected ICE candidate pair.
 */
const round = (value, digits = 1) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
const ms = (seconds) => round(typeof seconds === 'number' ? seconds * 1000 : null)
const percent = (part, whole) => (typeof part === 'number' && typeof whole === 'number' && whole > 0 ? round((100 * part) / whole, 2) : null)

function codecOf(byId, id) {
  const codec = id ? byId.get(id) : null
  if (!codec?.mimeType) return null
  const name = String(codec.mimeType).replace(/^audio\//i, '')
  return codec.clockRate ? `${name}/${codec.clockRate}` : name
}

function candidate(entry) {
  if (!entry) return null
  return {
    type: entry.candidateType ?? null,
    protocol: entry.protocol ?? null,
    ...(entry.networkType ? { network: entry.networkType } : {}),
  }
}

function selectedPair(byId, list) {
  for (const entry of list) {
    if (entry.type === 'transport' && entry.selectedCandidatePairId && byId.has(entry.selectedCandidatePairId)) {
      return byId.get(entry.selectedCandidatePairId)
    }
  }
  return list.find((entry) => entry.type === 'candidate-pair' && (entry.selected || (entry.nominated && entry.state === 'succeeded'))) ?? null
}

const isAudio = (entry) => (entry.kind ?? entry.mediaType) === 'audio'

/** RTCStatsReport (or any iterable of stats entries) → snapshot; no audio → null. */
export function summarizeStats(report) {
  if (!report) return null
  const list = []
  const byId = new Map()
  const add = (entry) => {
    if (!entry || typeof entry !== 'object') return
    list.push(entry)
    if (entry.id) byId.set(entry.id, entry)
  }
  if (typeof report.forEach === 'function') report.forEach((entry) => add(entry))
  else for (const entry of report) add(entry)

  const inbound = list.find((entry) => entry.type === 'inbound-rtp' && isAudio(entry))
  const outbound = list.find((entry) => entry.type === 'outbound-rtp' && isAudio(entry))
  // After a track replacement the report may keep stale entries. Without links, use the first audio entry of the type.
  const remoteIn = byId.get(outbound?.remoteId) ?? list.find((entry) => entry.type === 'remote-inbound-rtp' && isAudio(entry))
  const source = byId.get(outbound?.mediaSourceId) ?? list.find((entry) => entry.type === 'media-source' && isAudio(entry))
  if (!inbound && !outbound) return null

  const received = inbound?.packetsReceived ?? null
  const lost = inbound?.packetsLost ?? null
  const pair = selectedPair(byId, list)
  return {
    in: inbound
      ? {
          codec: codecOf(byId, inbound.codecId),
          packets: received,
          lost,
          lossPercent: percent(lost, (received ?? 0) + (lost ?? 0)),
          jitterMs: ms(inbound.jitter),
          bufferMs: inbound.jitterBufferEmittedCount ? round((1000 * inbound.jitterBufferDelay) / inbound.jitterBufferEmittedCount) : null,
          concealedPercent: percent(inbound.concealedSamples, inbound.totalSamplesReceived),
          level: round(inbound.audioLevel, 3),
        }
      : null,
    out: outbound
      ? {
          codec: codecOf(byId, outbound.codecId),
          packets: outbound.packetsSent ?? null,
          level: round(source?.audioLevel, 3),
          remoteLost: remoteIn?.packetsLost ?? null,
          remoteLossPercent: typeof remoteIn?.fractionLost === 'number' ? round(remoteIn.fractionLost * 100, 2) : null,
          remoteJitterMs: ms(remoteIn?.jitter),
          rttMs: ms(remoteIn?.roundTripTime ?? pair?.currentRoundTripTime),
        }
      : null,
    path: pair ? { local: candidate(byId.get(pair.localCandidateId)), remote: candidate(byId.get(pair.remoteCandidateId)) } : null,
  }
}

/** Thresholds for a console warning: noticeable loss or jitter in either direction. */
export const QUALITY_LIMITS = Object.freeze({ lossPercent: 3, jitterMs: 30, concealedPercent: 5 })

/**
 * Problems in a snapshot: [{ code, value }], code ∈ inLoss | inJitter | inConcealed | outLoss | outJitter.
 * `messages.quality.issues[code](value)` turns them into text.
 */
export function qualityIssues(snapshot) {
  if (!snapshot) return []
  const issues = []
  const { in: inbound, out } = snapshot
  if (inbound?.lossPercent >= QUALITY_LIMITS.lossPercent) issues.push({ code: 'inLoss', value: inbound.lossPercent })
  if (inbound?.jitterMs >= QUALITY_LIMITS.jitterMs) issues.push({ code: 'inJitter', value: inbound.jitterMs })
  if (inbound?.concealedPercent >= QUALITY_LIMITS.concealedPercent) issues.push({ code: 'inConcealed', value: inbound.concealedPercent })
  if (out?.remoteLossPercent >= QUALITY_LIMITS.lossPercent) issues.push({ code: 'outLoss', value: out.remoteLossPercent })
  if (out?.remoteJitterMs >= QUALITY_LIMITS.jitterMs) issues.push({ code: 'outJitter', value: out.remoteJitterMs })
  return issues
}

/** Issues as text, for logs. */
export function describeIssues(issues, messages) {
  return issues.map(({ code, value }) => messages?.quality?.issues?.[code]?.(value) ?? `${code} ${value}`)
}
