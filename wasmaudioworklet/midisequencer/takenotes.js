// Take files: one pass over a section recorded with startRecording({ takes }),
// saved as JSON in the repo and played with playRecording(path).
//
//   { format: 'wasmmusic-take-v1', part, index, complete, beatMs, lengthBeats,
//     startBeat?, recordedAt, notes: [[beat, status, data1, data2], ...] }
//
// Beats count from the take's start (negative: a note played a little early
// for the first beat), so a take does not depend on where its part sits in
// the song, nor on the tempo it was played at. A take that began mid-pass (after
// a seek or a pause) still counts from the start of the pass; `startBeat` says
// where it began, and is left out when it has the whole pass.
//
// No imports, and every top-level name is take-prefixed: this file also runs
// inside the song sandbox, concatenated with the other sequencer sources.

export const TAKE_FORMAT = 'wasmmusic-take-v1';

const takeRound = (x, decimals) => {
    const f = 10 ** decimals;
    return Math.round(x * f) / f;
};

// The worklet's take ({ startMs, endMs, beatMs, notes: [[songMs, ...msg]] })
// as the file it is saved to.
export function takeFileFromWorklet(take, recordedAt = new Date().toISOString()) {
    const beatMs = take.beatMs > 0 ? take.beatMs : 500;
    // the clock moves in blocks of a few ms: that is not a late start
    const lateMs = (take.joinedMs ?? take.startMs) - take.startMs;
    return {
        format: TAKE_FORMAT,
        part: take.part,
        index: take.index,
        complete: take.complete,
        beatMs: takeRound(beatMs, 3),
        lengthBeats: takeRound((take.endMs - take.startMs) / beatMs, 3),
        ...(lateMs > 20 ? { startBeat: takeRound(lateMs / beatMs, 3) } : {}),
        recordedAt,
        notes: take.notes.map(([ms, status, data1, data2]) =>
            [takeRound((ms - take.startMs) / beatMs, 3), status, data1, data2]),
    };
}

export function checkTake(take, path = 'take') {
    if (!take || take.format !== TAKE_FORMAT || !Array.isArray(take.notes) || !(take.lengthBeats >= 0)) {
        throw new Error(`${path} is not a take file (format '${TAKE_FORMAT}')`);
    }
}

// What the take plays, as rows sorted by beat:
//   notes:           [channel, noteNumber, velocity, beat, durationBeats]
//   control changes: [channel, -1, value, beat, controller]
// Beats and durations are rounded to 1/100, as baked source writes them, so
// playRecording and the baked code play the same thing. `quantize` (steps per
// beat) snaps starts, not lengths; `channel` replaces the recorded one. A note
// played early starts at beat 0 and keeps its end; a note without a note-off
// ends at the take's end.
export function takeEvents(take, { channel, quantize } = {}) {
    checkTake(take);
    const toChannel = (status) => Number.isInteger(channel) ? channel : (status & 0x0f);
    const snap = (beat) => Math.max(0, quantize > 0 ? Math.round(beat * quantize) / quantize : beat);
    const rows = [];
    const held = new Map();
    const end = (on, offBeat) => {
        const duration = takeRound(offBeat - Math.max(0, on.beat), 2);
        if (duration > 0) rows.push([toChannel(on.status), on.note, on.velocity, takeRound(snap(on.beat), 2), duration]);
    };
    for (const [beat, status, data1, data2] of take.notes) {
        const type = status & 0xf0;
        const key = ((status & 0x0f) << 8) | data1;
        if (type === 0x90 && data2 > 0) {
            held.set(key, { beat, status, note: data1, velocity: data2 });
        } else if (type === 0x80 || type === 0x90) {
            const on = held.get(key);
            if (on) {
                held.delete(key);
                end(on, beat);
            }
        } else if (type === 0xb0) {
            rows.push([toChannel(status), -1, data2, takeRound(snap(beat), 2), data1]);
        }
    }
    for (const on of held.values()) end(on, take.lengthBeats);
    return rows.sort((a, b) => a[3] - b[3]);
}

const TAKE_NOTE_NAMES = ['c', 'cs', 'd', 'ds', 'e', 'f', 'fs', 'g', 'gs', 'a', 'as', 'b'];
export const takeNoteName = (n) => TAKE_NOTE_NAMES[n % 12] + Math.floor(n / 12);

// The take as song source: one track per channel, then (when `wait`) a wait
// for the take's length - the same as `await playRecording(...)`.
export function takeToSource(take, options = {}, { wait = true, comment = '' } = {}) {
    const rows = takeEvents(take, options);
    const channels = [...new Set(rows.map((r) => r[0]))];
    const lines = comment ? [`// ${comment}`] : [];
    for (const ch of channels) {
        const cols = rows.filter((r) => r[0] === ch).map((r) => r[1] < 0
            ? `[ ${r[3].toFixed(2)}, controlchange(${r[4]}, ${r[2]}) ]`
            : `[ ${r[3].toFixed(2)}, ${takeNoteName(r[1])}(${r[4].toFixed(2)}, ${r[2]}) ]`);
        lines.push(`createTrack(${ch}).play([\n${cols.join(',\n')}]);`);
    }
    if (wait) lines.push(`await waitDuration(${takeRound(take.lengthBeats, 2)});`);
    return lines.join('\n') + '\n';
}

// `await playRecording('takes/a/001.json', { channel: 1, quantize: 4 })`:
// [1] the `await`, [3] the path, [4] the options object.
export const PLAY_RECORDING_CALL = /(await\s+)?playRecording\s*\(\s*(['"`])([^'"`$]+)\2\s*(?:,\s*(\{[^)]*\}))?\s*\)\s*;?/;

// The channel and quantize written in a call's options object.
export function playRecordingOptions(optionsText) {
    const number = (name) => {
        const m = (optionsText || '').match(new RegExp(`${name}\\s*:\\s*(\\d+(?:\\.\\d+)?)`));
        return m ? Number(m[1]) : undefined;
    };
    return { channel: number('channel'), quantize: number('quantize') };
}

// One playRecording call (a PLAY_RECORDING_CALL match) as baked source: the
// call's own options, else `defaults`.
export function bakeCall(match, take, defaults = {}) {
    const options = playRecordingOptions(match[4]);
    for (const k of Object.keys(options)) if (options[k] === undefined) options[k] = defaults[k];
    return takeToSource(take, options, { wait: !!match[1], comment: `take ${match[3]}` });
}

// Every playRecording call of `path` in `source` replaced by the take's notes.
// { text, count }: count 0 when the song has no call of that take.
export function bakeTakeInSource(source, path, take, defaults = {}) {
    let count = 0;
    const all = new RegExp(PLAY_RECORDING_CALL.source, 'g');
    const text = source.replace(all, (...m) => {
        if (m[3] !== path) return m[0];
        count++;
        return bakeCall(m, take, defaults).replace(/\n$/, '');
    });
    return { text, count };
}

// The take files a song names with a literal path: playRecording('takes/a/001.json').
// They are read before the song runs (the sandbox can't read files itself).
export function playRecordingPaths(songsource) {
    const paths = new Set();
    for (const m of String(songsource).matchAll(/playRecording\s*\(\s*(['"`])([^'"`$]+)\1/g)) paths.add(m[2]);
    return [...paths];
}
