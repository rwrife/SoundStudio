import { useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, AudioLines, Pause, Play, SkipBack } from 'lucide-react'
import { describeAudio, formatTime, type AudioInfo } from '../shared/audio'
import { decodeWav } from '../shared/audioDecoder'
import { measureAudio, type AudioMeasurements } from '../shared/audioMeasurements'
import { takeDisplayTitle, type TakeRecord } from '../shared/generation'

const barCount = 120

type Loaded = { url: string; info: AudioInfo; peaks: number[] | null; silent: boolean; decodeError: string }

/** Plays a stored take. The waveform and silence check come from decoding the actual file. */
export function TakePlayer({ take }: { take: TakeRecord }) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState('')
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState<number | null>(take.audio.durationSeconds)
  const [measurements, setMeasurements] = useState<AudioMeasurements | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState('')

  useEffect(() => {
    let cancelled = false
    let url = ''
    setLoaded(null); setError(''); setPlaying(false); setTime(0); setDuration(take.audio.durationSeconds)
    void (async () => {
      const result = await window.soundStudio?.readTakeAudio(take.id)
      if (cancelled || !result) return
      if (!result.ok) { setError(result.error); return }
      const { bytes, mimeType, info } = result.value
      url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: mimeType }))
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
      setLoaded({ url, info, peaks, silent, decodeError })
    })()
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url) }
  }, [take.id, take.audio.durationSeconds])

  async function toggle() {
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      try { await audio.play() } catch (play) { setError(`Playback failed. ${play instanceof Error ? play.message : ''}`) }
    } else audio.pause()
  }

  async function runAudioChecks() {
    setChecking(true)
    setCheckError('')
    setMeasurements(null)
    try {
      const result = await window.soundStudio?.readTakeAudio(take.id)
      if (!result) throw new Error('Audio checks are available in the desktop app.')
      if (!result.ok) throw new Error(result.error)
      const decoded = decodeWav(result.value.bytes)
      setMeasurements(measureAudio(decoded.channels, decoded.sampleRate, { startFrame: 0, endFrame: decoded.channels[0].length }))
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

  const total = duration ?? 0
  const progress = total > 0 ? Math.min(1, time / total) : 0

  return <section className="sound-canvas" aria-label="Audio preview">
    <div className="canvas-toolbar"><span><AudioLines size={14} /> {take.workspace === 'music' ? 'MUSIC PREVIEW' : 'WAVEFORM'}</span>
      <span>{loaded ? describeAudio(loaded.info).toUpperCase() : error ? 'UNAVAILABLE' : 'LOADING'}</span></div>
    <div className="take-stage">
      <p className="eyebrow">SELECTED TAKE</p>
      <h3 className="take-title">{takeDisplayTitle(take)}</h3>
      <p className="take-meta">{take.model.workflowName ?? take.model.label} / seed {take.request.seed} / {new Date(take.createdAt).toLocaleString()}</p>
      <div className="audio-check-actions">
        <button className="text-button" disabled={checking || take.audio.format !== 'wav'} onClick={() => void runAudioChecks()}>
          <Activity size={14} /> {checking ? 'Checking audio...' : 'Run audio checks'}
        </button>
        {take.audio.format !== 'wav' && <span className="field-hint">Read-only checks currently support WAV takes only.</span>}
      </div>
      {checkError && <p className="warning-text" role="alert"><AlertTriangle size={14} /> Audio checks could not run: {checkError}</p>}
      {measurements && <section className="audio-check-report" aria-label="Audio checks report">
        <h4>Measured audio / {measurements.algorithm}</h4>
        <p className="field-hint">Full file: frames 0 to {measurements.range.endFrame} (end exclusive), {measurements.sampleRate.toLocaleString()} Hz. Measurements only; no quality verdict or audio changes.</p>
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
