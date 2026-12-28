export interface AudioMeasurementRange {
  startFrame: number
  endFrame: number
}

export interface ChannelMeasurements {
  /** Maximum absolute sample in normalized linear amplitude, not true peak. */
  samplePeak: number
  /** Root mean square in normalized linear amplitude, not integrated loudness. */
  rms: number
  /** Mean signed sample in normalized linear amplitude. */
  dcOffset: number
  /** Samples exactly at -1 or +1; this alone does not establish clipping. */
  fullScaleSamples: number
  /** First sample minus last sample; this alone does not establish loop quality. */
  boundaryStep: number
  /** Largest absolute difference between adjacent samples inside the range. */
  maximumAdjacentStep: number
  /** Frame of the later sample in the largest adjacent step, or null for a one-frame range. */
  maximumAdjacentStepFrame: number | null
}

export interface AudioMeasurements {
  algorithm: 'normalized-pcm-v2'
  sampleRate: number
  range: AudioMeasurementRange
  channels: ChannelMeasurements[]
}

export interface QuietSpan {
  startFrame: number
  endFrame: number
  /** Highest absolute sample across all channels in the span. */
  peak: number
}

export interface QuietSpanAnalysis {
  algorithm: 'all-channels-quiet-v1'
  sampleRate: number
  range: AudioMeasurementRange
  maximumAmplitude: number
  minimumDurationFrames: number
  spans: QuietSpan[]
}

interface LoopSeamExcerpt {
  algorithm: 'loop-seam-excerpt-v1'
  sampleRate: number
  range: AudioMeasurementRange
  tailStartFrame: number
  boundaryOffsetFrames: number
  headEndFrame: number
}

export interface LoopSeamPreview extends LoopSeamExcerpt {
  channels: Float32Array[]
}

export function describeLoopSeam(sampleRate: number, { startFrame, endFrame }: AudioMeasurementRange): LoopSeamExcerpt {
  const framesPerSide = Math.min(Math.max(1, Math.floor(sampleRate / 4)), endFrame - startFrame)
  return {
    algorithm: 'loop-seam-excerpt-v1', sampleRate, range: { startFrame, endFrame },
    tailStartFrame: endFrame - framesPerSide, boundaryOffsetFrames: framesPerSide, headEndFrame: startFrame + framesPerSide
  }
}

/** Copies up to 250 ms from each side of a measured range's boundary, in playback order. */
export function createLoopSeamPreview(
  channels: readonly Float32Array[],
  sampleRate: number,
  range: AudioMeasurementRange
): LoopSeamPreview {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error('Sample rate must be a positive integer.')
  if (channels.length < 1 || channels.length > 8) throw new Error('Audio must have between one and eight channels.')
  const frames = channels[0].length
  if (channels.some((channel) => channel.length !== frames)) throw new Error('Audio channels must have equal frame counts.')
  const { startFrame, endFrame } = range
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame > frames || startFrame >= endFrame) {
    throw new Error('Measurement range must contain audio frames within the source.')
  }

  const excerpt = describeLoopSeam(sampleRate, range)
  const { tailStartFrame, headEndFrame, boundaryOffsetFrames: framesPerSide } = excerpt
  const previewChannels = channels.map((channel) => {
    const preview = new Float32Array(framesPerSide * 2)
    for (let frame = tailStartFrame; frame < endFrame; frame += 1) {
      const sample = channel[frame]
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Audio contains an invalid normalized PCM sample.')
      preview[frame - tailStartFrame] = sample
    }
    for (let frame = startFrame; frame < headEndFrame; frame += 1) {
      const sample = channel[frame]
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Audio contains an invalid normalized PCM sample.')
      preview[framesPerSide + frame - startFrame] = sample
    }
    return preview
  })

  return { ...excerpt, channels: previewChannels }
}

/** Finds contiguous ranges where every channel stays at or below an explicit amplitude threshold. */
export function findQuietSpans(
  channels: readonly Float32Array[],
  sampleRate: number,
  range: AudioMeasurementRange,
  maximumAmplitude: number,
  minimumDurationMs: number
): QuietSpanAnalysis {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error('Sample rate must be a positive integer.')
  if (channels.length < 1 || channels.length > 8) throw new Error('Audio must have between one and eight channels.')
  const frames = channels[0].length
  if (channels.some((channel) => channel.length !== frames)) throw new Error('Audio channels must have equal frame counts.')
  const { startFrame, endFrame } = range
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame > frames || startFrame >= endFrame) {
    throw new Error('Measurement range must contain audio frames within the source.')
  }
  if (!Number.isFinite(maximumAmplitude) || maximumAmplitude < 0 || maximumAmplitude > 1) {
    throw new Error('Maximum amplitude must be between zero and one.')
  }
  if (!Number.isFinite(minimumDurationMs) || minimumDurationMs <= 0) throw new Error('Minimum duration must be positive and finite.')
  const minimumDurationFrames = Math.ceil(sampleRate * minimumDurationMs / 1000)
  if (!Number.isSafeInteger(minimumDurationFrames) || minimumDurationFrames < 1) throw new Error('Minimum duration is outside the supported range.')

  const spans: QuietSpan[] = []
  let spanStart = -1
  let spanPeak = 0
  for (let frame = startFrame; frame < endFrame; frame += 1) {
    let framePeak = 0
    for (const channel of channels) {
      const sample = channel[frame]
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Audio contains an invalid normalized PCM sample.')
      framePeak = Math.max(framePeak, Math.abs(sample))
    }
    if (framePeak <= maximumAmplitude) {
      if (spanStart < 0) spanStart = frame
      spanPeak = Math.max(spanPeak, framePeak)
    } else if (spanStart >= 0) {
      if (frame - spanStart >= minimumDurationFrames) spans.push({ startFrame: spanStart, endFrame: frame, peak: spanPeak })
      spanStart = -1
      spanPeak = 0
    }
  }
  if (spanStart >= 0 && endFrame - spanStart >= minimumDurationFrames) {
    spans.push({ startFrame: spanStart, endFrame, peak: spanPeak })
  }

  return {
    algorithm: 'all-channels-quiet-v1', sampleRate, range: { startFrame, endFrame }, maximumAmplitude,
    minimumDurationFrames, spans
  }
}

/** Measures decoded PCM in [-1, 1]; endFrame is exclusive. No audio is modified. */
export function measureAudio(
  channels: readonly Float32Array[],
  sampleRate: number,
  range: AudioMeasurementRange
): AudioMeasurements {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error('Sample rate must be a positive integer.')
  if (channels.length < 1 || channels.length > 8) throw new Error('Audio must have between one and eight channels.')
  const frames = channels[0].length
  if (channels.some((channel) => channel.length !== frames)) throw new Error('Audio channels must have equal frame counts.')
  const { startFrame, endFrame } = range
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame > frames || startFrame >= endFrame) {
    throw new Error('Measurement range must contain audio frames within the source.')
  }

  const length = endFrame - startFrame
  const results = channels.map((channel) => {
    let sum = 0
    let squares = 0
    let samplePeak = 0
    let fullScaleSamples = 0
    let maximumAdjacentStep = 0
    let maximumAdjacentStepFrame: number | null = null
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const sample = channel[frame]
      if (!Number.isFinite(sample) || sample < -1 || sample > 1) throw new Error('Audio contains an invalid normalized PCM sample.')
      const magnitude = Math.abs(sample)
      samplePeak = Math.max(samplePeak, magnitude)
      if (magnitude === 1) fullScaleSamples += 1
      if (frame > startFrame) {
        const adjacentStep = Math.abs(sample - channel[frame - 1])
        if (maximumAdjacentStepFrame === null || adjacentStep > maximumAdjacentStep) {
          maximumAdjacentStep = adjacentStep
          maximumAdjacentStepFrame = frame
        }
      }
      sum += sample
      squares += sample * sample
    }
    return {
      samplePeak,
      rms: Math.sqrt(squares / length),
      dcOffset: sum / length,
      fullScaleSamples,
      boundaryStep: channel[startFrame] - channel[endFrame - 1],
      maximumAdjacentStep,
      maximumAdjacentStepFrame
    }
  })

  return { algorithm: 'normalized-pcm-v2', sampleRate, range: { startFrame, endFrame }, channels: results }
}
