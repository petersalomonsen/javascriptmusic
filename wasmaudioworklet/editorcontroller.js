import { loadScript, loadCSS } from './common/scriptloader.js';
import { addedAudio, compileSong as compileMidiSong, convertEventListToByteArraySequence, createMultipatternSequence, getSongParts, instrumentNames as midiInstrumentNames, setOpfsBinaryReader } from './midisequencer/songcompiler.js';
import { insertMidiRecording } from './midisequencer/editorfunctions.js';
import { startTakeStore } from './midisequencer/takestore.js';
import { postSong as wamPostSong, exportWAMAudio } from './webaudiomodules/wammanager.js';
import { insertRecording as insertRecording4klang } from './4klangsequencer/editorfunctions.js';
import './webaudiomodules/preseteditor.js';
import { setInstrumentNames, appendToSubtoolbar1 } from './app.js';
import { toggleSpinner } from './common/ui/progress-spinner.js';

import { readfile, writefileandstage, unlinkfile, initWASMGitClient, addRemoteSyncListener, getConfig, requestSong, listfiles } from './wasmgit/wasmgitclient.js';
import { transpileDspSource } from './faust/faust-rs-transpile.js';
import { saveFaustSource, isFaustSource, isLibrary, isScratch } from './faust/faust-files.js';
import { createPatternToolsGlobal } from './pattern_tools.js';
import { modal, modalPrompt, modalAlert } from './common/ui/modal.js';
import { zipRepo, downloadBlob } from './wasmgit/repozip.js';
import { updateSong, updateSynth, exportToWav, renderSongOffline, confirmClipping } from './synth1/audioworklet/midisynthaudioworklet.js';
import { compileWebAssemblySynth } from './synth1/browsersynthcompiler.js';

import { exportVideo, pickVideoFile, setupWebGL } from './visualizer/fragmentshader.js';
import { hasScheduledText } from './visualizer/videoscheduler.js';
import { getVisualParamNames } from './visualizer/visualparams.js';
import { visualWarnings } from './visualizer/visualwarnings.js';
import { triggerDownload } from './common/filedownload.js';
import { decodeBufferFromPNG, encodeBufferAsPNG } from './common/png.js';
import { isSointuSong, getSointuWasm, getSointuYaml } from './sointu/playsointu.js';
import { claudeBridge } from './claude-bridge-client.js';
export let songsourceeditor;
export let synthsourceeditor;
export let shadersourceeditor;
export let faustsourceeditor;
let gitrepoconfig = null;

// The repo file behind each editor, null for a document never saved.
export const editorFilePaths = () => ({
    song: gitrepoconfig?.songfilename || null,
    synth: gitrepoconfig?.synthfilename || null,
    shader: gitrepoconfig?.fragmentshader || null,
});
let currentFaustFilename = null;
let lastSavedFaustSource = null;
// True only once the current source has transpiled successfully and its .ts is
// written. Gates the "unchanged → skip" shortcut so a re-save still retries
// after a failed transpile (e.g. a sibling library that was just added).
let lastFaustTranspileOk = false;

const SONG_MODE_WASM = 'WASM';
const SONG_MODE_SOINTU = 'sointu';
const SONG_MODE_PROTRACKER = 'protracker';

async function loadCodeMirror() {
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.55.0/codemirror.min.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.55.0/mode/javascript/javascript.js');

    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/search/search.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/search/searchcursor.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/search/jump-to-line.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/dialog/dialog.js');

    await loadScript('https://cdn.jsdelivr.net/npm/jshint@2.9.6/dist/jshint.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/lint/lint.js');
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/lint/javascript-lint.js');
    await loadCSS('https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/lint/lint.css');
}

let webassemblySynthUpdated = false;

export async function initEditor(componentRoot) {
    toggleSpinner(true);
    await loadCodeMirror();

    songsourceeditor = CodeMirror(componentRoot.getElementById("editor"), {
        value: "",
        mode: "javascript",
        theme: "monokai",
        lineNumbers: true,
        gutters: ["CodeMirror-lint-markers"],
        lint: {
            'esversion': 6,
            'elision': true
        }
    });

    synthsourceeditor = CodeMirror(componentRoot.getElementById("assemblyscripteditor"), {
        value: "",
        mode: "text/typescript",
        theme: "monokai",
        lineNumbers: true,
        gutters: ["CodeMirror-lint-markers"]
    });

    shadersourceeditor = CodeMirror(componentRoot.getElementById("shadereditor"), {
        value: "",
        mode: "text/glsl",
        theme: "monokai",
        lineNumbers: true,
        gutters: ["CodeMirror-lint-markers"]
    });

    faustsourceeditor = CodeMirror(componentRoot.getElementById("faustcodemirror"), {
        value: "",
        // No native Faust mode in our CodeMirror 5 build — plain text is fine.
        mode: "text/plain",
        theme: "monokai",
        lineNumbers: true,
    });

    // Register editors with the bridge so it can route apply_file messages.
    // The WS connection itself is only opened once a git repo is loaded
    // (see the gitrepoparam branch below) — otherwise there's nothing to
    // sync and the constant reconnect attempts add noise (and time, in
    // Firefox enough to blow the WTR timeout).
    claudeBridge.registerEditor(songsourceeditor, {
        id: 'song',
        language: 'javascript',
        getPath: () => gitrepoconfig?.songfilename || null,
    });
    claudeBridge.registerEditor(synthsourceeditor, {
        id: 'synth',
        language: 'assemblyscript',
        getPath: () => gitrepoconfig?.synthfilename || null,
    });
    claudeBridge.registerEditor(shadersourceeditor, {
        id: 'shader',
        language: 'glsl',
        getPath: () => gitrepoconfig?.fragmentshader || null,
    });
    claudeBridge.registerEditor(faustsourceeditor, {
        id: 'faust',
        language: 'faust',
        getPath: () => currentFaustFilename || null,
    });

    // CodeMirror computes its layout from its container's measured size, so
    // any cm constructed while display:none stays blank after setValue until
    // refresh() runs once the container has a real size.
    const cmByEditor = {
        editor: () => songsourceeditor,
        assemblyscripteditor: () => synthsourceeditor,
        shadereditor: () => shadersourceeditor,
        fausteditor: () => faustsourceeditor,
    };

    // The editors share their room with the agent panel and the time slider.
    // CodeMirror only follows window resizes (and does not see editors inside a
    // shadow root at all), so re-measure whenever that room changes.
    new ResizeObserver(() => requestAnimationFrame(() => {
        for (const [id, getCm] of Object.entries(cmByEditor)) {
            if (componentRoot.getElementById(id)?.offsetParent) getCm()?.refresh();
        }
    })).observe(componentRoot.querySelector('.editors'));

    window.toggleEditors = (editorid, checked) => {
        componentRoot.getElementById(editorid).style.display = checked ? 'block' : 'none';
        const editors = componentRoot.querySelectorAll('.editor');
        let visibleEditors = [];
        for (let n = 0; n < editors.length; n++) {
            if (editors[n].style.display !== 'none') {
                visibleEditors.push(editors[n]);
            }
        }
        // equal width for each editor
        visibleEditors.forEach(editor =>
            editor.style.width = Math.round((1 / visibleEditors.length) * 100) + '%'
        );
        if (checked) {
            const cm = cmByEditor[editorid]?.();
            if (cm) {
                // Defer to after the browser has applied the display:block —
                // refresh() reads the now-visible container's measured size.
                requestAnimationFrame(() => cm.refresh());
            }
        }
    };

    toggleEditors('presetsui', false);
    // Faust editor stays hidden until the toggle or a populated dropdown shows it.
    toggleEditors('fausteditor', false);

    let synthsource;
    let shadersource;

    // ----- Faust editor wiring -----------------------------------------

    const errorMessagesElement = componentRoot.querySelector('#errormessages');
    const errorMessagesContentElement = errorMessagesElement.querySelector('span');
    const displayFaustError = (err) => {
        // Compiler diagnostics are multi-line with caret-aligned source
        // excerpts — render them preformatted so the carets line up.
        errorMessagesContentElement.style.whiteSpace = 'pre-wrap';
        errorMessagesContentElement.style.fontFamily = 'ui-monospace, monospace';
        errorMessagesContentElement.innerText = err;
        errorMessagesElement.style.display = 'block';
    };

    const faustFileSelect = componentRoot.getElementById('faustfileselect');
    const faustNewFileButton = componentRoot.getElementById('faustnewfilebutton');
    const faustSaveStatus = componentRoot.getElementById('faustsavestatus');

    const FAUST_DIR = 'faust/';
    const FAUST_STUB = `import("stdfaust.lib");
freq = hslider("freq", 440, 20, 20000, 0.01);
gate = button("gate");
gain = hslider("gain", 0.5, 0, 1, 0.01);
process = os.sawtooth(freq) * gain * en.adsr(0.01, 0.1, 0.7, 0.2, gate);
`;

    async function refreshFaustFileList() {
        if (!gitrepoconfig) return;
        try {
            const all = await listfiles(FAUST_DIR);
            // instruments (.dsp) and the libraries they import (.lib)
            const dspFiles = all.filter(isFaustSource);
            faustFileSelect.innerHTML = '';
            if (dspFiles.length === 0) {
                const opt = document.createElement('option');
                opt.value = '';
                opt.textContent = '(no .dsp files yet)';
                faustFileSelect.appendChild(opt);
            } else {
                for (const f of dspFiles) {
                    const opt = document.createElement('option');
                    opt.value = f;
                    opt.textContent = f.substring(FAUST_DIR.length)
                        + (isScratch(f, FAUST_DIR) ? '  (scratch)' : isLibrary(f) ? '  (library)' : '');
                    if (f === currentFaustFilename) opt.selected = true;
                    faustFileSelect.appendChild(opt);
                }
                if (!currentFaustFilename || !dspFiles.includes(currentFaustFilename)) {
                    currentFaustFilename = dspFiles[0];
                    faustFileSelect.value = currentFaustFilename;
                    await loadFaustFile(currentFaustFilename);
                }
            }
        } catch (e) {
            console.warn('Failed to list faust files', e);
        }
    }
    // Exposed so the studio-agent (which writes .dsp files straight to OPFS) can
    // refresh the Faust file dropdown after authoring an instrument.
    window.refreshFaustFileList = refreshFaustFileList;

    // Exposed for the studio-agent: after it writes a .dsp straight to OPFS,
    // reflect the new bytes in the editor. refreshFaustFileList() only reloads
    // the editor when the selection changes, so a write to the file that's
    // already on screen would otherwise show stale content until the user
    // switches files and back. Re-read that file from OPFS into the editor.
    window.showFaustFileInEditor = async (path) => {
        const full = path.startsWith(FAUST_DIR) ? path : FAUST_DIR + path;
        faustFileSelect.value = full;
        await loadFaustFile(full);
    };

    async function loadFaustFile(path) {
        try {
            const contents = await readfile(path);
            faustsourceeditor.doc.setValue(contents || '');
            currentFaustFilename = path;
            lastSavedFaustSource = contents || '';
            // A freshly-loaded file has no guaranteed-current .ts, so the next
            // save must transpile even if the source isn't edited.
            lastFaustTranspileOk = false;
            faustSaveStatus.textContent = '';
        } catch (e) {
            console.warn('Failed to read faust file', path, e);
        }
    }

    faustFileSelect.addEventListener('change', async () => {
        if (faustFileSelect.value) {
            await loadFaustFile(faustFileSelect.value);
        }
    });

    faustNewFileButton.addEventListener('click', async () => {
        const entered = await modalPrompt(
            'New Faust file',
            'Basename, with optional sub-folders (e.g. <code>mysynth</code> or <code>mysong/dsp/master</code>). <code>.dsp</code> is added automatically; end it in <code>.lib</code> for a library the instruments can import. Under <code>scratch/</code> it is an experiment: never committed.',
            ''
        );
        if (entered === null) return;
        const raw = entered.trim();
        if (!raw) return;
        const basename = isFaustSource(raw) ? raw : raw + '.dsp';
        // Accept sub-folders (segments separated by /), each segment alphanumeric/_/-.
        if (!/^([A-Za-z0-9_\-]+\/)*[A-Za-z0-9_\-]+\.(dsp|lib)$/.test(basename)) {
            displayFaustError('Faust filename must be alphanumeric segments separated by slashes, e.g. mysynth.dsp, mysong/dsp/master.dsp or shared.lib');
            return;
        }
        const fullPath = FAUST_DIR + basename;
        try {
            await writefileandstage(fullPath, isLibrary(basename) ? 'import("stdfaust.lib");\n' : FAUST_STUB);
            currentFaustFilename = fullPath;
            await refreshFaustFileList();
            faustFileSelect.value = fullPath;
            await loadFaustFile(fullPath);
            // Show editor if hidden so the user sees the new file.
            const cb = componentRoot.querySelector('#fausteditortogglecheckbox');
            if (cb && !cb.checked) {
                cb.checked = true;
                toggleEditors('fausteditor', true);
            }
        } catch (e) {
            displayFaustError('Failed to create file: ' + (e && e.message ? e.message : e));
        }
    });

    // The repo as the shared Faust save logic (faust/faust-files.js) sees it:
    // the editor and the studio agent save and transpile the same way.
    const faustIO = { readfile, listfiles, writefileandstage, transpile: transpileDspSource };

    // Save callback used by both the save button and CodeMirror's Cmd-S.
    // Returns true when a save+transpile actually happened (so the caller
    // can decide to also kick off an AS recompile so the new module is
    // picked up immediately). A .dsp is written and transpiled with its
    // siblings; a .lib is written and every instrument that imports it
    // (directly or through another library) is re-transpiled. The source is
    // always written first, so a transpile error never loses the edit.
    async function saveFaustIfChanged() {
        if (!gitrepoconfig || !currentFaustFilename) return false;
        const source = faustsourceeditor.doc.getValue();
        if (source === lastSavedFaustSource && lastFaustTranspileOk) return false;
        const basename = currentFaustFilename.substring(FAUST_DIR.length);
        const stem = basename.replace(/\.(dsp|lib)$/, '');
        faustSaveStatus.textContent = 'Transpiling...';
        let result;
        try {
            result = await saveFaustSource(faustIO, currentFaustFilename, source, FAUST_DIR);
        } catch (e) {
            // Source is already saved; only the .ts is missing. Tell the
            // user the source is safe so they don't lose work to the error.
            lastSavedFaustSource = source;
            faustSaveStatus.textContent = `Saved ${basename} (transpile failed)`;
            displayFaustError('Faust transpile failed: ' + (e && e.message ? e.message : e));
            throw e;
        }
        lastSavedFaustSource = source;
        if (result.kind === 'lib') {
            const names = (list) => list.map((r) => r.path.substring(FAUST_DIR.length)).join(', ');
            lastFaustTranspileOk = result.failed.length === 0;
            faustSaveStatus.textContent = `Saved ${basename}` + (result.rebuilt.length
                ? `  →  re-transpiled ${result.rebuilt.length}: ${names(result.rebuilt)}`
                : '  (no instrument imports it yet)');
            if (result.failed.length) {
                faustSaveStatus.textContent += `  ·  FAILED: ${names(result.failed)}`;
                displayFaustError(result.failed.map((f) => `${f.path}: ${f.error && f.error.message ? f.error.message : f.error}`).join('\n\n'));
            }
            return result.rebuilt.length > 0;
        }
        lastFaustTranspileOk = true;
        // Surface the ready-to-paste import line — works regardless of
        // how deep the .dsp lives under faust/.
        const importPath = '../faust/' + stem;
        faustSaveStatus.textContent =
            `Saved ${basename}` +
            (result.libsCount ? ` (+${result.libsCount} sibling lib${result.libsCount === 1 ? '' : 's'})` : '') +
            `  →  import { ${result.className} } from '${importPath}';`;
        return true;
    }
    // Expose so compileAndPostSong (defined below) can call it.
    window.__saveFaustIfChanged = saveFaustIfChanged;

    // Read every .ts file under faust/ in the wasm-git repo and return a
    // map keyed by the path relative to faust/ (preserving sub-folders, so
    // `faust/master_me/dsp/master_me.ts` is keyed as
    // `master_me/dsp/master_me.ts`). The AS compiler worker injects these
    // back under `faust/<key>` so the user's mix can do e.g.
    //   `import { MasterMe } from '../faust/master_me/dsp/master_me';`
    async function loadFaustSourcesFromRepo() {
        if (!gitrepoconfig) return {};
        try {
            const all = await listfiles(FAUST_DIR);
            const tsFiles = all.filter(f => f.endsWith('.ts'));
            const out = {};
            await Promise.all(tsFiles.map(async (path) => {
                const relPath = path.substring(FAUST_DIR.length);
                out[relPath] = await readfile(path);
            }));
            return out;
        } catch (e) {
            console.warn('Failed to load faust/*.ts sources from repo', e);
            return {};
        }
    }

    componentRoot.getElementById('savesongbutton').onclick = () => compileAndPostSong();

    // Visuals the song asks for that a shader source cannot show. Defaults to
    // the shader EDITOR's current content so the studio agent can check a
    // shader it just edited without compiling first — which is also why the
    // song is scanned textually as well as through the compiled schedule: an
    // edited-but-not-yet-compiled song must still produce the warning.
    window.getVisualWarnings = (source = shadersourceeditor.doc.getValue()) => {
        const songsource = songsourceeditor.doc.getValue();
        const paramNames = new Set(getVisualParamNames());
        for (const m of songsource.matchAll(/setVisual\s*\(\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]/g)) {
            paramNames.add(m[1]);
        }
        return visualWarnings(source, {
            hasText: hasScheduledText() || /\b(showText|hideText)\s*\(/.test(songsource),
            paramNames: [...paramNames],
        });
    };

    // Put the shader EDITOR's source on the live canvas now. The studio agent
    // calls this after every shader write: otherwise a shader edit made after
    // its last compile never reached the canvas, while it told the user the
    // change was live. A shader that fails to compile throws before it is
    // switched in, so the previous one keeps running. Returns the error message
    // or null. compileSong's change check is left alone, so the next compile
    // still sees the new shader and saves it to the project.
    window.applyShaderToCanvas = () => {
        try {
            setupWebGL(shadersourceeditor.doc.getValue(), componentRoot.querySelector('#glCanvas'));
            return null;
        } catch (e) {
            return e.message || String(e);
        }
    };

    window.compileSong = async function (exportProject = false) {
        const errorMessagesElement = componentRoot.querySelector('#errormessages');
        const errorMessagesContentElement = errorMessagesElement.querySelector('span');
        errorMessagesContentElement.innerText = '';
        errorMessagesElement.style.display = 'none';

        const displayError = (err) => {
            errorMessagesContentElement.innerText = err;
            errorMessagesElement.style.display = 'block';
        };

        const songsource = songsourceeditor.doc.getValue();
        const newsynthsource = synthsourceeditor.doc.getValue();
        const newshadersource = shadersourceeditor.doc.getValue();

        let synthsourceupdated = false;
        let shadersourceupdated = false;
        if (synthsource !== newsynthsource) {
            synthsource = newsynthsource;
            synthsourceupdated = true;
        }
        if (shadersource !== newshadersource) {
            shadersource = newshadersource;
            shadersourceupdated = true;
        }

        if (gitrepoconfig) {
            // Store to git repository
            (async () => {
                if (!gitrepoconfig.songfilename) {
                    gitrepoconfig.songfilename = 'song.js';
                }
                if (!gitrepoconfig.synthfilename) {
                    if (synthsource.startsWith('<?xml')) {
                        gitrepoconfig.synthfilename = 'synth.xml';
                    } else {
                        gitrepoconfig.synthfilename = 'synth.ts';
                    }
                }
                if (!gitrepoconfig.fragmentshader) {
                    gitrepoconfig.fragmentshader = 'shader.glsl';
                }
                // Save asynchronously so that we don't have to wait for it
                writefileandstage(gitrepoconfig.songfilename, songsource);
                if (synthsourceupdated) {
                    writefileandstage(gitrepoconfig.synthfilename, synthsource);
                }
                if (shadersourceupdated) {
                    writefileandstage(gitrepoconfig.fragmentshader, shadersource);
                }
            })();
        } else {
            // Store to localstorage
            localStorage.setItem('storedsongcode', songsource);

            if (synthsourceupdated) {
                synthsource = newsynthsource;
                localStorage.setItem('storedsynthcode', synthsource);
            }
        }

        if (shadersourceupdated) {
            try {
                setupWebGL(shadersource, componentRoot.querySelector("#glCanvas"));
            } catch (e) {
                displayError(`Error compiling shader:\n\n${e.message}`);
            }
        }

        let songmode = 'midi';
        if (songsource.indexOf('SONGMODE=PROTRACKER') >= 0) {
            // special mode: we are building an amiga protracker module
            songmode = SONG_MODE_PROTRACKER;
        } else if (
            songsource.indexOf('global.pattern_size_shift') > -1 ||
            songsource.indexOf('global.bpm') > -1) {
            songmode = SONG_MODE_WASM;
            window.insertRecording = () => insertRecording4klang(insertStringIntoEditor);
        } else {
            const synthSourceIsXML = synthsource.startsWith('<?xml');
            if (synthSourceIsXML && !componentRoot.querySelector('wam-preseteditor')) {
                const presetsui = componentRoot.querySelector('#presetsui');
                presetsui.replaceChild(document.createElement('wam-preseteditor'), presetsui.firstChild);
                toggleEditors('assemblyscripteditor', false);
                componentRoot.querySelector('#syntheditortogglecheckbox').checked = false;
                toggleEditors('presetsui', true);
                componentRoot.querySelector('#preseteditortogglecheckbox').checked = true;
            }
            // Optional arg: steps-per-beat to snap the take to on the way in
            // (the toolbar button passes nothing, keeping the raw timing).
            // With takes, a marked playRecording(...) call is baked into
            // notes; otherwise the newest take is referenced.
            window.insertRecording = (quantizeStepsPerBeat) =>
                insertMidiRecording(insertStringIntoEditor, quantizeStepsPerBeat, songsourceeditor)
                    .catch((e) => console.error('insert recording:', e.message));
            try {
                const eventlist = await compileMidiSong(songsource);
                if (midiInstrumentNames.length > 0) {
                    setInstrumentNames(midiInstrumentNames);
                }
                // Non-fatal: the song compiled, but its visuals have no shader
                // uniform to land on (a real error later overwrites this).
                const warnings = window.getVisualWarnings();
                if (warnings.length) {
                    displayError(warnings.join('\n\n'));
                }
                if (synthSourceIsXML && exportProject) {
                    await exportWAMAudio(eventlist, synthsource);
                }

                if (!synthSourceIsXML) {
                    toggleSpinner(true);
                    const systemSampleRate = new AudioContext().sampleRate;
                    const faustSources = await loadFaustSourcesFromRepo();
                    const synthwasm = await compileWebAssemblySynth(synthsource,
                        undefined,
                        systemSampleRate,
                        false,
                        faustSources
                    );
                    if (synthwasm) {
                        window.WASM_SYNTH_BYTES = synthwasm;
                        webassemblySynthUpdated = true;
                    }
                    if (exportProject) {
                        toggleSpinner(false);
                        const EXPORT_MODE_MIDISYNTH_WASM_LIB = 'midilibmodule';
                        const EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB = 'midimultipartmodule';
                        const EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB_PNG = 'midimultipartmodulepng';
                        const EXPORT_MODE_MIDIPARTS_JSON = 'midipartsjson';

                        // `true` (the export button) asks; a mode name (tests, scripts) goes straight to it
                        if (exportProject === true) exportProject = await modal(`
                            <h3>Select export</h3>
                            <p>
                                <form>
                                    <label><input type="radio" name="exporttype" value="wav48k" checked="checked">WAV (48kHz samplerate)</label><br />
                                    <label><input type="radio" name="exporttype" value="wav">WAV (44.1kHz samplerate)</label><br />
                                    <label><input type="radio" name="exporttype" value="${EXPORT_MODE_MIDISYNTH_WASM_LIB}">WASM Library module</label><br />
                                    <label><input type="radio" name="exporttype" value="${EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB}">WASM midi-multipart module</label><br />
                                    <label><input type="radio" name="exporttype" value="${EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB_PNG}">PNG compressed WASM midi-multipart module</label><br />
                                    <label><input type="radio" name="exporttype" value="${EXPORT_MODE_MIDIPARTS_JSON}">MIDI parts as JSON</label><br />
                                    <label><input type="radio" name="exporttype" value="pngsources">source code as PNG image</label><br />
                                    <label><input type="radio" name="exporttype" value="videoaudio">Shader video with sound (WebM: VP9 + Opus 48kHz)</label><br />
                                    <label><input type="radio" name="exporttype" value="video">Shader video (without sound)</label><br />
                                    <label><input type="radio" name="exporttype" value="repozip">Project repository as ZIP (with git history)</label><br />
                                </form>
                            </p>
                            <button onclick="getRootNode().result(null)">Cancel</button>
                            <button onclick="getRootNode().result(new FormData(getRootNode().querySelector('form')).get('exporttype'))">
                                Export
                            </button>
                        `);

                        toggleSpinner(true);
                        if (exportProject === 'repozip') {
                            // The whole OPFS repo, history included, as a file
                            // on disk — a project that lives only in a browser's
                            // origin-private storage is one you can lose.
                            if (!gitrepoconfig) {
                                toggleSpinner(false);
                                await modalAlert('No repository',
                                    'This project is not backed by a git repository, so there is nothing to zip. '
                                    + 'Open the app with ?gitrepo=<name> to get one.');
                                return;
                            }
                            try {
                                const { blob, fileCount, unreadable } = await zipRepo({ listfiles, readfile });
                                // The ?gitrepo= name is the repo's identity in
                                // OPFS, so it is the honest filename here.
                                const name = (new URLSearchParams(location.search).get('gitrepo')
                                    || 'wasm-music-project').replace(/[^\w.-]+/g, '-');
                                downloadBlob(blob, `${name}.zip`);
                                toggleSpinner(false);
                                if (unreadable.length) {
                                    await modalAlert('Exported with omissions',
                                        `${fileCount} files zipped. These could not be read and were left out:\n\n`
                                        + unreadable.slice(0, 10).join('\n'));
                                }
                            } catch (e) {
                                toggleSpinner(false);
                                await modalAlert('Export failed', String(e?.message || e));
                            }
                            return;
                        }
                        if (exportProject === 'wav' || exportProject === 'wav48k') {
                            const exportSampleRate = exportProject === 'wav48k' ? 48000 : 44100;
                            const wasmBytes = await compileWebAssemblySynth(
                                synthsource + '\n',
                                undefined,
                                exportSampleRate,
                                false,
                                faustSources
                            );
                            await exportToWav(eventlist, wasmBytes, exportSampleRate);
                        } else if (exportProject === EXPORT_MODE_MIDISYNTH_WASM_LIB) {
                            const wasmbytes = await compileWebAssemblySynth(synthsource,
                                { eventlist: convertEventListToByteArraySequence(eventlist) },
                                44100,
                                exportProject,
                                faustSources
                            );
                            triggerDownload(URL.createObjectURL(new Blob([wasmbytes], { type: "octet/stream" })), 'song.wasm');
                        } else if (
                            exportProject === EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB ||
                            exportProject === EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB_PNG) {
                            const multipartsequence = createMultipatternSequence();
                            const wasmbytes = await compileWebAssemblySynth(synthsource,
                                multipartsequence,
                                44100,
                                EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB,
                                faustSources
                            );
                            if (exportProject === EXPORT_MODE_MIDISYNTH_MULTIPART_WASM_LIB_PNG) {
                                const pngdataurl = encodeBufferAsPNG(wasmbytes);
                                console.log(pngdataurl);
                                console.log((await decodeBufferFromPNG(pngdataurl)).length, wasmbytes.length);
                                triggerDownload(pngdataurl, 'song.wasm.png');
                            } else {
                                triggerDownload(URL.createObjectURL(new Blob([wasmbytes], { type: "octet/stream" })), 'song.wasm');
                            }
                        } else if (exportProject === 'pngsources') {
                            const sourcesbytes = Buffer.from(JSON.stringify({
                                song: songsource,
                                synth: synthsource,
                                shader: shadersource
                            }));
                            triggerDownload(encodeBufferAsPNG(sourcesbytes), 'wasmstuff.png');
                        } else if (exportProject === 'video') {
                            await exportVideo(shadersource, eventlist);
                        } else if (exportProject === 'videoaudio') {
                            // one file: the song rendered offline at 48 kHz (what Opus
                            // wants) becomes the WebM's audio track, then the frames.
                            // The save dialog needs the click's user gesture, which the
                            // render (minutes for a long song) would use up: ask FIRST.
                            toggleSpinner(false);
                            const fileHandle = await pickVideoFile();
                            toggleSpinner(true);
                            const wasmBytes = await compileWebAssemblySynth(synthsource + '\n', undefined, 48000, false, faustSources);
                            const { renderedBuffer, clips } = await renderSongOffline(eventlist, wasmBytes, 48000);
                            if (clips.length) toggleSpinner(false);   // the dialog must not sit under the spinner
                            if (await confirmClipping(clips)) {
                                toggleSpinner(true);
                                await exportVideo(shadersource, eventlist, { audioBuffer: renderedBuffer, fileHandle });
                            }
                        } else if (exportProject === EXPORT_MODE_MIDIPARTS_JSON) {
                            const songParts = getSongParts();
                            triggerDownload(URL.createObjectURL(new Blob([JSON.stringify(songParts)],
                                { type: "application/json" })), 'songmidiparts.json');
                        }
                    }
                    toggleSpinner(false);

                    return { eventlist: eventlist, synthwasm: synthwasm };
                } else {
                    window.WASM_SYNTH_BYTES = null;
                    return { eventlist: eventlist, synthsource: synthsource };
                }
            } catch (e) {
                toggleSpinner(false);
                displayError(e);
                throw e;
            }
        }

        const patternToolsGlobal = createPatternToolsGlobal();
        try {
            window.WASM_SYNTH_LOCATION = null;
            if (songmode == SONG_MODE_WASM) {
                const songfunc = new Function(
                    ['global'].concat(Object.keys(patternToolsGlobal)),
                    songsource);
                songfunc.apply(patternToolsGlobal,
                    [patternToolsGlobal].concat(Object.values(patternToolsGlobal)));
            }
        } catch (e) {
            errorMessagesContentElement.innerText = e;
            errorMessagesElement.style.display = 'block';
            throw e;
        }
        const patterns = patternToolsGlobal.generatePatterns();
        const instrumentPatternLists = patternToolsGlobal.generateInstrumentPatternLists();

        const song = {
            instrumentPatternLists: instrumentPatternLists,
            patterns: patterns, BPM: patternToolsGlobal.bpm,
            patternsize: 1 << patternToolsGlobal.pattern_size_shift,
            rowsperbeat: 1 << patternToolsGlobal.pattern_size_shift >> patternToolsGlobal.beats_per_pattern_shift,
            instruments: patternToolsGlobal.instrumentNames.map(instrumentName => patternToolsGlobal.instrumentDefs[instrumentName])
        };

        globalThis.instrumentNames = patternToolsGlobal.instrumentNames;
        globalThis.instrumentDefs = patternToolsGlobal.instrumentDefs;
        globalThis.instrumentGroupMap = patternToolsGlobal.instrumentGroupMap;
        globalThis.ticksperbeat = patternToolsGlobal.ticksperbeat;
        globalThis.noteValues = patternToolsGlobal.noteValues;

        try {
            if (!window.WASM_SYNTH_LOCATION) {
                // if not a precompiled wasm file available in WASM_SYNTH_LOCATION              
                toggleSpinner(true);

                if (isSointuSong(song)) {
                    songmode = SONG_MODE_SOINTU;
                    toggleEditors('assemblyscripteditor', false);
                }
    
                if (exportProject) {
                    toggleSpinner(false);
                    if (songmode == SONG_MODE_WASM) {
                        exportProject = await modal(`
                            <h3>Select WASM module type to export</h3>
                            <p>
                                <form>
                                <label><input type="radio" name="exporttype" value="libmodule">Library module</label><br />
                                </form>
                            </p>
                            <button onclick="getRootNode().result(null)">Cancel</button>
                            <button onclick="getRootNode().result(new FormData(getRootNode().querySelector('form')).get('exporttype'))">
                                Generate WASM module
                            </button>
                        `);
                    } else if (songmode == SONG_MODE_SOINTU) {
                        exportProject = await modal(`
                            <h3>Select export type</h3>
                            <p>
                                <form>
                                <label><input type="radio" name="exporttype" value="wasmmodule" checked="checked">Wasm module</label><br />
                                <label><input type="radio" name="exporttype" value="sointuyaml">Sointu YAML</label><br />
                                </form>
                            </p>
                            <button onclick="getRootNode().result(null)">Cancel</button>
                            <button onclick="getRootNode().result(new FormData(getRootNode().querySelector('form')).get('exporttype'))">
                                Export
                            </button>
                        `);
                    } else if (songmode == SONG_MODE_PROTRACKER) {
                        exportProject = await modal(`
                            <h3>Select export type</h3>
                            <p>
                                <form>
                                <label><input type="radio" name="exporttype" value="protrackermodule" checked="checked">Protracker module</label><br />
                                </form>
                            </p>
                            <button onclick="getRootNode().result(null)">Cancel</button>
                            <button onclick="getRootNode().result(new FormData(getRootNode().querySelector('form')).get('exporttype'))">
                                Export
                            </button>
                        `);
                    }
                    toggleSpinner(true);
                }

                let synthwasm;

                if (songmode == SONG_MODE_SOINTU) {
                    synthwasm = await getSointuWasm(song);
                } else {
                    const faustSources = await loadFaustSourcesFromRepo();
                    synthwasm = await compileWebAssemblySynth(synthsource,
                        exportProject && songmode === SONG_MODE_WASM ? song : undefined,
                        songmode === SONG_MODE_PROTRACKER ? 55856 :
                            new AudioContext().sampleRate,
                        exportProject,
                        faustSources
                    );
                }

                if (synthwasm) {
                    if (exportProject == 'sointuyaml') {
                        triggerDownload(URL.createObjectURL(new Blob([await getSointuYaml(song)], { type: 'application/yaml' })), 'song.yaml');
                    } if (exportProject) {
                        triggerDownload(URL.createObjectURL(new Blob([synthwasm], { type: 'application/octet-stream' })), 'song.wasm');
                    } else {
                        window.WASM_SYNTH_BYTES = synthwasm;
                        webassemblySynthUpdated = true;
                    }
                }
            }
        } catch (e) {
            errorMessagesContentElement.innerText = e;
            errorMessagesElement.style.display = 'block';
            toggleSpinner(false);
            throw e;
        }
        toggleSpinner(false);
        console.log('song mode', songmode);

        if (songmode === SONG_MODE_PROTRACKER) {
            const songworker = new Worker(
                URL.createObjectURL(new Blob([
                    songsource.split("from './lib/").join(`from '${location.origin}${location.pathname === '/' ? '' : location.pathname}/synth1/modformat/lib/`)
                ], { type: "application/javascript" })), { type: "module" }
            );
            const modreciever = new Promise((resolve => songworker.onmessage = msg => resolve(
                msg.data
            )
            ));
            songworker.postMessage({ WASM_SYNTH_BYTES: WASM_SYNTH_BYTES });

            const song = await modreciever;
            if (exportProject) {
                const linkElement = document.createElement('a');
                linkElement.href = URL.createObjectURL(new Blob([song.modbytes], { type: 'application/octet-stream' }));
                linkElement.download = `${song.name.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}.mod`;
                linkElement.click();
            }
            return song;
        }

        // Use as recording buffer
        window.recordedSongData = {
            instrumentPatternLists: song.instrumentPatternLists.map(pl => new Array(pl.length).fill(0)),
            patterns: song.patterns.map(p => new Array(p.length).fill(0))
        };

        let instrSelectCount = setInstrumentNames(patternToolsGlobal.instrumentNames);

        const instrSelect = componentRoot.getElementById('midichannelmappingselection');
        Object.keys(patternToolsGlobal.instrumentGroupMap).forEach(groupname => {
            const groupinstruments = patternToolsGlobal.instrumentGroupMap[groupname];
            window.midichannelmappings[groupname] = {
                min: window.midichannelmappings[groupinstruments[0]],
                max: window.midichannelmappings[groupinstruments[groupinstruments.length - 1]]
            };

            const opt = document.createElement('option');
            opt.value = groupname;
            opt.innerText = groupname;
            if (instrSelect.childNodes.length <= instrSelectCount) {
                instrSelect.appendChild(opt);
            } else if (instrSelect.childNodes[instrSelectCount].value !== groupname) {
                instrSelect.replaceChild(opt, instrSelect.childNodes[instrSelectCount]);
            }
            instrSelectCount++;
        });

        for (let n = instrSelectCount; n < instrSelect.childNodes.length; n++) {
            instrSelect.removeChild(instrSelect.childNodes[n]);
        }
        return song;
    }

    async function compileAndPostSong() {
        try {
            // If the Faust editor has unsaved changes, transpile + write
            // the .dsp and the generated .ts to the wasm-git repo first.
            // Errors here are surfaced via #errormessages and abort the save.
            try {
                await saveFaustIfChanged();
            } catch (e) {
                console.error(e);
                return;
            }

            // Snapshot BEFORE compiling: a save initiated while audio is
            // stopped must never post to the worklet — not even one created
            // by a concurrent startaudio while our compile was running.
            // (Posting updateSong with toggleSongPlay=false to a worklet a
            // racing startaudio just launched pauses its fresh playback.)
            // The next startaudio picks up WASM_SYNTH_BYTES by itself.
            const wasRunning = !!window.audioworkletnode;

            const song = await compileSong();

            // Keep the compiled MIDI event list for the studio agent: it is the
            // ground truth for what the song actually plays, and the agent has
            // no other way to check its work (it cannot hear anything). Stashed
            // rather than recompiled on demand — compiling twice is expensive.
            window.lastCompiledEventList = song.eventlist || null;

            if (wasRunning && song.synthwasm) {
                await updateSynth(song.synthwasm, addedAudio);
            }

            if (song.eventlist) {
                if (song.synthsource) {
                    await wamPostSong(song.eventlist, song.synthsource);
                } else if (wasRunning) {
                    updateSong(song.eventlist, componentRoot.getElementById('toggleSongPlayCheckbox').checked ? true : false);
                    webassemblySynthUpdated = false;
                }
            } else if (wasRunning && window.audioworkletnode) {
                audioworkletnode.port.postMessage({
                    song: song,
                    samplerate: window.audioworkletnode.context.sampleRate,
                    toggleSongPlay: componentRoot.getElementById('toggleSongPlayCheckbox').checked ? true : false,
                    livewasmreplace: webassemblySynthUpdated,
                    wasm: webassemblySynthUpdated ? window.WASM_SYNTH_BYTES : undefined
                });
                webassemblySynthUpdated = false;
            }
        } catch (e) {
            console.error(e);
        }
    }

    // Exposed for the studio-agent: same as pressing "save" — saves + compiles
    // and posts the new wasm/eventlist to the audio worklet, so a track that is
    // already playing picks up the changes without restarting playback (and
    // nothing starts playing when stopped).
    window.saveSong = compileAndPostSong;
    // startRecording({ takes }): save each take as a file in the repo (with
    // no repo open, a warning says the takes are not saved)
    startTakeStore();

    let storedsongcode = localStorage.getItem('storedsongcode');
    let storedsynthcode = localStorage.getItem('storedsynthcode');
    let storedshadercode = null;

    const gistparam = location.search ? location.search.substring(1).split('&').find(param => param.indexOf('gist=') === 0) : null;
    let gitrepoparam = location.search ? location.search.substring(1).split('&').find(param => param.indexOf('gitrepo=') === 0) : null;
    const pngurlparam = location.search ? location.search.substring(1).split('&').find(param => param.indexOf('pngurl=') === 0) : null;
    // Optional override for the git origin remote (any git-http URL). Parsed via
    // URLSearchParams so a remote URL containing '=' / ':' survives decoding.
    const remoteparam = new URLSearchParams(location.search).get('remote');
    // Which of the repo's `allsongs` to open, instead of the config's active one.
    const songparam = new URLSearchParams(location.search).get('song');

    // Landing with NO content source at all (no gitrepo/gist/pngurl and no
    // previously stored localStorage work): boot into a local-only OPFS
    // "workspace" repo instead of the storage-less localStorage mode — that
    // gives new users persistence, Faust instrument authoring and studio-agent
    // session storage out of the box. Gated off localhost so dev servers and
    // the test suites keep the classic no-repo boot (opt in via ?defaultrepo).
    const wantsDefaultRepo = location.hostname !== 'localhost'
        || new URLSearchParams(location.search).has('defaultrepo');
    if (!gitrepoparam && !gistparam && !pngurlparam && !storedsongcode
        && wantsDefaultRepo
        && typeof navigator.storage?.getDirectory === 'function') {
        gitrepoparam = 'gitrepo=workspace';
    }

    if (gistparam) {
        const gistid = gistparam.split('=')[1];

        const gist = await fetch(`https://api.github.com/gists/${gistid}`).then(r => r.json());
        const songfilename = Object.keys(gist.files).find(filename => filename.endsWith('.js'));
        storedsongcode = gist.files[songfilename].content;

        const synthfilename = Object.keys(gist.files).find(filename =>
            filename.endsWith('.ts') ||
            filename.endsWith('.xml') ||
            filename.endsWith('.dsp'));
        if (synthfilename) {
            console.log(`found synth code in ${synthfilename}`);
            storedsynthcode = gist.files[synthfilename].content;
        }

        console.log(`loaded from gist ${gistid}: ${songfilename}`);
    } else if (gitrepoparam) {
        const repoName = gitrepoparam.split('=')[1];
        gitrepoconfig = requestSong(await initWASMGitClient(repoName, remoteparam), songparam);
        appendToSubtoolbar1(document.createElement('wasmgit-ui'));
        // wasm-git is ready — connect the bridge and pull the full tree.
        // Repo identity lets the relay isolate this tab into its own
        // work/<origin>/<repo>/ subdir, so multiple tabs on different
        // repos/origins don't fight over a shared mirror.
        claudeBridge.start();
        claudeBridge.setRepoIdentity({ origin: location.host, repoName });
        claudeBridge.attachGitRepo({ listfiles, readfile, writefileandstage, unlinkfile });
        // Let the song compiler resolve `addImage('foo.png')` etc. against
        // OPFS without itself importing the wasm-git client — the embeddable
        // songcompiler bundle stays free of bridge/wasm-git dependencies.
        setOpfsBinaryReader((path) => readfile(path, 10000, { binary: true }));

        addRemoteSyncListener(async () => {
            // After a pull/commit, re-sync the bridge's mirror.
            claudeBridge.resyncTree().catch((e) => console.warn('bridge resync failed', e));
            try {
                const newconfig = await getConfig();
                if (newconfig && newconfig.songfilename) {
                    gitrepoconfig = newconfig;
                }
            } catch (e) {
                console.warn('Failed to read config, using existing', e);
            }
            try {
                if (gitrepoconfig.songfilename) {
                    storedsongcode = await readfile(gitrepoconfig.songfilename);
                    songsourceeditor.doc.setValue(storedsongcode);
                }
            } catch (e) { }
            try {
                if (gitrepoconfig.synthfilename) {
                    storedsynthcode = await readfile(gitrepoconfig.synthfilename);
                    synthsourceeditor.doc.setValue(storedsynthcode);
                }
            } catch (e) { }
            try {
                if (gitrepoconfig.fragmentshader) {
                    storedshadercode = await readfile(gitrepoconfig.fragmentshader);
                    shadersourceeditor.doc.setValue(storedshadercode);
                }
            } catch (e) { }
        });
        // Load the active song/synth/shader, falling back to the first
        // allsongs entry if the active selection points at a missing
        // file (e.g. a stale `changeCurrentSong` write to the config
        // before the matching files were pulled). Without this, a stale
        // selection hangs the boot indefinitely behind the spinner.
        const loadActiveSongFiles = async (cfg) => ({
            songcode: cfg.songfilename ? await readfile(cfg.songfilename) : null,
            synthcode: cfg.synthfilename ? await readfile(cfg.synthfilename) : null,
            shadercode: cfg.fragmentshader ? await readfile(cfg.fragmentshader) : null,
        });
        try {
            const loaded = await loadActiveSongFiles(gitrepoconfig);
            storedsongcode = loaded.songcode;
            storedsynthcode = loaded.synthcode;
            storedshadercode = loaded.shadercode;
        } catch (e) {
            console.warn(`Failed to load active song "${gitrepoconfig.songfilename}" / synth "${gitrepoconfig.synthfilename}":`, e.message);
            const candidates = (gitrepoconfig.allsongs || []).filter(s =>
                s.songfilename !== gitrepoconfig.songfilename ||
                s.synthfilename !== gitrepoconfig.synthfilename
            );
            let recovered = false;
            for (const candidate of candidates) {
                try {
                    const fallback = { ...gitrepoconfig, ...candidate };
                    const loaded = await loadActiveSongFiles(fallback);
                    storedsongcode = loaded.songcode;
                    storedsynthcode = loaded.synthcode;
                    storedshadercode = loaded.shadercode;
                    gitrepoconfig = fallback;
                    console.warn(`Fell back to "${candidate.name}" (${candidate.songfilename})`);
                    recovered = true;
                    break;
                } catch (e2) { /* try the next one */ }
            }
            if (!recovered) {
                // Last resort: surface the failure but don't kill the boot —
                // empty editors are fine; the user can pull / sync / switch.
                await modalAlert('Could not load any song from the repo',
                    `Active was "${gitrepoconfig.songfilename}". ${e.message}\n\n` +
                    `The editor will start empty. Try Sync / switch songs from the toolbar once the app loads.`);
            }
        }

        // Populate the Faust editor's file dropdown from the wasm-git repo
        // (silent if there's no faust/ folder yet).
        refreshFaustFileList().catch(e => console.warn('faust list failed', e));
    } else if (pngurlparam) {
        const pngurl = pngurlparam.split('=')[1];
        const obj = JSON.parse(new TextDecoder().decode(await decodeBufferFromPNG(pngurl)));
        storedsongcode = obj.song;
        storedsynthcode = obj.synth;
        storedshadercode = obj.shader;
    }

    if (storedsongcode) {
        songsourceeditor.doc.setValue(storedsongcode);
    } else {
        // MIDI-sequencer starter (the format the studio agent is tuned for) —
        // the legacy pattern-sequencer template lives on in emptysong.js.
        songsourceeditor.doc.setValue(await fetch('emptysong-midi.js').then(r => r.text()));
    }

    if (storedsynthcode) {
        synthsourceeditor.doc.setValue(storedsynthcode);
    } else {
        synthsourceeditor.doc.setValue(await fetch('synth1/assembly/mixes/emptymidi.mix.ts').then(r => r.text()));
    }
    if (storedshadercode) {
        shadersourceeditor.doc.setValue(storedshadercode);
        componentRoot.querySelector('#shadereditortogglecheckbox').checked = true;
    } else {
        toggleEditors('shadereditor', false);
    }
    CodeMirror.commands.save = compileAndPostSong;

    const insertStringIntoEditor = (str) => {

        const selection = songsourceeditor.getSelection();

        if (selection.length > 0) {
            songsourceeditor.replaceSelection(str);
        }
        else {

            const doc = songsourceeditor.doc;
            const cursor = doc.getCursor();

            const pos = {
                line: cursor.line,
                ch: cursor.ch
            }

            doc.replaceRange(str, pos);
        }
    }

    window.editoractive = true;
}
