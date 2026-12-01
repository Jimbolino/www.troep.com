// The radio player: every frame a stream source delivers goes into an in-memory store on one
// timeline; MediaSource only gets a window of it around the playhead. A buffer target is held with
// tiny playback-speed changes, song titles sit on the timeline, talk detection runs on what is
// buffered, and bitrate switches are spliced in where both streams carry the same audio.

import { Classifier, PcmTap, RATE, align } from './analysis.js';
import { Throttle, makeSource } from './sources.js';
import { FrameStore } from './store.js';

const MIME = { mp3: 'audio/mpeg', aac: 'audio/aac' };
const FAST = 3; // fast-forward speed while held
const SKIP_MARGIN = 2; // seconds kept ahead when a skip jumps to the end of the buffer
export const MAX_AHEAD = 60 * 60; // a paused stream keeps recording up to an hour ahead (timeshift)
// Chrome's MediaSource takes about 10 MB of audio (7.3 min at 192 kbps, measured), ahead and
// behind together, so it only gets this window; the store holds the rest
const MSE_BEHIND = 30;
const MSE_AHEAD = 120; // 4.8 MB at 320 kbps
const PCM_KEEP = 150; // seconds of the 8 kHz analysis copy: 1.9 MB a minute whatever the bitrate
const MAX_STORE_BYTES = 400e6; // a backstop: two hours at 320 kbps is 288 MB
const SWITCH_TIMEOUT = 30_000;

function frameAt(frames, delta, s) {
    // the frame of a candidate source that starts closest to timeline time s
    let best = -1;
    let bestError = Infinity;
    for (let i = 0; i < frames.length; i++) {
        const error = Math.abs(delta + frames[i].t - s);
        if (error < bestError) {
            best = i;
            bestError = error;
        }
    }
    return best;
}

export class Player extends EventTarget {
    constructor(audio, { relay = null } = {}) {
        super();
        this.audio = audio;
        this.relay = relay;
        this.throttle = new Throttle();
        // settings
        this.target = 600; // buffer seconds
        this.waitForFull = false; // start at once and grow the buffer while playing, or wait for the target
        this.speedMode = 'auto'; // or 'manual'
        this.manualRate = 1;
        this.maxAdjust = 0.05; // auto speed stays within ±5%
        this.talkMode = 'skip-play'; // 'play', 'mute', 'skip' or 'skip-play'
        this.minTalk = 6; // shorter talk (a station ID, a name over an intro) plays on
        this.talkBias = 0; // talk detection: below 0 stricter, above 0 catches more talk under music
        this.talkOverride = null; // a talk block the user chose to hear by seeking into it
        this.ff = false;
        this.talkMuted = false; // muted by us, not by the user
        this.talkState = '';
        this.quality = 'auto'; // or a variant index
        this.rewind = 60 * 60; // seconds kept behind the playhead to go back to
        this.audio.preservesPitch = true; // keep pitch by default; untick it to resample instead

        this.log = [];
        this.timer = null;
        audio.addEventListener('waiting', () => this.note('waiting for data'));
        // the media element keeps sending these when Chrome slows the timers of a muted
        // background tab, so a mute ends on time
        audio.addEventListener('timeupdate', () => {
            if (this.timer) this.talk();
        });
        audio.addEventListener('error', () => this.note(`audio error: ${audio.error?.message ?? audio.error?.code}`));
    }

    note(text) {
        const at = new Date().toTimeString().slice(0, 8);
        this.log.unshift(`${at} ${text}`);
        this.log.length = Math.min(this.log.length, 60);
    }

    // ---- lifecycle -------------------------------------------------------------------

    async play(station, variants, index = null) {
        this.stop();
        this.station = station;
        this.variants = variants;
        this.titles = []; // { m, title }
        this.splices = []; // { m, from, to, how }
        this.queuedEnd = 0; // timeline seconds after the last frame received
        this.store = new FrameStore();
        this.win = { start: 0, end: 0 }; // the part of the timeline handed to MediaSource
        this.ops = [];
        this.mime = null;
        this.sb = null;
        this.sbEnd = null; // where MediaSource puts the next append unless told otherwise
        this.state = 'buffering';
        this.startNeed = this.startThreshold();
        this.paused = false;
        this.switching = null;
        this.history = []; // { at, end } of the active source, for starvation checks
        this.levels = []; // { at, buffer } every tick, for the buffer's low point
        this.gaps = []; // { at, gap } between deliveries of the active source
        this.lastArrival = 0;
        this.attempts = 0;
        clearTimeout(this.recoverTimer);
        this.lastSwitch = performance.now();
        this.goodSince = performance.now();
        this.burstUntil = performance.now() + 20000;
        this.tap = new PcmTap({ keep: PCM_KEEP });
        this.classifier = new Classifier(this.tap, this.talkBias);
        this.talkOverride = null;
        this.ff = false;
        // judge each second as it is decoded: an HLS stream can bring minutes at once, more than
        // the analysis copy keeps
        this.tap.onData = () => this.classifier.update(false);

        this.ms = new MediaSource();
        this.audio.src = URL.createObjectURL(this.ms);
        await new Promise((resolve) => this.ms.addEventListener('sourceopen', resolve, { once: true }));
        // live, with seeking allowed anywhere: MediaSource only holds a window of the store, and
        // Chrome clamps a seek to what it thinks the media's length is
        this.ms.duration = Infinity;
        this.ms.setLiveSeekableRange(0, 1e7);
        this.audio.preservesPitch = this.audio.preservesPitch ?? true;

        const start = index ?? this.pick();
        this.current = start;
        this.active = this.open(this.variants[start], { behind: this.target + 2 });
        this.active.role = 'active';
        this.note(`play ${station.name}: ${this.label(this.variants[start])}`);
        this.timer = setInterval(() => this.tick(), 200);
    }

    stop() {
        clearInterval(this.timer);
        clearTimeout(this.recoverTimer);
        this.timer = null;
        this.active?.stop();
        this.switching?.source.stop();
        this.switching?.tap.close();
        this.tap?.close();
        this.store?.clear();
        this.active = null;
        this.switching = null;
        if (this.audio.src) {
            this.audio.pause();
            URL.revokeObjectURL(this.audio.src);
            this.audio.removeAttribute('src');
            this.audio.load();
        }
        this.state = 'stopped';
    }

    pause() {
        // a live pause keeps recording: the buffer grows until MAX_AHEAD (timeshift)
        this.paused = true;
        this.audio.pause();
    }

    resume() {
        this.paused = false;
        if (this.state === 'playing') this.audio.play().catch(() => {});
    }

    label(v) {
        return `${v.codec} ${v.kbps ?? '?'}kbps${v.hls ? ' HLS' : ''}${v.backup ? ' backup' : ''}${v.signed ? ' (signed)' : ''}`;
    }

    open(variant, { behind = 0 } = {}) {
        const source = makeSource(variant, {
            relay: this.relay,
            throttle: this.throttle,
            behind,
            // the active stream fills to the target plus a segment; a candidate catches up freely
            room: () => (source !== this.active ? Infinity : (this.paused ? MAX_AHEAD : this.target + Math.max(3, source.segmentDuration ?? 0)) - this.bufferAhead),
        });
        source.variant = variant;
        source.offset = null; // timeline time = local time + offset
        source.onFrames = (frames) => this.frames(source, frames);
        source.onMeta = (meta) => this.meta(source, meta);
        source.onInfo = (info) => this.note(`${source === this.active ? '' : 'candidate '}${info.name ? `"${info.name}" ` : ''}${info.relayed ? 'via relay' : 'direct'}${info.metaint ? `, titles every ${info.metaint} bytes` : ''}`);
        source.onError = (error) => this.failed(source, error);
        source.start();
        return source;
    }

    // ---- timeline ----------------------------------------------------------------------

    get bufferAhead() {
        return this.queuedEnd - this.audio.currentTime;
    }

    frames(source, frames) {
        if (source === this.active) {
            this.append(source, frames);
            const at = performance.now();
            if (this.lastArrival) this.gaps.push({ at, gap: at - this.lastArrival });
            this.lastArrival = at;
            while (this.gaps.length && this.gaps[0].at < at - 30000) this.gaps.shift();
            this.history.push({ at: performance.now(), end: source.end });
            while (this.history.length && this.history[0].at < performance.now() - 15000) this.history.shift();
        } else if (this.switching?.source === source) {
            this.switching.frames.push(...frames);
            this.switching.tap.push(frames);
            while (this.switching.frames.length && this.switching.frames[0].t < source.end - 150) this.switching.frames.shift();
        }
    }

    append(source, frames) {
        if (source.frozen) return;
        if (source.offset === null) source.offset = this.queuedEnd - frames[0].t;
        const out = [];
        for (const f of frames) {
            const m = source.offset + f.t;
            if (m < this.queuedEnd - f.duration / 2) continue; // already on the timeline
            if (m > this.queuedEnd + Math.max(0.05, f.duration)) {
                this.note(`gap of ${(m - this.queuedEnd).toFixed(2)}s closed`);
                source.offset -= m - this.queuedEnd;
            }
            out.push({ ...f, t: this.queuedEnd });
            this.queuedEnd += f.duration;
        }
        if (!out.length) return;
        this.tap.push(out);
        this.store.add(out);
        this.feed();
    }

    /**
     * Keep MediaSource filled from the store: up to MSE_AHEAD past the playhead, and drop what is
     * more than MSE_BEHIND behind it (the store still has it).
     */
    feed() {
        if (!this.store || !this.ms || this.ms.readyState !== 'open') return;
        const now = this.audio.currentTime;
        const want = Math.min(this.store.end, Math.max(now, this.win.start) + MSE_AHEAD);
        for (let guard = 0; this.win.end < want - 1e-6 && guard < 64; guard++) {
            const piece = this.store.piece(this.win.end, want);
            if (!piece) break;
            this.ops.push({ type: 'append', at: piece.at, end: piece.end, codec: piece.codec, data: piece.data });
            this.win.end = piece.end;
        }
        if (now - this.win.start > MSE_BEHIND + 10 && !this.ops.some((o) => o.type === 'remove')) {
            const to = now - MSE_BEHIND;
            this.ops.push({ type: 'remove', from: this.win.start, to });
            this.win.start = to;
        }
        this.pump();
    }

    /** Go to timeline time t; outside the MediaSource window that means refilling it from the store. */
    seekTo(t) {
        const to = Math.max(this.store.start, Math.min(this.queuedEnd - 0.05, t));
        if (to < this.win.start + 0.05 || to > this.win.end - 0.05) {
            this.ops = this.ops.filter((o) => o.type !== 'append' && o.type !== 'remove');
            this.ops.push({ type: 'remove', from: 0, to: Infinity });
            const start = this.store.frameStart(to);
            this.win = { start, end: start };
        }
        this.audio.currentTime = to;
        this.levels = []; // a jump changes the buffer at once: start the low point afresh
        this.feed();
        return to;
    }

    pump() {
        if (!this.ms || this.ms.readyState !== 'open') return;
        if (this.sb?.updating || !this.ops.length) return;
        const op = this.ops[0];
        try {
            if (op.type === 'append') {
                const mime = MIME[op.codec];
                if (!this.sb) {
                    this.sb = this.ms.addSourceBuffer(mime);
                    this.sb.mode = 'sequence';
                    this.sb.addEventListener('updateend', () => this.pump());
                    this.sb.addEventListener('error', () => this.note('SourceBuffer error'));
                    this.mime = mime;
                } else if (mime !== this.mime) {
                    this.sb.changeType(mime);
                    this.mime = mime;
                    this.note(`codec now ${op.codec}`);
                }
                // appends say where they go: after a seek or a splice that is not where the last one ended
                if (this.sbEnd === null || Math.abs(this.sbEnd - op.at) > 0.001) this.sb.timestampOffset = op.at;
                this.sb.appendBuffer(op.data);
                this.sbEnd = op.end;
            } else if (op.type === 'remove') {
                if (!this.sb || !(op.to > op.from)) {
                    this.ops.shift();
                    this.pump();
                    return;
                }
                this.sb.remove(op.from, op.to);
            }
            this.ops.shift();
            if (!this.sb) this.pump();
        } catch (error) {
            if (error.name === 'QuotaExceededError') {
                // full: drop more of what was played and try again
                const t = this.audio.currentTime;
                if (this.sb && t - this.win.start > 2) {
                    this.ops.unshift({ type: 'remove', from: this.win.start, to: t - 1 });
                    this.win.start = t - 1;
                }
                this.note('MediaSource full, dropping played audio from it');
                setTimeout(() => this.pump(), 50);
            } else {
                this.ops.shift();
                this.note(`MSE ${op.type}: ${error.message}`);
                this.pump();
            }
        }
    }

    meta(source, { t, title }) {
        if (source === this.active) {
            this.titles.push({ m: source.offset === null ? this.queuedEnd : source.offset + t, title });
        } else if (this.switching?.source === source) {
            this.switching.titles.push({ t, title });
        }
        while (this.titles.length > 1 && this.titles[1].m < this.store.start) this.titles.shift();
    }

    get title() {
        const now = this.audio.currentTime;
        let current = '';
        for (const x of this.titles) if (x.m <= now + 0.05) current = x.title;
        return current;
    }

    // ---- the 5 Hz control loop -----------------------------------------------------------

    tick() {
        if (!this.active && !this.switching) return;
        const buffer = this.bufferAhead;
        const playing = !this.audio.paused;

        // start, or restart after running dry
        if (this.state === 'buffering' && !this.paused && buffer >= Math.min(this.startNeed, MAX_AHEAD - 5)) {
            this.state = 'playing';
            this.audio.play().catch((e) => this.note(`play: ${e.message}`));
            this.note(`playing with ${this.bufferAhead.toFixed(1)}s buffered`);
        } else if (this.state === 'playing' && buffer < 0.15 && !this.switching?.holding) {
            this.state = 'buffering';
            this.startNeed = this.startThreshold(3);
            this.audio.pause();
            this.note('ran dry, buffering');
            // running dry overrides the wait between switches
            this.lastSwitch = 0;
        }

        // servers send a burst of older audio on connect, sometimes for many seconds: play from
        // the target, not from the start of the burst
        const icecast = this.active && this.active.window === undefined; // HLS starts where it should
        if (icecast && this.state === 'playing' && performance.now() < this.burstUntil && this.bufferAhead > this.target + 1) {
            const skip = this.bufferAhead - this.target;
            this.seekTo(this.queuedEnd - this.target);
            this.note(`skipped ${skip.toFixed(1)}s of the connect burst`);
        }

        // speed: fast-forward while held, else hold the buffer at its target, or what the user set
        if (this.ff && this.bufferAhead < 1) this.fastForward(false);
        let rate = this.manualRate;
        if (this.ff) {
            rate = FAST;
        } else if (this.speedMode === 'auto') {
            // only ever slower: grow the buffer to its target, never chase live. Steer on its low
            // point, not on every chunk that lands, or the speed flips back and forth with them.
            const short = this.target - this.lowPoint();
            rate = short > 0.25 ? 1 - this.maxAdjust * Math.min(1, short / 5) : 1;
        }
        if (Math.abs(this.audio.playbackRate - rate) > 1e-6) this.audio.playbackRate = rate;

        // keep paused timeshift within MAX_AHEAD
        if (buffer > MAX_AHEAD && playing) this.seekTo(this.queuedEnd - MAX_AHEAD + 5);

        this.talk();
        this.trim();
        this.classifier.update(true);
        if (this.switching) this.progressSwitch();
        else this.adapt();
        this.dispatchEvent(new Event('update'));
    }

    /**
     * The buffer just before the next delivery: its lowest point over twice the longest gap
     * between deliveries lately (HLS segments, network reads), at least 3 s and at most 20 s.
     */
    lowPoint() {
        const now = performance.now();
        this.levels.push({ at: now, buffer: this.bufferAhead });
        while (this.levels.length && this.levels[0].at < now - 30000) this.levels.shift();
        const gap = this.gaps.reduce((a, g) => Math.max(a, g.gap), 0);
        const span = Math.min(20000, Math.max(3000, 2 * gap));
        let low = Infinity;
        for (const l of this.levels) if (l.at >= now - span && l.buffer < low) low = l.buffer;
        this.low = low;
        return low;
    }

    /** Skip back or forward within what is buffered; `say` logs how far it got. */
    seekBy(seconds, say = false) {
        if (!this.store?.chunks.length) return 0;
        const from = this.audio.currentTime;
        const to = Math.max(this.store.start + 0.05, Math.min(this.queuedEnd - 0.5, from + seconds));
        const moved = to - from;
        if (say) {
            const short = Math.abs(moved) < Math.abs(seconds) - 0.5;
            const limit = seconds > 0 ? 'the end of the buffer: a bigger buffer gives more room' : 'the oldest audio still kept';
            this.note(`${seconds > 0 ? 'forward' : 'back'} ${Math.abs(moved).toFixed(1)}s${short ? ` (stopped at ${limit})` : ''}`);
        }
        if (Math.abs(moved) < 0.05) return 0;
        this.seekTo(to);
        this.burstUntil = 0; // don't let the connect-burst rule undo a step back
        // a talk block you step into on purpose plays, whatever the talk setting
        this.talkOverride = this.talkBlocks().find((x) => x.t0 <= to && to < x.t1 + 1)?.t0 ?? null;
        this.overrideWhy = null;
        return to - from;
    }

    /** Back to the buffer target (as close to live as the target allows). */
    toLive() {
        const moved = this.seekBy(this.queuedEnd - this.target - this.audio.currentTime);
        if (moved) this.note(`jumped ${moved.toFixed(1)}s to ${this.target}s behind live`);
    }

    fastForward(on) {
        if (on === this.ff) return;
        this.ff = on;
        if (on) {
            // pitch kept while fast, so voices stay recognisable
            this.pitchBefore = this.audio.preservesPitch;
            this.audio.preservesPitch = true;
            this.ffFrom = this.audio.currentTime;
        } else {
            this.audio.preservesPitch = this.pitchBefore ?? true;
            this.note(`fast-forwarded ${(this.audio.currentTime - this.ffFrom).toFixed(1)}s`);
            this.talkOverride = this.talkBlocks().find((x) => x.t0 <= this.audio.currentTime && this.audio.currentTime < x.t1 + 1)?.t0 ?? null;
            this.overrideWhy = null;
        }
        this.tick();
    }

    setTalkBias(bias) {
        this.talkBias = bias;
        this.classifier?.setBias(bias);
    }

    setTarget(seconds) {
        const old = this.target;
        this.target = seconds;
        if (this.state === 'buffering') this.startNeed = this.startThreshold();
        // a smaller buffer: jump towards live right away instead of speeding up for minutes
        if (seconds < old && this.bufferAhead > seconds + 1 && this.state === 'playing') {
            const jump = this.bufferAhead - seconds;
            this.seekTo(this.queuedEnd - seconds);
            this.note(`jumped ${jump.toFixed(1)}s closer to live`);
        }
    }

    /**
     * Seconds of audio needed before playing. Without waiting for the target that is a second:
     * Icecast servers send their first 20-30 s at once and the rest in real time, so waiting for
     * a big target means waiting in real time. The speed control grows the buffer while playing.
     */
    startThreshold(soon = 1) {
        return Math.max(0.5, Math.min(this.target, this.waitForFull ? this.target : soon));
    }

    setWaitForFull(on) {
        this.waitForFull = on;
        if (this.state === 'buffering') this.startNeed = this.startThreshold();
    }

    fillNow() {
        // stop and wait until the buffer reaches its target
        if (this.state === 'playing') {
            this.state = 'buffering';
            this.startNeed = this.target;
            this.audio.pause();
            this.note(`filling the buffer to ${this.target}s`);
        }
    }

    /**
     * Talk blocks: talk seconds joined across gaps under 2 s (a jingle, a breath at a second's
     * edge). `open` means the talk still runs at the last settled second, so its end isn't known.
     */
    talkBlocks() {
        const settled = this.classifier.settled;
        const blocks = [];
        for (const s of this.classifier.segments) {
            if (s.t0 >= settled) break;
            const t1 = Math.min(s.t1, settled);
            const last = blocks[blocks.length - 1];
            if (s.cls === 'talk') {
                if (last && s.t0 - last.t1 < 2) last.t1 = t1;
                else blocks.push({ t0: s.t0, t1 });
            }
        }
        for (const b of blocks) b.open = b.t1 >= settled;
        return blocks;
    }

    setTalk(state, mute) {
        this.talkState = state;
        if (mute && !this.audio.muted) {
            this.audio.muted = true;
            this.talkMuted = true;
        } else if (!mute && this.talkMuted) {
            this.audio.muted = false;
            this.talkMuted = false;
        }
    }

    talk() {
        const now = this.audio.currentTime;
        if (this.talkMode === 'play' || this.state !== 'playing') {
            this.setTalk('', false);
            return;
        }
        // too close to the newest audio to judge: keep whatever was decided
        if (now >= this.classifier.settled) return;
        const block = this.talkBlocks().find((b) => b.t0 <= now && now < b.t1 + (b.open ? 1 : 0));
        if (!block) {
            this.setTalk('', false);
            return;
        }
        if (block.t0 === this.talkOverride) {
            this.setTalk(this.overrideWhy ?? 'playing: you went here yourself', false);
            return;
        }
        const length = block.t1 - block.t0;
        if (!block.open && length < this.minTalk) {
            this.setTalk(`${Math.round(length)}s, shorter than ${this.minTalk}s`, false);
            return;
        }
        const skipping = this.talkMode === 'skip' || this.talkMode === 'skip-play';
        if (skipping && !block.open && block.t1 < this.queuedEnd - 1) {
            // the end is known and music follows inside the buffer: jump there
            this.seekTo(block.t1 + 0.05);
            this.note(`skipped ${Math.round(block.t1 - now)}s of talk`);
            this.setTalk('', false);
            return;
        }
        if (this.talkMode === 'skip-play') {
            // end not in the buffer yet: jump as far as the buffer goes and listen from there.
            // A jump costs buffer, so only for talk that has lasted the minimum length.
            if (length < this.minTalk) {
                this.setTalk(`${Math.round(length)}s so far, skipping from ${this.minTalk}s`, false);
                return;
            }
            const to = this.queuedEnd - SKIP_MARGIN;
            if (to - now > 1) {
                this.seekTo(to);
                this.note(`skipped ${Math.round(to - now)}s of talk, as far as the buffer goes`);
            }
            this.talkOverride = block.t0;
            this.overrideWhy = 'playing: skipped as far as the buffer went';
            this.setTalk(this.overrideWhy, false);
            return;
        }
        // a talk block that only just started may be one odd second: give it two
        if (block.open && length < Math.min(2, this.minTalk)) {
            this.setTalk('', false);
            return;
        }
        // still running (or nothing after it yet): mute until it ends or can be skipped
        this.setTalk(this.talkMode === 'skip' ? 'muted until its end is in the buffer' : 'muted', true);
    }

    /** The store keeps `rewind` seconds behind the playhead; titles and talk labels go with it. */
    trim() {
        const now = this.audio.currentTime;
        this.store.dropBefore(now - this.rewind);
        while (this.store.bytes > MAX_STORE_BYTES && this.store.start < now - 60) this.store.dropBefore(this.store.start + 60);
        this.classifier.forget(this.store.start);
        while (this.titles.length > 1 && this.titles[1].m < this.store.start) this.titles.shift();
        this.feed();
    }

    // ---- bitrate ----------------------------------------------------------------------

    /** Best guess of the line's speed in kbps, from Chrome and from our own downloads. */
    get bandwidth() {
        const guesses = [];
        const c = navigator.connection;
        if (c?.downlink) guesses.push(c.downlink * 1000);
        if (this.throttle.kbps) guesses.push(this.throttle.kbps);
        const recent = [this.active, this.switching?.source].flatMap((s) => s?.rates ?? []).filter((r) => r.at > performance.now() - 60000);
        if (recent.length) guesses.push(recent.reduce((a, r) => a + r.kbps, 0) / recent.length);
        return guesses.length ? Math.min(...guesses) : Infinity;
    }

    /**
     * What the line delivers of the active stream, in kbps, or Infinity when it keeps up. Icecast
     * sends in real time, so falling behind real time is the signal; HLS fetches whole segments,
     * so their download speed is.
     */
    get capacity() {
        const a = this.active;
        const kbps = this.variants?.[this.current]?.kbps ?? 128;
        if (!a) return Infinity;
        if (a.window !== undefined) {
            // the last segment, or the one coming in now if that is slower
            const last = a.rates.filter((x) => x.at > performance.now() - 30000).pop()?.kbps ?? Infinity;
            const speed = Math.min(last, a.current);
            return speed < kbps * 1.2 ? speed : Infinity;
        }
        const arrival = this.arrival;
        return arrival < 0.95 ? kbps * arrival : Infinity;
    }

    /** Audio seconds the active source delivered per second over the last 15 s. */
    get arrival() {
        // up to now, not to the last frame: a stream that stops sending must count as slow
        const h = this.history;
        const now = performance.now();
        if (!h.length || now - h[0].at < 8000) return 1;
        return (h[h.length - 1].end - h[0].end) / ((now - h[0].at) / 1000);
    }

    pick() {
        // the best variant the line can carry with half to spare, never a backup first
        const order = this.variants.map((v, i) => ({ v, i })).filter((x) => !x.v.backup && !x.v.video).sort((a, b) => (b.v.kbps ?? 128) - (a.v.kbps ?? 128));
        const bw = this.bandwidth;
        return (order.find((x) => (x.v.kbps ?? 128) * 1.5 <= bw) ?? order[order.length - 1] ?? { i: 0 }).i;
    }

    adapt() {
        if (this.quality !== 'auto') {
            if (this.quality !== this.current && performance.now() - this.lastSwitch > 3000) this.switchTo(this.quality, 'chosen');
            return;
        }
        const now = performance.now();
        if (now - this.lastSwitch < 10000) return;
        const v = this.variants[this.current];
        const capacity = this.capacity;
        if (Number.isFinite(capacity)) {
            // the line can't keep up: drop to what it delivers, with room to spare
            const lower = this.variants.map((x, i) => ({ x, i })).filter((o) => !o.x.backup && !o.x.video && (o.x.kbps ?? 128) < (v.kbps ?? 128)).sort((a, b) => (b.x.kbps ?? 128) - (a.x.kbps ?? 128));
            const to = lower.find((o) => (o.x.kbps ?? 128) * 1.25 <= capacity) ?? lower[lower.length - 1];
            if (to) {
                this.switchTo(to.i, `line delivers ${Math.round(capacity)} kbps of this ${v.kbps ?? '?'} kbps stream`);
                return;
            }
        }
        // capacity is finite below 95% arrival, so this is: the line keeps up and there is buffer
        if (!Number.isFinite(capacity) && this.bufferAhead >= Math.min(this.target, 3)) {
            const best = this.pick();
            if ((this.variants[best].kbps ?? 128) > (v.kbps ?? 128) && now - this.goodSince > 20000) {
                this.switchTo(best, `line carries ${Math.round(this.bandwidth)} kbps`);
            }
        } else {
            this.goodSince = now;
        }
    }

    switchTo(index, reason) {
        if (this.switching || index === this.current || !this.variants[index]) return;
        const from = this.variants[this.current];
        const to = this.variants[index];
        const down = (to.kbps ?? 128) < (from.kbps ?? 128) && reason !== 'chosen';
        this.lastSwitch = performance.now();
        this.note(`switching ${this.label(from)} → ${this.label(to)} (${reason})`);
        const tap = new PcmTap({ keep: 150 });
        // HLS can start back in time: far enough to overlap what is buffered
        const source = this.open(to, { behind: Math.max(this.bufferAhead + 15, 30) });
        source.role = 'candidate';
        this.switching = { index, source, tap, frames: [], titles: [], started: performance.now(), tries: 0, delta: null, down, reason };
        // on a line that is too slow, both streams at once only makes it worse
        if (down) this.freeze();
    }

    freeze() {
        if (this.active && !this.active.frozen) {
            this.active.frozen = true;
            this.active.stop();
        }
    }

    progressSwitch() {
        const sw = this.switching;
        const age = performance.now() - sw.started;
        if (sw.delta === null) {
            sw.delta = this.locate(sw);
            if (sw.delta === null) {
                if (age < SWITCH_TIMEOUT) return;
                // no match (silence, another feed): continue right where the timeline ends
                if (!sw.frames.length) {
                    if (age > SWITCH_TIMEOUT * 2) this.abandonSwitch('no audio from the new stream');
                    return;
                }
                this.note('could not line the streams up, switching hard');
                this.splice(sw.frames[0].t, 0, 'hard');
                return;
            }
        }
        const delta = sw.delta;
        const first = sw.frames[0];
        if (!first) return;
        const startM = delta + first.t;
        const coverM = delta + sw.source.end;
        if (startM > this.queuedEnd + 0.05) {
            // the new stream is ahead: let the old one fill the gap, if it still can
            if (!this.active?.frozen && age < SWITCH_TIMEOUT) return;
            this.splice(first.t, delta, `jump +${(startM - this.queuedEnd).toFixed(1)}s`);
        } else if (coverM >= this.queuedEnd) {
            this.splice(this.queuedEnd - delta, delta, 'seamless');
        } else {
            // the new stream lags behind: stop extending the old one so it can catch up
            this.freeze();
            const s = Math.max(this.audio.currentTime + 0.5, startM);
            if (this.bufferAhead < 2 && coverM >= s) {
                // too little buffer to wait: replace the unplayed tail with the new stream's version
                this.note(`replacing ${(this.queuedEnd - s).toFixed(1)}s of buffer to switch now`);
                const cut = this.store.truncate(s);
                this.queuedEnd = cut;
                if (this.win.end > cut) {
                    this.ops.push({ type: 'remove', from: cut, to: Infinity });
                    this.win.end = cut;
                }
                this.tap.truncate(cut);
                this.classifier.truncate(cut);
                this.titles = this.titles.filter((x) => x.m <= cut);
                this.splice(cut - delta, delta, 'seamless (shorter buffer)');
            }
        }
    }

    /** Timeline time minus candidate time, once the two streams are found to carry the same audio. */
    locate(sw) {
        const tap = sw.tap;
        if (tap.end - tap.start < 6 || this.tap.end - this.tap.start < 6) return null;
        if (performance.now() - (sw.lastTry ?? 0) < 1000) return null;
        sw.lastTry = performance.now();
        const tl0 = Math.max(this.tap.start, this.tap.end - 90);
        const timeline = this.tap.range(tl0, this.tap.end);
        const cand = tap.range(tap.start, tap.end);
        const a = align(timeline, tl0, cand, tap.start); // candidate's latest audio inside the timeline
        const b = align(cand, tap.start, timeline, tl0); // timeline's latest audio inside the candidate
        const results = [a, b && { ...b, delta: -b.delta }].filter(Boolean).sort((x, y) => y.confidence - x.confidence);
        const r = results[0];
        sw.tries++;
        if (!r || r.confidence < 0.35) return null;
        // demand the same answer twice in a row
        if (sw.guess !== undefined && Math.abs(sw.guess - r.delta) < 0.03) {
            const lag = this.latency(r.delta);
            this.note(`streams line up: new stream is ${lag > 0 ? 'behind' : 'ahead'} by ${Math.abs(lag).toFixed(2)}s (match ${r.peak.toFixed(2)})`);
            return r.delta;
        }
        sw.guess = r.delta;
        return null;
    }

    latency(delta) {
        // how much later the candidate delivers the same audio than the timeline did
        return this.queuedEnd - (delta + this.switching.source.end);
    }

    splice(fromT, delta, how) {
        const sw = this.switching;
        const i = how === 'hard' ? 0 : frameAt(sw.frames, delta, delta + fromT);
        const old = this.active;
        old?.stop();
        const source = sw.source;
        const at = this.queuedEnd;
        // land that frame exactly on the end of the timeline
        source.offset = at - sw.frames[i].t;
        source.role = 'active';
        this.active = source;
        this.current = sw.index;
        this.history = [];
        // titles: the one playing at the splice, then the new stream's own
        const before = sw.titles.filter((x) => x.t <= sw.frames[i].t);
        if (before.length) this.titles.push({ m: at, title: before[before.length - 1].title });
        for (const x of sw.titles) if (x.t > sw.frames[i].t) this.titles.push({ m: source.offset + x.t, title: x.title });
        this.splices.push({ m: at, from: old?.variant, to: source.variant, how });
        this.attempts = 0;
        this.note(`spliced at ${at.toFixed(2)}s (${how}), ${(at - this.audio.currentTime).toFixed(1)}s ahead of the playhead`);
        const frames = sw.frames.slice(i);
        sw.tap.close();
        this.switching = null;
        this.lastSwitch = performance.now();
        this.goodSince = performance.now();
        this.append(source, frames);
    }

    abandonSwitch(why) {
        this.note(`switch abandoned: ${why}`);
        this.switching.source.stop();
        this.switching.tap.close();
        this.switching = null;
        // the old stream was stopped for this switch (or died): find another way in
        if (this.active?.frozen) this.recover(why);
    }

    reconnect() {
        const v = this.variants[this.current];
        this.note(`reconnecting ${this.label(v)}`);
        const source = this.open(v, { behind: 0 });
        this.switching = { index: this.current, source, tap: new PcmTap({ keep: 150 }), frames: [], titles: [], started: performance.now(), tries: 0, delta: null, down: false, reason: 'reconnect' };
    }

    /**
     * The active stream is gone. Try the same stream twice more, then each other stream of the
     * station once (same bitrate first), waiting longer each time; then stop instead of
     * knocking on a dead server forever.
     */
    recover(why) {
        const kbps = (i) => this.variants[i].kbps ?? 128;
        const now = kbps(this.current);
        const others = this.variants.map((v, i) => i).filter((i) => i !== this.current && !this.variants[i].video)
            .sort((a, b) => (kbps(a) === now ? 0 : 1) - (kbps(b) === now ? 0 : 1) || Math.abs(kbps(a) - now) - Math.abs(kbps(b) - now));
        const plan = [this.current, this.current, ...others];
        this.attempts = (this.attempts ?? 0) + 1;
        if (this.attempts > plan.length) {
            this.state = 'failed';
            this.audio.pause();
            this.note(`gave up: none of this station's ${this.variants.length} streams answer (${why})`);
            return;
        }
        const index = plan[this.attempts - 1];
        const delay = Math.min(16, 2 ** (this.attempts - 1));
        this.note(`${index === this.current ? 'retrying' : 'trying'} ${this.label(this.variants[index])} in ${delay}s (${why})`);
        clearTimeout(this.recoverTimer);
        this.recoverTimer = setTimeout(() => {
            if (!this.timer || this.switching) return;
            if (index === this.current) this.reconnect();
            else this.switchTo(index, 'the stream failed');
        }, delay * 1000);
    }

    failed(source, error) {
        this.note(`${source === this.active ? 'stream' : 'new stream'} failed: ${error.message}`);
        if (source === this.active) {
            // a switch already under way takes over; otherwise find another way in
            if (this.switching) return;
            source.frozen = true;
            this.recover(error.message);
        } else if (this.switching?.source === source) {
            this.abandonSwitch(error.message);
        }
    }

    // ---- for the page ----------------------------------------------------------------

    snapshot() {
        const a = this.active;
        return {
            state: this.paused ? 'paused' : this.state,
            buffer: this.bufferAhead,
            target: this.target,
            startNeed: this.startNeed,
            rate: this.audio.playbackRate,
            low: this.low ?? 0,
            now: this.audio.currentTime,
            queuedEnd: this.queuedEnd,
            title: this.title,
            variant: this.variants?.[this.current],
            current: this.current,
            switching: this.switching && { to: this.variants[this.switching.index], age: (performance.now() - this.switching.started) / 1000, located: this.switching.delta !== null },
            bandwidth: this.bandwidth,
            arrival: this.arrival,
            capacity: this.capacity,
            hls: this.active?.window !== undefined,
            info: a?.info ?? {},
            segments: this.classifier?.segments ?? [],
            splices: this.splices ?? [],
            titles: this.titles ?? [],
            hlsWindow: a?.window ?? 0,
            muted: this.audio.muted,
            talkState: this.talkState,
            talkScore: this.classifier?.raw.find((r) => r.t === Math.floor(this.audio.currentTime))?.talk ?? null,
            ff: this.ff,
            behind: this.store ? this.audio.currentTime - this.store.start : 0,
            kept: this.store?.start ?? 0,
            storeBytes: this.store?.bytes ?? 0,
            window: this.sb?.buffered.length ? this.sb.buffered.end(this.sb.buffered.length - 1) - this.sb.buffered.start(0) : 0,
            rewind: this.rewind,
            pcmRate: RATE,
        };
    }
}
