// Take files and playRecording: a take saved from the worklet plays the same
// whether the song references the file or has it baked in as track code, in
// the native compiler and in the song sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeFileFromWorklet, takeEvents, takeToSource, playRecordingPaths, bakeTakeInSource, TAKE_FORMAT } from './takenotes.js';
import { compileSongUnsafe, readTakeFiles } from './songcompiler.js';
import { runSongInSandbox } from './quickjssandbox.js';

// 120 BPM, a one-bar take of the part starting at song time 4000 ms
const workletTake = {
  index: 3, part: 'phrase', folder: null, beatMs: 500, startMs: 4000, endMs: 6000, complete: true,
  notes: [
    [3960, 0x90, 60, 100],    // 40 ms early for the first beat
    [4240, 0x80, 60, 0],
    [4500, 0xb0, 64, 127],    // sustain pedal down
    [4510, 0x90, 64, 90],
    [4760, 0x80, 64, 0],
    [5000, 0xb0, 64, 0],
    [5490, 0x90, 67, 80],
    [6000, 0x80, 67, 0],      // held to the end (the worklet ends it there)
  ],
};
const take = takeFileFromWorklet(workletTake, '2026-12-15T10:00:00.000Z');

test('the worklet take becomes a file in beats from its start', () => {
  assert.equal(take.format, TAKE_FORMAT);
  assert.deepEqual([take.part, take.index, take.complete, take.beatMs, take.lengthBeats], ['phrase', 3, true, 500, 4]);
  assert.deepEqual(take.notes[0], [-0.08, 0x90, 60, 100]);
  assert.deepEqual(take.notes.at(-1), [4, 0x80, 67, 0]);
  assert.equal('folder' in take, false);
});

test('takeEvents: early notes start at 0, control changes kept, quantize and channel', () => {
  assert.deepEqual(takeEvents(take), [
    [0, 60, 100, 0, 0.48],
    [0, -1, 127, 1, 64],
    [0, 64, 90, 1.02, 0.5],
    [0, -1, 0, 2, 64],
    [0, 67, 80, 2.98, 1.02],
  ]);
  const q = takeEvents(take, { quantize: 4, channel: 2 });
  assert.deepEqual(q.map((r) => [r[0], r[3]]), [[2, 0], [2, 1], [2, 1], [2, 2], [2, 3]]);
  assert.equal(q[2][4], 0.5, 'lengths are not quantized');
});

test('a note without a note-off ends at the end of the take', () => {
  const t = { ...take, notes: [[1, 0x90, 62, 70]] };
  assert.deepEqual(takeEvents(t), [[0, 62, 70, 1, 3]]);
});

test('not a take file', () => {
  assert.throws(() => takeEvents({ notes: [] }), /not a take file/);
});

test('the literal paths a song plays', () => {
  assert.deepEqual(playRecordingPaths(`
    await playRecording('takes/phrase/003.json');
    playRecording("takes/b/001.json", { channel: 1 });
    playRecording(\`takes/\${name}.json\`);   // not literal: not read
    await playRecording('takes/phrase/003.json');
  `), ['takes/phrase/003.json', 'takes/b/001.json']);
});

const PATH = 'takes/phrase/003.json';
const files = { [PATH]: take };
const around = (body) => `setBPM(120);
await createTrack(1).steps(4, [c3, , , ,]);
${body}
await createTrack(1).steps(4, [d3, , , ,]);
`;
const events = async (src, f = {}) => JSON.parse(JSON.stringify(await compileSongUnsafe(src, f)));

test('playRecording plays the same as the take baked into the source', async () => {
  const referenced = await events(around(`await playRecording('${PATH}');`), files);
  const baked = await events(around(takeToSource(take)));
  assert.deepEqual(referenced, baked);
  const notes = referenced.filter((e) => (e.message[0] & 0xf0) === 0x90 && e.message[2] > 0);
  // (the song clock rounds a beat position down to whole milliseconds)
  assert.deepEqual(notes.map((e) => [e.time, e.message[1]]),
    [[0, 36], [500, 60], [1009, 64], [1989, 67], [2500, 38]],
    'the take starts where the call is; the song goes on after its 4 beats');
});

test('with options, and without await (layered)', async () => {
  const opts = { channel: 3, quantize: 4 };
  // the song outlasts the take: a track still playing when a song ends
  // would carry over into the next compile (as any unawaited track does)
  const longer = (body) => around(body + '\nawait createTrack(1).steps(1, [e3, , , , ]);');
  const referenced = await events(longer(`playRecording('${PATH}', { channel: 3, quantize: 4 });`), files);
  const baked = await events(longer(takeToSource(take, opts, { wait: false })));
  assert.deepEqual(referenced, baked);
  assert.ok(referenced.some((e) => e.message[0] === 0x93));
});

test('the song sandbox plays a take file it is given', async () => {
  const src = around(`await playRecording('${PATH}');`);
  const native = await events(src, files);
  const sandboxed = await runSongInSandbox(src, undefined, files);
  assert.deepEqual(sandboxed.events, native);
});

test('a missing take is an error naming the path', async () => {
  const src = around(`await playRecording('takes/none.json');`);
  const missing = await readTakeFiles(src, async () => { throw new Error('no such file'); });
  await assert.rejects(compileSongUnsafe(src, missing), /playRecording\('takes\/none.json'\): no such file/);
  await assert.rejects(compileSongUnsafe(`const name = "takes/a.json"; await playRecording(name);`), /must be a string literal/);
});

test('bakeTakeInSource replaces the calls of that take only, keeping their options', async () => {
  const src = around(`await playRecording('${PATH}', { channel: 3 });\nplayRecording('takes/other.json');`);
  const { text, count } = bakeTakeInSource(src, PATH, take, { quantize: 4 });
  assert.equal(count, 1);
  assert.ok(!text.includes(`playRecording('${PATH}'`));
  assert.ok(text.includes(`playRecording('takes/other.json');`), 'another take is left alone');
  assert.ok(text.includes(`// take ${PATH}\ncreateTrack(3).play([`));
  // plays as the call did, with the call's channel and the default quantize
  const baked = await events(text.replace(`playRecording('takes/other.json');`, ''));
  const referenced = await events(src.replace(`playRecording('takes/other.json');`, '')
    .replace('{ channel: 3 }', '{ channel: 3, quantize: 4 }'), files);
  assert.deepEqual(baked, referenced);
  assert.equal(bakeTakeInSource('setBPM(120);', PATH, take).count, 0);
});
