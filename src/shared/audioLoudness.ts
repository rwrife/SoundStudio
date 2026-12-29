import type { AudioMeasurementRange } from './audioMeasurements'

export type LoudnessUnavailableReason =
  | 'unsupported-channel-count'
  | 'unsupported-sample-rate'
  | 'range-shorter-than-block'
  | 'below-absolute-gate'

export interface IntegratedLoudness {
  algorithm: 'bs1770-4-integrated-v1'
  sampleRate: number
  range: AudioMeasurementRange
  /** Gating block length; 400 ms rounded to whole frames as four steps. */
  blockFrames: number
  /** Distance between block starts; 100 ms rounded to whole frames (75% overlap). */
  stepFrames: number
  /** Blocks that fit entirely inside the range. */
  totalBlocks: number
  /** Blocks above both the absolute and relative gates. */
  gatedBlocks: number
  /** Relative gate in LUFS, or null when no block passed the absolute gate. */
  relativeGateLufs: number | null
  /** Integrated loudness in LUFS (LKFS), or null with a reason when it cannot be measured. */
  integratedLufs: number | null
  unavailableReason: LoudnessUnavailableReason | null
}

const ABSOLUTE_GATE_LUFS = -70
const RELATIVE_GATE_LU = -10
const MINIMUM_SAMPLE_RATE = 8000

type Biquad = [b0: number, b1: number, b2: number, a1: number, a2: number]

/**
 * BS.1770-4 K-weighting (pre-filter shelf, then RLB high-pass), derived for any sample rate with the bilinear
 * transform. At 48 kHz these reproduce the coefficients tabulated in the Recommendation.
 */
function kWeighting(sampleRate: number): [Biquad, Biquad] {
  let k = Math.tan(Math.PI * 1681.974450955533 / sampleRate)
  let q = 0.7071752369554196
  const vh = 10 ** (3.999843853973347 / 20)
  const vb = vh ** 0.4996667741545416
  let a0 = 1 + k / q + k * k
  const shelf: Biquad = [(vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]
  k = Math.tan(Math.PI * 38.13547087602444 / sampleRate)
  q = 0.5003270373238773
  a0 = 1 + k / q + k * k
  const highPass: Biquad = [1, -2, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]
  return [shelf, highPass]
}

const blockLoudness = (meanSquare: number) => -0.691 + 10 * Math.log10(meanSquare)

/**
 * Measures ITU-R BS.1770-4 gated integrated loudness over [startFrame, endFrame) of mono or stereo PCM in [-1, 1].
 * Both stereo channels have weight 1.0; layouts with more channels are reported as unavailable because a WAV
 * channel order does not identify surround channels. Filters start from silence at startFrame. No audio is modified.
 */
export function measureIntegratedLoudness(
  channels: readonly Float32Array[],
  sampleRate: number,
  range: AudioMeasurementRange
): IntegratedLoudness {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error('Sample rate must be a positive integer.')
  if (channels.length < 1 || channels.length > 8) throw new Error('Audio must have between one and eight channels.')
  const frames = channels[0].length
  if (channels.some((channel) => channel.length !== frames)) throw new Error('Audio channels must have equal frame counts.')
  const { startFrame, endFrame } = range
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame > frames || startFrame >= endFrame) {
    throw new Error('Measurement range must contain audio frames within the source.')
  }

  const stepFrames = Math.max(1, Math.round(sampleRate / 10))
  const blockFrames = stepFrames * 4
  const length = endFrame - startFrame
  const totalBlocks = length < blockFrames ? 0 : Math.floor((length - blockFrames) / stepFrames) + 1
  const result = (unavailableReason: LoudnessUnavailableReason | null, integratedLufs: number | null = null, gatedBlocks = 0, relativeGateLufs: number | null = null): IntegratedLoudness => ({
    algorithm: 'bs1770-4-integrated-v1', sampleRate, range: { startFrame, endFrame }, blockFrames, stepFrames,
    totalBlocks, gatedBlocks, relativeGateLufs, integratedLufs, unavailableReason
  })

  for (const channel of channels) {
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const sample = channel[frame]
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Audio contains an invalid normalized PCM sample.')
    }
  }
  if (channels.length > 2) return result('unsupported-channel-count')
  if (sampleRate < MINIMUM_SAMPLE_RATE) return result('unsupported-sample-rate')
  if (totalBlocks === 0) return result('range-shorter-than-block')

  // Sum of K-weighted squares across channels (all weights 1.0) for each 100 ms step.
  const steps = Math.floor(length / stepFrames)
  const stepEnergy = new Float64Array(steps)
  const [shelf, highPass] = kWeighting(sampleRate)
  for (const channel of channels) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0
    for (let offset = 0; offset < steps * stepFrames; offset += 1) {
      const x = channel[startFrame + offset]
      const y = shelf[0] * x + shelf[1] * x1 + shelf[2] * x2 - shelf[3] * y1 - shelf[4] * y2
      x2 = x1; x1 = x
      const z = highPass[0] * y + highPass[1] * y1 + highPass[2] * y2 - highPass[3] * z1 - highPass[4] * z2
      y2 = y1; y1 = y
      z2 = z1; z1 = z
      stepEnergy[Math.floor(offset / stepFrames)] += z * z
    }
  }

  const blocks = new Float64Array(totalBlocks)
  for (let block = 0; block < totalBlocks; block += 1) {
    blocks[block] = (stepEnergy[block] + stepEnergy[block + 1] + stepEnergy[block + 2] + stepEnergy[block + 3]) / blockFrames
  }
  const aboveAbsolute = blocks.filter((meanSquare) => meanSquare > 0 && blockLoudness(meanSquare) > ABSOLUTE_GATE_LUFS)
  if (aboveAbsolute.length === 0) return result('below-absolute-gate')
  const relativeGateLufs = blockLoudness(aboveAbsolute.reduce((sum, value) => sum + value, 0) / aboveAbsolute.length) + RELATIVE_GATE_LU
  const gated = aboveAbsolute.filter((meanSquare) => blockLoudness(meanSquare) > relativeGateLufs)
  const integratedLufs = blockLoudness(gated.reduce((sum, value) => sum + value, 0) / gated.length)
  return result(null, integratedLufs, gated.length, relativeGateLufs)
}
