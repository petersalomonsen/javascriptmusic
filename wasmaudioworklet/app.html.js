export default /*html*/ `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/codemirror.min.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/dialog/dialog.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/addon/lint/lint.css">
<link rel="stylesheet" type="text/css" href="codemirror-monokai.css">
<link rel="stylesheet" type="text/css" href="style.css">
<div id="appcontainer">
  <div class="toolbar">
    <button id="startaudiobutton" onclick="startaudio()" disabled title="start synth">&#x25B6;</button>
    <button id="stopaudiobutton" onclick="stopaudio()" title="stop synth" style="display: none">&#9724;</button>
    <button id="savesongbutton" disabled title="save song (clears recorded data)">&#x1f4be;</button>
    <button onclick="insertRecording()" title="insert recording at cursor" style="height: 31px">&#128203;</button>

    <label>
      <select id="midichannelmappingselection" title="select instrument"
        onchange="currentMidiChannelMapping=this.value">
      </select>
    </label>

    <input id="vkeyboardinputelement" title="use your computer keyboard to play notes" placeholder="Virtual keyboard" />

    <label title="toggle sequencer">
      <input id="toggleSongPlayCheckbox" type="checkbox" checked onclick="toggleSongPlay(this.checked)" />
      <span>sequencer</span>
    </label>

    &nbsp;

    <label title="toggle screen and audio capture">
      <input id="toggleSongPlayCheckbox" type="checkbox" onclick="toggleCapture(this.checked)" />
      <span>capture</span>
    </label>

    &nbsp;

    <label title="toggle visualizer">
      <input id="toggleVisualizerCheckbox" type="checkbox" onclick="toggleVisualizer(this.checked)" />
      <span>visualizer</span>
    </label>

    &nbsp;

    <label title="optimize AssemblyScript on save (slower compile, faster wasm — needed for heavy DSPs like master_me)">
      <input id="toggleOptimizeAsCheckbox" type="checkbox" />
      <span>Optimize AssemblyScript</span>
    </label>

    <div style="flex-grow: 1"></div>
    <button id="exportbutton" onclick="compileSong(true)" title="Export">&#x21E9;</button>
  </div>
  <br />
  <div id="subtoolbar1" class="subtoolbar">
    <label title="song editor">
      <input type="checkbox" id="songeditortogglecheckbox" checked onclick="toggleEditors('editor', this.checked)" />
      <span>song</span>
    </label>
    <label title="synth editor">
      <input type="checkbox" id="syntheditortogglecheckbox" checked
        onclick="toggleEditors('assemblyscripteditor', this.checked)" />
      <span>synth</span>
    </label>
    <label title="presets">
      <input type="checkbox" id="preseteditortogglecheckbox" onclick="toggleEditors('presetsui', this.checked)" />
      <span>presets</span>
    </label>
    <label title="shader">
      <input type="checkbox" id="shadereditortogglecheckbox" onclick="toggleEditors('shadereditor', this.checked)" />
      <span>shader</span>
    </label>
    <label title="faust dsp editor">
      <input type="checkbox" id="fausteditortogglecheckbox" onclick="toggleEditors('fausteditor', this.checked)" />
      <span>faust</span>
    </label>
    <span style="flex-grow: 1"></span>
    <label title="studio agent (AI assistant)">
      <input type="checkbox" id="studioagenttogglecheckbox" onclick="toggleStudioAgent(this.checked)" />
      <span>agent</span>
    </label>
  </div>
  <div id="mainarea">
    <div id="workspace" data-dock="bottom">
      <div class="editors">
        <div id="editor" class="editor"></div>
        <div id="assemblyscripteditor" class="editor"></div>
        <div id="presetsui" class="editor" style="display: none"><span>Not available</span></div>
        <div id="shadereditor" class="editor"></div>
        <div id="fausteditor" class="editor" style="display: none">
          <div class="fausteditortoolbar" style="display: flex; gap: 4px; padding: 4px; align-items: center; background: #2d2d2d; color: #ddd;">
            <label style="font-size: 12px;">file:
              <select id="faustfileselect"></select>
            </label>
            <button id="faustnewfilebutton" style="font-size: 12px;">New file…</button>
            <span style="flex-grow: 1"></span>
            <span id="faustsavestatus" style="font-size: 12px; color: #aaa;"></span>
          </div>
          <div id="faustcodemirror" style="flex-grow: 1; height: calc(100% - 32px);"></div>
        </div>
        <div id="errormessages">
          <button style="position: absolute; right: 10px" onclick="this.parentElement.style.display='none'">close</button
            onclick="this.parent.style.display='none'">
          <span></span>
        </div>
      </div>

      <div id="studioagentpanel" style="display: none">
        <div id="studioagentresizer" role="separator" tabindex="0" aria-label="resize the agent panel" title="drag to resize"></div>
        <div class="sa-statusbar">
          <div id="studioagentstatus" class="sa-status">agent: connecting…</div>
          <button type="button" id="studioagentaccount" title="use your own NEAR AI account for the studio agent">NEAR AI account</button>
          <div class="sa-dock" role="group" aria-label="dock side">
            <button type="button" data-dock-side="left" title="dock to left" aria-label="dock to left">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="1.5" y="2.5" width="4.5" height="11" fill="currentColor"/></svg>
            </button>
            <button type="button" data-dock-side="bottom" title="dock to bottom" aria-label="dock to bottom">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="1.5" y="9" width="13" height="4.5" fill="currentColor"/></svg>
            </button>
            <button type="button" data-dock-side="right" title="dock to right" aria-label="dock to right">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="10" y="2.5" width="4.5" height="11" fill="currentColor"/></svg>
            </button>
          </div>
        </div>
        <div id="studioagentlog" class="sa-log"></div>
        <form id="studioagentform" class="sa-form">
          <textarea id="studioagentinput" rows="2"
            placeholder="Ask the studio agent…  e.g. 'make a song with a four-on-the-floor beat and a bassline'"></textarea>
          <button type="submit" id="studioagentsend">Send</button>
          <button type="button" id="studioagentstop" style="display: none"
            title="stop the current turn — the music keeps playing">Stop</button>
        </form>
      </div>
    </div>
    <input id="timeindicator" type="range" value="0" min="0" max="180000" />
  </div>

  <script>
    window.visualizeNoteOn = function () { }
  </script>
  <canvas id="glCanvas" style="position: absolute;
        bottom: 20px;
        top: 20px;
        left: 0px;
        right: 0px;
        width: 100%;
        height: 100%;
        z-index: -10"></canvas>

  <div class="footer">
    webassembly music experiment - (c) 2019-<span id="copyrighttoyear"></span>&nbsp;peter salomonsen
    <span style="flex-grow: 1"></span>
    <span id="timespan"></span>
  </div>
</div>
`;