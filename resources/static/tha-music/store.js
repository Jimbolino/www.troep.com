// Everything the player received, kept in memory as whole frames on the timeline, so it can
// rewind further than Chrome's MediaSource holds (about 10 MB, 7 minutes at 192 kbps).
// One chunk is a run of frames of one codec and one frame length, back to back.

export class FrameStore {
    constructor() {
        this.chunks = []; // { t, codec, frame (seconds per frame), data, offsets (n + 1 byte offsets) }
        this.bytes = 0;
    }

    get start() {
        return this.chunks[0]?.t ?? 0;
    }

    get end() {
        const c = this.chunks[this.chunks.length - 1];
        return c ? c.t + this.count(c) * c.frame : 0;
    }

    count(c) {
        return c.offsets.length - 1;
    }

    /** Frames that follow each other on the timeline; frames[0].t is where they start. */
    add(frames) {
        let run = [];
        const flush = () => {
            if (!run.length) return;
            const size = run.reduce((a, f) => a + f.data.length, 0);
            const data = new Uint8Array(size);
            const offsets = new Uint32Array(run.length + 1);
            let o = 0;
            run.forEach((f, i) => {
                offsets[i] = o;
                data.set(f.data, o);
                o += f.data.length;
            });
            offsets[run.length] = o;
            this.chunks.push({ t: run[0].t, codec: run[0].codec, frame: run[0].duration, data, offsets });
            this.bytes += size;
            run = [];
        };
        for (const f of frames) {
            if (run.length && (run[0].codec !== f.codec || Math.abs(run[0].duration - f.duration) > 1e-9)) flush();
            run.push(f);
        }
        flush();
    }

    /** The chunk holding time t, or the first one after it. */
    find(t) {
        let lo = 0;
        let hi = this.chunks.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const c = this.chunks[mid];
            if (c.t + this.count(c) * c.frame <= t + 1e-6) lo = mid + 1;
            else hi = mid;
        }
        return lo < this.chunks.length ? lo : -1;
    }

    /** Start of the frame playing at time t: where an append for t has to begin. */
    frameStart(t) {
        const i = this.find(t);
        if (i < 0) return this.end;
        const c = this.chunks[i];
        const k = Math.max(0, Math.floor((t - c.t) / c.frame + 1e-6));
        return c.t + k * c.frame;
    }

    /**
     * Bytes from time `from` towards `to`, at most `max` bytes and one codec: { at, end, codec, data }.
     * `from` must be a frame start (as returned by frameStart or an earlier piece's end).
     */
    piece(from, to, max = 1 << 20) {
        const i = this.find(from);
        if (i < 0) return null;
        const c = this.chunks[i];
        const n = this.count(c);
        const k = Math.max(0, Math.round((Math.max(from, c.t) - c.t) / c.frame));
        if (k >= n) return null;
        let j = Math.min(n, Math.max(k + 1, Math.ceil((to - c.t) / c.frame - 1e-6)));
        while (j > k + 1 && c.offsets[j] - c.offsets[k] > max) j = k + Math.max(1, Math.floor((j - k) / 2));
        return { at: c.t + k * c.frame, end: c.t + j * c.frame, codec: c.codec, data: c.data.subarray(c.offsets[k], c.offsets[j]) };
    }

    /** Forget everything after time t (a splice replaces it); returns the new end, on a frame edge. */
    truncate(t) {
        while (this.chunks.length && this.chunks[this.chunks.length - 1].t >= t - 1e-6) {
            this.bytes -= this.chunks.pop().data.length;
        }
        const c = this.chunks[this.chunks.length - 1];
        if (c) {
            const keep = Math.min(this.count(c), Math.max(0, Math.round((t - c.t) / c.frame)));
            if (keep < this.count(c)) {
                const cut = c.offsets[keep];
                this.bytes -= c.data.length - cut;
                c.data = c.data.slice(0, cut);
                c.offsets = c.offsets.slice(0, keep + 1);
            }
            if (!this.count(c)) this.chunks.pop();
        }
        return this.end;
    }

    /** Forget whole chunks that end before time t. */
    dropBefore(t) {
        while (this.chunks.length > 1) {
            const c = this.chunks[0];
            if (c.t + this.count(c) * c.frame > t) break;
            this.bytes -= c.data.length;
            this.chunks.shift();
        }
    }

    clear() {
        this.chunks = [];
        this.bytes = 0;
    }
}
