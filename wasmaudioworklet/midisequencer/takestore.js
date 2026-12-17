// Saves each take of startRecording({ takes }) as a file in the repo:
// takes/<part>/001.json, 002.json, ... (or in the folder the song gave), and
// announces it as `wasmmusic-take-saved` { path, take }. A pass with no
// note played is not saved (and uses no number). Files are written unstaged;
// like any new file they go with the next commit unless deleted.
import { worker, listfiles, writefileandstage } from '../wasmgit/wasmgitclient.js';

const nextNumber = {};      // folder -> next take number
let queue = Promise.resolve();
let warnedNoRepo = false;

// The path of the newest saved take, or null.
export let latestTakePath = null;

const safeName = (s) => String(s).replace(/[^A-Za-z0-9_.-]+/g, '_');

export function takeFolder(take) {
    return take.folder || `takes/${safeName(take.part || 'song')}`;
}

async function nextTakePath(folder) {
    if (nextNumber[folder] === undefined) {
        let max = 0;
        for (const f of await listfiles(folder + '/')) {
            const m = f.slice(folder.length + 1).match(/^(\d+)\.json$/);
            if (f.startsWith(folder + '/') && m) max = Math.max(max, Number(m[1]));
        }
        nextNumber[folder] = max + 1;
    }
    return `${folder}/${String(nextNumber[folder]++).padStart(3, '0')}.json`;
}

const playedNotes = (take) => take.notes.some((e) => (e[1] & 0xf0) === 0x90 && e[3] > 0);

async function saveTake(detail) {
    if (!playedNotes(detail)) return;
    if (!worker) {
        if (!warnedNoRepo) console.warn('takes are not saved: no repo is open (open the app with ?gitrepo=<name>)');
        warnedNoRepo = true;
        return;
    }
    const { folder, ...take } = detail;
    const path = await nextTakePath(takeFolder(detail));
    await writefileandstage(path, JSON.stringify(take, null, 1) + '\n', { stage: false });
    latestTakePath = path;
    window.dispatchEvent(new CustomEvent('wasmmusic-take-saved', { detail: { path, take } }));
}

// A take file was deleted: 📋 no longer offers it as the newest take. Its
// number is not reused, so a new take never takes a deleted one's name.
export function takeDeleted(path) {
    if (latestTakePath === path) latestTakePath = null;
}

let started = false;
export function startTakeStore() {
    if (started) return;
    started = true;
    window.addEventListener('wasmmusic-take', (e) => {
        queue = queue.then(() => saveTake(e.detail))
            .catch((err) => console.error('could not save take', err));
    });
}
