import { test, expect } from '@playwright/test';
import { waitForAppReady } from './near-git-helpers.js';

// startRecording({ takes: true }) in the running app: a part loops at its
// waitForSignal and every pass over it is its own take, saved as a file in
// the repo (takes/<part>/NNN.json). The 📋 button then references the newest
// take with playRecording(...), and bakes a marked playRecording call into
// track code. Live MIDI is injected the way the app's MIDI input sends it (a
// `midishortmsg` to the worklet).

const SYNTH = `
import { midichannels, MidiChannel, MidiVoice, SineOscillator, Envelope, notefreq } from './globalimports';

class SimpleSine extends MidiVoice {
    osc: SineOscillator = new SineOscillator();
    env: Envelope = new Envelope(0.0, 0.0, 1.0, 0.1);
    noteon(note: u8, velocity: u8): void {
        super.noteon(note, velocity);
        this.osc.frequency = notefreq(note);
        this.env.attack();
    }
    noteoff(): void { this.env.release(); }
    isDone(): boolean { return this.env.isDone(); }
    nextframe(): void {
        const signal = this.osc.next() * this.env.next() * this.velocity / 256;
        this.channel.signal.add(signal, signal);
    }
}
export function initializeMidiSynth(): void {
    midichannels[0] = new MidiChannel(1, (ch) => new SimpleSine(ch));
}
export function postprocess(): void {}
`;

const SONG = `setBPM(120);
definePartStart('phrase');
startRecording({ takes: true });
await createTrack(0).steps(4, [c4, , , , e4, , , , g4, , , , c5, , , ,]);
waitForSignal('go');
`;

test('each pass over a looping part is saved as a take file; 📋 references and bakes it', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[page-error]', e.message));
    // ?defaultrepo: the local workspace repo, where takes are saved (on
    // localhost the app otherwise opens without one)
    await page.goto('/?defaultrepo');
    await waitForAppReady(page);
    await page.evaluate(({ song, synth }) => {
        window.__saved = [];
        window.__passes = 0;
        window.__signals = [];
        window.addEventListener('wasmmusic-take', () => window.__passes++);
        window.addEventListener('wasmmusic-take-saved', (e) => window.__saved.push(e.detail));
        window.addEventListener('wasmmusic-signal', (e) => window.__signals.push(e.detail));
        const root = document.querySelector('app-javascriptmusic').shadowRoot;
        root.querySelector('#editor .CodeMirror').CodeMirror.setValue(song);
        root.querySelector('#assemblyscripteditor .CodeMirror').CodeMirror.setValue(synth);
        root.getElementById('startaudiobutton').click();
    }, { song: SONG, synth: SYNTH });

    // the part (one 2 s bar) is reached once: the wait engages and it loops
    await page.waitForFunction(() => window.__signals.some((s) => s.waiting), null, { timeout: 60000 });
    const sendNote = (note, velocity) => page.evaluate(([n, v]) =>
        window.audioworkletnode.port.postMessage({ midishortmsg: [v > 0 ? 0x90 : 0x80, n, v] }), [note, velocity]);
    const passes = () => page.evaluate(() => window.__passes);

    // a silent pass first: not saved. Then one note in the next pass, two in
    // the one after.
    const first = await passes();
    await page.waitForFunction((n) => window.__passes > n, first, { timeout: 10000 });
    await page.waitForFunction((n) => window.__passes > n + 1, first, { timeout: 10000 });
    expect(await page.evaluate(() => window.__saved.length)).toBe(0);
    await page.waitForTimeout(300);
    await sendNote(72, 100); await page.waitForTimeout(200); await sendNote(72, 0);
    await page.waitForFunction((n) => window.__passes > n + 2, first, { timeout: 10000 });
    await page.waitForTimeout(300);
    await sendNote(74, 100); await page.waitForTimeout(200); await sendNote(74, 0);
    await page.waitForTimeout(300);
    await sendNote(76, 100); await page.waitForTimeout(200); await sendNote(76, 0);
    await page.waitForFunction(() => window.__saved.length >= 2, null, { timeout: 10000 });

    const all = await page.evaluate(() => window.__saved);
    const [one, two] = all;
    expect(all.length).toBe(2);
    const ons = (t) => t.notes.filter((e) => (e[1] & 0xf0) === 0x90 && e[3] > 0).map((e) => e[2]);
    expect(ons(one.take)).toEqual([72]);
    expect(ons(two.take)).toEqual([74, 76]);
    for (const { path, take } of [one, two]) {
        expect(path).toMatch(/^takes\/phrase\/\d{3}\.json$/);
        expect(take.complete).toBe(true);
        expect(take.lengthBeats).toBeCloseTo(4, 1);
        for (const [beat] of take.notes) expect(beat).toBeGreaterThanOrEqual(0);
    }
    expect(Number(two.path.slice(-8, -5))).toBe(Number(one.path.slice(-8, -5)) + 1);

    // the file is in the repo
    const onDisk = await page.evaluate(async (path) =>
        JSON.parse(await (await import('./wasmgit/wasmgitclient.js')).readfile(path)), two.path);
    expect(onDisk).toEqual(two.take);

    // the studio agent sees them too (its file tools only see the app's code)
    await page.waitForFunction(() => typeof window.studioAgentRunTool === 'function', null, { timeout: 60000 });
    const listed = await page.evaluate(() => window.studioAgentRunTool('list_takes', {}));
    expect(listed.split('\n')[0]).toContain(all[all.length - 1].path);
    expect(listed).toContain(`${two.path}  part phrase, take ${two.take.index}, 2 notes, `);

    // ... and can bake one into the song
    await page.evaluate((path) => document.querySelector('app-javascriptmusic').shadowRoot
        .querySelector('#editor .CodeMirror').CodeMirror.setValue(`setBPM(120);\nawait playRecording('${path}');\n`), one.path);
    const bakeResult = await page.evaluate((path) => window.studioAgentRunTool('bake_take', { path }), one.path);
    expect(bakeResult).toContain(`baked ${one.path} into the song (1 call replaced)`);
    expect(await page.evaluate(() => document.querySelector('app-javascriptmusic').shadowRoot
        .querySelector('#editor .CodeMirror').CodeMirror.getValue())).toMatch(/createTrack\(0\)\.play\(\[\n\[ [\d.]+, c6\(/);
    const noCall = await page.evaluate((path) => window.studioAgentRunTool('bake_take', { path }), two.path);
    expect(noCall).toContain('nothing was changed');
    expect(noCall).toContain('d6(');

    // delete_takes: not a take the song plays, not a non-take file
    await page.evaluate((path) => document.querySelector('app-javascriptmusic').shadowRoot
        .querySelector('#editor .CodeMirror').CodeMirror.setValue(`setBPM(120);\nawait playRecording('${path}');\n`), two.path);
    const refused = await page.evaluate((path) => window.studioAgentRunTool('delete_takes', { paths: `${path}, song.js` }), two.path);
    expect(refused.__error).toContain('the song plays it');
    expect(refused.__error).toMatch(/song\.js: (no such take|.*not a take file)/);

    // 📋 with no call marked: a reference to the newest take, at the cursor
    const latest = all[all.length - 1].path;
    const editorText = () => page.evaluate(() => document.querySelector('app-javascriptmusic').shadowRoot
        .querySelector('#editor .CodeMirror').CodeMirror.getValue());
    await page.evaluate(() => {
        const cm = document.querySelector('app-javascriptmusic').shadowRoot.querySelector('#editor .CodeMirror').CodeMirror;
        cm.setCursor({ line: cm.lineCount() - 1, ch: 0 });
        return window.insertRecording();
    });
    expect(await editorText()).toContain(`await playRecording('${latest}');`);

    // 📋 with the cursor on a playRecording line: baked into track code
    await page.evaluate((path) => {
        const cm = document.querySelector('app-javascriptmusic').shadowRoot.querySelector('#editor .CodeMirror').CodeMirror;
        cm.setValue(`setBPM(120);\nawait playRecording('${path}');\n`);
        cm.setCursor({ line: 1, ch: 3 });
        return window.insertRecording();
    }, two.path);
    const baked = await editorText();
    expect(baked).not.toContain('playRecording(');
    expect(baked).toContain(`// take ${two.path}`);
    expect(baked).toMatch(/createTrack\(0\)\.play\(\[[\s\S]*d6\([\d.]+, 100\)[\s\S]*e6\(/);
    expect(baked).toMatch(/await waitDuration\(4(\.0\d)?\);/);

    // once baked, the song no longer plays it: delete_takes removes the file
    const deleted = await page.evaluate((path) => window.studioAgentRunTool('delete_takes', { paths: path }), two.path);
    expect(deleted).toBe(`deleted 1 take: ${two.path}`);
    const after = await page.evaluate(() => window.studioAgentRunTool('list_takes', {}));
    expect(after).not.toContain(two.path);
    expect(after).toContain(one.path);
});
