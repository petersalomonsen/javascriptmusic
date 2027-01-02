// In-app client for the local studio-agent (tools/studio-agent).
//
// Connects to the local agent over WebSocket. The agent streams chat text and
// issues tool_call messages; we execute each tool against the running app (the
// editors, the compiler, the audio worklet) and send the result back. This is
// the "full in-app" path: tool calls operate on the browser, not on disk.

import { initDock } from './dock.js';
import { songsourceeditor, synthsourceeditor, shadersourceeditor, editorFilePaths } from '../editorcontroller.js';
import { renderShaderFrames } from '../visualizer/fragmentshader.js';
import { transpileDspSource } from '../faust/faust-rs-transpile.js';
import { saveFaustSource, libraryDependents, isFaustSource, isLibrary, isScratch, clearScratch, scratchImports } from '../faust/faust-files.js';
import { formatDiagnosticsForAgent } from '../faust/faust-diagnostics.js';
import { readfile, writefileandstage, unlinkfile, listfiles, gitCommand, gitLog,
  commitAndSyncRemote, commitAuthor, needsNearSignIn, worker as gitWorker } from '../wasmgit/wasmgitclient.js';
import {
  applyEditToText, changedSpan, grepText, normDsp, faustRegistrationHint, songSourceWarnings,
  summarizeSongEvents, formatSongSummary, songEventWarnings, songBpmFromSource, declaredInstruments,
  playFromHereLine, SPECIALISTS, noteStatesAtTime, fakeNoteStates, parseRenderTimes,
  partsFromEvents, partAt, matchPerformanceCommand, formatPerformanceState,
} from './tools-core.js';
import { buildPerformanceSection } from './prompt.js';
import { runAgentScript, formatScriptResult } from './script-sandbox.js';
import { probeNote, probeNotes, formatProbeReport } from '../audioprobe/instrumentprobe.js';
import { measureMix } from '../audioprobe/mixprobe.js';
import { formatMixReport, resolveTarget } from '../audioprobe/mixanalysis.js';
import { autoMaster, formatAutoMasterReport } from '../audioprobe/automaster.js';
import { compileWebAssemblySynth } from '../synth1/browsersynthcompiler.js';
import { parseNote, noteName } from '../audioprobe/audioanalysis.js';
import { runAgentTurn, runSpecialistTurn, resolveBaseUrl, DEFAULT_MODEL, SERVERLESS_PROMPT_SUFFIX,
  compactConversation, conversationChars, COMPACT_AT_CHARS, toOpenAiTools } from './nearai-core.js';
import { toolDefsForRole, toolNamesForRole, specialistRoleForTool } from './tools-def.js';
import { TAKE_FORMAT, playRecordingPaths, bakeTakeInSource, takeToSource, checkTake } from '../midisequencer/takenotes.js';
import { takeDeleted } from '../midisequencer/takestore.js';
import { loadPass, clearPass, passRemainingSeconds, HEADER_PASS } from '../near/x402-client.js';

// The same-origin Pages Function. Works in production and, since devserver.js
// runs the Functions too, on localhost.
const PROXY_BASE_URL = '/nearai/v1';
import { buildProducerPrompt } from './prompt.js';
import { loadKit, formatKit } from './kit.js';

const DEFAULT_PORT = 17891;
const FAUST_DIR = 'faust/';
const RECONNECT_MS = 3000;
const SESSION_FILE = 'studioagent-session.json'; // conversation stored in the OPFS repo

let shadow = null;
let socket = null;
let sessionId = null;
let agentMsgEl = null; // the assistant message being written; any line logged after it closes it
let turnText = '';     // everything the agent said this turn, across those messages
let toolQueue = Promise.resolve(); // serialize tool execution (see tool_call below)
let conversation = []; // [{ role: 'user' | 'agent', text }] persisted to the repo
// Latest compact summary of the SDK session. Persisted to the repo so a clone
// on ANOTHER machine (where the SDK's local session store is absent) can start
// a fresh session seeded with this summary instead of from nothing. Note the
// conversation array itself is NEVER sent to the model — only the latest chat
// text goes out; history lives in the SDK session (kept small by compaction).
let sessionSummary = null;

// Persist the conversation + SDK session id + compact summary into the OPFS
// repo so it survives a reload (and travels with the project). The full
// conversation is kept as project history — it is replay/reference only, so
// its size costs repo bytes, not model context. No-op when not in ?gitrepo= mode.
// ---- sessions ----
// The ACTIVE conversation lives in the root file (SESSION_FILE) — that is what
// the app has always read — and every earlier one is archived in sessions/
// as <started-date>-<label>.json, committed with the project like the rest of
// its history. /new archives and starts fresh, /sessions lists, /resume <name>
// swaps one back in. Performance mode switches sessions by itself (below):
// resuming a 200k-token composition session on stage cost 110 s per edit, a
// fresh one with the kit 14 s.
const SESSIONS_DIR = 'sessions/';
let sessionLabel = null;    // 'composition' (default), 'performance', or what /new was given
let sessionStarted = null;  // ISO date of the session's first message
let sessionChain = Promise.resolve();   // session switches run one at a time

const slug = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session';
const sessionFileName = (label, started) => `${SESSIONS_DIR}${String(started || new Date().toISOString()).slice(0, 10)}-${slug(label)}.json`;
const sessionRecord = () => ({ sessionId, summary: sessionSummary, conversation, label: sessionLabel || 'composition', started: sessionStarted });

async function saveSession() {
  if (!sessionStarted && conversation.length) sessionStarted = new Date().toISOString();
  try { await writefileandstage(SESSION_FILE, JSON.stringify(sessionRecord(), null, 1)); }
  catch (e) { /* no OPFS repo — in-memory only */ }
}
function applySessionData(data) {
  sessionId = data.sessionId || null;
  sessionSummary = data.summary || null;
  conversation = Array.isArray(data.conversation) ? data.conversation : [];
  sessionLabel = data.label || 'composition';
  sessionStarted = data.started || null;
  nearaiMessages = null;   // a different conversation: fresh model context, seeded from its summary
}
function renderSession() {
  const log = el('studioagentlog');
  if (log) log.innerHTML = '';
  for (const m of conversation) addLine(m.role === 'user' ? 'user' : 'agent', m.text);
  if (conversation.length) addLine('tool', `— resumed ${conversation.length} messages (${sessionLabel}) —`);
}
async function loadSession() {
  try { applySessionData(JSON.parse(await readfile(SESSION_FILE))); renderSession(); }
  catch (e) { /* no saved session yet */ }
}
/** Archive the active conversation into sessions/ (if it has any messages). Returns the file name or null. */
async function archiveSession() {
  if (!conversation.length) return null;
  const name = sessionFileName(sessionLabel || 'composition', sessionStarted);
  try { await writefileandstage(name, JSON.stringify(sessionRecord(), null, 1)); } catch (e) { return null; }
  return name;
}
async function startNewSession(label) {
  const archived = await archiveSession();
  applySessionData({ label: label || 'composition' });
  renderSession();
  await saveSession();
  addLine('tool', archived ? `— archived ${archived}; new session "${sessionLabel}" —` : `— new session "${sessionLabel}" —`);
  return archived;
}
async function listSessions() {
  let files = [];
  try { files = (await listfiles(SESSIONS_DIR)).filter((n) => n.endsWith('.json')); } catch (e) { return []; }
  const out = [];
  for (const file of files.sort()) {
    const name = file.replace(/^sessions\//, '').replace(/\.json$/, '');
    try {
      const d = JSON.parse(await readfile(file.startsWith(SESSIONS_DIR) ? file : SESSIONS_DIR + file));
      out.push({ name, label: d.label || 'composition', started: d.started || null, messages: Array.isArray(d.conversation) ? d.conversation.length : 0 });
    } catch (e) { out.push({ name, label: '?', started: null, messages: 0 }); }
  }
  return out;
}
/** Swap an archived session in (the active one is archived first). `name` is the file name without sessions/ and .json. */
async function resumeSession(name) {
  let data;
  try { data = JSON.parse(await readfile(SESSIONS_DIR + name + '.json')); }
  catch (e) { addLine('error', `no archived session "${name}" — /sessions lists them`); return false; }
  await archiveSession();
  applySessionData(data);
  renderSession();
  await saveSession();
  addLine('tool', `— resumed session "${name}" (${conversation.length} messages) —`);
  return true;
}
async function handleSessionCommand(text) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(' ');
  if (cmd === '/new') { await startNewSession(arg || 'composition'); return; }
  if (cmd === '/sessions') {
    const list = await listSessions();
    addLine('tool', list.length
      ? ['— archived sessions (/resume <name>) —', ...list.map((x) => `${x.name}: ${x.messages} messages, ${x.label}${x.started ? ', started ' + x.started.slice(0, 10) : ''}`),
         `active: "${sessionLabel || 'composition'}", ${conversation.length} messages`].join('\n')
      : `— no archived sessions; active: "${sessionLabel || 'composition'}", ${conversation.length} messages. /new [label] archives it and starts fresh —`);
    return;
  }
  if (cmd === '/resume') { if (!arg) { addLine('error', 'usage: /resume <name> (see /sessions)'); return; } await resumeSession(arg); return; }
}

// Every agent write lands here. Only the span that changed is replaced (so the
// editor keeps its scroll position and the undo step is the edit, not the whole
// document), then the editor scrolls to it and the changed lines flash — so
// someone watching sees WHERE the agent changed the code, not just that it did.
const FLASH_MS = 1600;
const flashes = new WeakMap();   // editor -> { lines, timer } of the current flash
function writeEditor(editor, text) {
  const doc = editor.doc;
  const span = changedSpan(doc.getValue(), text);
  if (!span) return;
  const from = doc.posFromIndex(span.start);
  doc.replaceRange(text.slice(span.start, span.newEnd), from, doc.posFromIndex(span.oldEnd), '+agent');
  const to = doc.posFromIndex(span.newEnd);
  const prev = flashes.get(editor);
  if (prev) { clearTimeout(prev.timer); prev.lines.forEach((l) => editor.removeLineClass(l, 'background', 'agent-edit-flash')); }
  const lines = [];
  for (let n = from.line; n <= to.line; n++) lines.push(editor.addLineClass(n, 'background', 'agent-edit-flash'));
  // line starts, not the changed characters: scrolling to the end of a long
  // changed line would also scroll sideways and cut off the left of the code
  editor.scrollIntoView({ from: { line: from.line, ch: 0 }, to: { line: to.line, ch: 0 } }, 60);
  flashes.set(editor, {
    lines,
    timer: setTimeout(() => { lines.forEach((l) => editor.removeLineClass(l, 'background', 'agent-edit-flash')); flashes.delete(editor); }, FLASH_MS),
  });
}

// Editor wrappers around the pure logic in tools-core.js.
function applyEdit(editor, args) {
  const r = applyEditToText(editor.doc.getValue(), args);
  if (r.error) return { __error: r.error };
  writeEditor(editor, r.text);
  return `applied ${r.count} edit(s)`;
}

function grepDoc(editor, args) {
  const r = grepText(editor.doc.getValue(), args);
  if (r && r.error) return { __error: r.error };
  return r;
}

// What the last compiled song schedules but the CURRENT shader document cannot
// show (showText with no uText, setVisual names the shader never declares).
// The app computes the same warnings for the human in the error panel; the
// agent gets them straight in the tool result, where it can act on them.
function shaderWarnings() {
  return window.getVisualWarnings ? window.getVisualWarnings(shadersourceeditor.doc.getValue()) : [];
}
// After a shader write: put it on the live canvas at once (it used to wait for
// the next compile, and a shader edited after the last compile never showed).
// One line for the tool result: live, or the GLSL error with the old shader
// still running.
function applyShaderLive() {
  if (typeof window.applyShaderToCanvas !== 'function') return [];
  const err = window.applyShaderToCanvas();
  return [err
    ? `ERROR: the shader does not compile, so the canvas keeps the previous one:\n${err}`
    : 'live on the canvas now (compile saves it to the project)'];
}

// ---- the tool registry: tool name -> async fn acting on the app -------------
// Returning an object with `__error` marks a failed tool result.
// ---- performance mode (docs/plans/performance-mode.md) ----
// The stage: parts from the compiled song, the sequencer's state from the
// `wasmmusic-signal` events, and the signals themselves through the app's
// bus (window.sendSignal, set up in audioworkletnode.js).
let stageWaiting = null;   // { name, loop } while the sequencer is parked on a wait
const stageParts = () => partsFromEvents(window.lastCompiledEventList || []);
const stageTimeMs = () => (typeof window.songTimeSeconds === 'function' ? (window.songTimeSeconds() || 0) * 1000 : 0);
const stagePlaying = () => !!window.audioworkletnode;
// On stage = the song is playing and has parts. Then a part name or "next"
// jumps at once (no model), other instructions are stage turns (the stage
// prompt, low effort, the playhead state); stopped, the agent composes.
const onStage = () => stagePlaying() && stageParts().length > 0;
function stageState() {
  return formatPerformanceState(stageParts(), { timeMs: stageTimeMs(), waiting: stageWaiting, playing: stagePlaying() });
}
function stageSignal(name, goTo) {
  if (typeof window.sendSignal !== 'function' || !stagePlaying()) {
    return { __error: 'not playing — press play (the sequencer checkbox) first; signals only reach a running song' };
  }
  const ok = window.sendSignal(name, goTo || null);
  if (!ok) return { __error: 'the song is not running — press play first' };
  const cur = partAt(stageParts(), stageTimeMs());
  return goTo
    ? `→ "${goTo}": ${cur ? `when "${cur.name}" has played out` : 'at the end of the current part'}`
    : `signal "${name}" sent${stageWaiting ? `: leaving the "${stageWaiting.name}" wait when the part has played out` : ' (no wait engaged — it applies when the song reaches one)'}`;
}
window.addEventListener('wasmmusic-signal', (e) => {
  const d = e.detail || {};
  if (d.waiting) stageWaiting = { name: d.waiting, loop: d.loop };
  if (d.resumed !== undefined || d.jumping) stageWaiting = d.jumping ? stageWaiting : null;
  if (onStage()) setStatus(`on stage — ${stageState()}`);
});
const registry = {
  // ---- performance mode: the stage tools (role 'performance') ----
  list_parts: async () => {
    const parts = stageParts();
    const lines = parts.map((p, i) => {
      const next = parts[i + 1];
      const bars = p.barMs ? Math.round(((next ? next.time : (window.lastCompiledEventList || []).slice(-1)[0]?.time || p.time) - p.time) / p.barMs) : null;
      const waits = p.waits.map((w) => `wait "${w.name}" (${w.loop})`).join(', ');
      return `${i + 1}. ${p.name}${bars !== null ? ` — ${bars} bar(s)` : ''}${waits ? `, ${waits}` : ''}`;
    });
    return [stageState(), ...lines].join('\n');
  },
  go_to_part: async ({ part }) => {
    const parts = stageParts();
    const hit = parts.find((p) => p.name === part) || parts.find((p) => p.name.toLowerCase() === String(part || '').toLowerCase());
    if (!hit) return { __error: `no part "${part}". Parts: ${parts.map((p) => p.name).join(', ') || '(none — the song has no definePartStart() markers)'}` };
    return stageSignal('go', hit.name);
  },
  send_signal: async ({ name }) => stageSignal(name || 'go', null),

  get_song: async () => songsourceeditor.doc.getValue(),
  set_song: async ({ source }) => {
    writeEditor(songsourceeditor, source);
    return ['song updated', ...songSourceWarnings(source)].join(' ');
  },
  get_synth: async () => synthsourceeditor.doc.getValue(),
  set_synth: async ({ source }) => { writeEditor(synthsourceeditor, source); return 'synth updated'; },
  edit_synth: async (args) => applyEdit(synthsourceeditor, args),
  edit_song: async (args) => {
    const result = applyEdit(songsourceeditor, args);
    if (result && result.__error) return result;
    return [result, ...songSourceWarnings(songsourceeditor.doc.getValue())].join(' ');
  },
  grep_synth: async (args) => grepDoc(synthsourceeditor, args),
  grep_song: async (args) => grepDoc(songsourceeditor, args),

  // ---- the visualizer shader (GLSL) ----
  // The song's visuals only reach the screen through uniforms this document
  // declares, so shader edits and song edits belong to the same job. Every
  // write reports back what the song schedules but the shader can't show.
  get_shader: async () => shadersourceeditor.doc.getValue() || '(no shader — the shader editor is empty)',
  set_shader: async ({ source }) => {
    writeEditor(shadersourceeditor, source);
    return ['shader updated', ...applyShaderLive(), ...shaderWarnings()].join('\n');
  },
  edit_shader: async (args) => {
    const result = applyEdit(shadersourceeditor, args);
    if (result && result.__error) return result;
    return [result, ...applyShaderLive(), ...shaderWarnings()].join('\n');
  },
  grep_shader: async (args) => grepDoc(shadersourceeditor, args),
  // The agent's eyes: frames of the CURRENT shader at chosen song times, as
  // one labelled contact sheet. Note uniforms are replayed from the compiled
  // song, so a frame is what the app shows at that moment of THIS song; with
  // nothing compiled a fake energy band stands in (like the headless harness).
  // The sheet is also shown in the chat panel, so the user sees exactly what
  // the agent judged.
  render_shader: async ({ times, energy, width }) => {
    const source = shadersourceeditor.doc.getValue();
    if (!source.trim()) return { __error: 'the shader editor is empty — nothing to render (set_shader first)' };
    let ts;
    try { ts = parseRenderTimes(times); } catch (e) { return { __error: e.message }; }
    const w = Math.max(160, Math.min(1280, Math.round(Number(width) || 640)));
    const h = Math.round((w * 9) / 16);
    const eventlist = window.lastCompiledEventList;
    const fake = energy !== undefined && energy !== null && Number.isFinite(Number(energy));
    const useSong = !fake && !!(eventlist && eventlist.length);
    const noteStatesAt = useSong ? (t) => noteStatesAtTime(eventlist, t) : () => fakeNoteStates(fake ? energy : 0.5);
    let r;
    try {
      r = renderShaderFrames(source, { times: ts, width: w, height: h, noteStatesAt });
    } catch (e) {
      return { __error: `shader failed to compile:\n${String(e?.message || e)}` };
    }
    addImage(r.dataUrl, `render_shader: t = ${ts.join('s, ')}s`);
    const how = useSong ? 'note uniforms replayed from the compiled song'
      : fake ? `note uniforms faked at energy ${Number(energy)}`
        : 'note uniforms FAKED at energy 0.5 — nothing is compiled; run compile to see the real song';
    const lines = [`rendered ${ts.length} frame(s) of the current shader at ${w}x${h}, ${how}. Look at the image: framing, proportions, what reacts.`];
    for (const fr of r.frames) {
      lines.push(`t=${fr.t}s: ${fr.litPct}% of pixels lit, mean brightness ${fr.brightness}%`
        + (fr.sounding !== null ? `, ${fr.sounding} note(s) sounding` : '')
        + (fr.changedPct !== null ? `, ${fr.changedPct}% of pixels differ from the previous frame` : ''));
    }
    if (r.frames.every((fr) => fr.litPct === 0)) lines.push('WARNING: every frame is black — the shader draws nothing at these times.');
    return { text: [...lines, ...shaderWarnings()].join('\n'), image: r.dataUrl.split(',')[1], mimeType: 'image/jpeg' };
  },

  // ---- Faust instrument authoring (OPFS faust/ folder; needs ?gitrepo= mode) ----
  list_faust: async () => {
    try {
      const all = await listfiles(FAUST_DIR);
      const lines = [];
      for (const f of all.filter(isFaustSource)) {
        const rel = f.slice(FAUST_DIR.length);
        if (isScratch(f, FAUST_DIR)) { lines.push(`${rel}  (scratch)`); continue; }
        if (!isLibrary(f)) { lines.push(rel); continue; }
        const users = (await libraryDependents(faustIO, f, FAUST_DIR)).map((d) => d.slice(FAUST_DIR.length));
        lines.push(`${rel}  (library${users.length ? `, imported by ${users.join(', ')}` : ''})`);
      }
      return lines.length ? lines.join('\n') : '(no .dsp instruments yet)';
    } catch (e) { return faustUnavailable(e); }
  },
  clear_scratch: async () => {
    const users = scratchImports(synthsourceeditor.doc.getValue());
    if (users.length) return { __error: `synth.ts still imports from scratch/ — remove these lines first (edit_synth), then clear:\n${users.join('\n')}` };
    try {
      const gone = await clearScratch(faustIO, FAUST_DIR);
      if (typeof window.refreshFaustFileList === 'function') { try { await window.refreshFaustFileList(); } catch { /* non-fatal */ } }
      const names = gone.filter(isFaustSource).map((p) => p.slice(FAUST_DIR.length));
      return names.length ? `cleared faust/scratch/: ${names.join(', ')}` : 'faust/scratch/ is already empty';
    } catch (e) { return faustUnavailable(e); }
  },
  read_faust: async ({ path }) => {
    try { return await readfile(FAUST_DIR + normDsp(path)); }
    catch (e) { return faustUnavailable(e, FAUST_DIR + normDsp(path)); }
  },

  // Surgical .dsp edit. Everything a .dsp change needs — transpile, staging,
  // the editor refresh — already lives in write_faust, so this reads the
  // CURRENT file, applies the replacement to it, and hands the result over.
  // Reading first is the whole point: write_faust replaces the file wholesale,
  // and a source composed from what the agent wrote earlier silently discards
  // whatever the user changed by hand in between. That has already cost someone
  // a hand-tuned echo coefficient.
  edit_faust: async ({ path, old_string, new_string, replace_all }) => {
    const rel = normDsp(path);
    let current;
    try {
      current = await readfile(FAUST_DIR + rel);
    } catch (e) {
      return faustUnavailable(e, FAUST_DIR + rel);
    }
    const edited = applyEditToText(current, { old_string, new_string, replace_all });
    if (edited.error) return { __error: `edit_faust ${rel}: ${edited.error}` };
    const result = await registry.write_faust({ path: rel, source: edited.text });
    if (result && result.__error) return result;
    return `${rel} edited (${edited.count} replacement(s)) and re-transpiled. ${result}`;
  },

  // ---- recorded takes (OPFS repo, takes/<part>/NNN.json) ----
  list_takes: async ({ folder, limit } = {}) => {
    const prefix = (folder || 'takes').replace(/\/+$/, '') + '/';
    let files;
    try { files = (await listfiles(prefix)).filter((f) => f.startsWith(prefix) && f.endsWith('.json')); }
    catch (e) { return faustUnavailable(e); }
    const used = new Set(playRecordingPaths(songsourceeditor.doc.getValue()));
    const takes = [];
    for (const path of files) {
      try {
        const t = JSON.parse(await readfile(path));
        if (t.format !== TAKE_FORMAT) continue;
        takes.push({ path, t });
      } catch { /* not a take file */ }
    }
    if (!takes.length) return `(no takes under ${prefix} — record with startRecording({ takes: true }) in the song)`;
    takes.sort((a, b) => String(b.t.recordedAt).localeCompare(String(a.t.recordedAt)) || b.path.localeCompare(a.path));
    const shown = takes.slice(0, limit > 0 ? limit : 20);
    const lines = shown.map(({ path, t }) => {
      const notes = t.notes.filter((e) => (e[1] & 0xf0) === 0x90 && e[3] > 0).length;
      return `${path}  part ${t.part ?? '-'}, take ${t.index}, ${notes} note${notes === 1 ? '' : 's'}, ${t.lengthBeats} beats`
        + `${t.startBeat > 0 ? `, began late at beat ${t.startBeat}` : ''}${t.complete ? '' : ', INTERRUPTED'}, recorded ${t.recordedAt}${used.has(path) ? '  [in the song]' : ''}`;
    });
    if (takes.length > shown.length) lines.push(`(${takes.length - shown.length} older not shown)`);
    return lines.join('\n');
  },

  bake_take: async ({ path, quantize, channel } = {}) => {
    let take;
    try {
      take = JSON.parse(await readfile(path));
      checkTake(take, path);
    } catch (e) { return { __error: `bake_take: ${path}: ${e.message} (list_takes shows the takes)` }; }
    const defaults = { quantize: quantize > 0 ? quantize : undefined, channel: Number.isInteger(channel) ? channel : undefined };
    const { text, count } = bakeTakeInSource(songsourceeditor.doc.getValue(), path, take, defaults);
    if (!count) {
      return `the song has no playRecording('${path}') call, so nothing was changed. The take as track code `
        + `(place it with edit_song; the last line waits for the take's length):\n${takeToSource(take, defaults, { comment: `take ${path}` })}`;
    }
    writeEditor(songsourceeditor, text);
    return [`baked ${path} into the song (${count} call${count === 1 ? '' : 's'} replaced) — compile to hear it`, ...songSourceWarnings(text)].join(' ');
  },

  delete_takes: async ({ paths } = {}) => {
    const list = (Array.isArray(paths) ? paths : String(paths ?? '').split(/[\s,]+/)).filter((p) => typeof p === 'string' && p);
    if (!list.length) return { __error: 'delete_takes: no paths given (list_takes shows the takes)' };
    const played = new Set(playRecordingPaths(songsourceeditor.doc.getValue()));
    const deleted = [], kept = [];
    for (const path of new Set(list)) {
      if (played.has(path)) { kept.push(`${path}: the song plays it (bake_take it or remove the call first)`); continue; }
      try { checkTake(JSON.parse(await readfile(path)), path); }
      catch (e) { kept.push(`${path}: ${/not a take file/.test(e.message) ? e.message : 'no such take'}`); continue; }
      await unlinkfile(path);
      takeDeleted(path);
      deleted.push(path);
    }
    const lines = [];
    if (deleted.length) lines.push(`deleted ${deleted.length} take${deleted.length === 1 ? '' : 's'}: ${deleted.join(', ')}`);
    if (kept.length) lines.push(`not deleted:\n${kept.join('\n')}`);
    return deleted.length ? lines.join('\n') : { __error: `delete_takes: ${lines.join('\n')}` };
  },

  // ---- git history (OPFS repo) — inspect commits / restore a committed file ----
  git_log: async () => {
    try { return (await gitLog()) || '(no commits yet)'; }
    catch (e) { return faustUnavailable(e); }
  },
  // Read a file's committed content at a git ref (default HEAD). Use to restore
  // something that was overwritten in the editor but is safe in a commit.
  read_committed: async ({ path, ref = 'HEAD' }) => {
    const spec = `${ref}:${path}`;
    try {
      try { return await gitCommand('show', [spec]); }
      catch { return await gitCommand('cat-file', ['-p', spec]); }
    } catch (e) {
      return { __error: `couldn't read ${spec} from git: ${String(e?.error || e?.message || e)}` };
    }
  },
  // The app's Commit & Sync button. After a sync the editors are reloaded from
  // the repo, so unsaved text is written there first: it would be lost, and the
  // user means what they see when they say "commit this".
  commit_and_push: async ({ message } = {}) => {
    const text = String(message ?? '').trim();
    if (!text) return { __error: 'commit_and_push: a commit message is required' };
    if (!gitWorker) return { __error: 'commit_and_push: no project repo is open (the app needs ?gitrepo=<name>)' };
    if (needsNearSignIn()) {
      return { __error: 'commit_and_push: nothing was committed. This repo is on NEAR and the user has not signed in; only a click by them can open the wallet. Ask them to press "Commit & Sync" once; after that you can do it.' };
    }
    const notes = [];
    const paths = editorFilePaths();
    for (const [name, editor] of [['song', songsourceeditor], ['synth', synthsourceeditor], ['shader', shadersourceeditor]]) {
      const source = editor.doc.getValue();
      if (!source.trim()) continue;
      if (!paths[name]) { notes.push(`The ${name} editor has never been saved, so it is not in the repo (compile saves it).`); continue; }
      const saved = await readfile(paths[name]).catch(() => null);
      if (saved === source) continue;
      await writefileandstage(paths[name], source);
      notes.push(`${paths[name]} had unsaved edits; they were saved first, without compiling.`);
    }
    let result;
    try {
      result = await commitAndSyncRemote(text);
    } catch (e) {
      const why = String(e?.error || e?.message || e).trim();
      return { __error: [
        e?.committed ? 'The changes ARE committed locally, but the push FAILED, so they are not on the remote.' : 'Nothing new was committed, and syncing with the remote FAILED.',
        why,
        e?.httpStatus === 401 ? 'The remote needs an access token and none was accepted.' : '',
        ...notes,
      ].filter(Boolean).join('\n') };
    }
    const author = commitAuthor();
    return [
      result.committed ? 'committed and pushed' : 'there was nothing to commit; the repo is synced with the remote',
      result.committed ? (author ? `author: ${author.username} <${author.useremail}>`
        : 'author: ANONYMOUS, because none is set. The user can set it with the "Author" button next to "Commit & Sync".') : '',
      ...notes,
    ].filter(Boolean).join('\n');
  },
  // Write a .dsp AND transpile it to AssemblyScript (same as the app's faust save):
  // persists faust/<name>.dsp + faust/<name>.ts and reports the generated classes.
  // Per-step timings are logged + appended to the result: manual runs are ~1s but
  // agent-driven runs have been observed at 47-111s, so we need to see WHICH step
  // stalls (git-worker write? transpile? UI refresh?) and the tab visibility
  // (a hidden tab throttles main-thread work like the faust transpile hard).
  write_faust: async ({ path, source }) => {
    const rel = normDsp(path);
    const stem = rel.replace(/\.(dsp|lib)$/, '');
    const t0 = performance.now();
    const marks = [`visibility=${document.visibilityState}`];
    let last = t0;
    const mark = (label) => { const now = performance.now(); marks.push(`${label}=${((now - last) / 1000).toFixed(1)}s`); last = now; };
    try {
      let ts;
      let saved;
      try {
        // the same save as the Faust editor: the source first, then the
        // transpile with its sibling .dsp/.lib files (a .lib re-transpiles
        // every instrument that imports it)
        saved = await saveFaustSource(faustIO, FAUST_DIR + rel, source, FAUST_DIR);
        ts = saved.ts;
      } catch (e) {
        // Structured compiler diagnostics (error-model v2): give the agent
        // the typed projection — stable code, category, exact location,
        // facts and fixes — instead of one flattened message.
        const structured = e?.faustDiagnostics
          ? formatDiagnosticsForAgent(e.faustDiagnostics, e.faustSource ?? source)
          : '';
        const detail = structured || e?.message || String(e);
        return { __error: `Faust transpile failed for ${rel}:\n${detail}` };
      }
      mark('write+transpile');
      if (saved.kind === 'lib') {
        if (typeof window.refreshFaustFileList === 'function') { try { await window.refreshFaustFileList(); } catch { /* non-fatal */ } }
        const names = (list) => list.map((r) => r.path.slice(FAUST_DIR.length)).join(', ');
        const failed = saved.failed.map((f) => {
          const e = f.error;
          const detail = e?.faustDiagnostics ? formatDiagnosticsForAgent(e.faustDiagnostics, e.faustSource ?? '') : (e?.message || String(e));
          return `${f.path.slice(FAUST_DIR.length)}:\n${detail}`;
        });
        const msg = `${rel} saved (library). ` + (saved.rebuilt.length
          ? `Re-transpiled the instruments that import it: ${names(saved.rebuilt)}. Compile to hear the change.`
          : 'No instrument imports it yet.');
        return failed.length ? { __error: `${msg}\nTranspile FAILED for:\n${failed.join('\n\n')}` } : msg;
      }
      // refresh the app's Faust file dropdown so the user sees the new instrument
      if (typeof window.refreshFaustFileList === 'function') { try { await window.refreshFaustFileList(); } catch { /* non-fatal */ } }
      // and reflect the written .dsp in the editor even when it's the file already
      // on screen (dropdown refresh alone won't reload the current selection).
      if (typeof window.showFaustFileInEditor === 'function') { try { await window.showFaustFileInEditor(FAUST_DIR + rel); } catch { /* non-fatal */ } }
      mark('ui-refresh');
      const timing = `${((performance.now() - t0) / 1000).toFixed(1)}s total (${marks.join(', ')})`;
      console.log(`[studio-agent] write_faust ${rel}: ${timing}`);
      return `${faustRegistrationHint(ts, stem).message} [timing: ${timing}]`;
    } catch (e) { return faustUnavailable(e); }
  },
  compile: async () => {
    try {
      // Same as the app's save button: saves + compiles AND applies the new
      // wasm/eventlist to the audio worklet, so a track that is already
      // playing becomes audible with the changes — without starting playback
      // when stopped.
      await window.saveSong();
    } catch (e) {
      return { __error: String(e?.message || e) };
    }
    const err = readErrorPanel();
    // Visuals the song scheduled that the shader can't show are read straight
    // from the app rather than the panel — a later synth warning would
    // otherwise overwrite them there.
    const visual = shaderWarnings();
    // What the song actually PLAYS, read from the compiled event list. The
    // agent cannot hear the result, so anomalies here (nothing sounds at all,
    // instruments that never overlap) are the only signal that a song is
    // structurally wrong despite compiling cleanly.
    const events = songEventAnomalies();
    // Whether anything is actually AUDIBLE. A Faust voice with no `gate`
    // compiles, registers and plays silence, and the agent cannot hear that —
    // so probe the channels the song really plays before it reports success.
    const audio = await silentChannelWarnings();
    if (!err) return ['compiled OK', ...visual, ...events, ...audio].join('\n');
    // The panel also surfaces NON-fatal AssemblyScript warnings (AS233/AS235…)
    // after a successful build — reporting those as an error makes models
    // "fix" working code. Only real ERROR lines fail the tool.
    const text = err.replace(/^Error:\s*/, '');
    const onlyWarnings = /^WARNING/i.test(text) && !/(^|\n)\s*ERROR/.test(text);
    if (onlyWarnings) {
      return ['compiled OK (non-fatal AssemblyScript warnings in the panel — ignore them)', ...visual, ...events, ...audio].join('\n');
    }
    return { __error: err };
  },
  probe_instrument: async ({ channel = 0, notes, hold, velocity } = {}) => {
    const bytes = window.WASM_SYNTH_BYTES;
    if (!bytes) return { __error: 'No compiled synth yet — call compile first.' };
    let noteNumbers;
    try {
      noteNumbers = (notes ? String(notes).split(',') : ['c3', 'c4', 'c5'])
        .map((n) => n.trim()).filter(Boolean).map(parseNote);
    } catch (e) {
      return { __error: String(e.message || e) };
    }
    if (!noteNumbers.length) return { __error: 'no notes to probe' };
    let results;
    try {
      results = await probeNotes(bytes, noteNumbers, {
        channel: Number(channel) || 0,
        holdSeconds: hold > 0 ? Number(hold) : 0.4,
        velocity: velocity > 0 ? Number(velocity) : 100,
      });
    } catch (e) {
      return { __error: `probe failed: ${e.message || e}` };
    }
    return formatProbeReport(results);
  },
  // The whole mix, measured: the compiled song rendered offline through the
  // very wasm that plays (postprocess() included), then analysed the way a
  // mastering engineer reads meters. This is what the mastering specialist
  // steers by, and the producer's answer to "is it too loud / clipping".
  probe_mix: async ({ target, targetLufs, truePeakDb, tail } = {}) => {
    const bytes = window.WASM_SYNTH_BYTES;
    if (!bytes) return { __error: 'No compiled synth yet — call compile first.' };
    const eventlist = window.lastCompiledEventList;
    if (!eventlist || !eventlist.length) return { __error: 'No compiled event list available — call compile first (only the midi-synth path produces one).' };
    const t = resolveTarget({ target, targetLufs, truePeakDb });
    try {
      // rendered and analysed in a Worker: a long song is seconds of work
      const a = await measureMix(bytes, eventlist, { sampleRate: 44100, tailSeconds: tail > 0 ? Number(tail) : 1.5, bpm: songBpmFromSource(songsourceeditor.doc.getValue()) });
      return formatMixReport(a, t);
    } catch (e) {
      return { __error: `mix probe failed: ${e.message || e}` };
    }
  },
  // The numeric half of mastering, done by measurement rather than by a model:
  // wire the chain, then compile → render → analyse → adjust gain/ceiling/
  // low-mono until the target is met. Trial builds go through the compile
  // worker without touching the editors; only the result is written back and
  // saved, so the live synth ends up with exactly the settings reported.
  auto_master: async ({ target, targetLufs, truePeakDb, maxIterations } = {}) => {
    const eventlist = window.lastCompiledEventList;
    if (!eventlist || !eventlist.length) return { __error: 'No compiled event list available — call compile first (and the song must play something).' };
    const t = resolveTarget({ target, targetLufs, truePeakDb });
    const bpm = songBpmFromSource(songsourceeditor.doc.getValue());
    const faustSources = await loadFaustTsSources();
    const source = synthsourceeditor.doc.getValue();
    let trial = 0;
    const compile = async (src) => {
      // A trial marker keeps every variant distinct from the document saved
      // afterwards: the compile worker answers an unchanged source with "no
      // changes" and no wasm, which would leave the live synth on a stale build.
      const bytes = await compileWebAssemblySynth(`${src}\n// auto_master trial ${++trial}\n`, undefined, 44100, false, faustSources);
      if (!bytes) throw new Error('the compiler returned no wasm for a trial build');
      return bytes;
    };
    let r;
    try {
      r = await autoMaster({
        source, target: t, compile,
        measure: (bytes) => measureMix(bytes, eventlist, { sampleRate: 44100, tailSeconds: 1.5, bpm }),
        maxIterations: maxIterations > 0 ? Number(maxIterations) : 6,
        log: (line) => addLine('tool', `   · auto_master ${line}`),
      });
    } catch (e) {
      return { __error: `auto_master failed: ${e.message || e}` };
    }
    let tail = '';
    if (r.final && r.source !== source) {
      writeEditor(synthsourceeditor, r.source);
      try {
        await window.saveSong();
      } catch (e) {
        return { __error: `the mastering settings were written to synth.ts but compile/save failed: ${e?.message || e}` };
      }
      const err = readErrorPanel();
      if (err && /(^|\n)\s*ERROR/.test(err)) return { __error: err };
      tail = '\n\nsynth.ts updated and saved (compiled OK); a playing track has the new settings now.';
    }
    return formatAutoMasterReport(r) + tail;
  },
  song_summary: async () => {
    const summary = analyzeCompiledSong();
    if (!summary) {
      return { __error: 'No compiled event list available — call compile first (and note that only the midi-synth path produces one).' };
    }
    return formatSongSummary(summary);
  },
  // NOTE: intentionally NO `play` tool — starting playback is the user's
  // action (play button). The agent saves via `compile`; a playing track
  // picks the changes up live.
  stop: async () => { window.stopaudio(); return 'stopped'; },

  // ---- scripting: compute an edit over the documents' DATA ----
  // The agent's "shell": a snippet in the QuickJS song sandbox (deadline,
  // no DOM/network) over the document text, with note-row helpers in scope.
  // Writes come back through the opt-in host function and land on the editors
  // exactly like set_song/set_synth/set_shader — same lint warnings included —
  // so the transformed notes never pass through the model.
  run_script: async ({ code }) => {
    const song = songsourceeditor.doc.getValue();
    const values = {
      song,
      synth: synthsourceeditor.doc.getValue(),
      shader: shadersourceeditor.doc.getValue(),
      events: window.lastCompiledEventList || null,
      bpm: songBpmFromSource(song),
    };
    const editors = { song: songsourceeditor, synth: synthsourceeditor, shader: shadersourceeditor };
    const write = async (name, text) => {
      const editor = editors[name];
      const before = editor.doc.getValue().split('\n').length;
      writeEditor(editor, text);
      const warnings = name === 'song' ? songSourceWarnings(text) : name === 'shader' ? [...applyShaderLive(), ...shaderWarnings()] : [];
      return { message: `${name} updated (${before} → ${text.split('\n').length} lines)`, warnings };
    };
    let result;
    try {
      result = await runAgentScript(String(code || ''), values, { write });
    } catch (e) {
      return { __error: String(e?.message || e) };
    }
    const text = formatScriptResult(result);
    return result.error ? { __error: text } : text;
  },
};

// Analyse the event list stashed by the last compile (editorcontroller.js).
function analyzeCompiledSong() {
  const eventlist = window.lastCompiledEventList;
  if (!eventlist || !eventlist.length) return null;
  const source = songsourceeditor.doc.getValue();
  return summarizeSongEvents(eventlist, songBpmFromSource(source), {
    instruments: declaredInstruments(source),
    // The user's audition marker: the digest must say the song is cut there
    // on purpose, or the agent "repairs" it by deleting the user's line.
    playFromHereLine: playFromHereLine(source),
  });
}

// Probe every channel the song actually plays, using a note it really uses, and
// report the ones that make no sound.
//
// STRICTLY BUDGETED. Rendering is synchronous and blocks the main thread, and
// `compile` is already the slowest tool there is (a full asc build). On a loaded
// CI runner the two together blew the agent harness's 30s tool timeout — the
// tool queue is serialized, so a slow compile stalls everything behind it.
// So: a short render (an envelope opens within milliseconds — 0.2s is ample to
// tell sound from silence), a cap on channels, a wall-clock budget, and a yield
// between probes so the socket keeps pumping. Verification must never be the
// reason a compile appears to hang.
const PROBE_BUDGET_MS = 2000;
const PROBE_MAX_CHANNELS = 4;

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

async function silentChannelWarnings() {
  try {
    const bytes = window.WASM_SYNTH_BYTES;
    const summary = analyzeCompiledSong();
    if (!bytes || !summary || !summary.sounding.length) return [];
    const warnings = [];
    const deadline = Date.now() + PROBE_BUDGET_MS;
    let probed = 0;
    for (const channel of summary.sounding) {
      if (probed >= PROBE_MAX_CHANNELS || Date.now() > deadline) {
        warnings.push(`(audio probe stopped after ${probed} channel(s) to keep compile responsive — `
          + 'run probe_instrument on the rest if you need to check them)');
        break;
      }
      const note = firstNoteOnChannel(channel.channel);
      if (note === null) continue;
      await yieldToEventLoop();
      probed++;
      const result = await probeNote(bytes, { channel: channel.channel, note, holdSeconds: 0.2, tailSeconds: 0.15 });
      if (result.silent) {
        warnings.push(
          `WARNING: channel ${channel.channel} plays ${channel.notes} note(s) but produces NO SOUND `
          + `(probed ${noteName(note)}). It compiled and registered — do NOT report this as ready. `
          + 'A Faust voice is triggered ONLY by `gate`: an instrument that declares none, or drives its envelope from a '
          + 'control of its own naming, is silent however good the DSP is. Fix the .dsp, compile, and probe again.'
        );
      }
    }
    return warnings;
  } catch (e) {
    console.error('instrument probe failed', e);
    return [];
  }
}

function firstNoteOnChannel(channel) {
  const eventlist = window.lastCompiledEventList || [];
  for (const evt of eventlist) {
    const [status, note, velocity] = evt.message || [];
    if (status === undefined) continue;
    if ((status & 0xf0) === 0x90 && velocity > 0 && (status & 0x0f) === channel) return note;
  }
  return null;
}

function songEventAnomalies() {
  try {
    const summary = analyzeCompiledSong();
    return summary ? songEventWarnings(summary) : [];
  } catch (e) {
    console.error('song event analysis failed', e);
    return [];
  }
}

// Faust file helpers (normDsp is imported from tools-core.js)
// The repo as the shared Faust save logic sees it (faust/faust-files.js):
// the same save and transpile as the Faust editor.
const faustIO = { readfile, listfiles, writefileandstage, unlinkfile, transpile: transpileDspSource };

function faustUnavailable(e, path = null) {
  const msg = String(e?.message || e);
  // errno 44 is ENOENT: the repo is there, the file is not
  if (path && (e?.errno === 44 || /errno"?\s*:?\s*44|ENOENT|no such file/i.test(JSON.stringify(e) + msg))) {
    return { __error: `${path} does not exist. list_faust shows the Faust files (instruments .dsp and libraries .lib).` };
  }
  return { __error: `Faust/OPFS not available (${msg}). The app must be opened with a ?gitrepo=… URL so the OPFS git working tree exists.` };
}

function readErrorPanel() {
  const el = shadow && shadow.getElementById('errormessages');
  if (!el || el.style.display === 'none') return '';
  const span = el.querySelector('span');
  return span ? span.innerText.trim() : '';
}

// ---- WebSocket lifecycle ----------------------------------------------------
function connect() {
  // In NEAR AI mode the local agent isn't used: don't run the reconnect loop —
  // its onclose fired every 3s, killing the activity spinner and stomping the
  // status line ("connecting to ws://…") while a NEAR AI request was in flight.
  if (nearaiConfig()) {
    socket = null;
    setStatus(`NEAR AI: ${nearaiConfig().model}`);
    setTimeout(connect, RECONNECT_MS * 4); // re-check in case /nearai off
    return;
  }
  const port = window.STUDIO_AGENT_PORT || DEFAULT_PORT;
  setStatus(`connecting to ws://localhost:${port}…`);
  socket = new WebSocket(`ws://localhost:${port}`);

  socket.onopen = () => setStatus('connected');
  socket.onclose = () => {
    if (nearaiConfig()) { setTimeout(connect, RECONNECT_MS); return; } // switched provider — leave UI alone
    if (activityTimer) { clearInterval(activityTimer); activityTimer = null; setBusy(false); }
    const s = el('studioagentstatus'); if (s) s.classList.remove('working');
    setStatus('disconnected — retrying…');
    setTimeout(connect, RECONNECT_MS);
  };
  socket.onerror = () => { if (!nearaiConfig()) setStatus('connection error (is studio-agent running?)'); };
  socket.onmessage = (ev) => onMessage(JSON.parse(ev.data));
}

async function onMessage(msg) {
  switch (msg.t) {
    case 'session':
      sessionId = msg.sessionId;
      saveSession();
      setPhase('thinking…');
      break;
    case 'text':
      appendAgentText(msg.text);
      setPhase('responding…');
      break;
    case 'tool': // the assistant (or its specialist) decided to use a tool (informational)
      if (msg.sub) {
        addLine('tool', `   ↳ ${shortName(msg.name)} (${msg.sub} specialist)`);
        setPhase(`${msg.sub} specialist: ${shortName(msg.name)}…`);
      } else {
        addLine('tool', `⚙ ${shortName(msg.name)}`);
        setPhase(`running ${shortName(msg.name)}…`);
      }
      break;
    case 'specialist': // a nested specialist run started / ended inside the turn
      if (msg.state === 'start') {
        addLine('tool', `— ${msg.role} specialist started${msg.name ? ` (${msg.name})` : ''} —`);
        setPhase(`${msg.role} specialist…`);
      } else {
        addLine('tool', `— ${msg.role} specialist finished: ${msg.ok ? 'OK' : 'FAILED'} —`);
        setPhase('thinking…');
      }
      break;
    case 'tool_call': // request to EXECUTE a tool in the browser
      // Run STRICTLY one at a time: the agent can fire several tool calls at once,
      // and concurrent heavy ops (faust transpile / wasm-git worker / compile) share
      // single-instance resources and stall if overlapped. Queue keeps arrival order.
      toolQueue = toolQueue.then(() => runTool(msg));
      break;
    case 'done': {
      const agentText = turnText;
      if (agentText) { conversation.push({ role: 'agent', text: agentText }); saveSession(); }
      finishAgentMessage();
      stopActivity('done ✓');
      setBusy(false);
      break;
    }
    case 'compacting': // server-initiated proactive /compact of a large session
      addLine('tool', `— auto-compacting conversation (~${Math.round((msg.tokens || 0) / 1000)}k tokens of context)… —`);
      break;
    case 'compact': // the SDK compacted the session (auto, or the user sent /compact)
      addLine('tool', `— conversation compacted (${msg.metadata?.trigger || 'auto'}) —`);
      break;
    case 'summary': // the compact summary text — persist it with the session
      sessionSummary = msg.text || null;
      saveSession();
      break;
    case 'freshsession': // resume failed (e.g. repo opened on another machine)
      addLine('tool', '— previous session not on this machine; started fresh from the saved summary —');
      break;
    case 'aborted': // the server acknowledged the stop request
      if (!msg.stopped) addLine('tool', '— nothing was running —');
      break;
    case 'stopped': { // the turn actually ended because it was stopped
      // Keep whatever the agent had already said: the work it completed before
      // the stop is real, and losing it would make Stop feel destructive.
      const partial = turnText;
      if (partial) { conversation.push({ role: 'agent', text: partial }); saveSession(); }
      addLine('tool', '— stopped —');
      finishAgentMessage();
      stopActivity('stopped');
      setBusy(false);
      break;
    }
    case 'error':
      addLine('error', `⚠ ${msg.error}`);
      finishAgentMessage();
      stopActivity('error ✗');
      setBusy(false);
      break;
  }
}

async function runTool({ id, name, args }) {
  const fn = registry[name];
  if (!fn) return reply(id, false, `unknown tool ${name}`);
  // Tell the server execution has actually begun (the serial queue may have
  // held this call for a while) — its run-timeout is armed from this moment,
  // so a call waiting behind a heavy Faust transpile isn't falsely timed out.
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: 'tool_started', id }));
  }
  // Timing diagnostics: agent-driven tools have been observed 50-100x slower
  // than the same operations run manually — log duration + tab visibility per
  // tool so the stalling layer is identifiable in the browser console.
  const t0 = performance.now();
  const vis0 = document.visibilityState;
  const finish = (ok) => {
    const secs = (performance.now() - t0) / 1000;
    if (secs > 2) console.warn(`[studio-agent] ${shortName(name)} took ${secs.toFixed(1)}s (${ok ? 'ok' : 'error'}, visibility ${vis0}→${document.visibilityState})`);
    // The tool is done in the browser — anything from here on is the model
    // reading the result. Without this, the status keeps blaming the last
    // tool ("running grep_song… 51s") for what is model thinking time.
    setPhase('thinking…');
  };
  try {
    const result = await fn(args || {});
    if (result && result.__error) {
      finish(false);
      addLine('error', `✗ ${shortName(name)}: ${result.__error}`);
      reply(id, false, result.__error);
    } else {
      finish(true);
      reply(id, true, result);
    }
  } catch (e) {
    finish(false);
    const emsg = String(e?.message || e);
    addLine('error', `✗ ${shortName(name)}: ${emsg}`);
    reply(id, false, emsg);
  }
}

function reply(id, ok, result) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: 'tool_result', id, ok, result }));
  }
}

async function sendChat(text) {
  // /nearai provider commands are handled locally and never enter the
  // conversation (the API key must not be persisted into the OPFS repo).
  if (text.startsWith('/nearai')) { handleNearaiCommand(text); return; }
  if (/^\/(new|sessions|resume)\b/.test(text)) { await handleSessionCommand(text); return; }

  // Performance mode: the fast path first. An instruction that names a part
  // (or says "next") is dispatched right here — no model, no round trip —
  // and only what the panel cannot read goes to the stage-hand role.
  if (onStage()) return sendPerformance(text);

  // The agent works inside a project repo only: instruments live in the OPFS
  // faust/ folder, the session is saved to the repo, and the specialist writes
  // .dsp files there. Without a repo half the tools would fail one by one.
  if (!gitWorker) {
    addLine('error', 'The studio agent needs a project repo: open the app with ?gitrepo=<name> (a local-only name is fine) so there is an OPFS working tree for instruments and the session.');
    return false;
  }

  // One turn at a time. Sending into a running turn corrupts the shared
  // history; the caller puts the text back in the box so nothing is lost.
  if (turnRunning) {
    addNotice('— a turn is still running. Press Escape (or Stop) to end it, then send again —');
    return false;
  }

  if (nearaiConfig()) {
    addLine('user', text);
    conversation.push({ role: 'user', text });
    saveSession();
    finishAgentMessage();
    setBusy(true);
    startActivity();
    runNearaiTurn(text);
    return;
  }

  if (!socket || socket.readyState !== WebSocket.OPEN) {
    setStatus('not connected');
    const line = addLine('tool', '— no AI connected. Connect your NEAR AI account, or start the local studio-agent — ');
    line.appendChild(accountButton());
    return false;   // keeps what was typed
  }
  addLine('user', text);
  conversation.push({ role: 'user', text });
  saveSession();
  finishAgentMessage();
  setBusy(true);
  startActivity();
  // The server has no view of OPFS, so the project's kit has to travel from
  // here. It rides on EVERY turn: the server builds the system prompt per
  // query, and an unchanged prompt keeps the cached prefix intact.
  const kit = (await loadKit()).text;
  // summary rides along so the server can seed a FRESH session from it when
  // the sessionId can't be resumed (SDK sessions are per-machine).
  socket.send(JSON.stringify({ t: 'chat', text, sessionId, summary: sessionSummary, kit }));
}

// An instruction while the song plays. The fast path dispatches part names
// and "next" itself; anything else is a PRODUCER turn on stage: the same kit
// and tools, the stage section in the prompt and low effort, in the current
// session (/new starts a fresh one - worth it before a show). The stage state
// (where the playhead is) rides with every message.
async function sendPerformance(text) {
  if (turnRunning) { addNotice('— a turn is still running. Press Escape (or Stop) to end it, then send again —'); return false; }
  await sessionChain;   // a session command may still be in flight
  const parts = stageParts();
  addLine('user', text);
  conversation.push({ role: 'user', text, stage: true });
  const t0 = performance.now();
  const hit = matchPerformanceCommand(text, parts);
  if (hit) {
    const r = hit.goTo ? await registry.go_to_part({ part: hit.goTo }) : await registry.send_signal({ name: hit.signal });
    const line = r && r.__error ? `✗ ${r.__error}` : `${r} (${Math.round(performance.now() - t0)} ms, no model)`;
    addLine(r && r.__error ? 'error' : 'agent', line);
    conversation.push({ role: 'agent', text: line });
    saveSession();
    return;
  }
  saveSession();
  const state = stageState();
  if (nearaiConfig()) {
    finishAgentMessage(); setBusy(true); startActivity();
    runNearaiTurn(text, { parts, state });
    return;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) { setStatus('not connected'); return false; }
  finishAgentMessage(); setBusy(true); startActivity();
  const kit = (await loadKit()).text;
  socket.send(JSON.stringify({ t: 'chat', mode: 'performance', text, sessionId, summary: sessionSummary, kit, parts: parts.map((p) => ({ name: p.name })), state }));
}

// ---- NEAR AI serverless provider (no local studio-agent process) ------------
// Config lives in localStorage ONLY (never in the OPFS repo — it would get
// committed and pushed with the project).
function nearaiConfig() {
  const apiKey = localStorage.getItem('nearai-api-key');
  const enabled = apiKey || localStorage.getItem('nearai-enabled');
  if (!enabled) return null;
  const baseUrl = resolveBaseUrl({ stored: localStorage.getItem('nearai-base-url'), apiKey, hostname: location.hostname });
  // The Pages Function proxy holds the API key AND injects the system prompt +
  // tools server-side. Normally it is same-origin (a relative base URL), but an
  // absolute .../nearai/v1 also counts — that lets a locally served app drive a
  // deployed proxy (it origin-allowlists localhost), which is how the NEAR AI
  // path gets exercised without handing a key to the browser.
  const proxy = baseUrl.startsWith('/') || (!apiKey && /\/nearai\/v1\/?$/.test(baseUrl));
  if (!proxy && !apiKey) return null; // direct upstream needs the user's key
  return {
    apiKey: proxy ? null : apiKey,
    proxy,
    model: localStorage.getItem('nearai-model') || DEFAULT_MODEL,
    baseUrl,
  };
}

function handleNearaiCommand(text) {
  const parts = text.trim().split(/\s+/).slice(1);
  const activate = () => {
    nearaiMessages = null; // fresh model context on (re)configure
    if (socket) { try { socket.onclose = null; socket.close(); } catch { /* */ } socket = null; }
    const cfg = nearaiConfig();
    setStatus(`NEAR AI: ${cfg.model}${cfg.proxy ? ' (via proxy)' : ''}`);
    addLine('tool', `— NEAR AI mode ON (model ${cfg.model}${cfg.proxy ? ', server-side key via same-origin proxy' : ''}). '/nearai off' to switch back, '/nearai model <id>' to change model —`);
  };
  if (parts[0] === 'off') {
    localStorage.removeItem('nearai-api-key');
    localStorage.removeItem('nearai-enabled');
    localStorage.removeItem('nearai-base-url');
    addLine('tool', '— NEAR AI mode off; using the local studio-agent —');
    if (!socket) connect();
  } else if (parts[0] === 'model' && parts[1]) {
    localStorage.setItem('nearai-model', parts[1]);
    addLine('tool', `— NEAR AI model set to ${parts[1]} —`);
  } else if (parts[0] === 'connect') {
    openNearaiAccount();
  } else if (parts[0] === 'on') {
    // Key-free mode: go through the same-origin Pages Function, which carries
    // the server key and charges for it. Say so explicitly rather than infer
    // it from the hostname — devserver.js now serves the Functions locally, so
    // "am I on localhost" stopped being the same question as "is there a proxy".
    localStorage.setItem('nearai-enabled', '1');
    localStorage.setItem('nearai-base-url', PROXY_BASE_URL);
    localStorage.removeItem('nearai-api-key'); // proxy mode ignores it anyway
    activate();
  } else if (parts[0]) {
    // A user's own key talks to the API directly, so drop any proxy base URL a
    // previous `/nearai on` left behind — otherwise the key is silently ignored.
    localStorage.setItem('nearai-api-key', parts[0]);
    localStorage.removeItem('nearai-base-url');
    if (parts[1]) localStorage.setItem('nearai-model', parts[1]);
    activate();
  } else {
    const cfg = nearaiConfig();
    addLine('tool', cfg
      ? `— NEAR AI mode ON: ${cfg.model} @ ${cfg.baseUrl}${cfg.proxy ? ' (server-side key)' : ''} —`
      : `— NEAR AI mode off. Usage: /nearai connect (your own account) · /nearai on (server-side key) · /nearai <api-key> [model] · /nearai model <id> · /nearai off —`);
  }
}

// Serverless replacements for the local agent's repo-file access: fetch from
// the public GitHub repo via jsDelivr instead of local disk.
const REPO_CDN = 'https://cdn.jsdelivr.net/gh/petersalomonsen/javascriptmusic@master/';
async function fetchRepoFile(path) {
  const res = await fetch(REPO_CDN + path.replace(/^\/+/, ''));
  if (!res.ok) throw new Error(`could not fetch ${path} (${res.status})`);
  return res.text();
}

async function runNearaiServerlessTool(name, args, role = 'producer') {
  // Each role sees only its own tools; a call outside the role's list is a
  // model error and is answered as one rather than silently executed.
  if (!toolNamesForRole(role).includes(name)) throw new Error(`tool ${name} is not available to the ${role}`);
  const specialistRole = specialistRoleForTool(name);
  if (specialistRole) return runNearaiSpecialist(specialistRole, args);
  if (registry[name]) {
    const result = await registry[name](args || {});
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }
  if (name === 'read_repo_file') {
    const text = await fetchRepoFile(args.path);
    return text.length > 100000 ? `${text.slice(0, 100000)}\n…[truncated — file is ${text.length} chars; use load_synth_from_file/load_song_from_file for large bundles]` : text;
  }
  if (name === 'load_synth_from_file' || name === 'load_song_from_file') {
    const content = await fetchRepoFile(args.path);
    await registry[name === 'load_synth_from_file' ? 'set_synth' : 'set_song']({ source: content });
    return `loaded ${args.path} (${content.split('\n').length} lines) into the ${name === 'load_synth_from_file' ? 'synth' : 'song'} editor`;
  }
  throw new Error(`unknown tool ${name}`);
}

// The transpiled faust/*.ts of the OPFS repo, as the compiler wants them
// (same as the app's own save path does before compiling).
async function loadFaustTsSources() {
  try {
    const all = await listfiles(FAUST_DIR);
    const out = {};
    for (const p of all.filter((f) => f.endsWith('.ts'))) out[p.substring(FAUST_DIR.length)] = await readfile(p);
    return out;
  } catch (e) {
    console.warn('auto_master: could not list faust/*.ts sources', e);
    return {};
  }
}

// ---- the specialists (serverless path) ------------------------------------------
// The loop itself lives in nearai-core (runSpecialistTurn) so the bench runs
// the same code; this adds the chat lines and the in-app probe — the channel
// probe for an instrument, the whole-mix probe for a master.
async function runNearaiSpecialist(role, args = {}) {
  const cfg = nearaiConfig();
  const spec = SPECIALISTS[role];
  addLine('tool', `— ${spec.label} started${args.name ? ` (${args.name})` : ''} —`);
  setPhase(`${spec.label}…`);
  const { text, ok } = await runSpecialistTurn({
    fetchFn: nearaiFetch(), baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model, role, args,
    // NOT through toolQueue: this whole call IS the queued item the producer's
    // design_instrument occupies, and queueing behind itself would wait
    // forever. The specialist's own loop runs its tools one at a time anyway.
    runTool: (n, a, role) => runNearaiServerlessTool(n, a, role),
    probe: async (p) => {
      const r = await registry[spec.probeTool](p);
      if (r && r.__error) throw new Error(r.__error);
      return r;
    },
    onToolCall: (n) => { addLine('tool', `   ↳ ${n} (${spec.label})`); setPhase(`${spec.label}: ${n}…`); },
    onRetry: (status, delayMs, attempt) => addLine('tool', `— specialist: ${status === 429 ? 'rate limited' : status === 'network' ? 'connection dropped' : `upstream ${status}`}; retry ${attempt} in ${delayMs / 1000}s —`),
  });
  addLine('tool', `— ${spec.label} finished: ${ok ? 'OK' : 'FAILED'} —`);
  setPhase(`${cfg.model.split('/').pop()} thinking…`);
  return text;
}

let nearaiMessages = null; // model-visible history (in-memory for iteration 1)
let nearaiAbort = null;    // AbortController for the turn in flight

// ---- the session pass -----------------------------------------------------------
//
// Inference runs on OUR NEAR AI credits, so the proxy charges for it. The app
// only ever ATTACHES a pass — it never pays. Paying needs a wallet, and this
// document sets COOP (for SharedArrayBuffer), which severs window.opener and
// breaks wallet popups. So payment happens on /pay.html, exactly as sign-in
// already happens on /login.html.

/** Add the pass to a request, if we have one. */
function withPass(init = {}) {
  const pass = loadPass();
  // The pass is ours and means nothing to NEAR AI, so it never leaves for them.
  if (!pass || !nearaiConfig()?.proxy) return init;
  const headers = new Headers(init.headers || {});
  headers.set(HEADER_PASS, pass);
  return { ...init, headers };
}

let payWindow = null;

/** Open the payment page and resolve once a pass shows up (or the user gives up). */
function buyPass() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (pass) => {
      if (done) return;
      done = true;
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('message', onMessage);
      clearInterval(poll);
      resolve(pass || null);
    };
    const check = () => { const p = loadPass(); if (passRemainingSeconds(p) > 0) finish(p); };
    const onStorage = (e) => { if (e.key === 'studio-pass') check(); };
    // `storage` fires in OTHER tabs only, and COOP may have severed opener, so
    // postMessage is a hint rather than the mechanism — poll as the backstop.
    const onMessage = (e) => { if (e.origin === location.origin && e.data?.type === 'studio-pass') check(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('message', onMessage);
    const poll = setInterval(() => {
      check();
      if (payWindow && payWindow.closed) { check(); finish(loadPass()); }
    }, 700);

    payWindow = window.open('/pay.html', 'studio-pass', 'width=460,height=640');
    if (!payWindow) { finish(null); }
  });
}

// Offers still on screen waiting for a pass. A pass can arrive by routes an
// individual offer knows nothing about — another tab, a direct visit to
// /pay.html, a second window — and a button that still says "Get a session pass"
// after you have one is worse than useless: it invites you to buy twice.
const pendingOffers = new Set();

/** A pass turned up from somewhere: settle every offer waiting on one. */
function passArrived() {
  if (!(passRemainingSeconds(loadPass()) > 0)) return;
  for (const offer of [...pendingOffers]) offer.settle();
}

// `storage` fires in the OTHER tabs, which is exactly the case the offer's own
// polling cannot see.
window.addEventListener('storage', (e) => { if (e.key === 'studio-pass') passArrived(); });
// …and a claim made in a window this tab never opened only shows up on return.
window.addEventListener('focus', passArrived);

/** Render the gate as an offer with a button, not as an error. */
function offerPass(onBought) {
  const line = addLine('tool', '');
  line.textContent = '— the studio AI needs a session pass — ';
  const btn = document.createElement('button');
  btn.textContent = 'Get a session pass';
  btn.style.cssText = 'font:inherit;padding:.2rem .6rem;border-radius:.3rem;border:1px solid #4a4;background:#1a2a1a;color:#8f8;cursor:pointer';

  let settled = false;
  const offer = {
    settle() {
      if (settled) return;          // the button and `storage` can both fire
      settled = true;
      pendingOffers.delete(offer);
      line.textContent = '— session pass active —';   // replaces the button too
      onBought();
    },
  };
  pendingOffers.add(offer);

  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'waiting…';
    await buyPass();
    if (passRemainingSeconds(loadPass()) > 0) offer.settle();
    else if (!settled) { btn.disabled = false; btn.textContent = 'Get a session pass'; }
  };
  line.appendChild(btn);
  line.appendChild(document.createTextNode(' '));
  line.appendChild(accountButton());
  return line;
}

// ---- the user's own NEAR AI account ---------------------------------------------
// Connecting needs a wallet, so like payment it happens on its own page, and the
// result arrives through localStorage. Their requests then go straight to NEAR AI.
function openNearaiAccount() {
  window.open('/nearai-connect.html', 'nearai-connect', 'width=460,height=680');
}

const OFFER_BUTTON_STYLE = 'font:inherit;padding:.2rem .6rem;border-radius:.3rem;border:1px solid #4a4;background:#1a2a1a;color:#8f8;cursor:pointer';

function accountButton() {
  const btn = document.createElement('button');
  btn.textContent = 'Use my NEAR AI account';
  btn.style.cssText = OFFER_BUTTON_STYLE;
  btn.onclick = openNearaiAccount;
  return btn;
}

function offerNearaiAccount(message, onRetry) {
  const line = addLine('tool', `— ${message} — `);
  const manage = accountButton();
  manage.textContent = 'Manage account';
  line.appendChild(manage);
  if (onRetry) {
    const retry = document.createElement('button');
    retry.textContent = 'Try again';
    retry.style.cssText = `${OFFER_BUTTON_STYLE};margin-left:.4rem`;
    retry.onclick = () => { line.remove(); onRetry(); };
    line.appendChild(retry);
  }
  return line;
}

window.addEventListener('storage', (e) => {
  if (e.key !== 'nearai-api-key') return;
  const cfg = nearaiConfig();
  if (socket && cfg) { try { socket.onclose = null; socket.close(); } catch { /* */ } socket = null; }
  if (cfg && !cfg.proxy) {
    setStatus(`NEAR AI: ${cfg.model}`);
    addLine('tool', '— using your own NEAR AI account —');
  } else if (!cfg) {
    addLine('tool', '— NEAR AI account disconnected —');
    if (!socket) connect();
  }
});

// One fetch for every request of a turn — the producer's and a specialist's
// alike: the pass rides on each, Stop lands mid-loop through the abort signal,
// and the two "not really an error" statuses become typed errors the turn
// handler knows how to answer.
function nearaiFetch() {
  return async (url, init) => {
    const res = await fetch(url, { ...withPass(init), signal: nearaiAbort?.signal });
    // On the user's own account a 402 or 401 is about THEIR account. It says
    // nothing about our pass, which stays put and could not help anyway.
    if (!nearaiConfig()?.proxy && (res.status === 402 || res.status === 401)) {
      const message = res.status === 402
        ? 'Your NEAR AI account is out of credits, or this key reached its spending limit.'
        : 'NEAR AI 401: your NEAR AI key was not accepted.';
      throw Object.assign(new Error(message), { ownAccount: true });
    }
    // 503 out_of_credits is the shared pool running dry, NOT a pass problem —
    // keep the pass and say so, rather than sending them to claim again.
    if (res.status === 503) {
      const body = await res.clone().json().catch(() => ({}));
      if (body.error === 'out_of_credits') {
        throw Object.assign(new Error(body.message), { outOfCredits: true });
      }
    }
    if (res.status === 402) {
      // The server is the authority on validity, so a rejected pass is
      // dead weight — drop it rather than resend it on every retry.
      clearPass();
      throw Object.assign(new Error('payment required'), { paymentRequired: true });
    }
    return res;
  };
}

async function runNearaiTurn(text, stage = null) {
  const cfg = nearaiConfig();
  nearaiAbort = new AbortController();
  let content = stage ? `[stage] ${stage.state}\n\n${text}` : text;
  if (!nearaiMessages) {
    // The app owns the system prompt on BOTH paths now: the proxy forwards
    // whatever it is sent (bounded, and still gated by the x402 pass) and only
    // falls back to its own copy when a client sends none. So a prompt fix
    // ships with the app instead of waiting on a Pages redeploy.
    nearaiMessages = [{ role: 'system', content: buildProducerPrompt() + (stage ? buildPerformanceSection({ parts: stage.parts }) : '') + SERVERLESS_PROMPT_SUFFIX }];
    // ...and that includes a system message carrying the project kit, so the
    // kit rides in as part of the FIRST user turn instead. That is its honest
    // authority level anyway (repo content is the user talking), and merging
    // it into the turn keeps the history strictly alternating.
    const kit = formatKit((await loadKit()).text);
    if (kit) content = `${kit}\n\n---\n\n${text}`;
  }
  // Compact BEFORE the turn, not after: the proxy refuses an oversized
  // conversation outright, so arriving at the cap mid-turn loses the turn. The
  // SDK path does the same thing at its own threshold.
  if (conversationChars(nearaiMessages) > COMPACT_AT_CHARS) {
    addLine('tool', `— compacting the conversation (~${Math.round(conversationChars(nearaiMessages) / 1000)}k chars)… —`);
    setPhase('compacting…');
    try {
      const compacted = await compactConversation({
        fetchFn: (url, init) => fetch(url, { ...withPass(init), signal: nearaiAbort.signal }),
        baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model,
        messages: nearaiMessages, signal: nearaiAbort.signal,
      });
      nearaiMessages = compacted.messages;
      sessionSummary = compacted.summary;
      saveSession();
      addLine('tool', `— compacted to ~${Math.round(conversationChars(nearaiMessages) / 1000)}k chars —`);
    } catch (e) {
      // A failed compaction must not take the turn with it: the conversation is
      // long, not broken, and the turn may still fit.
      addLine('tool', `— could not compact (${String(e?.message || e).slice(0, 80)}); continuing —`);
    }
  }

  nearaiMessages.push({ role: 'user', content });
  setPhase(`${cfg.model.split('/').pop()} thinking…`);
  try {
    const { usage, answered, finishReason } = await runAgentTurn({
      fetchFn: nearaiFetch(),
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      // The producer's tool set: everything but the .dsp writers, plus
      // design_instrument. The list goes out on every path — the proxy forwards
      // it (bounded) rather than injecting its own.
      tools: toOpenAiTools(toolDefsForRole(stage ? 'performance' : 'producer')),
      messages: nearaiMessages,
      runTool: (name, args) => new Promise((resolve, reject) => {
        // reuse the same serialization as WS tool calls; once the tool is
        // done, everything after is the model reading the result — reset the
        // phase so its time isn't blamed on the tool ("running compile… 49s").
        toolQueue = toolQueue.then(() => runNearaiServerlessTool(name, args)
          .then(resolve, reject)
          .finally(() => setPhase(`${cfg.model.split('/').pop()} thinking…`)));
      }),
      onText: (t) => { appendAgentText(t); setPhase('responding…'); },
      onToolCall: (name, args) => { addLine('tool', `⚙ ${name}`); setPhase(`running ${name}…`); },
      onRetry: (status, delayMs, attempt) => { addLine('tool', `— ${status === 429 ? 'rate limited' : status === 'network' ? 'connection dropped' : `upstream ${status}`}; retry ${attempt} in ${delayMs / 1000}s —`); setPhase(`retrying (${status})…`); },
    });
    const agentText = turnText;
    if (agentText) { conversation.push({ role: 'agent', text: agentText }); saveSession(); }
    finishAgentMessage();
    if (!agentText && answered === false) {
      addLine('tool', finishReason === 'length'
        ? '— the model ran out of output budget while thinking, before it could answer. Try a smaller step —'
        : '— the model ended the turn without an answer. Send again, or rephrase —');
      stopActivity(finishReason === 'length' ? 'out of output budget' : 'no answer');
    } else {
      stopActivity(`done ✓ (${usage?.total_tokens ?? '?'} tokens)`);
    }
  } catch (e) {
    // A user-requested stop is not a failure — don't report it as one.
    if (e?.name === 'AbortError' || nearaiAbort?.signal.aborted) {
      addLine('tool', '— stopped —');
      finishAgentMessage();
      stopActivity('stopped');
    } else if (e?.outOfCredits) {
      addLine('tool', `— ${e.message} —`);
      finishAgentMessage();
      stopActivity('out of credits');
      nearaiAbort = null;
      return;
    } else if (e?.ownAccount) {
      // Fixable without losing the typed message: sort out the account, retry.
      nearaiMessages.pop();
      finishAgentMessage();
      stopActivity('NEAR AI account needs attention');
      offerNearaiAccount(e.message, () => { setBusy(true); startActivity(); runNearaiTurn(text); });
      nearaiAbort = null;
      setBusy(false);
      return;
    } else if (e?.paymentRequired) {
      // Not an error either: the turn is simply waiting to be paid for. The
      // typed message is kept so buying a pass resumes it instead of losing it.
      nearaiMessages.pop();
      finishAgentMessage();
      stopActivity('needs a session pass');
      offerPass(() => { setBusy(true); runNearaiTurn(text); });
      nearaiAbort = null;
      return;
    } else {
      addLine('error', `⚠ ${e?.message || e}`);
      finishAgentMessage();
      stopActivity('error ✗');
    }
  }
  nearaiAbort = null;
  setBusy(false);
}

// ---- tiny UI helpers --------------------------------------------------------
const shortName = (n) => (n || '').replace(/^mcp__studio__/, '');

function el(id) { return shadow.getElementById(id); }
function setStatus(s) { const e = el('studioagentstatus'); if (e) e.textContent = `agent: ${s}`; }
// Whether a turn is in flight. setBusy already toggled the Send button, but a
// disabled BUTTON does not stop `form.requestSubmit()` — so Enter started a
// second turn on top of the first. Both then shared nearaiMessages and wrote
// into the same agent bubble: three quick follow-ups produced three overlapping
// requests, a history of back-to-back user messages with no assistant turn
// between them, and one reply rendered three times. To a user that looks like
// the agent stopping and never coming back.
let turnRunning = false;

function setBusy(b) {
  turnRunning = b;
  const send = el('studioagentsend');
  if (send) { send.disabled = b; send.textContent = b ? '…' : 'Send'; }
  // Stop is only offered while a turn is actually running.
  const stop = el('studioagentstop');
  if (stop) { stop.style.display = b ? '' : 'none'; stop.disabled = false; stop.textContent = 'Stop'; }
}

// Stop the running turn. The audio graph is untouched — whatever is playing
// keeps playing; only the agent's turn ends. That is the whole point on stage:
// a turn that has gone wrong costs a bar of vamping, not the performance.
function abortTurn() {
  const stop = el('studioagentstop');
  if (stop) { stop.disabled = true; stop.textContent = 'stopping…'; }
  if (nearaiConfig()) {
    if (nearaiAbort) nearaiAbort.abort();
    return;
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: 'abort' }));
  }
}

// The log reads in the order things happened: whatever the agent says after
// this line starts a new message below it, so the reply ends up last.
function addLine(kind, text) {
  agentMsgEl = null;
  const log = el('studioagentlog');
  const line = document.createElement('div');
  line.className = `sa-msg-${kind}`;
  line.textContent = text;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
  return line;
}
// A remark to the user that is not part of the turn: it goes above a message
// still being written, rather than cutting it in two.
function addNotice(text) {
  const current = agentMsgEl;
  const line = addLine('tool', text);
  if (!current) return;
  current.before(line);
  agentMsgEl = current;
}
// A rendered contact sheet in the log — what render_shader handed the model.
function addImage(dataUrl, caption) {
  const log = el('studioagentlog');
  if (!log) return;
  agentMsgEl = null;
  const line = document.createElement('div');
  line.className = 'sa-msg-tool sa-msg-image';
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = caption;
  img.title = caption;
  img.style.maxWidth = '100%';
  img.style.display = 'block';
  line.appendChild(img);
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}
function appendAgentText(t) {
  if (!agentMsgEl) {
    t = t.trimStart();
    if (!t) return; // models emit blank text between tool calls
    agentMsgEl = addLine('agent', '');
    if (turnText) turnText += '\n\n';
  }
  agentMsgEl.textContent += t;
  turnText += t;
  const log = el('studioagentlog');
  log.scrollTop = log.scrollHeight;
}
function finishAgentMessage() { agentMsgEl = null; turnText = ''; }

// ---- activity indicator: shows the agent is alive, what it's doing, elapsed time ----
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let activityTimer = null;
let turnStartMs = 0;
let phaseStartMs = 0;
let activityPhase = '';
let spinIdx = 0;
function startActivity() {
  turnStartMs = Date.now();
  phaseStartMs = turnStartMs;
  activityPhase = 'thinking…';
  const s = el('studioagentstatus');
  if (s) { s.classList.add('working'); s.classList.remove('idle'); }
  if (activityTimer) clearInterval(activityTimer);
  activityTimer = setInterval(renderActivity, 150);
  renderActivity();
}
function setPhase(p) { activityPhase = p; phaseStartMs = Date.now(); if (activityTimer) renderActivity(); }
function renderActivity() {
  spinIdx = (spinIdx + 1) % SPIN.length;
  const secs = Math.floor((Date.now() - turnStartMs) / 1000);
  const phaseSecs = Math.floor((Date.now() - phaseStartMs) / 1000);
  // Per-phase elapsed first (what THIS step has taken), turn total after —
  // "running compile… 751s" used to show turn time under the last tool's name.
  setStatus(`${SPIN[spinIdx]} ${activityPhase} ${phaseSecs}s · ${secs}s total`);
}
function stopActivity(msg) {
  if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
  const s = el('studioagentstatus');
  if (s) { s.classList.remove('working'); s.classList.add('idle'); }
  const secs = Math.floor((Date.now() - turnStartMs) / 1000);
  setStatus(`${msg} — ${secs}s`);
}

// ---- public init (called from app.js once the editors exist) ----------------
export function initStudioAgent(shadowRoot) {
  shadow = shadowRoot;
  const panel = el('studioagentpanel');
  const form = el('studioagentform');
  const input = el('studioagentinput');
  initDock(shadow);

  // The prompt box grows with what is typed (a long instruction stays readable
  // as a whole) up to the CSS max-height, then scrolls.
  // Never below its rows="2" height: back to that first, and grow only if the
  // text does not fit in it.
  const fitInput = () => {
    input.style.height = '';
    if (input.scrollHeight > input.clientHeight) {
      input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
    }
  };
  input.addEventListener('input', fitInput);

  window.toggleStudioAgent = (checked) => {
    panel.style.display = checked ? 'flex' : 'none';
    if (!checked) return;
    const log = el('studioagentlog');
    log.scrollTop = log.scrollHeight; // lines added while hidden did not scroll it
    input.focus();
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    // Clear only once the send is accepted — a refused send keeps what was
    // typed instead of swallowing it.
    if (await sendChat(text) === false) return;
    input.value = '';
    fitInput();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
    // Escape stops a running turn without reaching for the mouse — the one
    // interaction worth having a shortcut for when a set is in progress.
    if (e.key === 'Escape') { e.preventDefault(); abortTurn(); }
  });
  el('studioagentstop').addEventListener('click', abortTurn);
  el('studioagentaccount').addEventListener('click', openNearaiAccount);

  loadSession(); // restore prior conversation from the OPFS repo (if any)
  connect();

  // Test hook: lets e2e specs invoke the agent's browser tools exactly as a
  // tool_call from the server would (e.g. write_faust editor-refresh spec).
  window.studioAgentRunTool = (name, args) => registry[name]?.(args || {});
}
