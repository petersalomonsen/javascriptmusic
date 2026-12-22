// The midisynth processor around the global sequencer, run in Node with a
// stub AudioWorkletProcessor: a take must not outlive the processor that
// recorded it. The sequencer module is added to the worklet scope once and
// survives a stopped processor, while a new processor starts the playhead
// at 0 - a take left open would run on into the new playhead, ending
// before it began (a negative length: not a readable take).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.sampleRate = 44100;
globalThis.AudioWorkletGlobalScope = {};
let ProcessorClass;
globalThis.registerProcessor = (name, cls) => { ProcessorClass = cls; };
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.posted = [];
    this.port = { postMessage: (m) => this.posted.push(m), start() {}, close() { this.closed = true; } };
  }
};
const { AudioWorkletProcessorSequencerModule } = await import('../../midisequencer/audioworkletprocessorsequencer.js');
const { AssemblyScriptMidiSynthAudioWorkletProcessorModule } = await import('./midisynthaudioworkletprocessor.js');
const { SEQ_MSG_PART, SEQ_MSG_START_RECORDING } = await import('../../midisequencer/sequenceconstants.js');

const BLOCK_MS = (128 / sampleRate) * 1000;
// one long recorded part: a take only ends when playback does
const song = [
  { time: 0, message: [SEQ_MSG_PART], name: 'c', barMs: 2000, beatMs: 500 },
  { time: 0, message: [SEQ_MSG_START_RECORDING], takes: true, beatMs: 500 },
  { time: 60000, message: [0x90, 48, 100] },
];

function start() {
  const proc = new ProcessorClass();
  proc.port.onmessage({ data: { sequencedata: song } });
  return proc;
}
const takesPosted = (proc) => proc.posted.filter((m) => m.take).map((m) => m.take);
const run = (ms) => { for (let t = 0; t < ms; t += BLOCK_MS) AudioWorkletGlobalScope.midisequencer.onprocess(); };

AudioWorkletProcessorSequencerModule();
AssemblyScriptMidiSynthAudioWorkletProcessorModule();

test('stopping audio (terminate) ends the take, and a new processor records a new one', () => {
  const seq = AudioWorkletGlobalScope.midisequencer;
  const first = start();
  run(3000);
  seq.onmidi([0x93, 60, 90]); seq.onmidi([0x83, 60, 0]);
  first.port.onmessage({ data: { terminate: true } });
  const [take] = takesPosted(first);
  assert.ok(take, 'the take is posted before the port closes');
  assert.equal(take.complete, false);
  assert.ok(take.endMs > take.startMs, `${take.startMs} → ${take.endMs}`);
  assert.equal(take.notes.length, 2);

  const second = start();         // play again: the playhead restarts at 0
  run(1000);
  seq.onmidi([0x93, 62, 90]); seq.onmidi([0x83, 62, 0]);
  second.port.onmessage({ data: { terminate: true } });
  const [next] = takesPosted(second);
  assert.equal(next.startMs, 0);
  assert.ok(next.endMs > 0);
  assert.deepEqual(next.notes.map((n) => n[2]), [62, 62], 'only the notes played after the restart');
});

test('a processor replaced without terminate does not leave its take open', () => {
  const seq = AudioWorkletGlobalScope.midisequencer;
  const first = start();
  run(3000);
  seq.onmidi([0x93, 64, 90]);
  start();                        // a new processor takes over the sequencer
  const [take] = takesPosted(first);
  assert.ok(take && take.endMs > take.startMs, 'closed where it was, through the old processor');
  assert.equal(seq.take.startMs, 0, "the new processor's take starts at its playhead");
});
