import { getLiveOptimizeLevel, setLiveOptimize } from './optimizelevel.js';
import { compileWebAssemblySynth } from './browsersynthcompiler.js';

const KEY = 'asOptimizeLevel';

describe('live optimize level', function () {
    this.timeout(60000);
    let before;
    beforeEach(() => { before = localStorage.getItem(KEY); localStorage.removeItem(KEY); });
    afterEach(() => { if (before === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, before); });

    it('is -O2 when on (the default, and a 1 stored by an earlier version), -O0 when off', () => {
        assert.equal(getLiveOptimizeLevel(), 2);
        setLiveOptimize(false);
        assert.equal(getLiveOptimizeLevel(), 0);
        setLiveOptimize(true);
        assert.equal(getLiveOptimizeLevel(), 2);
        localStorage.setItem(KEY, '1');
        assert.equal(getLiveOptimizeLevel(), 2);
        localStorage.setItem(KEY, '3');
        assert.equal(getLiveOptimizeLevel(), 3);
    });

    it('recompiles an unchanged synth when the level changes', async () => {
        const synth = `import { midichannels, MidiChannel, MidiVoice, SineOscillator, notefreq } from './globalimports';
class Sine extends MidiVoice {
    osc: SineOscillator = new SineOscillator();
    noteon(note: u8, velocity: u8): void { super.noteon(note, velocity); this.osc.frequency = notefreq(note); }
    nextframe(): void { this.channel.signal.addMonoSignal(this.osc.next(), 0.5, 0.5); }
}
export function initializeMidiSynth(): void {
    midichannels[0] = new MidiChannel(1, (channel: MidiChannel) => new Sine(channel));
}
export function postprocess(): void { }
`;
        const compile = () => compileWebAssemblySynth(synth, undefined, 44100, null, {});
        const optimized = await compile();
        assert.isAbove(optimized.byteLength, 0);
        assert.isNull(await compile(), 'nothing changed');
        setLiveOptimize(false);
        const unoptimized = await compile();
        assert.isAbove(unoptimized.byteLength, optimized.byteLength);
    });
});
