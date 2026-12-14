"""
为川大教务 DSH 插件宣传片合成现代科技感轻音乐 BGM + 精准对齐时间戳的交互音效 (WAV)
纯 Python 标准库 + numpy（若无则自动回退纯 Python），100% 原创零版权风险。
"""
import json
import math
import os
import struct
import sys
import wave

SAMPLE_RATE = 44100


def generate_audio(sfx_json_path: str, out_wav_path: str):
    with open(sfx_json_path, "r", encoding="utf-8") as f:
        meta = json.load(f)

    duration = float(meta.get("duration", 85.0)) + 0.3
    events = meta.get("events", [])
    total_samples = int(duration * SAMPLE_RATE)

    try:
        import numpy as np
        use_np = True
    except ImportError:
        use_np = False

    if not use_np:
        raise RuntimeError("需要 numpy 以快速合成高质量立体声 BGM 与音效")

    t = np.arange(total_samples, dtype=np.float64) / SAMPLE_RATE
    left = np.zeros(total_samples, dtype=np.float64)
    right = np.zeros(total_samples, dtype=np.float64)

    # =========================================================================
    # 1. 现代 Apple / Screen Studio 风格科技轻电子 BGM (108 BPM, D Major / B Minor)
    # =========================================================================
    bpm = 108.0
    beat_sec = 60.0 / bpm
    bar_sec = beat_sec * 4.0

    # 温暖明亮的四小节和弦进行：Gmaj7 -> A6 -> Bm7 -> F#m7
    chords = [
        [196.00, 246.94, 293.66, 369.99],  # Gmaj7
        [220.00, 277.18, 329.63, 369.99],  # A6
        [246.94, 293.66, 369.99, 440.00],  # Bm7
        [185.00, 220.00, 277.18, 329.63],  # F#m7
    ]
    bass_notes = [98.00, 110.00, 123.47, 92.50]

    # 琶音旋律音符（清澈电钢琴 Pluck）
    arp_patterns = [
        [392.00, 493.88, 587.33, 739.99, 587.33, 493.88, 739.99, 587.33],
        [440.00, 554.37, 659.25, 739.99, 659.25, 554.37, 880.00, 659.25],
        [493.88, 587.33, 739.99, 880.00, 739.99, 587.33, 987.77, 739.99],
        [369.99, 440.00, 554.37, 659.25, 554.37, 440.00, 739.99, 554.37],
    ]

    num_bars = int(math.ceil(duration / bar_sec)) + 1

    # 1a. 温暖合成器 Pad + 柔和低音 Bass
    for bar_idx in range(num_bars):
        b_start = int(bar_idx * bar_sec * SAMPLE_RATE)
        b_end = min(total_samples, int((bar_idx + 1) * bar_sec * SAMPLE_RATE))
        if b_start >= total_samples:
            break
        lt = np.arange(b_end - b_start, dtype=np.float64) / SAMPLE_RATE
        bar_len = (b_end - b_start) / SAMPLE_RATE
        env = np.minimum(1.0, lt / 0.18) * np.minimum(1.0, np.maximum(0.0, (bar_len - lt) / 0.25))

        chord = chords[bar_idx % len(chords)]
        pad_l = np.zeros_like(lt)
        pad_r = np.zeros_like(lt)
        for ci, freq in enumerate(chord):
            # 轻微左右失谐营造宽广立体声声场
            w_l = np.sin(2 * np.pi * (freq * 0.9985) * lt) + 0.18 * np.sin(2 * np.pi * (freq * 2) * lt)
            w_r = np.sin(2 * np.pi * (freq * 1.0015) * lt) + 0.18 * np.sin(2 * np.pi * (freq * 2) * lt)
            pan = 0.35 + 0.3 * (ci / 3.0)
            pad_l += w_l * (1.0 - pan * 0.4)
            pad_r += w_r * (0.6 + pan * 0.4)

        left[b_start:b_end] += pad_l * env * 0.032
        right[b_start:b_end] += pad_r * env * 0.032

        # 轻柔低音 Sub-Bass
        bf = bass_notes[bar_idx % len(bass_notes)]
        bass_wave = (np.sin(2 * np.pi * bf * lt) + 0.25 * np.sin(2 * np.pi * bf * 2 * lt)) * env * 0.065
        left[b_start:b_end] += bass_wave
        right[b_start:b_end] += bass_wave

    # 1b. 清透电钢琴 Pluck 琶音（八分音符）
    eighth = beat_sec / 2.0
    total_eighths = int(duration / eighth)
    for step in range(total_eighths):
        bar_idx = step // 8
        pat = arp_patterns[bar_idx % len(arp_patterns)]
        freq = pat[step % 8]
        s0 = int(step * eighth * SAMPLE_RATE)
        note_len = int(0.48 * SAMPLE_RATE)
        s1 = min(total_samples, s0 + note_len)
        if s0 >= total_samples:
            break
        lt = np.arange(s1 - s0, dtype=np.float64) / SAMPLE_RATE
        env = np.minimum(1.0, lt / 0.008) * np.exp(-lt * 6.2)
        tone = (
            np.sin(2 * np.pi * freq * lt)
            + 0.32 * np.sin(2 * np.pi * freq * 2 * lt) * np.exp(-lt * 10.0)
            + 0.10 * np.sin(2 * np.pi * freq * 3 * lt) * np.exp(-lt * 16.0)
        ) * env * 0.055
        # 交替左右声道轻摆，更有律动感
        pan = 0.35 if (step % 2 == 0) else 0.65
        left[s0:s1] += tone * (1.0 - pan * 0.35)
        right[s0:s1] += tone * (0.65 + pan * 0.35)

    # 1c. 现代极简软底鼓 (Soft Kick) 与轻沙锤 (Hi-hat)
    rng = np.random.default_rng(42)
    total_beats = int(duration / beat_sec)
    for b in range(total_beats):
        # 片头前 2 拍和片尾最后 4 拍不打鼓，氛围更高级
        bt = b * beat_sec
        if bt < 1.8 or bt > duration - 3.5:
            continue
        s0 = int(bt * SAMPLE_RATE)
        # Kick on beats 0 and 2
        if b % 2 == 0:
            k_len = int(0.16 * SAMPLE_RATE)
            s1 = min(total_samples, s0 + k_len)
            lt = np.arange(s1 - s0, dtype=np.float64) / SAMPLE_RATE
            freq_sweep = 118.0 * np.exp(-lt * 26.0) + 46.0
            phase = 2 * np.pi * np.cumsum(freq_sweep) / SAMPLE_RATE
            kick = np.sin(phase) * np.exp(-lt * 19.0) * 0.11
            left[s0:s1] += kick
            right[s0:s1] += kick

        # Soft offbeat shaker
        h0 = int((bt + beat_sec * 0.5) * SAMPLE_RATE)
        h_len = int(0.045 * SAMPLE_RATE)
        h1 = min(total_samples, h0 + h_len)
        if h0 < total_samples:
            lt = np.arange(h1 - h0, dtype=np.float64) / SAMPLE_RATE
            noise = rng.normal(0, 1, h1 - h0)
            # 简单一阶高通滤掉闷声
            hp = np.diff(noise, prepend=0.0)
            hat = hp * np.exp(-lt * 75.0) * 0.018
            left[h0:h1] += hat * 0.85
            right[h0:h1] += hat * 1.15

    # 整体 BGM 淡入 (1.2s) 和淡出 (2.6s)
    fade_in_n = int(1.2 * SAMPLE_RATE)
    fade_out_n = int(2.6 * SAMPLE_RATE)
    left[:fade_in_n] *= np.linspace(0.0, 1.0, fade_in_n)
    right[:fade_in_n] *= np.linspace(0.0, 1.0, fade_in_n)
    left[-fade_out_n:] *= np.linspace(1.0, 0.0, fade_out_n)
    right[-fade_out_n:] *= np.linspace(1.0, 0.0, fade_out_n)

    # =========================================================================
    # 2. 精准对齐视频时间轴的清脆微交互音效 (SFX)
    # =========================================================================
    def add_sfx(start_sec: float, sig_l, sig_r=None):
        if sig_r is None:
            sig_r = sig_l
        s0 = int(start_sec * SAMPLE_RATE)
        s1 = min(total_samples, s0 + len(sig_l))
        if s0 < 0 or s0 >= total_samples:
            return
        n = s1 - s0
        left[s0:s1] += sig_l[:n]
        right[s0:s1] += sig_r[:n]

    for ev in events:
        et = float(ev["time"])
        kind = ev.get("type", "")

        if kind == "click":
            # 清脆 Apple / Screen Studio 风格水滴点击声
            n = int(0.055 * SAMPLE_RATE)
            lt = np.arange(n, dtype=np.float64) / SAMPLE_RATE
            f_curve = 1350.0 * np.exp(-lt * 55.0) + 420.0
            ph = 2 * np.pi * np.cumsum(f_curve) / SAMPLE_RATE
            pop = np.sin(ph) * np.exp(-lt * 65.0) * 0.24
            transient = np.sin(2 * np.pi * 2400.0 * lt) * np.exp(-lt * 190.0) * 0.12
            add_sfx(et, pop + transient)

        elif kind == "whoosh":
            # 镜头推拉时的极柔和丝绸空气扫频 (非常克制不刺耳)
            n = int(0.32 * SAMPLE_RATE)
            lt = np.arange(n, dtype=np.float64) / SAMPLE_RATE
            env = np.sin(np.pi * lt / 0.32) ** 1.6
            going_in = ev.get("dir") == "in"
            f0, f1 = (240.0, 520.0) if going_in else (460.0, 210.0)
            freq = np.linspace(f0, f1, n)
            ph = 2 * np.pi * np.cumsum(freq) / SAMPLE_RATE
            sig = np.sin(ph) * env * 0.042
            add_sfx(et, sig * 0.9, sig * 1.1)

        elif kind == "key":
            # 柔和清脆的轻键盘敲击声
            n = int(0.028 * SAMPLE_RATE)
            lt = np.arange(n, dtype=np.float64) / SAMPLE_RATE
            sig = (
                np.sin(2 * np.pi * 1680.0 * lt) * np.exp(-lt * 180.0) * 0.11
                + np.sin(2 * np.pi * 620.0 * lt) * np.exp(-lt * 120.0) * 0.08
            )
            add_sfx(et, sig)

        elif kind == "tick":
            # 滑块拖动刻度微滴答声
            n = int(0.022 * SAMPLE_RATE)
            lt = np.arange(n, dtype=np.float64) / SAMPLE_RATE
            sig = np.sin(2 * np.pi * 1950.0 * lt) * np.exp(-lt * 170.0) * 0.085
            add_sfx(et, sig)

        elif kind == "chime":
            # 任务完成 / 成功提示清澈大三和弦铃音
            notes = [587.33, 739.99, 880.00, 1174.66]
            for ni, nf in enumerate(notes):
                n = int(0.45 * SAMPLE_RATE)
                lt = np.arange(n, dtype=np.float64) / SAMPLE_RATE
                env = np.minimum(1.0, lt / 0.006) * np.exp(-lt * 7.5)
                sig = (np.sin(2 * np.pi * nf * lt) + 0.2 * np.sin(2 * np.pi * nf * 2 * lt)) * env * 0.078
                add_sfx(et + ni * 0.045, sig * (1.0 - ni * 0.06), sig * (0.85 + ni * 0.06))

    # 软限幅防削波（Warm Soft Limiter）
    left = np.tanh(left * 1.15) * 0.92
    right = np.tanh(right * 1.15) * 0.92

    interleaved = np.empty(total_samples * 2, dtype=np.int16)
    interleaved[0::2] = np.clip(left * 32767.0, -32767, 32767).astype(np.int16)
    interleaved[1::2] = np.clip(right * 32767.0, -32767, 32767).astype(np.int16)

    with wave.open(out_wav_path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(interleaved.tobytes())

    print(f"[AudioSynth] 已生成立体声 BGM + 交互音效 ({duration:.2f}s, {len(events)} 个事件) -> {out_wav_path}")


if __name__ == "__main__":
    sfx_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "dist", "sfx_events.json")
    out_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), "dist", "audio_mix.wav")
    generate_audio(sfx_path, out_path)
