import { startWAM, postSong as wamPostSong, pauseWAMSong, onMidi as wamOnMidi, wamsynth, resumeWAMSong } from './webaudiomodules/wammanager.js';
import { createAudioWorklet as createMidiSynthAudioWorklet, onmidi as midiSynthOnMidi, setBroadcastUiHandlers, releaseAudioWorklet, sendSignal } from './synth1/audioworklet/midisynthaudioworklet.js';
import { visualizeNoteOn, clearVisualization, setUseDefaultVisualizer, getCurrentTimeSeconds } from './visualizer/defaultvisualizer.js';
import { setPaused } from './visualizer/midieventlistvisualizer.js';
import { attachSeek, detachSeek } from './app.js';
import { recordAudioNode, startVideoRecording, stopVideoRecording } from './screenrecorder/screenrecorder.js';
import { getAudioWorkletModuleUrl } from './common/audioworkletmodules.js';
import { AudioWorkletProcessorSequencerModule } from './midisequencer/audioworkletprocessorsequencer.js';
import { isSointuSong } from './sointu/playsointu.js';
import { modalOkCancel } from './common/ui/modal.js';
// The code in the main global scope.

export function initAudioWorkletNode(componentRoot) {
    let audioworkletnode;
    let onmidi = () => { };
    let playing = false;

    // Mirror auto-pause / auto-resume from the worklet (on broadcastWait
    // / matching signal arrival) into the play checkbox + visualizer
    // state. Don't post toggleSongPlay back — the worklet has already
    // flipped its own playMidiSequence, so an echo would loop.
    setBroadcastUiHandlers(
        () => {
            componentRoot.getElementById('toggleSongPlayCheckbox').checked = false;
            setPaused(true);
        },
        () => {
            componentRoot.getElementById('toggleSongPlayCheckbox').checked = true;
            setPaused(false);
        }
    );

    const sessionSampleRate = sessionStorage.getItem('samplerate');
    const context = sessionSampleRate ?
        new AudioContext({ sampleRate: parseInt(sessionSampleRate) }) :
        new AudioContext();

    /**
     * Should be called from UI event for Safari / iOS
     */
    window.startaudio = async () => {
        if (playing) {
            return;
        }
        playing = true;
        try {
            // For Safari iOS, MUST happen before using "await"
            context.resume();

            const song = await window.compileSong();

            let bytes;

        if (song.eventlist) {
            await context.audioWorklet.addModule(getAudioWorkletModuleUrl(AudioWorkletProcessorSequencerModule));

            if (song.synthwasm || (!audioworkletnode && window.WASM_SYNTH_BYTES)) {
                audioworkletnode = await createMidiSynthAudioWorklet(context,
                    window.WASM_SYNTH_BYTES,
                    song.eventlist,
                    componentRoot.getElementById('toggleSongPlayCheckbox').checked ? true : false
                );
                window.audioworkletnode = audioworkletnode;
                onmidi = midiSynthOnMidi;
            } else if (song.synthsource) {
                await startWAM(context);
                wamPostSong(song.eventlist, song.synthsource);
                onmidi = wamOnMidi;
            }
        } else {
            if (song.modbytes) {
                bytes = await fetch('https://cdn.jsdelivr.net/npm/wasm-mod-player@0.0.3/wasm-mod-player.wasm')
                    .then(r => r.arrayBuffer());

                await context.audioWorklet.addModule(new URL('modaudioworkletprocessor.js', import.meta.url));
                audioworkletnode = new AudioWorkletNode(context, 'mod-audio-worklet-processor', {
                    outputChannelCount: [2]
                });
            } else if (isSointuSong(song)) {
                if (context.sampleRate != 44100) {
                    if (await modalOkCancel('Wrong samplerate', `
                    Sointu needs samplerate to be 44100, but current samplerate is ${context.sampleRate}.
                    A reload is required to get the correct samplerate                    
                    `, 'cancel', 'ok')) {
                        sessionStorage.setItem('samplerate', '44100');
                        location.reload();
                    }
                }
                bytes = window.WASM_SYNTH_BYTES;
                await context.audioWorklet.addModule(new URL('sointu/sointuaudioworkletprocessor.js', import.meta.url));
                audioworkletnode = new AudioWorkletNode(context, 'sointu-audio-worklet-processor', {
                    outputChannelCount: [2]
                });
            } else {
                bytes = window.WASM_SYNTH_LOCATION ? await fetch(window.WASM_SYNTH_LOCATION).then(response =>
                    response.arrayBuffer()
                ) : window.WASM_SYNTH_BYTES;

                await context.audioWorklet.addModule(new URL('audioworkletprocessor.js', import.meta.url));
                audioworkletnode = new AudioWorkletNode(context, 'pattern-seq-audio-worklet-processor', {
                    outputChannelCount: [2]
                });
            }
            window.audioworkletnode = audioworkletnode;

            audioworkletnode.port.start();
            audioworkletnode.port.postMessage({
                topic: "wasm",
                samplerate: context.sampleRate,
                wasm: bytes,
                song: song,
                toggleSongPlay: componentRoot.getElementById('toggleSongPlayCheckbox').checked ? true : false
            });

            if (song.instrumentPatternLists) {
                const activenotes = new Array(song.instrumentPatternLists.length).fill(0);
                let currentTimePromiseResolve;

                audioworkletnode.port.onmessage = msg => {
                                        if (msg.data.channelvalues) {
                        const channelvalues = msg.data.channelvalues;
                        for (let n = 0; n < channelvalues.length; n++) {
                            const note = channelvalues[n];
                            if (note !== 1 && note !== activenotes[n]) {
                                visualizeNoteOn(activenotes[n], 0);
                                activenotes[n] = 0;
                            }
                            if (note > 1) {
                                visualizeNoteOn(note, 127);
                                activenotes[n] = note;
                            }
                        };
                    }
                    if (msg.data.patternData) {
                        window.recordedSongData.patterns[msg.data.recordedPatternNo - 1] = msg.data.patternData;
                        window.recordedSongData.instrumentPatternLists[msg.data.channel][msg.data.instrumentPatternIndex] =
                            msg.data.recordedPatternNo;
                    }

                    if (msg.data.currentTime != undefined) {
                        currentTimePromiseResolve(msg.data.currentTime);
                    }
                };
                attachSeek((time) => audioworkletnode.port.postMessage({ songPositionMillis: time }),
                    async () => {
                        const currentTimePromise = new Promise((resolve) => currentTimePromiseResolve = resolve);
                        audioworkletnode.port.postMessage({ currentTime: true });
                        return await currentTimePromise;
                    },
                    song.instrumentPatternLists[0].length * song.patternsize * 60000 /
                    (song.rowsperbeat * song.BPM),
                    song.BPM
                );
            }
            audioworkletnode.connect(context.destination);
                    }
        recordAudioNode(audioworkletnode);
        componentRoot.getElementById('startaudiobutton').style.display = 'none';
        componentRoot.getElementById('stopaudiobutton').style.display = 'block';
        } catch (e) {
            playing = false;
            throw e;
        }
    };

    window.stopaudio = async () => {
        if (audioworkletnode) {
            clearVisualization();
            try { audioworkletnode.port.postMessage({ terminate: true }); } catch (e) { }
            audioworkletnode.disconnect();
            detachSeek();
            audioworkletnode = null;
            window.audioworkletnode = null;
            // The processor closes its port on terminate — release the
            // midisynthaudioworklet module's references so a later save
            // (updateSynth) doesn't await a reply that can never arrive.
            releaseAudioWorklet();
        }
        playing = false;
        if (wamsynth) {
            pauseWAMSong();
        }

        componentRoot.getElementById('startaudiobutton').style.display = 'block';
        componentRoot.getElementById('stopaudiobutton').style.display = 'none';
    }

    // Automation hook for e2e specs and tools/session-video: play a note through
    // exactly the path the virtual keyboard and a real MIDI keyboard both take,
    // so a scripted performance reaches the synth, the visualizer AND the
    // recorder the same way a human's does. Honours the selected instrument
    // (window.currentMidiChannelMapping) like any other live input.
    window.playNoteMessage = (note, velocity) => processNoteMessage(note, velocity);
    // Where the sequencer's playhead is, in seconds — lets a scripted take start
    // on a beat boundary, so the captured notes land on the grid rather than
    // wherever in the loop the script happened to begin.
    window.songTimeSeconds = () => getCurrentTimeSeconds();

    window.toggleSongPlay = (status) => {
        if (audioworkletnode) {
            audioworkletnode.port.postMessage({ toggleSongPlay: status });
            setPaused(!status);
        } else if (wamsynth) {
            if (status) {
                resumeWAMSong();
            } else {
                pauseWAMSong();
            }
        }
    };

    // waitForSignal() in the song parks the sequencer until a signal (the song
    // decides: loopParts(false) plays through); sendSignal is the bus every
    // source posts to — the agent, the console and tests included.
    window.sendSignal = (name, goTo) => sendSignal(name, goTo);

    window.toggleCapture = (status) => {
        if (status) {
            startVideoRecording(context);
        } else {
            stopVideoRecording();
        }
    };

    // Wire the "Optimize AssemblyScript" checkbox. Persists to localStorage
    // so the choice survives reloads. The worker reads the same key on
    // every compile, so the checkbox effectively toggles -O0 (fast compile,
    // bloated wasm) vs -O1 (slower compile, hot loops inlined — needed for
    // heavy DSPs like master_me).
    const optimizeAsCheckbox = componentRoot.getElementById('toggleOptimizeAsCheckbox');
    if (optimizeAsCheckbox) {
        const stored = localStorage.getItem('asOptimizeLevel');
        // Default to 1 (current production setting). Treat any truthy non-zero
        // value as "optimize on".
        const initialLevel = stored !== null ? Number(stored) : 1;
        optimizeAsCheckbox.checked = initialLevel >= 1;
        optimizeAsCheckbox.addEventListener('change', () => {
            localStorage.setItem('asOptimizeLevel', optimizeAsCheckbox.checked ? '1' : '0');
        });
    }

    window.toggleVisualizer = (status) => {
        if (status) {
            setUseDefaultVisualizer(true);
        } else {
            setUseDefaultVisualizer(false);
        }
        if (status && !window.getNoteStatusInterval) {
            window.getNoteStatusInterval = setInterval(() => {
                if (audioworkletnode) {
                    audioworkletnode.port.postMessage({ getNoteStatus: true });
                }
            }, 50);
        } else if (!status && window.getNoteStatusInterval) {
            clearInterval(window.getNoteStatusInterval);
            new Array(128).fill(0).map((n, ndx) => ndx).forEach(n => visualizeNoteOn(n, 0));
            window.getNoteStatusInterval = null;
        }
    };

    window.setSongPositionMillis = (songPositionMillis) => {
        if (audioworkletnode) {
            audioworkletnode.port.postMessage({ songPositionMillis: songPositionMillis });
        }
    };

    window.sendNoteToWorklet = (channel, note) => {
        if (audioworkletnode) {
            audioworkletnode.port.postMessage({ channel: channel, note: note });
        }
    }


    const polyphonicmapByNote = {};

    window.sendNoteToWorkletPolyphonic = (minchannel, maxchannel, note, velocity) => {

        if (polyphonicmapByNote[note] !== undefined && velocity === 0) {
            window.sendNoteToWorklet(polyphonicmapByNote[note], 0);
            delete polyphonicmapByNote[note];
        } else if (polyphonicmapByNote[note] !== undefined) {
            return;
        }

        if (velocity > 0) {
            const busyChannels = {};
            Object.keys(polyphonicmapByNote).map(note => polyphonicmapByNote[note]).forEach(ch => busyChannels[ch] = true);
            for (let ch = minchannel; ch <= maxchannel; ch++) {
                if (!busyChannels[ch]) {
                    window.sendNoteToWorklet(ch, note);
                    polyphonicmapByNote[note] = ch;
                    break;
                }
            }
        }
    }

    const channelnotemap = {};

    const sendNoteToWorkletSingle = (channel, note, velocity) => {
        if (velocity > 0) {
            channelnotemap[channel] = note;
            window.sendNoteToWorklet(channel, note);
        } else if (channelnotemap[channel] === note) {
            window.sendNoteToWorklet(channel, 0);
            channelnotemap[channel] = 0;
        }
    };

    window.midichannelmappings = {};

    window.currentMidiChannelMapping = null;

    function processNoteMessage(note, velocity) {
        visualizeNoteOn(note, velocity);

        const mappedChannel = midichannelmappings[currentMidiChannelMapping] ?
            midichannelmappings[currentMidiChannelMapping] : 0;

        if (mappedChannel.min !== undefined) {
            sendNoteToWorkletPolyphonic(mappedChannel.min, mappedChannel.max, note, velocity);
        } else {
            sendNoteToWorkletSingle(mappedChannel, note, velocity);
        }

        onmidi([0x90 + mappedChannel, note, velocity]);
    }

    async function startmidi() {
        const midi = await navigator.requestMIDIAccess();

        for (var input of midi.inputs.values()) {
            input.onmidimessage = (msg) => {
                const msgType = (msg.data[0] & 0xf0);

                const channel = midichannelmappings[currentMidiChannelMapping] ?
                    midichannelmappings[currentMidiChannelMapping] : 0;

                if (msgType === 0x90 || msgType === 0x80) {
                    const note = msg.data[1];
                    const velocity = msgType === 0x80 ? 0 : msg.data[2];

                    processNoteMessage(note, velocity);
                } else if (msgType !== 0xf0) {   // not a system message (see below)
                    onmidi([msgType + channel, msg.data[1], msg.data[2]]);
                }
            };
        }

        // support https://pypi.org/project/midi-websocket-server/ (useful for firefox)
        const midiws = new WebSocket('ws://localhost:8765');
        midiws.onmessage = (wsmsg) => {
            const msg = { data: JSON.parse(wsmsg.data).content.msg };
            if (!msg.data) {
                return;
            }
            const msgType = (msg.data[0] & 0xf0);

            const channel = midichannelmappings[currentMidiChannelMapping] ?
                midichannelmappings[currentMidiChannelMapping] : 0;

            if (msgType === 0x90 || msgType === 0x80) {
                const note = msg.data[1];
                const velocity = msgType === 0x80 ? 0 : msg.data[2];

                processNoteMessage(note, velocity);
            } else if (msgType !== 0xf0) {
                // system messages (0xF0-0xFF: active sensing, clock, sysex)
                // have no channel: re-channelled they would read as bogus
                // channel messages, and end up in recorded takes
                onmidi([msgType + channel, msg.data[1], msg.data[2]]);
            }
        };
    }

    if (typeof navigator.requestMIDIAccess === 'function') {
        startmidi().catch(e => console.warn('MIDI access unavailable:', e.message));
    }

    window.lowerkeyboardkeys = ["KeyZ", "KeyS", "KeyX", "KeyD", "KeyC", "KeyV", "KeyG", "KeyB", "KeyH", "KeyN", "KeyJ", "KeyM", "Comma", "KeyL", "Period", "Semicolon", "Slash"];
    window.upperkeyboardkeys = ["KeyQ", "Digit2", "KeyW", "Digit3", "KeyE", "KeyR", "Digit5", "KeyT", "Digit6", "KeyY", "Digit7", "KeyU", "KeyI", "Digit9", "KeyO", "Digit0", "KeyP", "BracketLeft"];

    let basenote = 48;

    const vkeyboardinputelement = componentRoot.getElementById('vkeyboardinputelement');
    const noteNames = new Array(128).fill(null).map((v, ndx) =>
        (['c', 'cs', 'd', 'ds', 'e', 'f', 'fs', 'g', 'gs', 'a', 'as', 'b'])[ndx % 12] + '' + Math.floor(ndx / 12)
    );
    const keysDown = {};
    const updateVirtualKeyBoardInputValue = () => {
        vkeyboardinputelement.value = Object.keys(keysDown).map(note => noteNames[note]).join(',');
    };

    vkeyboardinputelement.onblur = () => {
        Object.keys(keysDown).forEach(note => {
            processNoteMessage(note, 0);
            delete keysDown[note];
        });
        updateVirtualKeyBoardInputValue();
    };

    vkeyboardinputelement.onkeydown = (k) => {
        let upperkeyboardindex = upperkeyboardkeys.findIndex(code => code === k.code);
        let lowerkeyboardindex = lowerkeyboardkeys.findIndex(code => code === k.code);

        const processNote = (note) => {
            if (!keysDown[note]) {
                processNoteMessage(note, 100);
                keysDown[note] = true;
                updateVirtualKeyBoardInputValue();
            }
        };

        if (upperkeyboardindex >= 0) {
            k.preventDefault();
            processNote(basenote + 12 + upperkeyboardindex);
        } else if (lowerkeyboardindex >= 0) {
            k.preventDefault();
            processNote(basenote + lowerkeyboardindex);
        } else if (k.code === 'ArrowRight') {
            k.preventDefault();
            if (basenote < 108) {
                basenote += 12;
            }
        } else if (k.code === 'ArrowLeft') {
            k.preventDefault();
            if (basenote > 12) {
                basenote -= 12;
            }
        }
    };

    vkeyboardinputelement.onkeyup = (k) => {
        let upperkeyboardindex = upperkeyboardkeys.findIndex(code => code === k.code);
        let lowerkeyboardindex = lowerkeyboardkeys.findIndex(code => code === k.code);
        if (upperkeyboardindex >= 0) {
            k.preventDefault();
            const note = basenote + 12 + upperkeyboardindex;
            processNoteMessage(note, 0);
            delete keysDown[note];
            updateVirtualKeyBoardInputValue();
        } else if (lowerkeyboardindex >= 0) {
            k.preventDefault();
            const note = basenote + lowerkeyboardindex;
            processNoteMessage(note, 0);
            delete keysDown[note];
            updateVirtualKeyBoardInputValue();
        }

    };
}