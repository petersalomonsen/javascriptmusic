export function AudioWorkletProcessorSequencerModule() {
  const SEQ_MSG_LOOP = -1;
  const SEQ_MSG_START_RECORDING = -2;
  const SEQ_MSG_STOP_RECORDING = -3;
  const SEQ_MSG_BROADCAST_SEND = -4;
  const SEQ_MSG_BROADCAST_WAIT = -5;
  const SEQ_MSG_WAIT_SIGNAL = -6;
  const SEQ_MSG_PART = -7;

  class MidiSequencer {
    constructor() {
      this.sequence = [];
      this.recorded = {};
      // ---- performance mode ----
      // Off: a waitForSignal() event is inert (its `default` applies), so the
      // song is the same deterministic score everywhere. On: reaching the
      // event parks the song — looping its part, or holding the clock — until
      // a signal arrives; a signal may also carry a part to jump to.
      // Whether waitForSignal() waits: on in live playback, off where the song
      // must play straight through (an export renders on an OfflineAudioContext).
      // A wait marked `inert` (loopParts(false) in the song) never waits.
      this.performanceMode = false;
      this.parts = {};        // part name -> { time, barMs }, from SEQ_MSG_PART events
      this.wait = null;       // the wait we are parked on, or null
      this.jump = null;       // a quantized jump scheduled by a signal: { at, targetTime, wait, goTo }
      this.pendingSignal = null;   // a signal that arrived before its wait was engaged (signal bus only): used at the next matching wait
      this.onSignalState = null;   // processor hook: (state) => post to the main thread
      this.onJump = null;          // processor hook: the playhead moved (a jump, not a loop wrap) — silence held notes
      // Name the wait is parked on. Set when onprocess encounters a
      // SEQ_MSG_BROADCAST_WAIT event; while non-null, onprocess no-ops so
      // currentFrame freezes. Cleared when a matching broadcast arrives
      // (the processor's port handler clears it).
      this.waitingForSignal = null;
      // Called by onprocess when a SEQ_MSG_BROADCAST_SEND event fires.
      // The processor wires this to a port.postMessage so the main thread
      // can emit on a BroadcastChannel.
      this.broadcastSender = null;
      // ---- takes ----
      // startRecording({ takes: true }): every pass over the recorded section
      // (a looping part wrapping, the song looping, a jump away) closes the
      // current take and starts a new one, instead of overdubbing the
      // previous pass. Takes are not played back, and not kept here: each
      // closed take goes to onTake (the processor posts it to the main
      // thread, which saves it as a file).
      this.takesMode = false;
      this.takeLeadInMs = 120;
      this.takesFolder = null;     // startRecording({ takes: 'folder' })
      this.takesBeatMs = 0;        // the tempo where recording started
      this.take = null;            // the open take, or null
      this.takeCount = 0;
      this.carriedOffs = new Set(); // keys held across a boundary: their next note-off belongs to the closed take
      this.onTake = null;
    }

    clearRecording() {
      this.recorded = {};
    }

    // ---- takes ----
    // Times in a take count from `startMs`. A take opened mid-pass (`joined`:
    // after a seek, a pause, a recompile) counts from where the whole pass
    // would have, so its notes sit at the same beats as in any other take;
    // `joinedMs` is where it actually began.
    _openTake(joined = false) {
      const part = this._currentPart();
      const now = this.getCurrentTime();
      this.take = { index: ++this.takeCount, part: part ? part.name : null, folder: this.takesFolder,
        beatMs: (part && part.beatMs) || this.takesBeatMs,
        startMs: joined ? this._recordedSectionStart(part, now) : now, joinedMs: now, notes: [] };
    }

    // Where the recorded section the playhead is in starts: its startRecording,
    // or the start of the part if recording began before it.
    _recordedSectionStart(part, now) {
      let marker = null;
      for (const entry of this.sequence) {
        if (entry.time > now) break;
        if (entry.message.length !== 1) continue;
        if (entry.message[0] === SEQ_MSG_START_RECORDING) marker = entry;
        else if (entry.message[0] === SEQ_MSG_STOP_RECORDING) marker = null;
      }
      if (!marker) return part ? part.time : now;
      return Math.max(marker.time, part ? part.time : 0);
    }

    // Close the open take at `endMs`. A note started in the last `leadInMs`
    // is the next pass played a little early: it moves to the next take (at
    // the same distance before that take's start). A note still held is ended
    // at `endMs`; its real note-off, when it comes, is dropped.
    _closeTake(endMs, complete) {
      const take = this.take;
      if (!take) return [];
      this.take = null;
      const key = (e) => ((e[1] & 0x0f) << 8) | e[2];
      const isOn = (e) => (e[1] & 0xf0) === 0x90 && e[3] > 0;
      const isOff = (e) => (e[1] & 0xf0) === 0x80 || ((e[1] & 0xf0) === 0x90 && e[3] === 0);
      const moved = new Set();
      const keep = [];
      const early = [];
      for (const e of take.notes) {
        if (complete && isOn(e) && e[0] > endMs - this.takeLeadInMs) {
          moved.add(key(e));
          early.push(e);
        } else if (isOff(e) && moved.has(key(e))) {
          moved.delete(key(e));
          early.push(e);
        } else {
          keep.push(e);
        }
      }
      const held = new Map();
      for (const e of keep) {
        if (isOn(e)) held.set(key(e), e);
        else if (isOff(e)) held.delete(key(e));
      }
      for (const [k, e] of held) {
        keep.push([endMs, 0x80 | (e[1] & 0x0f), e[2], 0]);
        this.carriedOffs.add(k);
      }
      const closed = { ...take, endMs, complete, notes: keep };
      if (this.onTake) this.onTake(closed);
      // early notes, timed relative to the boundary (negative: before it)
      return early.map((e) => [e[0] - endMs, e[1], e[2], e[3]]);
    }

    // One pass ended at `endMs` and the playhead is now at the next pass's
    // start: close the take and open the next, carrying early notes over.
    _takeBoundary(endMs) {
      if (!this.takesMode || !this.recordingActive || !this.take) return;
      const early = this._closeTake(endMs, true);
      this._openTake();
      for (const e of early) this.take.notes.push([this.take.startMs + e[0], e[1], e[2], e[3]]);
    }

    // Playback stopped mid-pass: the take is interrupted.
    stopTakes() {
      if (this.take) this._closeTake(this.getCurrentTime(), false);
    }

    // Playback started again: a new take, if the playhead is recording.
    resumeTakes() {
      if (!this.take && this.recordingActive && this.takesMode) this._openTake(true);
    }

    // From a startRecording event: takes on or off, their folder, the
    // lead-in window and the tempo.
    _setTakesMode(evt) {
      this.takesMode = !!(evt && evt.takes);
      if (!this.takesMode) return;
      this.takesFolder = typeof evt.takes === 'string' ? evt.takes : null;
      if (evt.leadInMs >= 0) this.takeLeadInMs = evt.leadInMs;
      if (evt.beatMs > 0) this.takesBeatMs = evt.beatMs;
    }

    setSequenceData(sequencedata) {
      // A new sequence's wait events haven't been encountered yet, so any
      // pending wait from the old sequence is stale. (A live recompile while
      // looping a part re-enters the wait when it is reached again.) What the
      // performer ASKED for is not stale: a scheduled jump or a queued signal
      // is carried over and re-applied against the new sequence below.
      const carried = this.jump
        ? { goTo: this.jump.goTo || null, name: this.jump.wait ? this.jump.wait.name : null }
        : this.pendingSignal ? { goTo: null, name: this.pendingSignal } : null;
      this.waitingForSignal = null;
      this.wait = null;
      this.jump = null;
      this.pendingSignal = null;
      this.parts = {};
      sequencedata.forEach((evt, index) => {
        if (evt.message && evt.message.length === 1 && evt.message[0] === SEQ_MSG_PART && evt.name) {
          this.parts[evt.name] = { time: evt.time, barMs: evt.barMs || 0, beatMs: evt.beatMs || 0, index };
        }
      });
      if (sequencedata.length > 0) {
        // clear recorded data
        this.clearRecording();
      }
      
      // Recording is on where the playhead is if the last start/stop
      // recording marker before it is a start - not merely if the song's
      // first startRecording is behind it: past a stopRecording (the song
      // has moved on from the recorded part) a recompile must not start
      // recording again.
      const isMarker = (entry, type) => entry.message.length === 1 && entry.message[0] === type;
      const now = this.getCurrentTime();
      let lastMarker = null;
      for (const entry of sequencedata) {
        if (entry.time > now) break;
        if (isMarker(entry, SEQ_MSG_START_RECORDING) || isMarker(entry, SEQ_MSG_STOP_RECORDING)) lastMarker = entry;
      }
      this.recordingActive = !!lastMarker && isMarker(lastMarker, SEQ_MSG_START_RECORDING);
      const startRecordingEntry = this.recordingActive ? lastMarker
        : sequencedata.find(entry => isMarker(entry, SEQ_MSG_START_RECORDING));
      this._setTakesMode(startRecordingEntry);
      // A song that no longer records takes ends the open one and starts
      // the numbering afresh.
      if (!this.takesMode) {
        if (this.take) this._closeTake(this.getCurrentTime(), false);
        this.takeCount = 0;
        this.carriedOffs.clear();
      }
      // update sequence
      if (this.sequence.length > 0 && sequencedata.length > 0) {
        // Replace while playing
        const currentTime = (this.currentFrame / sampleRate) * 1000;
        this.sequenceIndex = sequencedata.findIndex(evt => evt.time >= currentTime);
        if (this.sequenceIndex == -1) {
          this.sequenceIndex = 0;
        }
      } else {
        // Start playing from the beginning
        this.sequenceIndex = 0;
        this.currentFrame = 0;
      }
      this.sequence = sequencedata;
      // A live recompile keeps the open take; recording that ended (or a
      // sequence without takes) closes it as interrupted.
      if (this.take && !(this.recordingActive && this.takesMode)) this._closeTake(this.getCurrentTime(), false);
      if (!this.take && this.recordingActive && this.takesMode) this._openTake(true);
      if (carried && this.performanceMode) this._carryOver(carried);
    }

    // Re-apply a jump or signal the old sequence had not acted on yet. A part
    // is looked up by NAME, so a jump lands on the part where it is now (a
    // part inserted before it moved it); a part that no longer exists drops
    // the jump. A plain signal waits for the wait it was meant for, which the
    // new sequence engages when the playhead reaches it.
    _carryOver({ goTo, name }) {
      if (goTo) {
        if (this.parts[goTo]) this.signal(name || 'go', goTo);
      } else if (name) {
        this.pendingSignal = name;
      }
    }

    addMidiReceiver(midireceiver) {
      this.midireceiver = midireceiver;
    }

    onmidi(data) {
      if (this.recordingActive && this.takesMode) {
        if (!this.take || data[0] >= 0xf0) return;   // system messages are not part of a take
        const type = data[0] & 0xf0;
        const k = ((data[0] & 0x0f) << 8) | data[1];
        if (type === 0x90 && data[2] > 0) this.carriedOffs.delete(k);
        else if ((type === 0x80 || type === 0x90) && this.carriedOffs.delete(k)) return; // ended in the previous take
        this.take.notes.push([this.getCurrentTime(), data[0], data[1], data[2]]);
        return;
      }
      if (this.recordingActive) {
        if (!this.recorded[this.currentFrame]) {
          this.recorded[this.currentFrame] = [];
        }
        this.recorded[this.currentFrame].push([data[0], data[1], data[2]]);
      }
    }

    getRecorded() {
      const eventlist = Object.keys(this.recorded)
        .sort((a, b) => a - b)
        .reduce((prev, frame) =>
          prev.concat(this.recorded[frame].map(event =>
            [frame / sampleRate].concat(event)))
          , []);
      return eventlist;
    }

    getCurrentTime() {
      return (this.currentFrame / sampleRate) * 1000;
    }

    setCurrentTime(time) {
      // Explicit seek clears any pending wait — the user moved the
      // playhead deliberately, so playback should resume from there.
      this.waitingForSignal = null;
      this.wait = null;
      this.jump = null;
      this.pendingSignal = null;
      const from = this.getCurrentTime();
      this._seek(time);
      // the performer moved the playhead: the pass was interrupted
      if (this.take) {
        this._closeTake(from, false);
        if (this.recordingActive && this.takesMode) this._openTake(true);
      }
    }

    // Move the playhead to `time` (ms): the next event to fire is the first at or after it.
    _seek(time) {
      this.currentFrame = Math.round(sampleRate * time / 1000);
      let sequenceIndex = 0;
      while (sequenceIndex < this.sequence.length &&
        this.sequence[sequenceIndex] &&
        this.sequence[sequenceIndex].time < time) {
        sequenceIndex++;
      }
      this.sequenceIndex = sequenceIndex;
    }

    // ---- performance mode ----
    setPerformanceMode(on) {
      this.performanceMode = !!on;
      if (!on) {
        // leaving performance mode while parked: play on, as the default would
        if (this.wait && this.wait.loop === 'hold') this.waitingForSignal = null;
        this.wait = null;
        this.jump = null;
        this.pendingSignal = null;
      }
    }

    _notify(state) {
      if (this.onSignalState) this.onSignalState(state);
    }

    // Jump to a part: at its marker's INDEX, not merely its time — events at
    // the same time that precede the marker (the wait that closes the previous
    // part) must not fire, or the jump would re-enter the old loop.
    _seekToPart(part) {
      this.currentFrame = Math.round(sampleRate * part.time / 1000);
      this.sequenceIndex = part.index + 1;
    }

    // Wrap a looping part to its start. The part's marker usually sits at the
    // same time as the wait that closed the previous part, so a seek by time
    // would land on that wait, re-enter it and freeze the clock: seek to the
    // marker's index instead, like a jump. A loop without a marker at its
    // start (partStart 0, no definePartStart) still seeks by time.
    _seekLoopStart(wait) {
      let marker = null;
      for (const p of Object.values(this.parts)) {
        if (p.time === wait.loopStart && (!marker || p.index > marker.index)) marker = p;
      }
      if (marker) this._seekToPart(marker);
      else this._seek(wait.loopStart);
    }

    // The playhead moved somewhere else (not a loop wrap): notes sounding
    // across the cut would never see their note-off, so the processor
    // silences them — the same as after a seek.
    _jumped(fromMs) {
      if (this.onJump) this.onJump();
      this._takeBoundary(fromMs);
    }

    // Continue past a wait: the song resumes right after the wait event.
    _continuePast(wait) {
      this._seek(wait.time);
      const idx = this.sequence.indexOf(wait.evt);
      if (idx >= 0) this.sequenceIndex = idx + 1;
    }

    // The part the playhead is in (latest marker at or before now), for the bar grid.
    _currentPart() {
      const now = this.getCurrentTime();
      let best = null;
      for (const [name, p] of Object.entries(this.parts)) {
        if (p.time <= now && (!best || p.time >= best.time)) best = { name, ...p };
      }
      return best;
    }

    // Where a part ends: the next part's marker, else the song's loop point
    // (Infinity when neither exists).
    _partEnd(part) {
      let end = Infinity;
      for (const p of Object.values(this.parts)) if (p.time > part.time && p.time < end) end = p.time;
      if (end === Infinity) {
        const loop = this.sequence.find((e) => e && e.message && e.message[0] === SEQ_MSG_LOOP);
        if (loop) end = loop.time;
      }
      return end;
    }

    // Schedule the jump: 'part' at partEnd (the part plays out), 'bar'/'beat'
    // on that grid from gridStart, 'now' at once.
    _scheduleJump({ target, goTo, wait, quantize, gridStart, barMs, beatMs, partEnd = Infinity }) {
      const now = this.getCurrentTime();
      const q = quantize === 'bar' ? barMs : quantize === 'beat' ? beatMs : 0;
      let at = now;
      if (quantize === 'part') {
        at = Math.max(now, partEnd);
      } else if (q > 0) {
        const k = Math.ceil((now - gridStart) / q - 1e-9);
        at = gridStart + Math.max(0, k) * q;
      }
      // A looping part that is not a whole number of bars wraps before the
      // next bar line: leave at the end of the part then, whichever is first.
      if (wait && wait.loop === 'part' && at > wait.time) at = wait.time;
      this.jump = { at, target: target || null, goTo, wait };
      this.pendingSignal = null;   // a scheduled jump supersedes a queued signal
      this._notify({ jumping: goTo || 'next', at, quantize });
    }

    _performJump() {
      const j = this.jump;
      const from = this.getCurrentTime();
      this.jump = null;
      if (j.wait) this.wait = null;
      if (j.target) this._seekToPart(j.target);
      else this._continuePast(j.wait);
      this._jumped(from);
      this._notify({ resumed: j.wait ? j.wait.name : null, goTo: j.goTo || null });
    }

    // A signal arrived (from a shader element, MIDI, the agent, another
    // window, a timeout). Returns what happened so the processor can flip
    // playback back on after a hold. `goTo` names a part to jump to.
    // `queue`: a signal with no wait engaged yet is kept for the next wait it
    // matches instead of being ignored. The signal bus asks for that — after a
    // live recompile the wait is re-engaged only when the playhead reaches it,
    // and a "go" sent in between means "leave when this part has played out".
    // A broadcast from another window does not: a stale one must not fire.
    signal(name, goTo = null, { queue = false } = {}) {
      const target = goTo ? this.parts[goTo] : null;
      if (goTo && !target) return { unknownPart: goTo };
      const w = this.wait;
      const matches = w && (w.name === name || w.name === 'any' || name === 'any');
      if (matches) {
        if (w.loop === 'hold') {
          // the clock is frozen: resume at once
          this.wait = null;
          this.waitingForSignal = null;
          const from = this.getCurrentTime();
          if (target) this._seekToPart(target); else this._continuePast(w);
          if (target) this._jumped(from);
          this._notify({ resumed: w.name, goTo: goTo || null });
          return { resumed: true, goTo: goTo || null };
        }
        this._scheduleJump({ target, goTo, wait: w, quantize: w.quantize,
          gridStart: w.loopStart, barMs: w.barMs, beatMs: w.beatMs, partEnd: w.time });
        return { resumed: true, goTo: goTo || null, at: this.jump.at };
      }
      if (target) {
        // a targeted jump from anywhere: when the current part ends, else on its bars
        const part = this._currentPart();
        const partEnd = part ? this._partEnd(part) : Infinity;
        this._scheduleJump({ target, goTo, wait: null,
          quantize: partEnd < Infinity ? 'part' : part && part.barMs ? 'bar' : 'now',
          gridStart: part ? part.time : 0, barMs: part ? part.barMs : 0, beatMs: 0, partEnd });
        return { resumed: false, goTo, at: this.jump.at };
      }
      if (queue && !w && this.performanceMode) {
        this.pendingSignal = name;
        this._notify({ queued: name });
        return { resumed: false, queued: true };
      }
      return { resumed: false, ignored: true };
    }

    onprocess() {
      // Parked on a broadcast wait or a 'hold' wait — freeze the clock and
      // skip event processing entirely. Cleared when the signal arrives.
      if (this.waitingForSignal) return;

      let currentTime = this.getCurrentTime();

      // A scheduled (quantized) jump lands here, before any event at/after it fires.
      if (this.jump && currentTime >= this.jump.at) {
        this._performJump();
        currentTime = this.getCurrentTime();
      }
      if (this.wait && this.wait.loop === 'part') {
        // kiosk timeout: nobody interacted for `timeout.bars` bars of looping
        this.wait.waitedFrames += 128;
        if (this.wait.timeoutMs > 0 && !this.jump && (this.wait.waitedFrames / sampleRate) * 1000 >= this.wait.timeoutMs) {
          this.wait.timeoutMs = 0;
          this.signal(this.wait.name, this.wait.timeoutGoTo);
        }
        // loop the part: the wait event marks the loop end (a jump due at the
        // loop end lands first, above, since it is never later than this)
        if (currentTime >= this.wait.time) {
          this._seekLoopStart(this.wait);
          this._takeBoundary(this.wait.time);
          currentTime = this.getCurrentTime();
        }
      }

      while (this.sequenceIndex < this.sequence.length &&
        this.sequence[this.sequenceIndex] && // sometimes this is undefined for yet unkown reasons
        this.sequence[this.sequenceIndex].time < currentTime) {

        let loop = false;
        // Meta-event cases (recording markers, broadcast send) advance
        // sequenceIndex from within the switch, so the inner while must
        // re-check bounds — otherwise reading `.message[0]` on `undefined`
        // throws and the exception escapes process(), which Chromium
        // takes as a signal to stop calling the processor.
        while (this.sequenceIndex < this.sequence.length &&
            this.sequence[this.sequenceIndex] &&
            this.sequence[this.sequenceIndex].message[0] < 0 &&
            this.sequence[this.sequenceIndex].time <= currentTime) {
          switch (this.sequence[this.sequenceIndex].message[0]) {
            case SEQ_MSG_LOOP:
              // loop
              loop = true;
              break;
            case SEQ_MSG_START_RECORDING:
              this.recordingActive = true;
              this._setTakesMode(this.sequence[this.sequenceIndex]);
              if (this.takesMode && !this.take) this._openTake();
              this.sequenceIndex++;
              break;
            case SEQ_MSG_STOP_RECORDING:
              this._closeTake(this.sequence[this.sequenceIndex].time, true);
              this.recordingActive = false;
              this.sequenceIndex++;
              break;
            case SEQ_MSG_BROADCAST_SEND:
              if (this.broadcastSender) {
                this.broadcastSender(this.sequence[this.sequenceIndex].name);
              }
              this.sequenceIndex++;
              break;
            case SEQ_MSG_BROADCAST_WAIT:
              // Advance past the wait so resume doesn't re-trigger it,
              // then return immediately. currentFrame stays put — the
              // song clock holds until the signal arrives.
              this.waitingForSignal = this.sequence[this.sequenceIndex].name;
              this.sequenceIndex++;
              return;
            case SEQ_MSG_PART:
              this.sequenceIndex++;
              break;
            case SEQ_MSG_WAIT_SIGNAL: {
              const evt = this.sequence[this.sequenceIndex];
              this.sequenceIndex++;
              if (!this.performanceMode || evt.inert) {
                // inert (export, or loopParts(false)): the default applies — continue, or go to a part
                const target = evt.default && evt.default !== 'continue' ? this.parts[evt.default] : null;
                if (target) { this._seekToPart(target); this._jumped(currentTime); return; }
                break;
              }
              if (!this.wait && this.pendingSignal) {
                const name = evt.name || 'go';
                if (this.pendingSignal === name || this.pendingSignal === 'any' || name === 'any') {
                  // the queued signal is for this wait: play on past it, as if it had been waiting
                  this.pendingSignal = null;
                  this._notify({ resumed: name, goTo: null });
                  break;
                }
              }
              if (!this.wait) {
                this.wait = {
                  evt, name: evt.name || 'go', loop: evt.loop || 'part', quantize: evt.quantize || 'part',
                  time: evt.time, loopStart: evt.partStart || 0, barMs: evt.barMs || 0, beatMs: evt.beatMs || 0,
                  timeoutMs: evt.timeout && evt.timeout.bars > 0 ? evt.timeout.bars * (evt.barMs || 0) : 0,
                  timeoutGoTo: evt.timeout ? evt.timeout.goTo || null : null,
                  waitedFrames: 0,
                };
                this._notify({ waiting: this.wait.name, loop: this.wait.loop, timeoutMs: this.wait.timeoutMs });
              }
              if (this.wait.loop === 'hold') {
                this.waitingForSignal = this.wait.name;
                return;
              }
              // loop the part from its start; the next pass reaches this wait again
              this._seekLoopStart(this.wait);
              this._takeBoundary(this.wait.time);
              return;
            }
          }
          if (loop) {
            break;
          }
        }
        if (loop) {
          const loopEnd = this.sequence[this.sequenceIndex].time;
          this.sequenceIndex = 0;
          this.currentFrame = 0;
          this._takeBoundary(loopEnd);
          break;
        }

        // The inner meta loop above can push sequenceIndex past the end
        // (a broadcast-send / recording marker at the end of the song), or
        // onto an event that is still in the future (a recording marker
        // followed by a gap — e.g. stopRecording(); await waitDuration(4);
        // loopHere()). Either way there is nothing to fire yet: firing the
        // future event here would play a note early, or swallow the loop
        // marker as a bogus midi message so the song never loops.
        if (this.sequenceIndex >= this.sequence.length ||
            !this.sequence[this.sequenceIndex] ||
            this.sequence[this.sequenceIndex].time >= currentTime) {
          break;
        }

        const message = this.sequence[this.sequenceIndex].message;
        this.midireceiver(message[0], message[1], message[2]);
        this.sequenceIndex++;
      }

      if (this.recordingActive && this.recorded[this.currentFrame]) {
        const recorded = this.recorded[this.currentFrame];

        for (let n = 0; n < recorded.length; n++) {
          const message = recorded[n];
          this.midireceiver(message[0], message[1], message[2]);
        }
      }
      this.currentFrame += 128;
    }
  }

  AudioWorkletGlobalScope.midisequencer = new MidiSequencer();
}
