import { initNear, authdata as nearAuthData, ensureAuth as nearEnsureAuth, isNearRepo, logout as nearLogout } from './nearacl.js';
import { toggleSpinner } from '../common/ui/progress-spinner.js';
import { modal, modalPrompt } from '../common/ui/modal.js';
import { loadCommitIdentity, storeCommitIdentity, resolveCommitIdentity } from './commitidentity.js';

async function registerNearGitServiceWorker() {
    await navigator.serviceWorker.register('/near-git-sw.js', { type: 'module' });
    await navigator.serviceWorker.ready;

    if (!navigator.serviceWorker.controller) {
        await new Promise(resolve => {
            navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        });
    }
}

export const CONFIG_FILE = 'wasmmusic.config.json';

// The OPFS directory a git url maps to — the last path segment, e.g.
// `…/near-repo/mysong.git` -> `mysong.git`.
export function repoNameFromUrl(url) {
    return url.substring(url.lastIndexOf('/') + 1);
}

export let worker;

let gitrepourl;
// The `?…&remote=<url>` override, if any. Kept so the OPFS directory name can
// stay tied to `?gitrepo=` while the clone still happens FROM the remote.
let gitremoteurl;
// Name of the OPFS directory actually holding the repo, as reported by the
// worker. Normally repoNameFromUrl(gitrepourl), but an older clone (see
// LEGACY note below) may live under the remote-derived name instead.
let localRepoName;
let commitAndPushButton;
let discardChangesButton;
let deleteLocalButton;
let switchSongButton;
let commitAuthorButton;

// The song asked for with `?…&song=<name>`, until another one is picked in the
// song dialog. See withRequestedSong.
let requestedSong = null;

const remoteSyncListeners = [];

let workerMessageListeners = [];

let msgId = 1;
async function callAndWaitForWorker(message) {
    return await new Promise((resolve, reject) => {
        workerMessageListeners.push((msg) => {
            if (msg.data.id === message.id) {
                if (msg.data.error) {
                    reject(msg.data);
                } else {
                    resolve(msg.data);
                }
            } else {
                return true;
            }
        });
        message.id = msgId++;
        worker.postMessage(message);
    });
}

// Generic git command passthrough — returns the captured stdout. Used by the
// studio agent to inspect history and restore committed files from OPFS.
export async function gitCommand(command, args = []) {
    const res = await callAndWaitForWorker({ command, args });
    return res.result;
}

// The author the next commit gets: the one the user chose, else the name that
// comes with the credentials in use. Null when there is neither (the worker
// then commits as ANONYMOUS).
export function commitAuthor() {
    return loadCommitIdentity() || credentialsAuthor;
}
let credentialsAuthor = null;

export async function setCommitIdentity(identity) {
    storeCommitIdentity(identity);
    if (worker) await callAndWaitForWorker({ command: 'setidentity', ...identity });
    updateCommitAuthorButton();
}

function updateCommitAuthorButton() {
    if (!commitAuthorButton) return;
    const author = commitAuthor();
    commitAuthorButton.textContent = `Author: ${author ? author.username : 'not set'}`;
    commitAuthorButton.title = author ? `Commits are by ${author.username} <${author.useremail}>` : 'Set who your commits are by';
}

// Ask who commits should be by. Stays open until the input is usable or the
// user cancels. Returns true when an identity was saved.
export async function promptForCommitIdentity() {
    const chosen = loadCommitIdentity();
    const done = modal(`
        <h3>Commit author</h3>
        <p>GitHub username (or any name)<br><input id="commit-identity-name" type="text" size="36"></p>
        <p>Email<br><input id="commit-identity-email" type="text" size="36"
            placeholder="empty: your GitHub noreply address"></p>
        <p id="commit-identity-error"></p>
        <p>
            <button id="commit-identity-cancel">Cancel</button>
            <button id="commit-identity-save">Save</button>
        </p>`);
    const root = [...document.querySelectorAll('common-modal')].pop().shadowRoot;
    const field = (id) => root.getElementById(`commit-identity-${id}`);
    field('name').value = chosen?.username || '';
    field('email').value = chosen?.useremail || '';
    const save = async () => {
        if (field('save').disabled) return;
        field('save').disabled = true;
        field('error').textContent = '';
        try {
            await setCommitIdentity(await resolveCommitIdentity({ username: field('name').value, useremail: field('email').value }));
            root.result(true);
        } catch (e) {
            field('error').textContent = e.message || String(e.error || e);
            field('save').disabled = false;
        }
    };
    field('save').onclick = save;
    field('cancel').onclick = () => root.result(false);
    for (const id of ['name', 'email']) {
        field(id).onkeydown = (e) => {
            if (e.key === 'Enter') save();
            else if (e.key === 'Escape') root.result(false);
        };
    }
    field('name').focus();
    return await done;
}

// Give the git worker a bring-your-own auth token (e.g. a GitHub fine-grained
// PAT) + commit identity, so "Commit & Sync" can push to a `remote=…/gitproxy/…`
// target. The worker sends it as `Authorization: Bearer <token>`; the CORS proxy
// translates that to the Basic auth GitHub expects. Exposed as window.setGitToken
// for now — a proper token-input UI is a follow-up.
export async function setGitAuthToken(token, { username = 'wasmmusic', useremail = 'wasmmusic@users.noreply.github.com' } = {}) {
    return await new Promise((resolve) => {
        workerMessageListeners.push((msg) => {
            if (msg.data.accessTokenConfigured) { resolve(true); return; }
            return true;
        });
        worker.postMessage({ accessToken: token, username, useremail });
        credentialsAuthor = { username, useremail };
        updateCommitAuthorButton();
    });
}

// `git log` uses a dedicated worker branch that replies with { log } (no id).
export async function gitLog() {
    return await new Promise((resolve) => {
        workerMessageListeners.push((msg) => {
            if (msg.data.log !== undefined) { resolve(msg.data.log); return; }
            return true;
        });
        worker.postMessage({ command: 'log' });
    });
}

const GIT_TOKEN_KEY = 'git-http-token';

function readStoredGitToken() {
    try { return JSON.parse(sessionStorage.getItem(GIT_TOKEN_KEY) || 'null'); } catch (e) { return null; }
}

// Ask for a token and hand it to the worker. `label` says WHY we're asking —
// a first clone, or a push the remote answered with 401. Always prompts, even
// when one is stored: a stored token that just got rejected is exactly the one
// that needs replacing. Returns false if the user cancelled/left it empty.
async function promptForGitToken(label) {
    const stored = readStoredGitToken();
    const token = await modalPrompt('GitHub token', label, '');
    if (!token) { return false; }
    const entry = {
        token,
        username: stored?.username || 'wasmmusic',
        useremail: stored?.useremail || 'wasmmusic@users.noreply.github.com'
    };
    try { sessionStorage.setItem(GIT_TOKEN_KEY, JSON.stringify(entry)); } catch (e) { /* private mode */ }
    await setGitAuthToken(entry.token, entry);
    return true;
}

// Apply a stored BYO git token to the worker BEFORE a clone/push, so a PRIVATE
// remote repo can authenticate. Never prompts: a public repo needs no token to
// clone, and the ONE place we know one is required is the 401 the remote sends
// back — so that is where the prompt lives (see the clone at init, and
// commitAndSyncRemote for push). Only used for `remote=` (gitproxy) repos —
// NEAR repos use their own credentials.
async function applyStoredGitToken() {
    const stored = readStoredGitToken();
    if (stored && stored.token) {
        await setGitAuthToken(stored.token, { username: stored.username, useremail: stored.useremail });
        return true;
    }
    return false;
}

/**
 * Hand NEAR credentials to the git worker, which turns them into the
 * Authorization header the repo contract's `push` expects. Called at init when
 * a key is already stored, and again straight after a just-in-time sign-in.
 */
async function sendNearCredentials(auth) {
    credentialsAuthor = { username: auth.username, useremail: auth.useremail || auth.username };
    updateCommitAuthorButton();
    await new Promise(resolve => {
        workerMessageListeners.push((msg) => {
            if (msg.data.accessTokenConfigured) { resolve(); }
            else { return true; }
        });
        worker.postMessage({
            accessToken: JSON.stringify({
                accountId: auth.username,
                publicKey: auth.publicKey,
                privateKey: auth.privateKey,
            }),
            username: auth.username,
            useremail: auth.useremail || auth.username,
        });
    });
}

// Before NEAR storage (PR #119) `?gitrepo=<name>` meant a repo on the original
// wasm-git http server, and links of that form are still shared — the WebAssembly
// Summit song in #224 is one. A suffix-less name cannot be a NEAR contract (see
// isNearRepo), so for those the legacy host is the only remote that could hold
// it. `workspace` (the first-time visitor's local repo) and `*.local` (the e2e
// isolation convention) never lived there, so they skip the lookup.
export const LEGACY_GIT_HOST = 'https://wasm-git.petersalomonsen.com';
export function legacyRemoteFor(gitrepo) {
    if (!gitrepo || isNearRepo(gitrepo) || gitrepo === 'workspace' || gitrepo.endsWith('.local')) {
        return null;
    }
    return `${LEGACY_GIT_HOST}/${gitrepo}`;
}

export async function initWASMGitClient(gitrepo, remoteUrl) {
    worker = new Worker(new URL('wasmgitworker.js', import.meta.url));
    worker.onmessage = (msg) => {
        workerMessageListeners = workerMessageListeners.filter(listener => listener(msg) === true);
    }

    const identity = loadCommitIdentity();
    if (identity) await setCommitIdentity(identity);

    // BYO-host auth hook: from the console,
    //   setGitToken('<github-fine-grained-PAT>', 'yourname', 'you@example.com')
    // Persisted in sessionStorage so it's applied BEFORE the clone on reload —
    // needed to clone/push a PRIVATE repo through a `remote=…/gitproxy/…` target.
    window.setGitToken = (token, username, useremail) => {
        try { sessionStorage.setItem(GIT_TOKEN_KEY, JSON.stringify({ token, username, useremail })); } catch (e) { /* private mode */ }
        if (username && useremail) setCommitIdentity({ username, useremail });
        return setGitAuthToken(token, { username, useremail });
    };

    try {
        await initNear(gitrepo);
    } catch (e) {
        console.error('Failed to initialize near', e);
    }
    await registerNearGitServiceWorker();

    // Send NEAR credentials to the git worker so they're included as
    // Authorization headers. Only possible when a key already exists — a repo
    // whose key is created later (at push time) delivers them via
    // sendNearCredentials() from there.
    if (nearAuthData) {
        await sendNearCredentials(nearAuthData);
    }

    gitrepourl = `${location.origin}/near-repo/${gitrepo}.git`;
    gitremoteurl = remoteUrl;
    localRepoName = repoNameFromUrl(gitrepourl);

    let dircontents = await synclocal();

    if (!dircontents) {
        // Nothing local yet. With a `remote=` (e.g. GitHub via the CORS proxy),
        // clone from THAT remote, asking for a token only if it turns out to be
        // private. Otherwise clone the NEAR url (or the legacy host, see below). A failed/unreachable clone returns null;
        // fall back to a persistent local OPFS repo so edits survive reload (#151).
        try {
            if (remoteUrl) {
                // Clone anonymously first (a stored token from this session is
                // still sent). Only a 401 means the repo is private and needs a
                // PAT — ask for one then, and retry once. Anything else (404,
                // unreachable) is not a credentials problem; fall through to the
                // local repo below. A visitor following a link to a PUBLIC repo
                // must never be greeted with a token prompt (#224).
                await applyStoredGitToken();
                dircontents = await clone(remoteUrl);
                if (!dircontents && lastCloneHttpStatus === 401) {
                    const gotToken = await promptForGitToken(
                        'Clone was rejected (401): this looks like a private repo. Fine-grained PAT with Contents: read (write to push).');
                    if (gotToken) {
                        dircontents = await clone(remoteUrl);
                    }
                }
            } else {
                // A name the NEAR service worker can't resolve is looked up on
                // the legacy host instead, so pre-NEAR `?gitrepo=` links keep
                // working; a miss there still lands in the local repo below.
                const legacyUrl = legacyRemoteFor(gitrepo);
                dircontents = legacyUrl ? await clone(legacyUrl) : await clone();
            }
        } catch (e) {
            console.warn('clone failed, falling back to local repo', e);
            dircontents = null;
        }
        if (!dircontents) {
            console.log('no remote to clone — initializing a local OPFS repo');
            dircontents = await initlocal(remoteUrl);
        }
    } else {
        console.log('Repository is already local');
        // No clone ran, so the token hand-off in the branch above didn't either
        // and the worker would push to a `remote=` host anonymously. Re-apply
        // whatever this session has; don't prompt — a push that needs a token
        // asks for one when the remote answers 401 (see commitAndSyncRemote).
        if (remoteUrl) {
            await applyStoredGitToken();
        }
    }
    console.log('dircontents', dircontents);
    if (dircontents.indexOf('.git') === -1) {
        console.log('no repository');
        await callAndWaitForWorker({ command: 'init', args: ['.'] });
        await callAndWaitForWorker({
            command: 'remote',
            args: ['add', 'origin', gitrepourl]
        });
    }
    // A `?…&remote=<url>` param overrides origin so "Commit & Sync" pushes to
    // an arbitrary remote (e.g. a local git server) instead of the NEAR
    // default. Persisted in .git/config (OPFS), so it survives reload.
    if (remoteUrl && remoteUrl !== gitrepourl) {
        await setremote(remoteUrl);
    }
    if (dircontents.indexOf(CONFIG_FILE) > -1) {
        try {
            return JSON.parse(await readfile(CONFIG_FILE));
        } catch(e) {
            console.error(e);
        }
    }
    return {
        songfilename: dircontents.find(filename => filename.endsWith('.js')),
        synthfilename: dircontents.find(filename => filename.endsWith('.ts')) ||
            dircontents.find(filename => filename.endsWith('.xml')) ||
            dircontents.find(filename => filename.endsWith('.dsp')),
        fragmentshader: dircontents.find(filename => filename.endsWith('.glsl'))
    };
}

export function addRemoteSyncListener(remoteSyncListener) {
    remoteSyncListeners.push(remoteSyncListener);
}

// `url` is where we clone FROM (the `?…&remote=` target when there is one),
// while `repoName` is where it lands in OPFS. These must stay decoupled: the
// local directory is keyed on `?gitrepo=` so that synclocal and "Delete local"
// can find the repo again on the next boot, regardless of what the remote
// happens to be called. See PR #183.
// HTTP status of the most recent failed clone (undefined when it succeeded or
// never got as far as an HTTP reply). Lets init distinguish a private repo
// (401) from a missing one without changing clone()'s null-on-failure contract.
let lastCloneHttpStatus;

export async function clone(url = gitrepourl) {
    lastCloneHttpStatus = undefined;
    worker.postMessage({
        command: 'clone',
        url,
        repoName: repoNameFromUrl(gitrepourl)
    });
    return await awaitDirContents();
}

async function awaitDirContents(timeoutMs = 30000) {
    // Worker can fail silently (clone error, OPFS lock, etc.) and never
    // post a dircontents reply, which would otherwise hang the boot
    // spinner forever. Reject after timeoutMs so the caller can surface
    // the failure instead of blocking the UI.
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`wasm-git worker did not respond with dircontents within ${timeoutMs}ms`));
        }, timeoutMs);
        workerMessageListeners.push((msg) => {
            if (msg.data.dircontents !== undefined) {
                clearTimeout(timer);
                // Track where the repo actually lives, so "Delete local"
                // targets the real directory even when it's a legacy one.
                if (msg.data.repoName) {
                    localRepoName = msg.data.repoName;
                }
                if (msg.data.cloneFailed) {
                    lastCloneHttpStatus = msg.data.httpStatus;
                }
                resolve(msg.data.dircontents);
            } else {
                return true;
            }
        });
    });
}
export async function synclocal() {
    worker.postMessage({
        command: 'synclocal',
        url: gitrepourl,
        repoName: repoNameFromUrl(gitrepourl),
        // LEGACY: before the fix for #183, a `?…&remote=` clone landed in a
        // directory named after the REMOTE url instead of `?gitrepo=`. Existing
        // users still have their work there, so adopt it when the canonical
        // directory is absent.
        legacyRepoName: gitremoteurl ? repoNameFromUrl(gitremoteurl) : undefined
    });
    return await awaitDirContents();
}

// Create a persistent local OPFS repo (no clone) when the remote can't be
// cloned. origin defaults to the NEAR url for this repo, or `remoteUrl` when
// a `?…&remote=<url>` param was supplied. See issue #151.
export async function initlocal(remoteUrl) {
    worker.postMessage({
        command: 'initlocal',
        url: gitrepourl,
        repoName: repoNameFromUrl(gitrepourl),
        remoteUrl: remoteUrl || gitrepourl,
    });
    return await awaitDirContents();
}

// Point origin at an arbitrary URL and persist it to .git/config (OPFS).
export async function setremote(url) {
    return await callAndWaitForWorker({ command: 'setremote', url });
}

export async function deletelocal() {
    // The directory the worker reported working in — NOT a name re-derived from
    // a url. With `?…&remote=`, those differ, and deleting the re-derived name
    // silently removed nothing while reporting success (PR #183).
    const repoName = localRepoName || repoNameFromUrl(gitrepourl);

    // Terminate the worker so it releases the OPFS lock
    worker.terminate();

    // Clear OPFS from the main thread (worker no longer holds the lock)
    let error = null;
    try {
        const opfsRoot = await navigator.storage.getDirectory();
        await opfsRoot.removeEntry(repoName, { recursive: true });
        console.log('Deleted OPFS entry', repoName);
    } catch (e) {
        error = e;
        console.error('Error deleting from OPFS', repoName, e);
    }

    // Report honestly: a failed delete used to still say "Local clone deleted",
    // which is what hid #183 for weeks. repoName comes from the `?gitrepo=`
    // param, so escape it like modalAlert does rather than injecting raw HTML.
    const escape = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const message = error
        ? `<p>Could not delete the local clone <code>${escape(repoName)}</code></p>
           <p>${escape(error.name)}: ${escape(error.message)}</p>`
        : `<p>Local clone deleted</p>`;

    if (await modal(`${message}
            <button onclick="getRootNode().result(null)">Dismiss</button>
            <button onclick="getRootNode().result(true)">Reload</button>
    `)) {
        location.reload();
    }
}

export async function pull() {
    const doPull = () => callAndWaitForWorker({ command: 'pull' });
    let result;
    try {
        result = await doPull();
    } catch (e) {
        // A private `remote=` host answers the fetch with 401: ask for a PAT
        // and pull again, exactly as clone (init) and push (commitAndSyncRemote)
        // do. NEAR repos never need one for reads, so only PAT hosts qualify.
        if (e.httpStatus !== 401 || isNearRepo()) { throw e; }
        const gotToken = await promptForGitToken(
            'Pull was rejected (401): this looks like a private repo. Fine-grained PAT with Contents: read (write to push).');
        if (!gotToken) { throw e; }
        result = await doPull();
    }
    remoteSyncListeners.forEach(remoteSyncListener => remoteSyncListener(result));
    await repoHasChanges();
    return result;
}

// True when a push would first have to open the wallet. That needs a click by
// the user: without one the popup is blocked and the page navigates away.
export const needsNearSignIn = () => isNearRepo() && !nearAuthData;

// Resolves with `committed` (false: there was nothing to commit). A rejection
// carries it too: true means the commit was made and only the sync failed.
export async function commitAndSyncRemote(commitmessage) {
    // Push is the ONLY operation that needs a NEAR key — clone, pull and the
    // song list are view calls — so this is where we ask for one, rather than
    // greeting every visitor with a sign-in button. A local `workspace` repo
    // and a `remote=` host (which uses a PAT) both answer false to isNearRepo
    // and are never prompted.
    if (needsNearSignIn()) {
        const auth = await nearEnsureAuth();
        if (!auth) {
            throw new Error('Sign-in required to push to this NEAR repository');
        }
        await sendNearCredentials(auth);
    }

    const push = () => callAndWaitForWorker({
        command: 'commitpullpush',
        commitmessage: commitmessage
    });

    let dircontents;
    try {
        dircontents = await push();
    } catch (e) {
        // 401 from a `remote=` host means the BYO token is missing, expired or
        // scoped to the wrong repo — the everyday case being a remote pointed at
        // a repo the current token doesn't cover, e.g. one just created. Ask for
        // a token and push again. The commit already landed locally, so the
        // retry is only the fetch/merge/push half and never double-commits.
        // NEAR repos are excluded: they authenticate with a key, not a PAT.
        if (e.httpStatus !== 401 || isNearRepo()) { throw e; }
        const gotToken = await promptForGitToken(
            'Push was rejected (401). Fine-grained PAT with Contents: read/write on this repo.');
        if (!gotToken) { throw e; }
        // The retry finds nothing left to commit; what counts is the first try.
        const { committed } = e;
        try {
            dircontents = await push();
        } catch (retryError) {
            retryError.committed ||= committed;
            throw retryError;
        }
        dircontents.committed ||= committed;
    }

    remoteSyncListeners.forEach(remoteSyncListener => remoteSyncListener(dircontents));
    await repoHasChanges(); // update buttons after sync
    return dircontents;
}

export async function readfile(filename, timeoutMs = 10000, { binary = false } = {}) {
    worker.postMessage({
        command: 'readfile',
        filename: filename,
        binary
    });
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`readfile(${filename}) timed out after ${timeoutMs}ms — worker not responding`));
        }, timeoutMs);
        workerMessageListeners.push((msg) => {
            if (msg.data.filename === filename) {
                clearTimeout(timer);
                if (msg.data.error) {
                    reject(new Error(msg.data.error));
                } else {
                    resolve(msg.data.filecontents);
                }
            } else {
                return true;
            }
        });
    });
}

export async function diff() {
    worker.postMessage({
        command: 'diff'
    });
    const result = await new Promise((resolve) =>
        // Resolve on the `diff` key being PRESENT, not truthy: a commit of only
        // new (untracked) files produces an empty `git diff HEAD`, so the worker
        // posts { diff: '' }. Testing `msg.data.diff` treated that empty string as
        // falsy and never resolved — hanging the commit modal's spinner forever.
        workerMessageListeners.push((msg) => msg.data.diff !== undefined ? resolve(msg.data.diff) : true)
    );
    return result;
}

export async function log() {
    worker.postMessage({
        command: 'log'
    });
    const result = await new Promise((resolve) =>
        // Same empty-string trap as diff(): resolve on the key being present so an
        // empty log (e.g. a fresh repo) doesn't hang the caller.
        workerMessageListeners.push((msg) => msg.data.log !== undefined ? resolve(msg.data.log) : true)
    );
    return result;
}

export async function discardchanges() {
    await callAndWaitForWorker({ command: 'reset', args: ['--hard', 'HEAD'] });
    updateCommitAndSyncButtonState(await repoHasChanges());
    remoteSyncListeners.forEach(async remoteSyncListener => remoteSyncListener(await callAndWaitForWorker({ command: 'dir' })));
}

export function updateCommitAndSyncButtonState(changes) {
    if (commitAndPushButton) {
        if (changes) {
            commitAndPushButton.innerHTML = 'Commit & Sync';
            discardChangesButton.style.display = 'block';
        } else {
            commitAndPushButton.innerHTML = 'Sync remote';
            discardChangesButton.style.display = 'none';
        }
    }
}

// Pass a string for text files or a Uint8Array (or ArrayBuffer) for binary files.
// The worker writes the bytes verbatim and (by default) runs `git add`, which
// is a silent no-op for paths matched by the repo's .gitignore.
// Pass `{ stage: false }` to skip the auto-stage — used by the claude-bridge
// so bridge-side edits show up as unstaged changes that "Discard changes"
// can roll back via `git reset --hard HEAD`.
export async function writefileandstage(filename, contents, { stage = true } = {}) {
    const isBinary = contents instanceof Uint8Array || contents instanceof ArrayBuffer;
    const payload = isBinary && contents instanceof ArrayBuffer ? new Uint8Array(contents) : contents;
    worker.postMessage({
        command: 'writefileandstage',
        filename: filename,
        contents: payload,
        binary: isBinary,
        stage,
    });
    const result = await new Promise((resolve) =>
        workerMessageListeners.push((msg) => msg.data.dircontents && msg.data.repoHasChanges !== undefined ? resolve(msg.data) : true)
    );
    updateCommitAndSyncButtonState(result.repoHasChanges);
    return result.dircontents;
}

// Remove a file from OPFS. Idempotent — silent if the file doesn't exist.
// The deletion is left unstaged; `git add -A` at commit time picks it up,
// and "Discard changes" (git reset --hard HEAD) can restore the file. Used
// by the claude-bridge for host→OPFS delete propagation.
export async function unlinkfile(filename) {
    worker.postMessage({ command: 'unlinkfile', filename });
    const result = await new Promise((resolve) =>
        workerMessageListeners.push((msg) => msg.data.dircontents && msg.data.repoHasChanges !== undefined ? resolve(msg.data) : true)
    );
    updateCommitAndSyncButtonState(result.repoHasChanges);
    return result.dircontents;
}

export async function repoHasChanges() {
    worker.postMessage({ command: 'repohaschanges' });
    const result = await new Promise((resolve) =>
        workerMessageListeners.push((msg) => msg.data.repohaschanges !== undefined ? resolve(msg.data.repohaschanges) : true)
    );
    updateCommitAndSyncButtonState(result);
    return result;
}

// Find an `allsongs` entry by name (ignoring case) or by its song file.
export function findSong(config, song) {
    const songs = config?.allsongs || [];
    const wanted = song.trim().toLowerCase();
    return songs.find(s => s.name === song)
        || songs.find(s => s.name?.trim().toLowerCase() === wanted)
        || songs.find(s => s.songfilename === song);
}

// Select the `?…&song=` song on top of the config, without writing the config:
// following a link must not leave uncommitted changes in the visitor's clone.
function withRequestedSong(config) {
    const song = requestedSong && findSong(config, requestedSong);
    return song ? { ...config, ...song } : config;
}

// Called at boot with the `song` URL parameter. Returns the config to load.
export function requestSong(config, song) {
    requestedSong = song;
    if (song && !findSong(config, song)) {
        console.warn(`No song named "${song}" in this repo, opening the default. Available:`,
            (config?.allsongs || []).map(s => s.name));
    }
    return withRequestedSong(config);
}

export async function getConfig() {
    const config = await readfile(CONFIG_FILE);
    if (config) {
        return withRequestedSong(JSON.parse(config));
    } else {
        return [];
    }
}

export async function listSongs() {
    return await getConfig().then(c => c.allsongs);
}

// `includeDirs` appends directory paths with a trailing slash, so a caller that
// must reproduce the tree faithfully (the zip export) does not silently drop
// empty directories — `.git/refs` in a fresh repo being the one that matters.
export async function listfiles(prefix = '', { includeGit = false, includeDirs = false } = {}) {
    const result = await callAndWaitForWorker({
        command: 'listfiles',
        prefix,
        includeGit,
        includeDirs,
    });
    return result.files || [];
}

export async function changeCurrentSong(songNdx) {
    const config = JSON.parse(await readfile(CONFIG_FILE));
    Object.assign(config, config.allsongs[songNdx]);
    await writefileandstage(CONFIG_FILE, JSON.stringify(config, null, 1));
    if (requestedSong) {
        // The config holds the selection now; drop `song=` from the address so
        // a reload doesn't go back to the song in the link.
        requestedSong = null;
        const search = location.search.substring(1).split('&').filter(p => !p.startsWith('song=')).join('&');
        history.replaceState(history.state, '', `${location.pathname}?${search}${location.hash}`);
    }
    remoteSyncListeners.forEach(async remoteSyncListener => remoteSyncListener(await callAndWaitForWorker({ command: 'dir' })));
}

customElements.define('wasmgit-ui',
    class extends HTMLElement {
        constructor() {
            super();

            this.attachShadow({ mode: 'open' });
            this.init();
        }

        async displayErrorModal(err) {
            await modal(`<p>${err}</p>
                        <button onclick="getRootNode().result(null)">Dismiss</button>
                `);
        }

        async init() {
            const uihtml = await fetch('wasmgit/wasmgitui.html').then(r => r.text());
            this.shadowRoot.innerHTML = uihtml;

            commitAndPushButton = this.shadowRoot.getElementById('syncRemoteButton');
            commitAndPushButton.onclick = async () => {
                toggleSpinner(true);
                let commitMessage = null;
                let commitCancelled = false;
                if (await repoHasChanges()) {
                    const commitModal = document.createElement('wasmgit-commit-modal');
                    document.documentElement.appendChild(commitModal);
                    await commitModal.readyPromise;
                    try {
                        toggleSpinner(false);
                        commitMessage = await commitModal.getCommitMessage();
                        document.documentElement.removeChild(commitModal);
                    } catch (e) {
                        document.documentElement.removeChild(commitModal);
                        commitCancelled = true;
                    }
                }
                if (!commitCancelled) {
                    toggleSpinner(true);
                    try {
                        await commitAndSyncRemote(commitMessage);
                        toggleSpinner(false);
                    } catch (e) {
                        toggleSpinner(false);
                        await this.displayErrorModal(e.error);
                    }
                }
            };

            discardChangesButton = this.shadowRoot.getElementById('discardChangesButton');
            discardChangesButton.onclick = () => discardchanges();

            deleteLocalButton = this.shadowRoot.getElementById('deleteLocalButton');
            deleteLocalButton.onclick = async () => {
                if (await modal(`<h3>Are you sure?</h3>
                    <p>This will delete the local clone of the git repository</p>
                    <button onclick="getRootNode().result(null)">No</button>
                    <button onclick="getRootNode().result(true)">Yes</button>
                `)) {
                    deletelocal();
                }
            };

            commitAuthorButton = this.shadowRoot.getElementById('commitAuthorButton');
            commitAuthorButton.onclick = () => promptForCommitIdentity();
            updateCommitAuthorButton();

            switchSongButton = this.shadowRoot.getElementById('switchSongButton');
            switchSongButton.addEventListener('click', async () => {
                const config = await getConfig();
                const songs = config.allsongs;
                const currentSelectedSongNdx = songs.findIndex(song => song.songfilename == config.songfilename);
                const selectedSongNdx = await modal(`<h3>Switch to another song</h3>                
                    <p>
                    <select id="songselect">
                        ${songs.map((song, ndx) => `<option value="${ndx}" ${currentSelectedSongNdx==ndx ? 'selected' : ''}>${song.name}</option>`)}
                    </select>
                    </p>
                    <button onclick="getRootNode().result(null)">Cancel</button>
                    <button id="songSelectOkButton" onclick="getRootNode().result(getRootNode().querySelector('#songselect').value)">Ok</button>
                `);
                if (selectedSongNdx != null) {
                    await changeCurrentSong(selectedSongNdx);                    
                }
            });
            // Identity is shown only once you HAVE signed in. There is nothing
            // to click when you have not: the wallet opens from "Commit & Sync",
            // which is the one action that actually needs a key.
            if (nearAuthData) {
                this.shadowRoot.getElementById('loggedinuserspan').innerHTML = nearAuthData.username;
                this.shadowRoot.getElementById('loggedinuserspan').style.display = 'block';
                this.shadowRoot.getElementById('logoutButton').style.display = 'block';
                this.shadowRoot.getElementById('logoutButton').onclick = () => nearLogout();
            } else {
                this.shadowRoot.getElementById('logoutButton').style.display = 'none';
                this.shadowRoot.getElementById('loggedinuserspan').style.display = 'none';
            }
            updateCommitAndSyncButtonState(await repoHasChanges());
        }
    });


customElements.define('wasmgit-commit-modal',
    class extends HTMLElement {
        constructor() {
            super();

            this.attachShadow({ mode: 'open' });
            this.readyPromise = new Promise(async resolve => {
                await this.init();
                resolve();
            });
        }

        async init() {
            const uihtml = await fetch('wasmgit/commitmessagemodal.html').then(r => r.text());
            this.shadowRoot.innerHTML = uihtml;
            this.shadowRoot.getElementById('diffarea').innerHTML = await diff();
            const showAuthor = () => {
                const author = commitAuthor();
                this.shadowRoot.getElementById('commitauthor').textContent =
                    author ? `${author.username} <${author.useremail}>` : 'not set (ANONYMOUS)';
            };
            showAuthor();
            this.shadowRoot.getElementById('changeauthorbutton').onclick = async () => {
                await promptForCommitIdentity();
                showAuthor();
            };
            this.proceedButtonPromise = new Promise((resolve, reject) => {
                this.shadowRoot.getElementById('proceedbutton').onclick = resolve
                this.shadowRoot.getElementById('cancelbutton').onclick = reject;
            });
        }

        async getCommitMessage() {
            await this.proceedButtonPromise;
            return this.shadowRoot.getElementById('commitMessageField').value;
        }
    });
