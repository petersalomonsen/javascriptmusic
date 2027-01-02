// Takes in the worklet sequencer, run in Node: startRecording({ takes: true })
// makes every pass over the recorded section its own take instead of
// overdubbing the previous pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.sampleRate = 44100;
globalThis.AudioWorkletGlobalScope = {};
const { AudioWorkletProcessorSequencerModule } = await import('./audioworkletprocessorsequencer.js');
const { takeFileFromWorklet } = await import('./takenotes.js');
const { SEQ_MSG_WAIT_SIGNAL, SEQ_MSG_PART, SEQ_MSG_LOOP, SEQ_MSG_START_RECORDING, SEQ_MSG_STOP_RECORDING } =
  await import('./sequenceconstants.js');

// 120 BPM: bar 2000 ms. Part a is one bar with a song note, then its wait;
// part b one bar.
const BAR = 2000, BEAT = 500;
const BLOCK_MS = (128 / sampleRate) * 1000;
const part = (name, time) => ({ time, message: [SEQ_MSG_PART], name, barMs: BAR, beatMs: BEAT });
const on = (time, note) => ({ time, message: [0x90, note, 100] });
const off = (time, note) => ({ time, message: [0x80, note, 0] });
const record = (time, extra = { takes: true, beatMs: BEAT }) => ({ time, message: [SEQ_MSG_START_RECORDING], ...extra });
const wait = (time, partStart) => ({ time, message: [SEQ_MSG_WAIT_SIGNAL], name: 'go', loop: 'part', quantize: 'bar',
  default: 'continue', timeout: null, partStart, barMs: BAR, beatMs: BEAT });

const loopingSong = (recordExtra) => [
  part('a', 0), record(0, recordExtra), on(0, 48), off(400, 48),
  wait(BAR, 0),
  part('b', BAR), on(BAR, 50), off(BAR + 400, 50),
  wait(2 * BAR, BAR),
];

function rig(sequence, { performance = true } = {}) {
  AudioWorkletProcessorSequencerModule();
  const seq = AudioWorkletGlobalScope.midisequencer;
  const fired = [];
  const takes = [];
  seq.midireceiver = (a, b, c) => fired.push([a, b, c]);
  seq.onTake = (t) => takes.push(t);
  seq.setPerformanceMode(performance);
  seq.setSequenceData(sequence);
  let elapsed = 0; // wall-clock ms, never wraps
  const runTo = (ms) => { while (elapsed + BLOCK_MS <= ms) { seq.onprocess(); elapsed += BLOCK_MS; } };
  // a live note played at wall-clock time `ms`
  const play = (ms, status, note, vel) => { runTo(ms); seq.onmidi([status, note, vel]); };
  return { seq, fired, takes, runTo, play };
}

const notesOf = (take) => take.notes.map(([t, s, n, v]) => [Math.round(t), s, n, v]);

test('each pass over a looping part is its own take', () => {
  const { takes, play, runTo, fired } = rig(loopingSong());
  play(500, 0x90, 60, 90); play(800, 0x80, 60, 0);          // pass 1
  play(2500, 0x90, 62, 90); play(2800, 0x80, 62, 0);        // pass 2 (song time 500)
  runTo(4100);
  assert.equal(takes.length, 2);
  assert.deepEqual(takes.map((t) => [t.index, t.part, t.complete]), [[1, 'a', true], [2, 'a', true]]);
  assert.equal(takes[1].startMs, 0);
  assert.equal(takes[1].endMs, BAR);
  assert.deepEqual(notesOf(takes[0]).map((e) => e[2]), [60, 60]);
  assert.deepEqual(notesOf(takes[1]).map((e) => e[2]), [62, 62]);
  // song positions; a wrap lands on a block boundary, up to a block past the loop end
  assert.ok(Math.abs(takes[1].notes[0][0] - 500) < 10, 'take times are song positions');
  assert.ok(fired.every((m) => m[1] === 48), 'takes are not played back: only the song note sounds');
});

test('a note started just before the wrap belongs to the next take', () => {
  const { takes, play, runTo } = rig(loopingSong());
  play(1950, 0x90, 64, 90);       // 50 ms early for pass 2
  play(2200, 0x80, 64, 0);
  runTo(4100);
  assert.deepEqual(takes[0].notes, []);
  const [noteOn, noteOff] = notesOf(takes[1]);
  assert.equal(noteOn[2], 64);
  assert.ok(noteOn[0] < 0 && noteOn[0] > -60, `early note at ${noteOn[0]} ms, before the take's start`);
  assert.equal(noteOff[1], 0x80);
});

test('a note held across the wrap ends at the end of its take', () => {
  const { takes, play, runTo } = rig(loopingSong());
  play(1500, 0x90, 65, 90);       // held over the loop point
  play(2300, 0x80, 65, 0);
  runTo(4100);
  assert.deepEqual(notesOf(takes[0]).map((e) => [e[1], e[2]]), [[0x90, 65], [0x80, 65]]);
  assert.equal(takes[0].notes[1][0], BAR, 'ended at the loop end');
  assert.deepEqual(takes[1].notes, [], 'its real note-off is dropped from the next take');
});

test('leaving the part closes the take; the next part gets its own', () => {
  const { seq, takes, play, runTo } = rig(loopingSong());
  runTo(2100);                    // the wait is engaged once part a is reached the first time
  play(2500, 0x90, 60, 90); play(2600, 0x80, 60, 0);
  seq.signal('go');               // leave on the next bar line
  play(4500, 0x90, 67, 90); play(4600, 0x80, 67, 0); // in part b now
  runTo(6100);                    // part b wraps
  assert.deepEqual(takes.map((t) => t.part), ['a', 'a', 'b']);
  assert.deepEqual(notesOf(takes[1]).map((e) => e[2]), [60, 60]);
  assert.deepEqual(notesOf(takes[2]).map((e) => e[2]), [67, 67]);
  assert.equal(takes[2].startMs, BAR);
});

test('the song loop also splits takes (no performance mode)', () => {
  const { takes, play, runTo } = rig([
    record(0), on(0, 48), off(400, 48), { time: BAR, message: [SEQ_MSG_LOOP] },
  ], { performance: false });
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  play(2500, 0x90, 62, 90); play(2600, 0x80, 62, 0);
  runTo(4100);
  assert.equal(takes.length, 2);
  assert.deepEqual(takes.map((t) => notesOf(t)[0][2]), [60, 62]);
});

test('stopRecording closes the last take', () => {
  const { seq, takes, play, runTo } = rig([
    record(0), on(0, 48), off(400, 48), { time: 1000, message: [SEQ_MSG_STOP_RECORDING] }, on(1500, 50),
  ], { performance: false });
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  play(1200, 0x90, 62, 90);       // after the stop: not recorded
  runTo(1900);
  assert.equal(takes.length, 1);
  assert.equal(takes[0].endMs, 1000);
  assert.deepEqual(notesOf(takes[0]).map((e) => e[2]), [60, 60]);
  assert.equal(seq.take, null);
});

test('a seek interrupts the take', () => {
  const { seq, takes, play } = rig(loopingSong());
  play(500, 0x90, 60, 90);
  seq.setCurrentTime(0);
  assert.equal(takes.length, 1);
  assert.equal(takes[0].complete, false);
  assert.equal(takes[0].notes.length, 2, 'the held note is ended');
});

test('a take begun mid-pass counts its beats from the start of the pass', () => {
  for (const join of ['seek', 'pause']) {
    const { seq, takes, runTo } = rig(loopingSong());
    runTo(1000);
    if (join === 'seek') seq.setCurrentTime(1000);
    else { seq.stopTakes(); seq.resumeTakes(); }
    runTo(1500); seq.onmidi([0x90, 60, 90]);      // song time 1500 = beat 3
    runTo(1700); seq.onmidi([0x80, 60, 0]);
    runTo(4100);
    const [, late, whole] = takes.map((t) => takeFileFromWorklet(t, 'x'));
    assert.equal(late.complete, true);
    assert.ok(Math.abs(late.notes[0][0] - 3) < 0.02, `${join}: note at beat ${late.notes[0][0]}`);
    assert.ok(Math.abs(late.startBeat - 2) < 0.02, `${join}: began at beat ${late.startBeat}`);
    assert.equal(late.lengthBeats, 4);
    assert.equal('startBeat' in whole, false, 'a whole pass has no startBeat');
  }
});

test('a take begun mid-pass counts from startRecording when that is inside the part', () => {
  const { seq, takes, runTo } = rig([
    part('a', 0), record(BAR), on(BAR, 48), { time: 3 * BAR, message: [SEQ_MSG_STOP_RECORDING] }, on(4 * BAR, 50),
  ], { performance: false });
  runTo(BAR + 500);
  seq.setCurrentTime(2 * BAR);
  runTo(3 * BAR + 500);
  const late = takeFileFromWorklet(takes[1], 'x');
  assert.deepEqual([late.startBeat, late.lengthBeats], [4, 8]);
});

test('without takes, recording still overdubs as before', () => {
  const { seq, takes, play, runTo } = rig(loopingSong({}));
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  play(2700, 0x90, 62, 90); play(2800, 0x80, 62, 0);
  runTo(4100);
  assert.equal(takes.length, 0);
  assert.deepEqual(seq.getRecorded().map((e) => e[2]), [60, 60, 62, 62]);
});

test('stopping playback interrupts the take; playing again opens a new one', () => {
  const { seq, takes, play, runTo } = rig(loopingSong());
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  runTo(900);
  seq.stopTakes();
  assert.deepEqual(takes.map((t) => [t.index, t.complete, t.notes.length]), [[1, false, 2]]);
  seq.onmidi([0x90, 61, 90]);     // stopped: not recorded
  seq.resumeTakes();
  play(1200, 0x90, 62, 90); play(1300, 0x80, 62, 0);
  runTo(2100);
  assert.deepEqual(takes.map((t) => t.index), [1, 2]);
  assert.deepEqual(notesOf(takes[1]).map((e) => e[2]), [62, 62]);
});

test('a song without takes ends the open take and restarts the numbering', () => {
  const { seq, takes, play, runTo } = rig(loopingSong());
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  runTo(2100);
  seq.setSequenceData(loopingSong({}));   // recompiled without takes
  assert.equal(takes.length, 2, 'the open take was closed (interrupted)');
  assert.equal(takes[1].complete, false);
  seq.setSequenceData(loopingSong());     // and with takes again
  runTo(4100);
  assert.equal(takes[2].index, 1);
});

test('a take knows its folder and tempo; nothing is kept in the worklet', () => {
  const { seq, takes, runTo } = rig(loopingSong({ takes: 'takes/level3/intro', beatMs: 400 }));
  runTo(2100);
  assert.equal(takes[0].folder, 'takes/level3/intro');
  assert.equal(takes[0].beatMs, BEAT, "the part's tempo");
  assert.equal(seq.takes, undefined);
  assert.equal(seq.getTakes, undefined);
});

test('a recompile past stopRecording does not start recording again', () => {
  // the recorded part, then the song moves on: a later part plays unrecorded
  const song = [
    part('rec', 0), record(0), on(0, 48), off(400, 48), { time: BAR, message: [SEQ_MSG_STOP_RECORDING] },
    part('after', BAR), on(BAR, 50), off(BAR + 400, 50), on(3 * BAR, 52),
  ];
  const { seq, takes, play, runTo } = rig(song, { performance: false });
  play(500, 0x90, 60, 90); play(600, 0x80, 60, 0);
  runTo(2500);                    // past the stop: the take is closed
  assert.equal(takes.length, 1);
  seq.setSequenceData(song);      // a live recompile in the unrecorded part
  assert.equal(seq.recordingActive, false);
  assert.equal(seq.take, null, 'no take opened after the stop');
  play(3000, 0x90, 62, 90); play(3100, 0x80, 62, 0);
  seq.stopTakes();
  assert.equal(takes.length, 1, 'nothing recorded after the stop');
  seq.setCurrentTime(500);        // back in the recorded part: recording again
  seq.setSequenceData(song);
  assert.equal(seq.recordingActive, true);
  assert.ok(seq.take, 'a take is open in the recorded part');
});

test('system messages (active sensing, clock) are not part of a take', () => {
  const { takes, play, runTo } = rig(loopingSong());
  play(300, 0xfe, undefined, undefined);
  play(500, 0x90, 60, 90); play(600, 0xf3, null, null); play(700, 0x80, 60, 0);
  runTo(2100);
  assert.deepEqual(notesOf(takes[0]).map((e) => e[1]), [0x90, 0x80]);
});
