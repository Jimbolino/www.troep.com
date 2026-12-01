// Listening without playing: decodes a source's frames with WebCodecs into a mono 8 kHz copy, finds
// how two streams of one station line up (for seamless bitrate switches) and tells music from talk.

export const RATE = 8000;
const BLOCK = 8000; // samples per stored block (1 s)

/** Mono 8 kHz PCM of one source, on that source's clock. */
export class PcmTap {
    constructor({ keep = 300 } = {}) {
        this.keep = keep; // seconds of history
        this.blocks = []; // { t0, data: Float32Array(BLOCK), n }
        this.decoder = null;
        this.format = '';
        this.next = null; // local time of the next output sample
        this.acc = 0;
        this.accN = 0;
        this.pos = 0;
        this.error = null;
        this.onData = () => {};
    }

    push(frames) {
        for (const f of frames) {
            const format = `${f.codec}/${f.sampleRate}/${f.channels}/${f.profile ?? ''}`;
            if (format !== this.format) this.configure(f, format);
            if (!this.decoder || this.decoder.state !== 'configured') continue;
            const data = f.codec === 'aac' ? f.data.subarray(f.headerLength) : f.data;
            try {
                this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(f.t * 1e6), data }));
            } catch (error) {
                this.error = error;
            }
        }
    }

    configure(f, format) {
        this.format = format;
        if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
        const config = { codec: f.codec === 'mp3' ? 'mp3' : 'mp4a.40.2', sampleRate: f.sampleRate, numberOfChannels: f.channels };
        if (f.codec === 'aac') {
            // AudioSpecificConfig built from the ADTS header; the frames go in without it
            const objectType = f.profile + 1;
            config.description = Uint8Array.of((objectType << 3) | (f.rateIndex >> 1), ((f.rateIndex & 1) << 7) | (f.channelConfig << 3));
        }
        this.decoder = new AudioDecoder({ output: (audio) => this.output(audio), error: (e) => { this.error = e; } });
        this.decoder.configure(config);
    }

    output(audio) {
        const n = audio.numberOfFrames;
        const channels = audio.numberOfChannels;
        const mono = new Float32Array(n);
        const plane = new Float32Array(n);
        for (let c = 0; c < channels; c++) {
            audio.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
            for (let i = 0; i < n; i++) mono[i] += plane[i] / channels;
        }
        const t = audio.timestamp / 1e6;
        const sampleRate = audio.sampleRate;
        const ratio = sampleRate / RATE;
        audio.close(); // numberOfFrames and sampleRate read 0 from here on
        // a jump in time (new source format, dropped frames): start a fresh run
        if (this.next === null || Math.abs(t - this.expected()) > 0.05) {
            this.next = t;
            this.acc = 0;
            this.accN = 0;
            this.pos = 0;
            this.newBlock(t);
        }
        for (let i = 0; i < n; i++) {
            this.acc += mono[i];
            this.accN++;
            this.pos++;
            if (this.pos >= ratio) {
                this.pos -= ratio;
                this.put(this.acc / this.accN);
                this.acc = 0;
                this.accN = 0;
            }
        }
        this.inputEnd = t + n / sampleRate;
        this.onData(this);
    }

    expected() {
        return this.inputEnd ?? this.next;
    }

    newBlock(t0) {
        this.blocks.push({ t0, data: new Float32Array(BLOCK), n: 0 });
        while (this.blocks.length > this.keep) this.blocks.shift();
    }

    put(x) {
        let b = this.blocks[this.blocks.length - 1];
        if (b.n === BLOCK) {
            this.newBlock(b.t0 + BLOCK / RATE);
            b = this.blocks[this.blocks.length - 1];
        }
        b.data[b.n++] = x;
    }

    get start() {
        return this.blocks[0]?.t0 ?? 0;
    }

    get end() {
        const b = this.blocks[this.blocks.length - 1];
        return b ? b.t0 + b.n / RATE : 0;
    }

    /** PCM between two local times; gaps come back as zeros. */
    range(t0, t1) {
        const out = new Float32Array(Math.max(0, Math.round((t1 - t0) * RATE)));
        for (const b of this.blocks) {
            const from = Math.round((b.t0 - t0) * RATE);
            for (let i = Math.max(0, -from); i < b.n && from + i < out.length; i++) out[from + i] = b.data[i];
        }
        return out;
    }

    /** Forget everything after local time t (the timeline was cut there). */
    truncate(t) {
        this.blocks = this.blocks.filter((b) => b.t0 < t);
        const last = this.blocks[this.blocks.length - 1];
        if (last) last.n = Math.min(last.n, Math.max(0, Math.round((t - last.t0) * RATE)));
        this.next = null;
        this.inputEnd = undefined;
    }

    close() {
        if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    }
}

/** Log energy per 10 ms, as its rise and fall: what two encodings of one broadcast share. */
export function envelope(pcm) {
    const hop = RATE / 100;
    const n = Math.floor(pcm.length / hop);
    const env = new Float32Array(n);
    let prev = 0;
    for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = i * hop; j < (i + 1) * hop; j++) s += pcm[j] * pcm[j];
        const v = Math.log(1e-6 + s / hop);
        env[i] = i ? v - prev : 0;
        prev = v;
    }
    return env;
}

function normalizedAt(a, offset, t, tNorm) {
    let dot = 0;
    let aa = 0;
    for (let i = 0; i < t.length; i++) {
        const x = a[offset + i];
        dot += x * t[i];
        aa += x * x;
    }
    return aa > 0 ? dot / Math.sqrt(aa) / tNorm : 0;
}

/**
 * Where does `b` sit inside `a`? Both are 8 kHz PCM starting at local times aT0 and bT0. Returns
 * delta so that time tb in b is time tb + delta in a, with a confidence from 0 to 1.
 */
export function align(a, aT0, b, bT0) {
    const ea = envelope(a);
    const eb = envelope(b);
    // the most recent stretch of b (at most 10 s) as the pattern to look for
    const len = Math.min(eb.length, 1000);
    if (len < 300 || ea.length < len) return null;
    const startB = eb.length - len;
    const template = eb.subarray(startB);
    let tNorm = 0;
    for (const x of template) tNorm += x * x;
    tNorm = Math.sqrt(tNorm);
    if (tNorm === 0) return null;
    const scores = new Float32Array(ea.length - len + 1);
    let best = 0;
    for (let k = 0; k < scores.length; k++) {
        scores[k] = normalizedAt(ea, k, template, tNorm);
        if (scores[k] > scores[best]) best = k;
    }
    // runner-up at least 0.5 s away: a repeating beat must not pass as a match
    let second = 0;
    for (let k = 0; k < scores.length; k++) if (Math.abs(k - best) > 50 && scores[k] > second) second = scores[k];
    const peak = scores[best];

    // refine to the sample on one second of loud PCM around the match
    const coarse = (best - startB) / 100; // seconds: a index time minus b index time
    const bMid = b.length - Math.min(b.length, RATE * 4);
    const t2 = b.subarray(bMid, bMid + RATE);
    let n2 = 0;
    for (const x of t2) n2 += x * x;
    n2 = Math.sqrt(n2);
    let fine = 0;
    if (n2 > 0) {
        let bestFine = -Infinity;
        const base = bMid + Math.round(coarse * RATE);
        for (let d = -160; d <= 160; d++) {
            const o = base + d;
            if (o < 0 || o + t2.length > a.length) continue;
            const s = normalizedAt(a, o, t2, n2);
            if (s > bestFine) {
                bestFine = s;
                fine = d;
            }
        }
    }
    const delta = aT0 + coarse + fine / RATE - bT0;
    return { delta, peak, second, confidence: Math.max(0, Math.min(1, (peak - second) * 2 + (peak - 0.4))) };
}

// ---- music, talk or silence --------------------------------------------------------------

const FFT_N = 256;
const HANN = Float32Array.from({ length: 160 }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 159));

function magnitudes(frame, normalize = true) {
    const re = new Float32Array(FFT_N);
    const im = new Float32Array(FFT_N);
    for (let i = 0; i < frame.length; i++) re[i] = frame[i] * HANN[i];
    // iterative radix-2 FFT
    for (let i = 1, j = 0; i < FFT_N; i++) {
        let bit = FFT_N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }
    for (let size = 2; size <= FFT_N; size <<= 1) {
        const step = -2 * Math.PI / size;
        for (let i = 0; i < FFT_N; i += size) {
            for (let k = 0; k < size / 2; k++) {
                const c = Math.cos(step * k);
                const s = Math.sin(step * k);
                const a = i + k;
                const b = a + size / 2;
                const tr = re[b] * c - im[b] * s;
                const ti = re[b] * s + im[b] * c;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
            }
        }
    }
    const mag = new Float32Array(FFT_N / 2);
    let total = 0;
    for (let k = 0; k < mag.length; k++) {
        mag[k] = Math.hypot(re[k], im[k]);
        total += mag[k];
    }
    if (normalize && total > 0) for (let k = 0; k < mag.length; k++) mag[k] /= total;
    return mag;
}

/**
 * Features of one second of 8 kHz audio, in 20 ms frames. Talk rises and falls between syllables
 * and words; in the voice band (300-3400 Hz) that still shows when a music bed runs under it,
 * where full-band loudness gets filled in by the bed's bass and drums.
 *
 * Measured on 90 s each of BBC World Service, BNR and NPO Radio 1 against 538 Non-Stop, Sublime,
 * Arrow, NPO Radio 5 and NPO Klassiek, and on NPO 3FM's news at midnight (talk over a bed):
 *   voice-band low frames  talk 0.40, news with bed 0.30, music 0.04 (medians)
 *   voice-band spread      talk 1.15, news with bed 0.65, music 0.31
 *   full-band spread       talk 0.50, news with bed 0.17, music 0.14
 */
export function features(pcm) {
    const frames = Math.floor(pcm.length / 160);
    const rms = [];
    const voice = [];
    let bass = 0;
    let total = 0;
    for (let f = 0; f < frames; f++) {
        const x = pcm.subarray(f * 160, f * 160 + 160);
        let s = 0;
        for (let i = 0; i < 160; i++) s += x[i] * x[i];
        rms.push(Math.sqrt(s / 160));
        const mag = magnitudes(x, false);
        let v = 0;
        for (let k = 1; k < mag.length; k++) {
            const p = mag[k] * mag[k];
            total += p;
            if (k <= 4) bass += p; // 31-125 Hz
            if (k >= 10 && k <= 108) v += p; // 300-3400 Hz
        }
        voice.push(v);
    }
    const spreadOf = (values, floor) => {
        const logs = values.map((x) => Math.log10(x + floor));
        const m = logs.reduce((a, b) => a + b, 0) / logs.length;
        return Math.sqrt(logs.reduce((a, b) => a + (b - m) ** 2, 0) / logs.length);
    };
    const lowShare = (values) => {
        const m = values.reduce((a, b) => a + b, 0) / values.length;
        return values.filter((x) => x < 0.5 * m).length / values.length;
    };
    return {
        rms: rms.reduce((a, b) => a + b, 0) / frames,
        spread: spreadOf(rms, 1e-5),
        lowEnergy: lowShare(rms),
        bass: total > 0 ? bass / total : 0,
        voiceLow: lowShare(voice.map(Math.sqrt)),
        // spread of power, not level: twice as wide, as measured above
        voiceSpread: spreadOf(voice, 1e-9),
    };
}

export const SILENCE_RMS = 0.004;

/**
 * 'music', 'talk' or 'silence' for one second, with a talk score (0..1). `bias` moves the line:
 * -1.5 keeps all clean music as music, +1.5 also catches quiet talk under loud beds but calls
 * about one second of music in six talk.
 */
export function classify(f, bias = 0) {
    if (f.rms < SILENCE_RMS) return { cls: 'silence', talk: 0 };
    const z = 12 * (f.voiceLow - 0.22) + 6 * (f.voiceSpread - 0.55) + 4 * (f.spread - 0.2) + bias;
    const talk = 1 / (1 + Math.exp(-z));
    return { cls: talk > 0.5 ? 'talk' : 'music', talk };
}

/** Runs the classifier over a tap as audio comes in, one second at a time, smoothed over five. */
export class Classifier {
    constructor(tap, bias = 0) {
        this.tap = tap;
        this.bias = bias;
        this.cursor = null; // local time of the next second to judge
        this.raw = []; // { t, cls, talk, f }
        this.segments = []; // { t0, t1, cls } after smoothing
    }

    /**
     * Judge the seconds decoded since last time. `smooth` false only collects them (called for every
     * bit of decoded audio); the player's loop smooths a few times a second.
     */
    update(smooth = true) {
        if (this.tap.blocks.length) {
            if (this.cursor === null || this.cursor < this.tap.start) this.cursor = Math.ceil(this.tap.start);
            while (this.cursor + 1 <= this.tap.end) {
                const f = features(this.tap.range(this.cursor, this.cursor + 1));
                this.raw.push({ t: this.cursor, ...classify(f, this.bias), f });
                this.cursor += 1;
                this.dirty = true;
            }
        }
        if (smooth && this.dirty) {
            this.dirty = false;
            this.smooth();
            return true;
        }
        return false;
    }

    /** Labels are small (about 100 bytes a second): they go only when the audio itself is forgotten. */
    forget(t) {
        let dropped = false;
        while (this.raw.length && this.raw[0].t + 1 < t) {
            this.raw.shift();
            dropped = true;
        }
        if (dropped) this.dirty = true;
    }

    /** New sensitivity: judge everything buffered again. */
    setBias(bias) {
        this.bias = bias;
        for (const r of this.raw) Object.assign(r, classify(r.f, bias));
        this.smooth();
    }

    truncate(t) {
        this.raw = this.raw.filter((r) => r.t + 1 <= t);
        if (this.cursor !== null) this.cursor = Math.min(this.cursor, Math.floor(t));
        this.smooth();
    }

    /** Time up to which the smoothed labels are final: the median looks two seconds ahead. */
    get settled() {
        return this.cursor === null ? -Infinity : this.cursor - 2;
    }

    smooth() {
        const out = [];
        for (let i = 0; i < this.raw.length; i++) {
            const r = this.raw[i];
            let cls = r.cls;
            if (cls !== 'silence') {
                // median of talk scores over five seconds
                const w = this.raw.slice(Math.max(0, i - 2), i + 3).filter((x) => x.cls !== 'silence').map((x) => x.talk).sort((a, b) => a - b);
                cls = w[Math.floor(w.length / 2)] > 0.5 ? 'talk' : 'music';
            }
            const last = out[out.length - 1];
            if (last && last.cls === cls && Math.abs(last.t1 - r.t) < 0.01) last.t1 = r.t + 1;
            else out.push({ t0: r.t, t1: r.t + 1, cls });
        }
        this.segments = out;
    }
}
