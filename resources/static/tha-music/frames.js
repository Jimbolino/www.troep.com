// Audio frame parsing: splits radio byte streams into whole mp3 or ADTS-AAC frames, and unpacks
// MPEG-TS and fragmented MP4 HLS segments into ADTS frames. Whole frames are what lets the player
// splice two streams at an exact point and know the duration of everything it has buffered.

const MP3_BITRATES = {
    // [version 1 | 2][layer 1..3]
    '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
export const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export function mp3Header(b, i) {
    if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
    const version = (b[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = 4 - ((b[i + 1] >> 1) & 3); // 1, 2 or 3
    const bitrateIndex = b[i + 2] >> 4;
    const rateIndex = (b[i + 2] >> 2) & 3;
    if (version === 1 || layer === 4 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
    const kbps = MP3_BITRATES[`${version === 3 ? 1 : 2}-${layer}`][bitrateIndex];
    const sampleRate = MP3_RATES[version][rateIndex];
    const padding = (b[i + 2] >> 1) & 1;
    let length;
    let samples;
    if (layer === 1) {
        length = (Math.floor(12000 * kbps / sampleRate) + padding) * 4;
        samples = 384;
    } else {
        samples = layer === 3 && version !== 3 ? 576 : 1152;
        length = Math.floor(samples / 8 * 1000 * kbps / sampleRate) + padding;
    }
    return {
        codec: 'mp3', length, samples, sampleRate, kbps,
        channels: (b[i + 3] >> 6) === 3 ? 1 : 2,
        // frames of one stream share these
        key: (b[i + 1] & 0xfe) << 8 | (b[i + 2] & 0x0c),
    };
}

export function adtsHeader(b, i) {
    if (i + 7 > b.length || b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) return null;
    const profile = (b[i + 2] >> 6) & 3; // audio object type - 1
    const rateIndex = (b[i + 2] >> 2) & 0xf;
    const channelConfig = ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6);
    const length = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
    const headerLength = (b[i + 1] & 1) ? 7 : 9;
    if (rateIndex >= ADTS_RATES.length || length < headerLength) return null;
    return {
        codec: 'aac', length, headerLength, profile, rateIndex, channelConfig,
        samples: 1024 * ((b[i + 6] & 3) + 1),
        sampleRate: ADTS_RATES[rateIndex],
        channels: channelConfig || 2,
        key: (b[i + 1] & 0xf6) << 8 | (b[i + 2] & 0xfd),
    };
}

/** An ADTS header for one raw AAC frame (protection absent, one raw data block). */
export function makeAdts(profile, rateIndex, channelConfig, payloadLength) {
    const length = payloadLength + 7;
    return Uint8Array.of(
        0xff, 0xf1,
        (profile << 6) | (rateIndex << 2) | (channelConfig >> 2),
        ((channelConfig & 3) << 6) | (length >> 11),
        (length >> 3) & 0xff,
        ((length & 7) << 5) | 0x1f,
        0xfc,
    );
}

/** Length of an ID3v2 tag starting at i, or 0. */
export function id3Length(b, i) {
    if (i + 10 > b.length || b[i] !== 0x49 || b[i + 1] !== 0x44 || b[i + 2] !== 0x33) return 0;
    const size = (b[i + 6] << 21) | (b[i + 7] << 14) | (b[i + 8] << 7) | b[i + 9];
    return 10 + size + ((b[i + 5] & 0x10) ? 10 : 0);
}

/** Text frames (TIT2, TPE1, TXXX…) from an ID3v2 tag, for HLS stream titles. */
export function id3Text(b) {
    const out = {};
    const end = Math.min(b.length, id3Length(b, 0));
    let i = 10;
    while (i + 10 <= end) {
        const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
        const size = (b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7];
        if (!/^[A-Z0-9]{4}$/.test(id) || size <= 0) break;
        if (id[0] === 'T') {
            const body = b.subarray(i + 11, i + 10 + size);
            const enc = b[i + 10];
            const text = new TextDecoder(enc === 1 ? 'utf-16' : enc === 2 ? 'utf-16be' : enc === 3 ? 'utf-8' : 'latin1').decode(body).replace(/\0+$/, '');
            out[id] = text;
        }
        i += 10 + size;
    }
    return out;
}

/**
 * Splits a byte stream into whole frames. Skips ID3 tags and resyncs on garbage: a header only
 * counts when the next frame header matches it, which keeps stray 0xFF bytes from breaking sync.
 */
export class FrameSplitter {
    constructor() {
        this.buffer = new Uint8Array(0);
        this.key = null;
        this.parse = null;
        this.skipped = 0;
    }

    push(bytes) {
        const b = this.buffer.length ? concat([this.buffer, bytes]) : bytes;
        const frames = [];
        let i = 0;
        while (i + 10 <= b.length) {
            const tag = id3Length(b, i);
            if (tag) {
                if (i + tag > b.length) break;
                i += tag;
                continue;
            }
            const h = this.header(b, i);
            if (!h) {
                i++;
                this.skipped++;
                continue;
            }
            if (i + h.length > b.length) break;
            if (this.key === null) {
                // first lock: demand a second matching header right behind this one
                if (i + h.length + 4 > b.length) break;
                const next = this.header(b, i + h.length);
                if (!next || next.key !== h.key) {
                    i++;
                    this.skipped++;
                    continue;
                }
                this.key = h.key;
            } else if (h.key !== this.key) {
                // format change (another mount, a commercial insert): accept it once it repeats
                const next = i + h.length + 4 <= b.length ? this.header(b, i + h.length) : null;
                if (!next) break;
                if (next.key !== h.key) {
                    i++;
                    this.skipped++;
                    continue;
                }
                this.key = h.key;
            }
            frames.push({ ...h, data: b.slice(i, i + h.length), duration: h.samples / h.sampleRate });
            i += h.length;
        }
        this.buffer = b.slice(i);
        return frames;
    }

    header(b, i) {
        if (this.parse) return this.parse(b, i);
        const a = adtsHeader(b, i);
        if (a) {
            const next = adtsHeader(b, i + a.length);
            if (next && next.key === a.key) {
                this.parse = adtsHeader;
                return a;
            }
        }
        const m = mp3Header(b, i);
        if (m) {
            const next = mp3Header(b, i + m.length);
            if (next && next.key === m.key) {
                this.parse = mp3Header;
                return m;
            }
        }
        return null;
    }
}

export function concat(parts) {
    let length = 0;
    for (const p of parts) length += p.length;
    const out = new Uint8Array(length);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

/** The audio elementary stream (ADTS or mp3 bytes) of one MPEG-TS segment. */
export function demuxTs(b) {
    let pmtPid = -1;
    let audioPid = -1;
    const out = [];
    for (let i = 0; i + 188 <= b.length; i += 188) {
        if (b[i] !== 0x47) {
            // lost sync: find the next packet start
            const next = b.indexOf(0x47, i + 1);
            if (next < 0) break;
            i = next - 188;
            continue;
        }
        const start = (b[i + 1] & 0x40) !== 0;
        const pid = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
        const adaptation = (b[i + 3] >> 4) & 3;
        let p = i + 4;
        if (adaptation === 2) continue;
        if (adaptation === 3) p += 1 + b[p];
        if (p >= i + 188) continue;
        if (pid === 0 && start) {
            p += 1 + b[p]; // pointer field
            const sectionEnd = p + 3 + (((b[p + 1] & 0x0f) << 8) | b[p + 2]) - 4;
            for (let q = p + 8; q + 4 <= sectionEnd; q += 4) {
                const program = (b[q] << 8) | b[q + 1];
                if (program !== 0) pmtPid = ((b[q + 2] & 0x1f) << 8) | b[q + 3];
            }
        } else if (pid === pmtPid && start && audioPid < 0) {
            p += 1 + b[p];
            const sectionEnd = p + 3 + (((b[p + 1] & 0x0f) << 8) | b[p + 2]) - 4;
            let q = p + 12 + (((b[p + 10] & 0x0f) << 8) | b[p + 11]);
            while (q + 5 <= sectionEnd) {
                const type = b[q];
                const esPid = ((b[q + 1] & 0x1f) << 8) | b[q + 2];
                if (type === 0x0f || type === 0x03 || type === 0x04) {
                    audioPid = esPid;
                    break;
                }
                q += 5 + (((b[q + 3] & 0x0f) << 8) | b[q + 4]);
            }
        } else if (pid === audioPid) {
            if (start) p += 9 + b[p + 8]; // PES header
            if (p < i + 188) out.push(b.subarray(p, i + 188));
        }
    }
    return concat(out);
}

function boxes(b, start, end) {
    const out = [];
    for (let i = start; i + 8 <= end;) {
        let size = ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
        const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
        let header = 8;
        if (size === 1) {
            size = Number(new DataView(b.buffer, b.byteOffset + i + 8, 8).getBigUint64(0));
            header = 16;
        } else if (size === 0) {
            size = end - i;
        }
        if (size < header || i + size > end) break;
        out.push({ type, start: i, body: i + header, end: i + size });
        i += size;
    }
    return out;
}

function find(b, box, path) {
    let current = box;
    for (const type of path) {
        current = boxes(b, current.body, current.end).find((x) => x.type === type);
        if (!current) return null;
    }
    return current;
}

/** AAC settings from an fMP4 init segment (moov/…/esds AudioSpecificConfig). */
export function mp4AudioConfig(b) {
    const moov = boxes(b, 0, b.length).find((x) => x.type === 'moov');
    if (!moov) return null;
    for (const trak of boxes(b, moov.body, moov.end).filter((x) => x.type === 'trak')) {
        const stsd = find(b, trak, ['mdia', 'minf', 'stbl', 'stsd']);
        if (!stsd) continue;
        // stsd: version/flags (4) + entry count (4), then sample entries
        const entry = boxes(b, stsd.body + 8, stsd.end)[0];
        if (!entry || entry.type !== 'mp4a') continue;
        // mp4a: 28 bytes of audio sample entry before its child boxes
        const esds = boxes(b, entry.body + 28, entry.end).find((x) => x.type === 'esds');
        if (!esds) continue;
        // walk the descriptors to tag 0x05 (DecoderSpecificInfo)
        for (let i = esds.body + 4; i < esds.end - 2; i++) {
            if (b[i] !== 0x05) continue;
            let j = i + 1;
            let len = 0;
            for (let k = 0; k < 4; k++) {
                len = (len << 7) | (b[j] & 0x7f);
                if (!(b[j++] & 0x80)) break;
            }
            if (len < 2 || j + len > esds.end) continue;
            const objectType = b[j] >> 3;
            const rateIndex = ((b[j] & 7) << 1) | (b[j + 1] >> 7);
            const channelConfig = (b[j + 1] >> 3) & 0xf;
            const timescale = (() => {
                const mdhd = find(b, trak, ['mdia', 'mdhd']);
                if (!mdhd) return 0;
                const v = b[mdhd.body];
                const o = mdhd.body + (v === 1 ? 20 : 12);
                return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
            })();
            // ADTS can only describe AAC main/LC/SSR/LTP; HE-AAC rides on LC with implicit SBR
            return { profile: objectType >= 1 && objectType <= 4 ? objectType - 1 : 1, rateIndex, channelConfig, timescale };
        }
    }
    return null;
}

/** The AAC samples of an fMP4 media segment as ADTS frames. */
export function demuxMp4(b, config) {
    const out = [];
    const top = boxes(b, 0, b.length);
    for (let n = 0; n < top.length; n++) {
        if (top[n].type !== 'moof') continue;
        const moof = top[n];
        for (const traf of boxes(b, moof.body, moof.end).filter((x) => x.type === 'traf')) {
            const tfhd = boxes(b, traf.body, traf.end).find((x) => x.type === 'tfhd');
            let defaultSize = 0;
            let base = moof.start;
            if (tfhd) {
                const flags = (b[tfhd.body + 1] << 16) | (b[tfhd.body + 2] << 8) | b[tfhd.body + 3];
                let o = tfhd.body + 8;
                if (flags & 0x1) {
                    base = Number(new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0));
                    o += 8;
                }
                if (flags & 0x2) o += 4;
                if (flags & 0x8) o += 4;
                if (flags & 0x10) defaultSize = new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0);
            }
            for (const trun of boxes(b, traf.body, traf.end).filter((x) => x.type === 'trun')) {
                const dv = new DataView(b.buffer, b.byteOffset + trun.body, trun.end - trun.body);
                const flags = dv.getUint32(0) & 0xffffff;
                const count = dv.getUint32(4);
                let o = 8;
                let dataOffset = 0;
                if (flags & 0x1) {
                    dataOffset = dv.getInt32(o);
                    o += 4;
                }
                if (flags & 0x4) o += 4;
                let p = base + dataOffset;
                for (let s = 0; s < count; s++) {
                    if (flags & 0x100) o += 4;
                    let size = defaultSize;
                    if (flags & 0x200) {
                        size = dv.getUint32(o);
                        o += 4;
                    }
                    if (flags & 0x400) o += 4;
                    if (flags & 0x800) o += 4;
                    if (p + size > b.length) break;
                    out.push(makeAdts(config.profile, config.rateIndex, config.channelConfig, size), b.subarray(p, p + size));
                    p += size;
                }
            }
        }
    }
    return concat(out);
}
