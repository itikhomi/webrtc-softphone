import { describe, expect, it } from 'vitest'
import en from '../src/i18n/en.js'
import { describeIssues, qualityIssues, summarizeStats } from '../src/stats.js'

/** getStats() entries as Chrome reports them: a G.711 call to a PBX over the LAN. */
function chromeReport(overrides = {}) {
  const entries = [
    { id: 'CIT01_0_PCMU', type: 'codec', mimeType: 'audio/PCMU', clockRate: 8000, payloadType: 0 },
    {
      id: 'IT01A1',
      type: 'inbound-rtp',
      kind: 'audio',
      codecId: 'CIT01_0_PCMU',
      packetsReceived: 2970,
      packetsLost: 30,
      jitter: 0.0042,
      jitterBufferDelay: 2400,
      jitterBufferEmittedCount: 48000,
      concealedSamples: 960,
      totalSamplesReceived: 480000,
      audioLevel: 0.0712,
      ...overrides.inbound,
    },
    { id: 'OT01A1', type: 'outbound-rtp', kind: 'audio', codecId: 'CIT01_0_PCMU', packetsSent: 3000, ...overrides.outbound },
    { id: 'RI01A1', type: 'remote-inbound-rtp', kind: 'audio', packetsLost: 3, fractionLost: 0.0039, jitter: 0.0021, roundTripTime: 0.0024, ...overrides.remote },
    { id: 'SA1', type: 'media-source', kind: 'audio', audioLevel: 0.0412 },
    { id: 'T01', type: 'transport', selectedCandidatePairId: 'CP1' },
    { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true, currentRoundTripTime: 0.002 },
    { id: 'L1', type: 'local-candidate', address: '192.0.2.57', port: 51234, candidateType: 'host', protocol: 'udp', networkType: 'ethernet' },
    { id: 'R1', type: 'remote-candidate', address: '198.51.100.33', port: 13012, candidateType: 'host', protocol: 'udp' },
  ]
  return new Map(entries.map((entry) => [entry.id, entry]))
}

describe('audio quality snapshot', () => {
  it('microphone level and the PBX report belong to the selected outbound-rtp', () => {
    const report = chromeReport({ outbound: { mediaSourceId: 'SA2', remoteId: 'RI02' } })
    report.set('SA2', { id: 'SA2', type: 'media-source', kind: 'audio', audioLevel: 0.82 })
    report.set('RI02', { id: 'RI02', type: 'remote-inbound-rtp', kind: 'audio', packetsLost: 12, jitter: 0.04 })
    expect(summarizeStats(report).out).toMatchObject({ level: 0.82, remoteLost: 12, remoteJitterMs: 40 })
  })

  it('codec, loss, jitter, buffer, concealment and levels in both directions; ICE path — type and protocol', () => {
    expect(summarizeStats(chromeReport())).toEqual({
      in: { codec: 'PCMU/8000', packets: 2970, lost: 30, lossPercent: 1, jitterMs: 4.2, bufferMs: 50, concealedPercent: 0.2, level: 0.071 },
      out: { codec: 'PCMU/8000', packets: 3000, level: 0.041, remoteLost: 3, remoteLossPercent: 0.39, remoteJitterMs: 2.1, rttMs: 2.4 },
      path: { local: { type: 'host', protocol: 'udp', network: 'ethernet' }, remote: { type: 'host', protocol: 'udp' } },
    })
  })

  it('no personal data: no IP addresses and no ports', () => {
    const text = JSON.stringify(summarizeStats(chromeReport()))
    expect(text).not.toMatch(/192\.0\.2|198\.51\.100|51234|13012/)
  })

  it('no audio (connection not up yet) — null; empty report — null', () => {
    expect(summarizeStats(new Map([['T01', { id: 'T01', type: 'transport' }]]))).toBeNull()
    expect(summarizeStats(null)).toBeNull()
  })

  it('an ICE pair without transport.selectedCandidatePairId (Firefox) is found by nominated/succeeded', () => {
    const report = chromeReport()
    report.delete('T01')
    expect(summarizeStats(report).path.local.type).toBe('host')
  })

  it('noticeable loss and jitter are reported as issues; a normal call has none', () => {
    expect(qualityIssues(summarizeStats(chromeReport()))).toEqual([])
    const bad = summarizeStats(chromeReport({ inbound: { packetsLost: 300, packetsReceived: 2700, jitter: 0.045 }, remote: { fractionLost: 0.08 } }))
    expect(qualityIssues(bad)).toEqual([
      { code: 'inLoss', value: 10 },
      { code: 'inJitter', value: 45 },
      { code: 'outLoss', value: 8 },
    ])
  })

  it('describeIssues turns issues into text via the message catalog; an unknown code falls back to code and value', () => {
    expect(
      describeIssues(
        [
          { code: 'inLoss', value: 10 },
          { code: 'inJitter', value: 45 },
          { code: 'outLoss', value: 8 },
        ],
        en,
      ),
    ).toEqual(['incoming loss 10%', 'incoming jitter 45 ms', 'the PBX loses 8% of our packets'])
    expect(describeIssues([{ code: 'mystery', value: 1 }], en)).toEqual(['mystery 1'])
    expect(describeIssues([{ code: 'inLoss', value: 5 }], {})).toEqual(['inLoss 5'])
  })
})
