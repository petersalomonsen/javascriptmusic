export function AssemblyScriptMidiSynthAudioWorkletProcessorModule() {
  const SAMPLE_FRAMES = 128;
  class AssemblyScriptMidiSynthAudioWorkletProcessor extends AudioWorkletProcessor {

    constructor() {
      super();
      this.processorActive = true;
      this.playMidiSequence = true;
      // Generic synth → shader relay. The synth exposes an f32 state buffer
      // (getSynthStateSnapshot) that a song's synth.ts writes in postprocess();
      // we read it each few process ticks and post it to the main thread, which
      // uploads it to the shader's `uniform float synthState[]`. The engine
      // (and this relay) assign NO meaning to the slots — entirely song-defined.
      // Throttled to keep the port quiet; runs regardless of sequencer play
      // state so song-side animation/state keeps updating while paused.
      this.synthStateRelayCounter = 0;
      // The sequencer is global to the worklet scope and outlives a
      // processor (the module is added once). A take still open from the
      // previous processor must not run on into this one's playhead, which
      // starts again at 0: end it as interrupted, where it was.
      AudioWorkletGlobalScope.midisequencer.stopTakes();
      AudioWorkletGlobalScope.midisequencer.currentFrame = 0;
      // Sequencer fires this from inside onprocess when a SEQ_MSG_BROADCAST_SEND
      // event is hit. Wire it to a port message so the main thread can
      // forward to its BroadcastChannel.
      // performance mode: waiting / jumping / resumed, for the UI and the agent
      AudioWorkletGlobalScope.midisequencer.onSignalState = (state) => {
        this.port.postMessage({ signalState: state });
      };
      // a jump (leaving a part, going to a part) cuts across sounding notes:
      // silence them, as a seek does, or they never get their note-off
      AudioWorkletGlobalScope.midisequencer.onJump = () => this.allNotesOff();
      // startRecording({ takes: true }): each closed take, for the UI and the agent
      AudioWorkletGlobalScope.midisequencer.onTake = (take) => {
        this.port.postMessage({ take });
      };
      AudioWorkletGlobalScope.midisequencer.broadcastSender = (name) => {
        this.port.postMessage({ broadcastSend: name });
      };

      this.port.onmessage = async (msg) => {
        if (msg.data.wasm) {
          this.wasmInstancePromise = WebAssembly.instantiate(msg.data.wasm, {
            environment: { SAMPLERATE: msg.data.samplerate },
            env: {
              abort: () => console.log('webassembly synth abort, should not happen')
            }
          });
          
          const wasmInstance = (await this.wasmInstancePromise).instance.exports;
          AudioWorkletGlobalScope.midisequencer.addMidiReceiver(wasmInstance.shortmessage);
          if (msg.data.audio) {
            const insertAudioInWasm = (buf) => {
              const data = new Float32Array(buf);
              const ptr = wasmInstance.allocateAudioBuffer(data.length);
              const arr = new Float32Array(wasmInstance.memory.buffer,
                ptr,
                data.length);
              arr.set(data);
            };
            msg.data.audio.forEach(audio => {
              insertAudioInWasm(audio.leftbuffer);
              insertAudioInWasm(audio.rightbuffer);
            });            
          }
          this.wasmInstance = wasmInstance;
          this.port.postMessage({ wasmloaded: true });
        }

        if (msg.data.sequencedata) {
          this.allNotesOff();
          AudioWorkletGlobalScope.midisequencer.setSequenceData(msg.data.sequencedata);
        }

        if (msg.data.toggleSongPlay !== undefined) {
          if (!this.playMidiSequence && msg.data.toggleSongPlay) {
            AudioWorkletGlobalScope.midisequencer.clearRecording();
            AudioWorkletGlobalScope.midisequencer.resumeTakes();
          }
          if (this.playMidiSequence && msg.data.toggleSongPlay === false) {
            AudioWorkletGlobalScope.midisequencer.stopTakes();
          }
          this.playMidiSequence = msg.data.toggleSongPlay;
          if (msg.data.toggleSongPlay === false) {
            this.allNotesOff();
          }
          // Manual play overrides a pending broadcast wait — the user
          // explicitly asked for playback to resume, bypass the signal.
          if (msg.data.toggleSongPlay === true) {
            AudioWorkletGlobalScope.midisequencer.waitingForSignal = null;
          }
        }

        if (msg.data.performanceMode !== undefined) {
          AudioWorkletGlobalScope.midisequencer.setPerformanceMode(msg.data.performanceMode);
        }

        if (msg.data.signal) {
          // a performance-mode signal, from any source on the main thread's bus.
          // Queued when no wait is engaged yet (e.g. right after a live
          // recompile): it applies at the next wait it matches.
          const seq = AudioWorkletGlobalScope.midisequencer;
          const { name, goTo } = msg.data.signal;
          const result = seq.signal(name, goTo || null, { queue: true });
          if (result.resumed && !seq.waitingForSignal && !this.playMidiSequence) {
            this.playMidiSequence = true;   // a 'hold' wait released: play on
            this.port.postMessage({ broadcastResumed: name });
          }
          this.port.postMessage({ signalResult: { name, goTo: goTo || null, ...result } });
        }

        if (msg.data.broadcastReceived !== undefined) {
          // Another window's broadcastSend is a signal too. Otherwise only
          // unblock if we're parked on this exact name — stale signals from
          // before the wait engaged are ignored.
          const seq = AudioWorkletGlobalScope.midisequencer;
          const result = seq.signal(msg.data.broadcastReceived);
          if (result.resumed && !seq.waitingForSignal) {
            this.playMidiSequence = true;
            this.port.postMessage({ broadcastResumed: msg.data.broadcastReceived });
          } else if (seq.waitingForSignal === msg.data.broadcastReceived) {
            seq.waitingForSignal = null;
            this.playMidiSequence = true;
            this.port.postMessage({ broadcastResumed: msg.data.broadcastReceived });
          }
        }

        if (msg.data.midishortmsg) {
          (await this.wasmInstancePromise).instance.exports.shortmessage(
            msg.data.midishortmsg[0],
            msg.data.midishortmsg[1],
            msg.data.midishortmsg[2]
          );
          AudioWorkletGlobalScope.midisequencer.onmidi(msg.data.midishortmsg);
        }

        if (msg.data.recorded) {
          this.port.postMessage({ 'recorded': AudioWorkletGlobalScope.midisequencer.getRecorded() });
        }

        if (msg.data.currentTime) {
          this.port.postMessage({
            currentTime:
              this.processorActive ?
                AudioWorkletGlobalScope.midisequencer.getCurrentTime() : null
          });
        }

        if (msg.data.seek !== undefined) {
          this.allNotesOff();
          AudioWorkletGlobalScope.midisequencer.setCurrentTime(msg.data.seek);
        }

        if (msg.data.terminate) {
          // stopping audio interrupts the take, as pausing does - and while
          // the port is still open, so the take is saved
          AudioWorkletGlobalScope.midisequencer.stopTakes();
          this.processorActive = false;
          this.port.close();
        }
      };
      this.port.start();
    }

    // Read the synth's f32 state buffer and post it to the main thread.
    // Throttled to every 4th process tick (~86 Hz at 44.1k). Posted
    // unconditionally (no change-detection): a song may animate continuously,
    // and the buffer is small (64 floats).
    relaySynthState() {
      if (!this.wasmInstance.getSynthStateSnapshot) {
        return; // module without the export — nothing to relay
      }
      this.synthStateRelayCounter = (this.synthStateRelayCounter + 1) & 3;
      if (this.synthStateRelayCounter !== 0) {
        return;
      }
      const ptr = this.wasmInstance.getSynthStateSnapshot();
      const state = new Float32Array(this.wasmInstance.memory.buffer, ptr, 64);
      this.port.postMessage({ synthstate: Array.from(state) });
    }

    allNotesOff() {
      if (this.wasmInstance) {
        this.wasmInstance.allNotesOff();
        for (let ch = 0; ch < 16; ch++) {
          this.wasmInstance.shortmessage(
            0xb0 + ch, 64, 0  // reset sustain pedal
          );
        }
      }
    }

    process(inputs, outputs, parameters) {
      const output = outputs[0];

      if (this.wasmInstance) {
        if (this.playMidiSequence) {
          const seq = AudioWorkletGlobalScope.midisequencer;
          const wasWaiting = seq.waitingForSignal;
          seq.onprocess();
          // Newly hit a wait this tick — flip playback off so the UI can
          // reflect the pause, and silence any held notes.
          if (!wasWaiting && seq.waitingForSignal) {
            this.playMidiSequence = false;
            this.allNotesOff();
            this.port.postMessage({ broadcastWaiting: seq.waitingForSignal });
          }
        }
        this.wasmInstance.fillSampleBuffer();
        output[0].set(new Float32Array(this.wasmInstance.memory.buffer,
          this.wasmInstance.samplebuffer,
          SAMPLE_FRAMES));
        output[1].set(new Float32Array(this.wasmInstance.memory.buffer,
          this.wasmInstance.samplebuffer + (SAMPLE_FRAMES * 4),
          SAMPLE_FRAMES));

        this.relaySynthState();
      }

      return this.processorActive;
    }
  }

  registerProcessor('asc-midisynth-audio-worklet-processor', AssemblyScriptMidiSynthAudioWorkletProcessor);
}
