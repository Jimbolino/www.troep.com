// Stream sources: read an Icecast/Shoutcast stream or an HLS playlist and hand out whole audio
// frames on the source's own clock (seconds since its first frame), plus song titles and download
// statistics. The player decides where those frames land on its timeline.

import { FrameSplitter, concat, demuxMp4, demuxTs, id3Length, id3Text, mp4AudioConfig } from './frames.js';

/** Token bucket shared by all sources, to try the player on a slow connection. */
export class Throttle {
    constructor() {
        this.kbps = 0; // 0 = unlimited
        this.tokens = 0;
        this.last = performance.now();
    }

    set(kbps) {
        this.kbps = kbps;
        this.tokens = 0;
        this.last = performance.now();
    }

    /** Lets `bytes` through at the set speed, in small pieces; onPiece(n) after each one. */
    async take(bytes, signal, onPiece = () => {}) {
        let left = bytes;
        while (left > 0) {
            if (this.kbps <= 0) {
                onPiece(left);
                return;
            }
            const rate = this.kbps * 125; // bytes per second
            const piece = Math.min(left, Math.max(512, Math.round(rate / 10)));
            const now = performance.now();
            this.tokens = Math.min(rate / 4, this.tokens + (now - this.last) / 1000 * rate);
            this.last = now;
            if (this.tokens >= piece) {
                this.tokens -= piece;
                left -= piece;
                onPiece(piece);
            } else {
                await sleep(Math.max(5, (piece - this.tokens) / rate * 1000), signal);
            }
        }
    }
}

export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(signal.reason);
        }, { once: true });
    });
}

class Source {
    constructor(stream, { relay, throttle, room }) {
        this.stream = stream;
        this.relay = relay;
        this.throttle = throttle;
        this.room = room ?? (() => Infinity); // seconds the player still wants
        this.controller = new AbortController();
        this.splitter = new FrameSplitter();
        this.end = 0; // local time after the last frame handed out
        this.bytes = 0;
        this.rates = []; // measured download speeds in kbps (bursts and HLS segments)
        this.info = {};
        this.onFrames = () => {};
        this.onMeta = () => {};
        this.onInfo = () => {};
        this.onError = () => {};
    }

    get signal() {
        return this.controller.signal;
    }

    stop() {
        this.controller.abort(new DOMException('stopped', 'AbortError'));
    }

    relayed(url, meta) {
        return `${this.relay}?${meta ? 'meta=1&' : ''}url=${encodeURIComponent(url)}`;
    }

    emit(bytes) {
        const frames = this.splitter.push(bytes);
        for (const f of frames) {
            f.t = this.end;
            this.end += f.duration;
        }
        if (frames.length) this.onFrames(frames, this);
    }

    measured(kbps) {
        this.rates.push({ at: performance.now(), kbps });
        if (this.rates.length > 20) this.rates.shift();
    }

    async start() {
        try {
            await this.run();
        } catch (error) {
            if (!this.signal.aborted) this.onError(error, this);
        }
    }
}

/** A continuous Icecast/Shoutcast stream, with ICY titles when the relay is there. */
export class IcySource extends Source {
    async run() {
        const meta = Boolean(this.relay);
        const url = this.relay ? this.relayed(this.stream.url, true) : this.stream.url;
        const response = await fetch(url, { signal: this.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const metaint = meta ? Number(response.headers.get('icy-metaint')) || 0 : 0;
        this.info = {
            name: response.headers.get('icy-name') ?? '',
            type: response.headers.get('content-type') ?? '',
            metaint,
            url: response.headers.get('x-final-url') ?? this.stream.url,
            relayed: Boolean(this.relay),
        };
        this.onInfo(this.info, this);

        const reader = response.body.getReader();
        const started = performance.now();
        let burstBytes = 0;
        let audioLeft = metaint; // audio bytes before the next metadata block
        let metaLength = -1; // -1: expecting the length byte
        let metaParts = [];
        let metaGot = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) throw new Error('stream ended');
            await this.throttle.take(value.length, this.signal);
            this.bytes += value.length;
            // whatever arrives in the first second is the server's burst: a speed sample
            if (performance.now() - started < 1000) burstBytes += value.length;
            else if (burstBytes) {
                this.measured(burstBytes * 8 / 1000);
                burstBytes = 0;
            }
            if (!metaint) {
                this.emit(value);
                continue;
            }
            let i = 0;
            while (i < value.length) {
                if (audioLeft > 0) {
                    const n = Math.min(audioLeft, value.length - i);
                    this.emit(value.subarray(i, i + n));
                    audioLeft -= n;
                    i += n;
                } else if (metaLength < 0) {
                    metaLength = value[i++] * 16;
                    metaParts = [];
                    metaGot = 0;
                    if (metaLength === 0) {
                        metaLength = -1;
                        audioLeft = metaint;
                    }
                } else {
                    const n = Math.min(metaLength - metaGot, value.length - i);
                    metaParts.push(value.subarray(i, i + n));
                    metaGot += n;
                    i += n;
                    if (metaGot === metaLength) {
                        this.metadata(concat(metaParts));
                        metaLength = -1;
                        audioLeft = metaint;
                    }
                }
            }
        }
    }

    metadata(bytes) {
        let text = new TextDecoder('utf-8').decode(bytes).replace(/\0+$/, '');
        if (text.includes('�')) text = new TextDecoder('latin1').decode(bytes).replace(/\0+$/, '');
        const title = /StreamTitle='(.*?)';/s.exec(text)?.[1] ?? '';
        // titles belong to the audio after them; frames still in the splitter come first
        this.onMeta({ t: this.end, title, raw: text }, this);
    }
}

function parsePlaylist(text, base) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    const segments = [];
    let target = 6;
    let sequence = 0;
    let duration = 0;
    let map = null;
    let ended = false;
    let pending = null;
    for (const line of lines) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            pending = { bandwidth: Number(/BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0) };
        } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
            target = Number(line.slice(22));
        } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            sequence = Number(line.slice(22));
        } else if (line.startsWith('#EXTINF:')) {
            duration = parseFloat(line.slice(8));
        } else if (line.startsWith('#EXT-X-MAP:')) {
            map = new URL(/URI="([^"]+)"/.exec(line)[1], base).href;
        } else if (line.startsWith('#EXT-X-ENDLIST')) {
            ended = true;
        } else if (line && !line.startsWith('#')) {
            const url = new URL(line.trim(), base).href;
            if (pending) {
                variants.push({ ...pending, url });
                pending = null;
            } else {
                segments.push({ url, duration, sequence: sequence + segments.length });
            }
        }
    }
    return { variants, segments, target, map, ended };
}

/** An HLS stream, started `behind` seconds before the live edge when the server keeps that much. */
export class HlsSource extends Source {
    constructor(stream, options) {
        super(stream, options);
        this.behind = options.behind ?? 0;
        this.window = 0; // seconds of audio the server keeps
    }

    async fetchBytes(url) {
        const t0 = performance.now();
        const response = await this.request(url);
        const reader = response.body.getReader();
        const parts = [];
        let n = 0;
        this.inflight = { t0, n: 0 };
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            await this.throttle.take(value.length, this.signal, (piece) => { this.inflight.n += piece; });
            parts.push(value);
            n += value.length;
        }
        this.inflight = null;
        const seconds = (performance.now() - t0) / 1000;
        this.bytes += n;
        // only segments big enough to say something about the line
        if (n > 30000) this.measured(n * 8 / 1000 / Math.max(seconds, 0.001));
        return concat(parts);
    }

    async request(url) {
        try {
            const r = await fetch(url, { signal: this.signal, cache: 'no-store' });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r;
        } catch (error) {
            // no CORS on this server: go through the relay if there is one
            if (this.signal.aborted || !this.relay || !(error instanceof TypeError)) throw error;
            const r = await fetch(this.relayed(url), { signal: this.signal, cache: 'no-store' });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r;
        }
    }

    /** Speed of the download in progress (kbps), once it has run for two seconds. */
    get current() {
        const f = this.inflight;
        if (!f) return Infinity;
        const seconds = (performance.now() - f.t0) / 1000;
        return seconds < 2 ? Infinity : f.n * 8 / 1000 / seconds;
    }

    async text(url) {
        return new TextDecoder().decode(await this.fetchBytes(url));
    }

    async run() {
        let url = this.stream.url;
        let playlist = parsePlaylist(await this.text(url), url);
        if (playlist.variants.length) {
            // a master playlist: the variant closest to the listed bitrate, else the best
            const want = (this.stream.kbps ?? 1e9) * 1000;
            const v = [...playlist.variants].sort((a, b) => Math.abs(a.bandwidth - want) - Math.abs(b.bandwidth - want))[0];
            url = v.url;
            playlist = parsePlaylist(await this.text(url), url);
        }
        this.info = { url, relayed: false, type: 'hls' };
        this.onInfo(this.info, this);

        let mp4 = null;
        if (playlist.map) mp4 = mp4AudioConfig(await this.fetchBytes(playlist.map));

        // start far enough back to fill the buffer right away, one segment short of the edge
        const segs = playlist.segments;
        this.window = segs.reduce((a, s) => a + s.duration, 0);
        let start = segs.length - 1;
        for (let have = 0; start > 0 && have < this.behind; start--) have += segs[start].duration;
        let next = segs[Math.max(0, start)]?.sequence ?? 0;

        for (;;) {
            const segment = playlist.segments.find((s) => s.sequence === next) ?? (next < (playlist.segments[0]?.sequence ?? 0) ? playlist.segments[0] : null);
            if (segment) {
                // don't run further ahead than the player wants
                while (this.room() <= 0) await sleep(250, this.signal);
                const bytes = await this.fetchBytes(segment.url);
                this.segmentDuration = segment.duration;
                this.segment(bytes, mp4);
                next = segment.sequence + 1;
                continue;
            }
            if (playlist.ended) throw new Error('stream ended');
            await sleep(Math.max(1000, playlist.target * 500), this.signal);
            playlist = parsePlaylist(await this.text(url), url);
            this.window = playlist.segments.reduce((a, s) => a + s.duration, 0);
        }
    }

    segment(bytes, mp4) {
        if (mp4) {
            this.emit(demuxMp4(bytes, mp4));
            return;
        }
        if (bytes[0] === 0x47) {
            this.emit(demuxTs(bytes));
            return;
        }
        if (id3Length(bytes, 0)) {
            const tags = id3Text(bytes);
            const title = tags.TIT2 ? [tags.TPE1, tags.TIT2].filter(Boolean).join(' - ') : '';
            if (title) this.onMeta({ t: this.end, title, raw: JSON.stringify(tags) }, this);
        }
        this.emit(bytes);
    }
}

export function makeSource(stream, options) {
    return stream.hls ? new HlsSource(stream, options) : new IcySource(stream, options);
}
