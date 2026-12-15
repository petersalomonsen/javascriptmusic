import { getRecordedData as getWAMRecordedData } from '../webaudiomodules/wammanager.js';
import { getRecordedData as getMidiSynthRecordedData } from '../synth1/audioworklet/midisynthaudioworklet.js';
import { readfile } from '../wasmgit/wasmgitclient.js';
import { RecordConverter } from './recording.js';
import { recordingStartTimeMillis, recordingStopTimeMillis, recordingTakes } from './songcompiler.js';
import { bpm } from './pattern.js';
import { PLAY_RECORDING_CALL, bakeCall } from './takenotes.js';
import { latestTakePath } from './takestore.js';

// The playRecording call that is selected, or on the cursor's line.
function markedPlayRecording(editor) {
    const doc = editor.doc;
    const selection = doc.getSelection();
    if (selection) {
        const match = selection.match(PLAY_RECORDING_CALL);
        if (!match) return null;
        return { match, from: doc.getCursor('from'), to: doc.getCursor('to'), selection };
    }
    const cursor = doc.getCursor();
    const match = doc.getLine(cursor.line).match(PLAY_RECORDING_CALL);
    if (!match) return null;
    return { match, from: { line: cursor.line, ch: match.index }, to: { line: cursor.line, ch: match.index + match[0].length } };
}

// Replace a playRecording call by the take's notes as track code: the song
// then no longer needs the file. Undo brings the call back.
async function bakeTake(editor, { match, from, to, selection }, quantizeStepsPerBeat) {
    const take = JSON.parse(await readfile(match[3]));
    let source = bakeCall(match, take, { quantize: quantizeStepsPerBeat > 0 ? quantizeStepsPerBeat : undefined });
    if (selection) {
        // keep whatever else was selected around the call
        source = selection.slice(0, match.index) + source + selection.slice(match.index + match[0].length);
    }
    editor.doc.replaceRange(source, from, to);
}

/**
 * The 📋 button / insertRecording(quantizeStepsPerBeat).
 *
 * With takes (startRecording({ takes })): when a playRecording(...) call is
 * selected or on the cursor's line, it is replaced by that take's notes
 * ("baked"); otherwise `await playRecording('<newest take>');` is inserted at
 * the cursor.
 *
 * Without takes: the captured recording is inserted as track code.
 *
 * `quantizeStepsPerBeat` snaps note starts to that grid on the way in, so a
 * take arrives already on the beat instead of needing a fix-up pass
 * afterwards. Play latency alone makes a grid-perfect capture impossible — a
 * note reaches the sequencer some milliseconds after it is struck — so this is
 * the only way a FIRST take reads as quantized. Omit it to keep the raw
 * timing, which is what the toolbar button does and stays the default. Note
 * lengths and velocities are never touched, so the take still breathes.
 */
export async function insertMidiRecording(insertStringIntoEditor, quantizeStepsPerBeat, editor) {
    const marked = editor ? markedPlayRecording(editor) : null;
    if (marked) {
        return bakeTake(editor, marked, quantizeStepsPerBeat);
    }
    if (recordingTakes) {
        if (!latestTakePath) throw new Error('no take saved yet');
        return insertStringIntoEditor(`await playRecording('${latestTakePath}');\n`);
    }
    let recordedData;
    if (window.audioworkletnode) {
        recordedData = await getMidiSynthRecordedData();
    } else {
        recordedData = await getWAMRecordedData();
    }
    const converter = new RecordConverter(recordedData, bpm, recordingStartTimeMillis / 1000,
        recordingStopTimeMillis > 0 ? recordingStopTimeMillis / 1000 : null);
    if (quantizeStepsPerBeat > 0) converter.quantize(quantizeStepsPerBeat);
    insertStringIntoEditor(converter.trackerPatternData);
}
