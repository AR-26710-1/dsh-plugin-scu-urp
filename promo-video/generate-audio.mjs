import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE_RATE = 44100

function writeStereoWav(outPath, left, right) {
  const numSamples = left.length
  const dataSize = numSamples * 4 // 2ch * 16bit
  const buf = Buffer.alloc(44 + dataSize)

  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(2, 22) // Stereo
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 4, 28)
  buf.writeUInt16LE(4, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, Math.tanh(left[i] * 1.15) * 0.92))
    const r = Math.max(-1, Math.min(1, Math.tanh(right[i] * 1.15) * 0.92))
    buf.writeInt16LE(Math.round(l * 32767), offset)
    buf.writeInt16LE(Math.round(r * 32767), offset + 2)
    offset += 4
  }
  fs.writeFileSync(outPath, buf)
}

function run() {
  const sfxPath = process.argv[2] || path.join(__dirname, 'dist', 'sfx_events.json')
  const outWav = process.argv[3] || path.join(__dirname, 'dist', 'audio_mix.wav')
  const meta = JSON.parse(fs.readFileSync(sfxPath, 'utf-8'))

  const duration = Number(meta.duration || 88) + 0.35
  const events = meta.events || []
  const totalSamples = Math.floor(duration * SAMPLE_RATE)

  const left = new Float64Array(totalSamples)
  const right = new Float64Array(totalSamples)

  const TWO_PI = Math.PI * 2
  const bpm = 108.0
  const beatSec = 60.0 / bpm
  const barSec = beatSec * 4.0

  // 明亮现代的科技发布会四小节和弦进行：Gmaj7 -> A6 -> Bm7 -> F#m7
  const chords = [
    [196.0, 246.94, 293.66, 369.99],
    [220.0, 277.18, 329.63, 369.99],
    [246.94, 293.66, 369.99, 440.0],
    [185.0, 220.0, 277.18, 329.63],
  ]
  const bassNotes = [98.0, 110.0, 123.47, 92.5]
  const arpPatterns = [
    [392.0, 493.88, 587.33, 739.99, 587.33, 493.88, 739.99, 587.33],
    [440.0, 554.37, 659.25, 739.99, 659.25, 554.37, 880.0, 659.25],
    [493.88, 587.33, 739.99, 880.0, 739.99, 587.33, 987.77, 739.99],
    [369.99, 440.0, 554.37, 659.25, 554.37, 440.0, 739.99, 554.37],
  ]

  // 1a. 温暖合成器 Pad + Sub-Bass
  const numBars = Math.ceil(duration / barSec) + 1
  for (let barIdx = 0; barIdx < numBars; barIdx++) {
    const s0 = Math.floor(barIdx * barSec * SAMPLE_RATE)
    const s1 = Math.min(totalSamples, Math.floor((barIdx + 1) * barSec * SAMPLE_RATE))
    if (s0 >= totalSamples) break
    const barLen = (s1 - s0) / SAMPLE_RATE
    const chord = chords[barIdx % chords.length]
    const bf = bassNotes[barIdx % bassNotes.length]

    for (let i = s0; i < s1; i++) {
      const lt = (i - s0) / SAMPLE_RATE
      const env = Math.min(1, lt / 0.18) * Math.min(1, Math.max(0, (barLen - lt) / 0.25))
      let pl = 0
      let pr = 0
      for (let ci = 0; ci < chord.length; ci++) {
        const f = chord[ci]
        const wl = Math.sin(TWO_PI * f * 0.9985 * lt) + 0.16 * Math.sin(TWO_PI * f * 2 * lt)
        const wr = Math.sin(TWO_PI * f * 1.0015 * lt) + 0.16 * Math.sin(TWO_PI * f * 2 * lt)
        const pan = 0.35 + 0.3 * (ci / 3)
        pl += wl * (1 - pan * 0.38)
        pr += wr * (0.62 + pan * 0.38)
      }
      const bass = (Math.sin(TWO_PI * bf * lt) + 0.22 * Math.sin(TWO_PI * bf * 2 * lt)) * env * 0.062
      left[i] += pl * env * 0.03 + bass
      right[i] += pr * env * 0.03 + bass
    }
  }

  // 1b. 清澈电钢琴 Pluck 琶音
  const eighth = beatSec / 2
  const totalEighths = Math.floor(duration / eighth)
  for (let step = 0; step < totalEighths; step++) {
    const barIdx = Math.floor(step / 8)
    const pat = arpPatterns[barIdx % arpPatterns.length]
    const f = pat[step % 8]
    const s0 = Math.floor(step * eighth * SAMPLE_RATE)
    const s1 = Math.min(totalSamples, s0 + Math.floor(0.46 * SAMPLE_RATE))
    const pan = step % 2 === 0 ? 0.35 : 0.65
    const gL = 1 - pan * 0.35
    const gR = 0.65 + pan * 0.35
    for (let i = s0; i < s1; i++) {
      const lt = (i - s0) / SAMPLE_RATE
      const env = Math.min(1, lt / 0.008) * Math.exp(-lt * 6.4)
      const tone =
        (Math.sin(TWO_PI * f * lt) +
          0.3 * Math.sin(TWO_PI * f * 2 * lt) * Math.exp(-lt * 10) +
          0.09 * Math.sin(TWO_PI * f * 3 * lt) * Math.exp(-lt * 16)) *
        env *
        0.052
      left[i] += tone * gL
      right[i] += tone * gR
    }
  }

  // 1c. 现代极简软底鼓与轻沙锤
  let seed = 1337
  const rand = () => {
    seed = (seed * 16807) % 2147483647
    return (seed - 1) / 1073741823.5 - 1
  }
  const totalBeats = Math.floor(duration / beatSec)
  for (let b = 0; b < totalBeats; b++) {
    const bt = b * beatSec
    if (bt < 1.8 || bt > duration - 3.6) continue
    if (b % 2 === 0) {
      const s0 = Math.floor(bt * SAMPLE_RATE)
      const s1 = Math.min(totalSamples, s0 + Math.floor(0.16 * SAMPLE_RATE))
      let phase = 0
      for (let i = s0; i < s1; i++) {
        const lt = (i - s0) / SAMPLE_RATE
        const freq = 115 * Math.exp(-lt * 26) + 46
        phase += (TWO_PI * freq) / SAMPLE_RATE
        const kick = Math.sin(phase) * Math.exp(-lt * 19) * 0.105
        left[i] += kick
        right[i] += kick
      }
    }
    const h0 = Math.floor((bt + beatSec * 0.5) * SAMPLE_RATE)
    const h1 = Math.min(totalSamples, h0 + Math.floor(0.042 * SAMPLE_RATE))
    let prevNoise = 0
    for (let i = h0; i < h1; i++) {
      const lt = (i - h0) / SAMPLE_RATE
      const n = rand()
      const hp = n - prevNoise
      prevNoise = n
      const hat = hp * Math.exp(-lt * 76) * 0.016
      left[i] += hat * 0.85
      right[i] += hat * 1.15
    }
  }

  // BGM 整体淡入淡出
  const fadeInN = Math.floor(1.2 * SAMPLE_RATE)
  const fadeOutN = Math.floor(2.8 * SAMPLE_RATE)
  for (let i = 0; i < fadeInN && i < totalSamples; i++) {
    const g = i / fadeInN
    left[i] *= g
    right[i] *= g
  }
  for (let i = 0; i < fadeOutN && i < totalSamples; i++) {
    const idx = totalSamples - 1 - i
    const g = i / fadeOutN
    left[idx] *= g
    right[idx] *= g
  }

  // 2. 精准对齐视频时间轴的清脆微交互音效 (SFX)
  for (const ev of events) {
    const et = Number(ev.time || 0)
    const kind = ev.type || ''
    const s0 = Math.floor(et * SAMPLE_RATE)
    if (s0 < 0 || s0 >= totalSamples) continue

    if (kind === 'click') {
      const len = Math.floor(0.055 * SAMPLE_RATE)
      const s1 = Math.min(totalSamples, s0 + len)
      let ph = 0
      for (let i = s0; i < s1; i++) {
        const lt = (i - s0) / SAMPLE_RATE
        const f = 1350 * Math.exp(-lt * 55) + 420
        ph += (TWO_PI * f) / SAMPLE_RATE
        const sig = Math.sin(ph) * Math.exp(-lt * 65) * 0.24 + Math.sin(TWO_PI * 2400 * lt) * Math.exp(-lt * 190) * 0.12
        left[i] += sig
        right[i] += sig
      }
    } else if (kind === 'whoosh') {
      const dur = 0.30
      const len = Math.floor(dur * SAMPLE_RATE)
      const s1 = Math.min(totalSamples, s0 + len)
      const goingIn = ev.dir === 'in'
      const f0 = goingIn ? 240 : 450
      const f1 = goingIn ? 510 : 210
      let ph = 0
      for (let i = s0; i < s1; i++) {
        const lt = (i - s0) / SAMPLE_RATE
        const p = lt / dur
        const env = Math.pow(Math.sin(Math.PI * p), 1.6)
        const f = f0 + (f1 - f0) * p
        ph += (TWO_PI * f) / SAMPLE_RATE
        const sig = Math.sin(ph) * env * 0.036
        left[i] += sig * 0.9
        right[i] += sig * 1.1
      }
    } else if (kind === 'key') {
      const len = Math.floor(0.026 * SAMPLE_RATE)
      const s1 = Math.min(totalSamples, s0 + len)
      for (let i = s0; i < s1; i++) {
        const lt = (i - s0) / SAMPLE_RATE
        const sig =
          Math.sin(TWO_PI * 1680 * lt) * Math.exp(-lt * 185) * 0.10 +
          Math.sin(TWO_PI * 620 * lt) * Math.exp(-lt * 125) * 0.075
        left[i] += sig
        right[i] += sig
      }
    } else if (kind === 'tick') {
      const len = Math.floor(0.022 * SAMPLE_RATE)
      const s1 = Math.min(totalSamples, s0 + len)
      for (let i = s0; i < s1; i++) {
        const lt = (i - s0) / SAMPLE_RATE
        const sig = Math.sin(TWO_PI * 1950 * lt) * Math.exp(-lt * 175) * 0.08
        left[i] += sig
        right[i] += sig
      }
    } else if (kind === 'chime') {
      const notes = [587.33, 739.99, 880.0, 1174.66]
      notes.forEach((nf, ni) => {
        const ns0 = Math.floor((et + ni * 0.045) * SAMPLE_RATE)
        const ns1 = Math.min(totalSamples, ns0 + Math.floor(0.45 * SAMPLE_RATE))
        for (let i = ns0; i < ns1; i++) {
          if (i < 0) continue
          const lt = (i - ns0) / SAMPLE_RATE
          const env = Math.min(1, lt / 0.006) * Math.exp(-lt * 7.5)
          const sig = (Math.sin(TWO_PI * nf * lt) + 0.2 * Math.sin(TWO_PI * nf * 2 * lt)) * env * 0.075
          left[i] += sig * (1 - ni * 0.05)
          right[i] += sig * (0.86 + ni * 0.05)
        }
      })
    }
  }

  writeStereoWav(outWav, left, right)
  console.log(`[AudioSynth] 已生成立体声 BGM + 交互音效 (${duration.toFixed(2)}s, ${events.length} 个事件) -> ${outWav}`)
}

run()
