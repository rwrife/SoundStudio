import { useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, AudioLines, Pause, Play, SkipBack } from 'lucide-react'
import { describeAudio, formatTime, type AudioInfo } from '../shared/audio'
import { decodeWav } from '../shared/audioDecoder'
import { measureIntegratedLoudness, type IntegratedLoudness, type LoudnessUnavailableReason } from '../shared/audioLoudness'
import { createLoopSeamPreview, describeLoopSeam, findQuietSpans, measureAudio, type AudioMeasurements, type LoopSeamPreview, type QuietSpanAnalysis } from '../shared/audioMeasurements'
import { takeDisplayTitle, type TakeRecord } from '../shared/generation'

const barCount = 120
const quietSpansPerPage = 20

const loudnessUnavailable: Record<LoudnessUnavailableReason, string> = {
  'unsupported-channel-count': 'measured only for mono or stereo audio',
  'unsupported-sample-rate': 'not measured below 8 kHz',
  'range-shorter-than-block': 'the analyzed range is shorter than one 400 ms gating block',
  'below-absolute-gate': 'every 400 ms block is below the -70 LUFS absolute gate'
}

type Loaded = { blob: Blob; url: string; info: AudioInfo; peaks: number[] | null; silent: boolean; decodeError: string }
type SeamPlayback = { context: AudioContext; source?: AudioBufferSourceNode }

function closeSeamPlayback({ context, source }: SeamPlayback) {
  if (source) {
    source.onended = null
    source.stop()
    source.disconnect()
  }
  void context.close()
}

/** Plays a stored take. The waveform and silence check come from decoding the actual file. */
export function TakePlayer({ take, saveAudioChecks }: { take: TakeRecord; saveAudioChecks: (id: string, report: unknown) => Promise<TakeRecord> }) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState('')
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState<number | null>(take.audio.durationSeconds)
  const [measurements, setMeasurements] = useState<AudioMeasurements | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState('')
  const [quietThreshold, setQuietThreshold] = useState('0.001')
  const [quietDuration, setQuietDuration] = useState('100')
  const [quietSpans, setQuietSpans] = useState<QuietSpanAnalysis | null>(null)
  const [quietPage, setQuietPage] = useState(0)
  const [loudness, setLoudness] = useState<IntegratedLoudness | null>(null)
  const [rangeStartFrame, setRangeStartFrame] = useState('0')
  const [rangeEndFrame, setRangeEndFrame] = useState('')
  const [sourceFrameCount, setSourceFrameCount] = useState<number | null>(null)
  const [seamPreview, setSeamPreview] = useState<LoopSeamPreview | null>(null)
  const [seamState, setSeamState] = useState<'idle' | 'loading' | 'playing'>('idle')
  const [seamError, setSeamError] = useState('')
  const seamPlaybackRef = useRef<SeamPlayback | null>(null)

  useEffect(() => {
    let cancelled = false
    let url = ''
    setLoaded(null); setError(''); setPlaying(false); setTime(0); setDuration(take.audio.durationSeconds)
    setRangeStartFrame('0'); setRangeEndFrame(''); setSourceFrameCount(null)
    setQuietThreshold('0.001'); setQuietDuration('100')
    setMeasurements(null); setQuietSpans(null); setLoudness(null)
    setQuietPage(0); setCheckError(''); setChecking(false)
    setSeamPreview(null); setSeamState('idle'); setSeamError('')
    void (async () => {
      const result = await window.soundStudio?.readTakeAudio(take.id)
      if (cancelled || !result) return
      if (!result.ok) { setError(result.error); return }
      if (take.audioChecks) {
        if (take.audioChecks.sourceSha256 === result.value.sourceSha256) {
          setRangeStartFrame(String(take.audioChecks.options.rangeStartFrame))
          setRangeEndFrame(take.audioChecks.options.rangeEndFrame < take.audioChecks.sourceFrameCount ? String(take.audioChecks.options.rangeEndFrame) : '')
          setQuietThreshold(String(take.audioChecks.options.quietMaximumAmplitude))
          setQuietDuration(String(take.audioChecks.options.quietMinimumDurationMs))
          setSourceFrameCount(take.audioChecks.sourceFrameCount)
          setMeasurements(take.audioChecks.measurements)
          setQuietSpans(take.audioChecks.quietSpans)
          setLoudness(take.audioChecks.loudness)
        } else setCheckError('The saved report no longer matches this audio. Run audio checks again.')
      }
      const { bytes, mimeType, info } = result.value
      const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mimeType })
      url = URL.createObjectURL(blob)
      let peaks: number[] | null = null
      let silent = false
      let decodeError = ''
      try {
        const context = new OfflineAudioContext(1, 1, 44100)
        const buffer = await context.decodeAudioData(bytes.slice().buffer as ArrayBuffer)
        const samples = buffer.getChannelData(0)
        const size = Math.max(1, Math.floor(samples.length / barCount))
        let loudest = 0
        peaks = Array.from({ length: barCount }, (_, bar) => {
          let peak = 0
          for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
            const data = buffer.getChannelData(channel)
            for (let index = bar * size; index < Math.min(data.length, (bar + 1) * size); index += 1) peak = Math.max(peak, Math.abs(data[index]))
          }
          loudest = Math.max(loudest, peak)
          return peak
        })
        silent = loudest < 0.0005
        if (loudest > 0) peaks = peaks.map(peak => peak / loudest)
        if (!info.durationSeconds) setDuration(buffer.duration)
      } catch (decode) {
        decodeError = `The waveform could not be drawn. ${decode instanceof Error ? decode.message : ''}`.trim()
      }
      if (cancelled) { URL.revokeObjectURL(url); return }
      setLoaded({ blob, url, info, peaks, silent, decodeError })
    })()
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
      const playback = seamPlaybackRef.current
      if (playback) {
        seamPlaybackRef.current = null
        closeSeamPlayback(playback)
      }
    }
  }, [take.id, take.audio.durationSeconds])

  async function toggle() {
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      stopSeamAudition()
      try { await audio.play() } catch (play) { setError(`Playback failed. ${play instanceof Error ? play.message : ''}`) }
    } else audio.pause()
  }

  async function runAudioChecks() {
    stopSeamAudition()
    setChecking(true)
    setCheckError('')
    setMeasurements(null)
    setQuietSpans(null)
    setLoudness(null)
    setSeamPreview(null)
    setSeamError('')
    try {
      if (!quietThreshold.trim() || !quietDuration.trim()) throw new Error('Enter a quiet-span threshold and minimum duration.')
      const result = await window.soundStudio?.readTakeAudio(take.id)
      if (!result) throw new Error('Audio checks are available in the desktop app.')
      if (!result.ok) throw new Error(result.error)
      const decoded = decodeWav(result.value.bytes)
      const sourceFrames = decoded.channels[0].length
      const startValue = rangeStartFrame.trim()
      const endValue = rangeEndFrame.trim()
      if (!startValue || !Number.isSafeInteger(Number(startValue))) throw new Error('Loop range start must be a whole frame number.')
      if (endValue && !Number.isSafeInteger(Number(endValue))) throw new Error('Loop range end must be a whole frame number.')
      const range = { startFrame: Number(startValue), endFrame: endValue ? Number(endValue) : sourceFrames }
      const measurements = measureAudio(decoded.channels, decoded.sampleRate, range)
      const quietSpans = findQuietSpans(decoded.channels, decoded.sampleRate, range, Number(quietThreshold), Number(quietDuration))
      const loudness = measureIntegratedLoudness(decoded.channels, decoded.sampleRate, range)
      const seamPreview = createLoopSeamPreview(decoded.channels, decoded.sampleRate, range)
      await saveAudioChecks(take.id, {
        sourceSha256: result.value.sourceSha256,
        sourceFrameCount: sourceFrames,
        options: {
          rangeStartFrame: range.startFrame,
          rangeEndFrame: range.endFrame,
          quietMaximumAmplitude: Number(quietThreshold),
          quietMinimumDurationMs: Number(quietDuration)
        },
        measurements,
        quietSpans,
        loudness
      })
      setSourceFrameCount(sourceFrames)
      setMeasurements(measurements)
      setQuietSpans(quietSpans)
      setLoudness(loudness)
      setSeamPreview(seamPreview)
      setQuietPage(0)
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : String(error))
    } finally {
      setChecking(false)
    }
  }

  function restart() {
    if (audioRef.current) audioRef.current.currentTime = 0
    setTime(0)
  }

  function seekToMeasurementFrame(frame: number) {
    const audio = audioRef.current
    if (!audio || !measurements) return
    const next = frame / measurements.sampleRate
    audio.currentTime = next
    setTime(next)
  }

  function stopSeamAudition() {
    const playback = seamPlaybackRef.current
    seamPlaybackRef.current = null
    if (playback) closeSeamPlayback(playback)
    setSeamState('idle')
  }

  async function auditionSeam() {
    if (!loaded || !measurements || seamPlaybackRef.current) return
    setSeamError('')
    audioRef.current?.pause()
    let playback: SeamPlayback | undefined
    try {
      const context = new AudioContext()
      playback = { context }
      seamPlaybackRef.current = playback
      let preview = seamPreview
      if (!preview) {
        setSeamState('loading')
        // A reopened report was checked against this immutable playback snapshot.
        const bytes = await loaded.blob.arrayBuffer()
        if (seamPlaybackRef.current !== playback) return
        const decoded = decodeWav(new Uint8Array(bytes))
        preview = createLoopSeamPreview(decoded.channels, decoded.sampleRate, measurements.range)
        setSeamPreview(preview)
      }
      const buffer = context.createBuffer(preview.channels.length, preview.channels[0].length, preview.sampleRate)
      preview.channels.forEach((channel, index) => buffer.getChannelData(index).set(channel))
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      source.start()
      playback.source = source
      source.onended = () => {
        if (seamPlaybackRef.current === playback) stopSeamAudition()
      }
      setSeamState('playing')
    } catch (error) {
      if (playback && seamPlaybackRef.current !== playback) return
      stopSeamAudition()
      setSeamError(error instanceof Error ? error.message : String(error))
    }
  }

  const total = duration ?? 0
  const progress = total > 0 ? Math.min(1, time / total) : 0
  const seam = measurements && describeLoopSeam(measurements.sampleRate, measurements.range)

  return <section className="sound-canvas" aria-label="Audio preview">
    <div className="canvas-toolbar"><span><AudioLines size={14} /> {take.workspace === 'music' ? 'MUSIC PREVIEW' : 'WAVEFORM'}</span>
      <span>{loaded ? describeAudio(loaded.info).toUpperCase() : error ? 'UNAVAILABLE' : 'LOADING'}</span></div>
    <div className="take-stage">
      <p className="eyebrow">SELECTED TAKE</p>
      <h3 className="take-title">{takeDisplayTitle(take)}</h3>
      <p className="take-meta">{take.model.workflowName ?? take.model.label} / seed {take.request.seed} / {new Date(take.createdAt).toLocaleString()}</p>
      {take.audio.format === 'wav' && <div className="audio-check-options">
        <label>Loop range start frame (inclusive)
          <input type="number" min="0" step="1" value={rangeStartFrame} onChange={event => setRangeStartFrame(event.target.value)} />
        </label>
        <label>Loop range end frame (exclusive; blank uses file end)
          <input type="number" min="1" step="1" value={rangeEndFrame} onChange={event => setRangeEndFrame(event.target.value)} />
        </label>
        <label>Quiet-span maximum amplitude (linear, 0–1)
          <input type="number" min="0" max="1" step="any" value={quietThreshold} onChange={event => setQuietThreshold(event.target.value)} />
        </label>
        <label>Quiet-span minimum duration (ms)
          <input type="number" min="0" step="any" value={quietDuration} onChange={event => setQuietDuration(event.target.value)} />
        </label>
      </div>}
      <div className="audio-check-actions">
        <button className="text-button" disabled={!loaded || checking || take.audio.format !== 'wav'} onClick={() => void runAudioChecks()}>
          <Activity size={14} /> {checking ? 'Checking audio...' : 'Run audio checks'}
        </button>
        {take.audio.format !== 'wav' && <span className="field-hint">Read-only checks currently support WAV takes only.</span>}
      </div>
      {checkError && <p className="warning-text" role="alert"><AlertTriangle size={14} /> Audio checks could not run: {checkError}</p>}
      {measurements && <section className="audio-check-report" aria-label="Audio checks report">
        <h4>Measured audio / {measurements.algorithm}</h4>
        <p className="field-hint">Analyzed frames {measurements.range.startFrame} to {measurements.range.endFrame} (end exclusive) of {sourceFrameCount} file frames, {measurements.sampleRate.toLocaleString()} Hz. Measurements only; no quality verdict or audio changes.</p>
        <div className="audio-check-table-wrap"><table className="audio-check-table">
          <thead><tr><th>Channel</th><th>Sample peak<br />(linear)</th><th>RMS<br />(linear)</th><th>DC offset<br />(linear)</th><th>Full-scale<br />(samples)</th><th>Boundary step<br />(signed linear)</th><th>Max internal step<br />(linear)</th><th>Max step frame</th><th>Playback</th></tr></thead>
          <tbody>{measurements.channels.map((channel, index) => {
            const maxStepFrame = channel.maximumAdjacentStepFrame
            return <tr key={index}>
              <th scope="row">{index + 1}</th><td>{channel.samplePeak.toPrecision(5)}</td><td>{channel.rms.toPrecision(5)}</td>
              <td>{channel.dcOffset.toPrecision(5)}</td><td>{channel.fullScaleSamples}</td>
              <td>{channel.boundaryStep.toPrecision(5)}</td><td>{channel.maximumAdjacentStep.toPrecision(5)}</td>
              <td>{maxStepFrame ?? 'N/A'}</td><td>{maxStepFrame !== null &&
                <button className="text-button" disabled={!loaded} aria-label={`Seek to channel ${index + 1} maximum internal step`}
                  onClick={() => seekToMeasurementFrame(maxStepFrame)}>Seek</button>}</td>
            </tr>
          })}</tbody>
        </table></div>
        <p className="field-hint">Use a channel's Seek control to move playback to its largest internal sample step, then play to hear it in context. This is diagnostic evidence, not a quality verdict.</p>
        <div className="audio-check-actions">
          <button className="text-button" disabled={!loaded} onClick={() => seekToMeasurementFrame(measurements.range.startFrame)}>Seek to boundary start</button>
          <button className="text-button" disabled={!loaded} onClick={() => seekToMeasurementFrame(Math.max(measurements.range.startFrame, measurements.range.endFrame - 1 - Math.floor(measurements.sampleRate / 4)))}>Seek before boundary end</button>
        </div>
        <p className="field-hint">The end control seeks up to 0.25 seconds before the last measured sample. These controls do not start playback or change the take's loop setting.</p>
        <section aria-label="Integrated loudness">
          <h4>Integrated loudness{loudness ? ` / ${loudness.algorithm}` : ''}</h4>
          {!loudness ? <p className="field-hint">Not measured in this saved report. Run audio checks again to measure loudness.</p>
            : loudness.integratedLufs !== null ? <>
              <p className="audio-check-value">{loudness.integratedLufs.toFixed(1)} LUFS</p>
              <p className="field-hint">ITU-R BS.1770-4 over the analyzed frames: K-weighted, 400 ms blocks ({loudness.blockFrames} frames) every {loudness.stepFrames} frames, -70 LUFS absolute gate and {loudness.relativeGateLufs!.toFixed(1)} LUFS relative gate; {loudness.gatedBlocks} of {loudness.totalBlocks} blocks counted. A measurement, not a loudness target or quality verdict; it is not true peak.</p>
            </>
            : <p className="field-hint">Unavailable: {loudnessUnavailable[loudness.unavailableReason!]}.</p>}
        </section>
        {seam && <section aria-label="Loop-range boundary audition">
          <h4>Loop-range boundary audition / {seam.algorithm}</h4>
          <p className="field-hint">One-shot excerpt: tail frames {seam.tailStartFrame}–{seam.range.endFrame} (end exclusive) → loop-range boundary → head frames {seam.range.startFrame}–{seam.headEndFrame}. Up to 250 ms on each side; this is evidence to audition, not a seamless-loop verdict.</p>
          <button className="text-button" disabled={!loaded || seamState === 'loading'} aria-pressed={seamState === 'playing'}
            onClick={() => seamState === 'playing' ? stopSeamAudition() : void auditionSeam()}>
            {seamState === 'loading' ? 'Preparing seam audition...' : seamState === 'playing' ? 'Stop seam audition' : 'Audition loop-range boundary'}
          </button>
          {seamError && <p className="warning-text" role="alert">Seam audition could not play: {seamError}</p>}
        </section>}
        {quietSpans && <section aria-label="Quiet spans">
          <h4>Quiet spans / {quietSpans.algorithm}</h4>
          <p className="field-hint">All channels at or below {quietSpans.maximumAmplitude} linear amplitude for at least {quietSpans.minimumDurationFrames} frames ({quietSpans.sampleRate.toLocaleString()} Hz). Quiet spans are not necessarily defects.</p>
          {quietSpans.spans.length === 0 ? <p className="field-hint">No quiet spans matched these options.</p> : <>
            <p className="field-hint">Showing {quietPage * quietSpansPerPage + 1}–{Math.min((quietPage + 1) * quietSpansPerPage, quietSpans.spans.length)} of {quietSpans.spans.length} spans. End frames are exclusive.</p>
            <div className="audio-check-table-wrap"><table className="audio-check-table quiet-span-table">
              <thead><tr><th>Span</th><th>Start frame</th><th>End frame</th><th>Peak (linear)</th><th>Playback</th></tr></thead>
              <tbody>{quietSpans.spans.slice(quietPage * quietSpansPerPage, (quietPage + 1) * quietSpansPerPage).map((span, index) => {
                const number = quietPage * quietSpansPerPage + index + 1
                return <tr key={span.startFrame}><th scope="row">{number}</th><td>{span.startFrame}</td><td>{span.endFrame}</td><td>{span.peak.toPrecision(5)}</td><td>
                  <button className="text-button" disabled={!loaded} aria-label={`Seek to quiet span ${number}`} onClick={() => seekToMeasurementFrame(span.startFrame)}>Seek</button>
                </td></tr>
              })}</tbody>
            </table></div>
            <div className="audio-check-actions">
              <button className="text-button" disabled={quietPage === 0} onClick={() => setQuietPage(quietPage - 1)}>Previous spans</button>
              <button className="text-button" disabled={(quietPage + 1) * quietSpansPerPage >= quietSpans.spans.length} onClick={() => setQuietPage(quietPage + 1)}>Next spans</button>
            </div>
          </>}
        </section>}
        <p className="field-hint">Sample peak is not true peak; RMS is not LUFS. Full-scale samples do not prove clipping, and boundary or internal steps do not prove loop quality.</p>
      </section>}
      {loaded?.peaks ? <div className="waveform" role="img" aria-label={`Waveform of ${takeDisplayTitle(take)}`}>
        {loaded.peaks.map((peak, index) => <span key={index} className={index / barCount < progress ? 'played' : ''} style={{ height: `${Math.max(2, peak * 100)}%` }} />)}
      </div> : <div className="waveform waveform-empty">{error || loaded?.decodeError || 'Loading audio...'}</div>}
      {loaded?.silent && <p className="warning-text" role="status"><AlertTriangle size={14} /> This take appears to be silent. Check the model and prompt in ComfyUI.</p>}
      {error && <p className="warning-text" role="alert"><AlertTriangle size={14} /> {error}</p>}
    </div>
    {loaded && <audio ref={audioRef} src={loaded.url} preload="auto" loop={take.request.loop}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onLoadedMetadata={event => { if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration) }}
      onError={() => setError('This audio format could not be played here. Export it to use it in another application.')} />}
    <div className="transport"><div className="transport-controls">
      <button className="icon-button" disabled={!loaded} aria-label="Return to start" onClick={restart}><SkipBack size={16} /></button>
      <button className="play-button" disabled={!loaded} aria-label={playing ? 'Pause take' : 'Play take'} onClick={() => void toggle()}>
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}</button>
      <span className="timecode">{formatTime(time)} <span>/ {formatTime(duration)}</span></span></div>
      <input className="seek" type="range" min={0} max={total || 1} step={0.01} value={Math.min(time, total || 1)} disabled={!loaded || !total}
        aria-label="Playback position" onChange={event => {
          const next = Number(event.target.value)
          if (audioRef.current) audioRef.current.currentTime = next
          setTime(next)
        }} />
      <span className="transport-format">{take.request.loop ? 'LOOP / ' : ''}{take.audio.format.toUpperCase()}</span>
    </div>
  </section>
}
