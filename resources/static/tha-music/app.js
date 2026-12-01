// tha-music.htm: the station table from tha-music.json and the test player on top of it.

import { MAX_AHEAD, Player } from './player.js';

const $ = (id) => document.getElementById(id);
const BUFFER_STEPS = [0, 0.5, 1, 2, 3, 5, 8, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 600, 900, 1200, 1800, 3600];

/** 75 → 1:15, 3725 → 1:02:05 */
function clock(seconds) {
    const t = Math.max(0, Math.round(seconds));
    const h = Math.floor(t / 3600);
    const m = Math.floor(t / 60) % 60;
    const sec = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function duration(seconds) {
    return seconds < 60 ? `${seconds} s` : seconds % 60 ? clock(seconds) : `${seconds / 60} min`;
}
const params = new URLSearchParams(location.search);
// the relay adds CORS and song titles; it only runs next to a local copy for now
const RELAY = params.get('relay') ?? (location.hostname.endsWith('.localhost') || location.hostname === 'localhost' ? 'http://127.0.0.1:8790/' : null);

const player = new Player($('audio'), { relay: RELAY });
window.player = player; // for poking around in the console
let data;
let playing = null; // { station, variants }

function label(s) {
    return `${s.video ? 'aac + video' : s.codec}${s.kbps ? ` ${s.kbps}kbps` : ''}${s.hls ? ' (HLS)' : ''}${s.backup ? ' (backup)' : ''}`;
}

function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') e.className = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v);
    }
    e.append(...children);
    return e;
}

function pop(event) {
    // popup blocked: let the link open the player in a tab instead
    if (window.open(event.currentTarget.href, 'player', 'width=340,height=220')) event.preventDefault();
}

function renderTable() {
    const table = $('stations');
    table.replaceChildren(el('tr', {}, el('td'), el('td', {}, el('b', {}, 'stream')), el('td', {}, el('b', {}, 'player'))));
    for (const section of data.sections) {
        table.append(el('tr', {}, el('th', { colspan: 3 }, section.name)));
        for (const station of section.stations) {
            const streams = el('td');
            station.streams.forEach((s, i) => {
                if (i) streams.append(' · ');
                streams.append(
                    el('button', { class: 'play', title: `play ${label(s)} here`, onclick: () => start(station, i) }, '▶'),
                    el('a', { href: s.url, target: '_blank', class: s.signed ? 'signed' : '' }, label(s)),
                );
            });
            const players = el('td');
            (station.players ?? []).forEach((p, i) => {
                if (i) players.append(' · ');
                players.append(el('a', { href: p.url, target: 'player', onclick: pop }, `play ${label(p)}`));
            });
            table.append(el('tr', { 'data-name': station.name }, el('td', { class: 'name' }, el('a', { href: station.site }, station.name)), streams, players));
        }
    }
}

async function start(station, index) {
    playing = { station, variants: station.streams };
    $('panel').hidden = false;
    $('station').textContent = station.name;
    const q = $('quality');
    q.replaceChildren(el('option', { value: 'auto' }, 'auto'), ...station.streams.map((s, i) => el('option', { value: i }, label(s) + (s.signed ? ' signed' : ''))));
    // a ▶ on one stream means: start there, then let auto take over unless quality is fixed
    q.value = player.quality === 'auto' ? 'auto' : String(index);
    if (player.quality !== 'auto') player.quality = index;
    document.querySelectorAll('tr.now').forEach((r) => r.classList.remove('now'));
    document.querySelector(`tr[data-name="${CSS.escape(station.name)}"]`)?.classList.add('now');
    await player.play(station, station.streams, index);
}

// ---- controls -------------------------------------------------------------------------

function bufferValue() {
    return BUFFER_STEPS[Number($('target').value)];
}

$('target').max = BUFFER_STEPS.length - 1;
$('target').value = BUFFER_STEPS.indexOf(600);
$('target').addEventListener('input', () => {
    $('target-value').textContent = duration(bufferValue());
    player.setTarget(bufferValue());
});
$('target-value').textContent = duration(bufferValue());
$('rewind').addEventListener('change', () => { player.rewind = Number($('rewind').value); });

// the position slider covers everything kept; it seeks when let go, and shows where while dragged
let scrubbing = false;
$('scrub').addEventListener('input', () => {
    scrubbing = true;
    const s = player.snapshot();
    $('scrub-value').textContent = `${clock(s.queuedEnd - Number($('scrub').value))} behind live`;
});
$('scrub').addEventListener('change', () => {
    scrubbing = false;
    const to = Number($('scrub').value);
    const moved = to - player.audio.currentTime;
    player.seekBy(moved);
    player.note(`moved ${moved < 0 ? 'back' : 'forward'} ${clock(Math.abs(moved))}`);
});

$('pause').addEventListener('click', () => (player.paused ? player.resume() : player.pause()));
$('stop').addEventListener('click', () => {
    player.stop();
    $('panel').hidden = true;
    document.querySelectorAll('tr.now').forEach((r) => r.classList.remove('now'));
});
$('fill').addEventListener('click', () => player.fillNow());
$('wait-full').addEventListener('change', () => player.setWaitForFull($('wait-full').checked));
$('live').addEventListener('click', () => player.toLive());

// tap: skip 10 s; hold: rewind in 2 s steps (20× speed) or fast-forward at 3×
const SKIP = 10;
const HOLD_MS = 350;
let rewinding = null;
const transport = {
    back: { tap: () => player.seekBy(-SKIP, true), hold: () => { rewinding = setInterval(() => player.seekBy(-2), 100); }, release: () => { clearInterval(rewinding); rewinding = null; } },
    forward: { tap: () => player.seekBy(SKIP, true), hold: () => player.fastForward(true), release: () => player.fastForward(false) },
};
function holdable(press) {
    let timer = null;
    let held = false;
    return {
        down() {
            if (timer !== null || held) return;
            timer = setTimeout(() => { timer = null; held = true; press.hold(); }, HOLD_MS);
        },
        up() {
            if (held) {
                held = false;
                press.release();
            } else if (timer !== null) {
                clearTimeout(timer);
                timer = null;
                press.tap();
            }
        },
    };
}
for (const [id, press] of [['back', transport.back], ['forward', transport.forward]]) {
    const h = holdable(press);
    const button = $(id);
    button.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        try {
            button.setPointerCapture(e.pointerId); // the release counts even off the button
        } catch {
            // not a live pointer
        }
        h.down();
    });
    button.addEventListener('pointerup', () => h.up());
    button.addEventListener('pointercancel', () => h.up());
    transport[id].keys = h;
}
// keyboard: ← and → work like the buttons, space pauses
document.addEventListener('keydown', (e) => {
    if ($('panel').hidden || (e.target instanceof Element && e.target.closest('input, select, textarea')) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (!e.repeat) transport[e.key === 'ArrowLeft' ? 'back' : 'forward'].keys.down();
    } else if (e.key === ' ') {
        e.preventDefault();
        if (!e.repeat) (player.paused ? player.resume() : player.pause());
    }
});
document.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') transport[e.key === 'ArrowLeft' ? 'back' : 'forward'].keys.up();
});

function setRate(rate) {
    player.speedMode = 'manual';
    player.manualRate = Math.max(0.5, Math.min(2, Math.round(rate * 1000) / 1000));
    $('mode-manual').checked = true;
    $('rate').value = player.manualRate.toFixed(3);
}
for (const [id, d] of [['rate-down10', -0.01], ['rate-down1', -0.001], ['rate-up1', 0.001], ['rate-up10', 0.01]]) {
    $(id).addEventListener('click', () => setRate((player.speedMode === 'manual' ? player.manualRate : player.audio.playbackRate) + d));
}
$('rate').addEventListener('change', () => setRate(Number($('rate').value) || 1));
$('rate-reset').addEventListener('click', () => setRate(1));
$('mode-auto').addEventListener('change', () => { player.speedMode = 'auto'; });
$('mode-manual').addEventListener('change', () => setRate(player.audio.playbackRate));
$('max-adjust').addEventListener('change', () => { player.maxAdjust = Number($('max-adjust').value); });
$('pitch').addEventListener('change', () => { player.audio.preservesPitch = $('pitch').checked; });

$('quality').addEventListener('change', () => {
    player.quality = $('quality').value === 'auto' ? 'auto' : Number($('quality').value);
});
$('talk').addEventListener('change', () => { player.talkMode = $('talk').value; });
$('min-talk').addEventListener('change', () => { player.minTalk = Number($('min-talk').value); });
$('talk-bias').addEventListener('input', () => {
    const v = Number($('talk-bias').value);
    $('talk-bias-value').textContent = v === 0 ? 'normal' : v > 0 ? `+${v}` : String(v);
    player.setTalkBias(v);
});
$('throttle').addEventListener('change', () => {
    player.throttle.set(Number($('throttle').value));
    player.note(`line limited to ${$('throttle').selectedOptions[0].text}`);
});
$('volume').addEventListener('input', () => { player.audio.volume = Number($('volume').value); });

// ---- display --------------------------------------------------------------------------

function kbit(kbps) {
    if (!Number.isFinite(kbps)) return '?';
    return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`;
}

function showConnection() {
    const c = navigator.connection;
    const chrome = c ? `${c.effectiveType ?? '?'}, ~${kbit(c.downlink * 1000)}${c.downlink >= 10 ? ' or more' : ''}, ${c.rtt} ms round trip${c.saveData ? ', data saver on' : ''}` : 'not available in this browser';
    const s = player.state === 'stopped' || !player.active ? null : player.snapshot();
    const measured = s && Number.isFinite(s.bandwidth) ? ` · player's estimate ${kbit(s.bandwidth)}` : '';
    $('net').textContent = `Chrome's connection estimate: ${chrome}${measured}`;
}
navigator.connection?.addEventListener('change', showConnection);

const COLORS = { music: '#5a5', talk: '#e90', silence: '#bbb' };

function draw(s) {
    const canvas = $('timeline');
    const w = canvas.clientWidth;
    const h = canvas.height;
    if (canvas.width !== w) canvas.width = w;
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, w, h);
    // from 30 s back to whichever is further: the buffer end or the target
    const t0 = s.now - 30;
    const t1 = Math.max(s.queuedEnd, s.now + s.target) + 5;
    const x = (t) => (t - t0) / (t1 - t0) * w;
    g.fillStyle = '#eee';
    g.fillRect(0, 10, w, h - 20);
    g.fillStyle = '#e4e4ee';
    g.fillRect(x(Math.max(t0, s.now - s.behind)), 10, x(s.now) - x(Math.max(t0, s.now - s.behind)), h - 20);
    g.fillStyle = '#cde';
    g.fillRect(x(s.now), 10, x(s.queuedEnd) - x(s.now), h - 20);
    for (const seg of s.segments) {
        if (seg.t1 < t0 || seg.t0 > t1) continue;
        g.fillStyle = COLORS[seg.cls];
        g.fillRect(x(seg.t0), h - 18, Math.max(1, x(seg.t1) - x(seg.t0)), 8);
    }
    g.fillStyle = '#36c';
    for (const t of s.titles) if (t.m >= t0 && t.m <= t1) g.fillRect(x(t.m), 10, 2, 10);
    g.fillStyle = '#c3c';
    for (const sp of s.splices) if (sp.m >= t0 && sp.m <= t1) g.fillRect(x(sp.m) - 1, 0, 3, h);
    g.strokeStyle = '#999';
    g.setLineDash([4, 3]);
    g.beginPath();
    g.moveTo(x(s.now + s.target), 0);
    g.lineTo(x(s.now + s.target), h);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#000';
    g.fillRect(x(s.now) - 1, 0, 2, h);
    g.font = '10px sans-serif';
    g.fillText('now', x(s.now) + 3, 9);
    g.fillText('target', x(s.now + s.target) + 3, 9);
}

player.addEventListener('update', () => {
    const s = player.snapshot();
    const v = s.variant;
    $('variant').textContent = v ? `${label(v)}${v.signed ? ' signed' : ''}` : '';
    $('state').textContent = s.state === 'buffering' ? `buffering ${Math.max(0, s.buffer).toFixed(1)} / ${Math.min(s.startNeed, MAX_AHEAD).toFixed(1)} s` : s.state;
    $('title').textContent = s.title || (s.info.name ? `(${s.info.name})` : '');
    const growing = s.state === 'playing' && player.speedMode === 'auto' && s.rate < 0.9999;
    const amount = (b) => (b < 60 ? `${Math.max(0, b).toFixed(1)} s` : clock(b));
    $('buffer').textContent = `${amount(s.buffer)} buffered (at least ${amount(s.low)} lately)${growing ? `, growing to ${duration(s.target)} by playing ${((1 - s.rate) * 100).toFixed(1)}% slower` : ''}`;
    $('rate-now').textContent = `${s.rate.toFixed(4)}×`;
    if (player.speedMode === 'auto') $('rate').value = s.rate.toFixed(3);
    $('pause').textContent = s.state === 'paused' ? '▶ resume' : '❚❚ pause';
    $('forward').classList.toggle('on', s.ff);
    $('position').textContent = `${clock(s.buffer)} behind live · ${clock(s.behind)} to go back${s.ff ? ' · fast-forward 3×' : ''}`;
    $('memory').textContent = `${(s.storeBytes / 1e6).toFixed(1)} MB kept in memory, ${clock(s.window)} of it in the player`;
    if (!scrubbing) {
        const scrub = $('scrub');
        scrub.min = String(s.kept);
        scrub.max = String(Math.max(s.kept + 0.1, s.queuedEnd));
        scrub.value = String(s.now);
        $('scrub-value').textContent = `${clock(s.queuedEnd - s.now)} behind live`;
    }
    $('switch').textContent = s.switching ? `→ ${label(s.switching.to)}: ${s.switching.located ? 'lined up, splicing' : 'lining up'} (${s.switching.age.toFixed(0)} s)` : '';
    const keeping = Number.isFinite(s.capacity) ? `line delivers only ${kbit(s.capacity)}` : s.hls ? 'segments download in time' : `arriving at ${(s.arrival * 100).toFixed(0)}% of real time`;
    $('flow').textContent = `stream ${v?.kbps ?? '?'} kbit/s, ${keeping}${s.hlsWindow ? ` · server keeps ${Math.round(s.hlsWindow)} s` : ''}`;
    const seg = s.segments.find((x) => x.t0 <= s.now && s.now < x.t1);
    const score = s.talkScore === null ? '' : ` ${Math.round(s.talkScore * 100)}%`;
    $('class').textContent = seg ? `${seg.cls}${score}${s.talkState ? ` (${s.talkState})` : ''}` : '…';
    $('class').style.color = seg ? COLORS[seg.cls] : '';
    $('log').textContent = player.log.slice(0, 14).join('\n');
    draw(s);
    showConnection();
});

const response = await fetch('tha-music.json');
data = await response.json();
document.title = data.title.toUpperCase();
renderTable();
showConnection();
if (!RELAY) $('relay-note').textContent = 'No relay: streams without CORS will not play here and song titles only show for a few servers.';
