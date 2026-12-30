let stdout;
let stderr;
let captureOutput = false;
let currentRepoDir;
const CONFIG_FILE = 'wasmmusic.config.json';
const WASM_GIT_BASE_URL = '/wasm-git/';
const OPFS_MOUNT = '/opfs';

// Which OPFS directory a command operates on. The client sends `repoName`
// explicitly so the local directory stays keyed on `?gitrepo=` even when the
// clone url points somewhere else entirely (`?…&remote=`); deriving it from
// the url instead made clones land where synclocal and "Delete local" could
// never find them again. See PR #183. The url fallback keeps older callers
// (and the e2e worker drivers) working.
function repoDirName(data) {
  return data.repoName || data.url.substring(data.url.lastIndexOf('/') + 1);
}

globalThis.wasmGitModuleOverrides = {
  locateFile: function (s) {
    return WASM_GIT_BASE_URL + s;
  },
  'print': function (text) {
    if (captureOutput) {
      stdout += text + '\n';
    }
    console.log(text);
  },
  'printErr': function (text) {
    if (captureOutput) {
      stderr += text + '\n';
    }
    console.error(text);
  }
};

let accessToken = 'ANONYMOUS';
let username = 'ANONYMOUS';
let useremail = 'anonymous';
// The author the user chose for their commits (see commitidentity.js). Wins
// over the name that comes with a token or a NEAR key.
let commitIdentity = null;
let lastHttpRequest;
XMLHttpRequest.prototype._open = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url, async, user, password) {
  this._open(method, url, async, user, password);
  // Only attach auth when we actually have a token. Sending `Bearer ANONYMOUS`
  // (the no-token sentinel) makes the proxy forward bogus Basic credentials,
  // which GitHub rejects with 401 even for PUBLIC repos — anonymous clone/fetch
  // needs NO Authorization header at all.
  if (accessToken && accessToken !== 'ANONYMOUS') {
    this.setRequestHeader('Authorization', `Bearer ${accessToken}`);
  }
  lastHttpRequest = this;
}

let lg;
let FS;

const lgPromise = (async () => {
  const lg2mod = await import(WASM_GIT_BASE_URL + 'lg2_opfs.js');
  lg = await lg2mod.default();
  FS = lg.FS;

  // WASMFS doesn't pre-create /home/web_user
  try { FS.mkdir('/home'); } catch (e) { }
  try { FS.mkdir('/home/web_user'); } catch (e) { }

  // Create OPFS backend and mount point
  const backend = lg._lg2_create_opfs_backend();
  try {
    lg.ccall('lg2_create_directory', 'number',
      ['string', 'number', 'number'],
      [OPFS_MOUNT, 0o777, backend]);
  } catch (e) { }

  return lg;
})();

function ensureChdir(dir) {
  FS.chdir(dir);
}

function callMainInDir(args) {
  if (currentRepoDir) {
    ensureChdir(currentRepoDir);
  }
  lg.callMain(args);
}

onmessage = async (msg) => {
  await lgPromise;

  function callAndCaptureOutput(args) {
    captureOutput = true;
    stderr = '';
    stdout = '';
    callMainInDir(args);
    captureOutput = false;
    if (stderr) {
      throw new Error(stderr);
    }
  }

  function repoHasChanges() {
    try {
      callAndCaptureOutput(['status']);
    } catch (e) {

    }
    // Stage-on-commit means unstaged edits + untracked files also count as
    // pending changes. Only ignored files (matched by .gitignore) stay
    // invisible here, which is the right behavior for bridge-synced
    // binaries we don't want to commit.
    return stdout.indexOf('Changes to be committed:') > -1
      || stdout.indexOf('Changes not staged for commit:') > -1
      || stdout.indexOf('Untracked files:') > -1;
  }

  // The commit HEAD points at; '' in a repo without commits.
  function headCommit() {
    try { callAndCaptureOutput(['rev-parse', 'HEAD']); return stdout.trim(); } catch (e) { return ''; }
  }

  function readdir() {
    ensureChdir(currentRepoDir);
    return FS.readdir('.');
  }

  if (msg.data.accessToken) {
    accessToken = msg.data.accessToken;
    username = msg.data.username;
    useremail = msg.data.useremail;
    postMessage({ accessTokenConfigured: true });
  } else if (msg.data.command === 'setidentity') {
    commitIdentity = { username: msg.data.username, useremail: msg.data.useremail };
    postMessage({ id: msg.data.id });
  } else if (msg.data.command === 'writefileandstage') {
    ensureChdir(currentRepoDir);
    // Create parent dirs if any (e.g. faust/foo.dsp needs faust/ first).
    const segments = msg.data.filename.split('/');
    let dirAcc = '';
    for (let i = 0; i < segments.length - 1; i++) {
      dirAcc += (i === 0 ? '' : '/') + segments[i];
      try { FS.mkdir(dirAcc); } catch (_) { /* exists */ }
    }
    const data = msg.data.binary
      ? (msg.data.contents instanceof Uint8Array ? msg.data.contents : new Uint8Array(msg.data.contents))
      : new TextEncoder().encode(msg.data.contents);
    // Skip identical re-writes so we don't touch mode/mtime — otherwise the
    // bridge bouncing a same-content file back into OPFS would surface as a
    // bogus "modified" entry in git status.
    let identical = false;
    try {
      const existing = FS.readFile(msg.data.filename);
      if (existing.length === data.length) {
        identical = true;
        for (let i = 0; i < data.length; i++) {
          if (existing[i] !== data[i]) { identical = false; break; }
        }
      }
    } catch (_) { /* new file */ }
    if (!identical) {
      // WASMFS+OPFS does not truncate on writeFile — open with O_TRUNC, write, close
      const fd = FS.open(msg.data.filename, 577); // O_WRONLY | O_CREAT | O_TRUNC
      FS.write(fd, data, 0, data.length, 0);
      FS.close(fd);
      // Caller can opt out of immediate staging (the bridge does), so that
      // bridge-side edits show up as unstaged working-tree changes and the
      // "Discard changes" button can roll them back via `git reset --hard`.
      // Editor saves still stage immediately so the Commit & Sync indicator
      // surfaces the change.
      if (msg.data.stage !== false) {
        callMainInDir(['add', '--verbose', msg.data.filename]);
      }
      // When stage === false (bridge writes), we leave the working-tree
      // change unstaged so "Discard changes" (git reset --hard HEAD) can
      // roll it back. commitpullpush stages everything via `add .` +
      // `add --update .` at commit time, so the file still lands in
      // the commit.
      console.log(currentRepoDir, 'persisted via OPFS');
    }
    postMessage({ dircontents: readdir(), repoHasChanges: repoHasChanges() });
  } else if (msg.data.command === 'unlinkfile') {
    // Just remove from the working tree; don't touch the index. That leaves
    // tracked deletions as unstaged "deleted" entries, so "Discard changes"
    // (git reset --hard HEAD) can restore them. The actual `git rm` is
    // handled at commit time by `git add -u .` in the commitpullpush
    // handler below. Idempotent — missing file is treated as success so
    // bridge-initiated deletes don't fail on retry.
    ensureChdir(currentRepoDir);
    try {
      FS.unlink(msg.data.filename);
      // The index update is deferred to commit time. commitpullpush
      // calls `add --update .`, which records the deletion since the
      // path no longer exists in the working tree.
      console.log(currentRepoDir, 'unlinked via OPFS', msg.data.filename);
    } catch (_) { /* already gone */ }
    postMessage({ dircontents: readdir(), repoHasChanges: repoHasChanges() });
  } else if (msg.data.command === 'dir') {
    postMessage({ id: msg.data.id, dircontents: readdir() });
  } else if (msg.data.command === 'repohaschanges') {
    postMessage({ repohaschanges: repoHasChanges() });
  } else if (msg.data.command === 'commitpullpush') {
    let committed = false;
    let err = null;
    if (repoHasChanges()) {
      const headBefore = headCommit();
      callMainInDir(['config', 'user.name', commitIdentity?.username || username]);
      callMainInDir(['config', 'user.email', commitIdentity?.useremail || useremail]);
      // Stage everything dirty in the working tree. lg2's `add` mirrors
      // libgit2's example add.c which only accepts the LONG-form flags
      // (--verbose / --dry-run / --update), not the short ones (-v/-n/-u)
      // — and there's no -A/--all at all. So we drive both halves of
      // `git add -A` manually:
      //   `add .`           → git_index_add_all on pathspec "." → new +
      //                        modified untracked-yet files
      //   `add --update .`  → git_index_update_all on pathspec "." →
      //                        modifications + deletions of tracked
      // Both pass through .gitignore so bridge-synced binaries stay out.
      // Reading from the working tree this way means we also catch
      // changes from other OPFS writers, not just our own bridge calls.
      callMainInDir(['add', '.']);
      callMainInDir(['add', '--update', '.']);
      callMainInDir(['commit', '-m', msg.data.commitmessage]);
      // lg2 only prints when a commit fails, so look at HEAD.
      committed = headCommit() !== headBefore;
      if (!committed) { err = 'the changes could not be committed'; }
    }

    let httpStatus;
    lastHttpRequest = null;
    try {
      callAndCaptureOutput(['fetch', 'origin']);
      if (stdout.indexOf('Received 0/0 objects') === -1) {
        callAndCaptureOutput(['merge', 'FETCH_HEAD']);
      }
      callAndCaptureOutput(['push']);
    } catch (e) {
      err = (err ? `${err}; ` : '') + e.message;
      if (lastHttpRequest) {
        httpStatus = lastHttpRequest.status;
        err += ` http status: ${httpStatus}`;
      }
    }
    console.log(currentRepoDir, 'persisted via OPFS');
    // The status is reported as its own field, not just appended to the message,
    // so the client can act on a 401 (ask for a token, retry) without parsing
    // the error string. `committed` tells a failed push from a failed commit.
    postMessage({ id: msg.data.id, error: err ? err : undefined, httpStatus, committed, dircontents: readdir() });
  } else if (msg.data.command === 'synclocal') {
    // Candidates in priority order: the canonical `?gitrepo=`-derived name
    // first, then the LEGACY remote-derived name a pre-#183 `?…&remote=` clone
    // landed in. Adopting the legacy directory keeps existing local work
    // reachable instead of silently re-cloning next to it.
    const candidates = [repoDirName(msg.data)];
    if (msg.data.legacyRepoName && candidates.indexOf(msg.data.legacyRepoName) === -1) {
      candidates.push(msg.data.legacyRepoName);
    }

    let restored = false;
    for (const repoName of candidates) {
      currentRepoDir = OPFS_MOUNT + '/' + repoName;
      console.log('synclocal', currentRepoDir);

      try {
        const entries = FS.readdir(currentRepoDir);
        if (entries.find(file => file === '.git')) {
          // Create symlink workaround for WASMFS getcwd() bug
          try { FS.symlink(currentRepoDir, '/' + repoName); } catch (e) { }
          ensureChdir(currentRepoDir);
          // WASMFS+OPFS has no real Unix mode bits — every file stat's as
          // 0o755, so git would otherwise flag every file as a mode change
          // (100644 → 100755) on every diff. Idempotent re-set is fine.
          try { callMainInDir(['config', 'core.fileMode', 'false']); } catch (_) {}
          postMessage({ dircontents: readdir(), repoName });
          console.log(currentRepoDir, 'restored from OPFS');
          restored = true;
          break;
        } else {
          console.log('no git repo in', currentRepoDir);
        }
      } catch (e) {
        console.log('no directory', currentRepoDir);
      }
    }

    if (!restored) {
      // Leave currentRepoDir at the canonical name so a following clone /
      // initlocal lands where the next synclocal will look for it.
      currentRepoDir = OPFS_MOUNT + '/' + candidates[0];
      postMessage({ dircontents: null });
    }
  } else if (msg.data.command === 'clone') {
    const repoName = repoDirName(msg.data);
    currentRepoDir = OPFS_MOUNT + '/' + repoName;

    lastHttpRequest = null;
    callMainInDir(['clone', msg.data.url, currentRepoDir]);

    // A failed clone (unreachable/unregistered remote) leaves no repo behind —
    // libgit2 removes the partial target dir. Detect that instead of blindly
    // chdir'ing: an absent currentRepoDir makes ensureChdir() silently land at
    // the in-memory WASMFS root, so every later write goes to ephemeral memory
    // and vanishes on reload. Report null so the client can fall back to a
    // persistent local `initlocal`. See issue #151.
    let cloned = false;
    try {
      cloned = FS.readdir(currentRepoDir).indexOf('.git') > -1;
    } catch (e) { /* target dir doesn't exist — clone failed */ }

    if (!cloned) {
      // Same as commitpullpush: the HTTP status rides along as its own field
      // so the client can tell a private repo (401 → ask for a token, retry)
      // from a remote that simply isn't there (→ local repo).
      const httpStatus = lastHttpRequest ? lastHttpRequest.status : undefined;
      console.log('clone failed, no repository at', currentRepoDir, 'http status', httpStatus);
      postMessage({ dircontents: null, cloneFailed: true, httpStatus });
      return;
    }

    // Create symlink workaround for WASMFS getcwd() bug
    try { FS.symlink(currentRepoDir, '/' + repoName); } catch (e) { }
    ensureChdir(currentRepoDir);
    // WASMFS+OPFS reports 0o755 for everything (no real mode bits), so
    // git would surface a 100644 → 100755 mode change for every file
    // without this.
    try { callMainInDir(['config', 'core.fileMode', 'false']); } catch (_) {}

    console.log(currentRepoDir, 'persisted via OPFS');
    postMessage({ dircontents: readdir(), repoName });
  } else if (msg.data.command === 'initlocal') {
    // Establish a persistent local OPFS repo when there's nothing to clone
    // (unregistered/unreachable remote). Mkdir UNDER the OPFS mount so the
    // working tree survives reload, then `git init` in place. origin is set to
    // the requested URL so "Commit & Sync" can push once the remote exists.
    // See issue #151.
    const repoName = repoDirName(msg.data);
    currentRepoDir = OPFS_MOUNT + '/' + repoName;
    console.log('initlocal', currentRepoDir);

    try { FS.mkdir(currentRepoDir); } catch (e) { /* already exists */ }
    // Create symlink workaround for WASMFS getcwd() bug
    try { FS.symlink(currentRepoDir, '/' + repoName); } catch (e) { }
    ensureChdir(currentRepoDir);
    callMainInDir(['init', '.']);
    // Same 0o755 mode-bit workaround as clone/synclocal.
    try { callMainInDir(['config', 'core.fileMode', 'false']); } catch (_) {}
    const originUrl = msg.data.remoteUrl || msg.data.url;
    try { callMainInDir(['remote', 'add', 'origin', originUrl]); } catch (_) {}

    console.log(currentRepoDir, 'initialized local repo, persisted via OPFS');
    postMessage({ dircontents: readdir(), repoName });
  } else if (msg.data.command === 'setremote') {
    // Point origin at an arbitrary URL (the `?…&remote=<url>` param). The URL
    // is written to .git/config, which lives in OPFS and so persists across
    // reloads. `remote set-url` isn't available in every wasm-git build, so
    // remove-then-add for robustness (both are supported). Idempotent.
    ensureChdir(currentRepoDir);
    try { callMainInDir(['remote', 'remove', 'origin']); } catch (_) { /* no origin yet */ }
    try { callMainInDir(['remote', 'add', 'origin', msg.data.url]); } catch (_) {}
    postMessage({ id: msg.data.id, dircontents: readdir() });
  } else if (msg.data.command === 'diff') {
    try {
      callAndCaptureOutput(['status']);
      if (stdout.indexOf('On branch Not currently on any branch') === -1) {
        callAndCaptureOutput(['diff', 'HEAD']);
      }
    } catch (e) {

    }
    postMessage({ diff: stdout });
  } else if (msg.data.command === 'pull') {
    // Same error contract as commitpullpush: a failed fetch (e.g. 401 from a
    // private `remote=` host) is reported with its HTTP status instead of
    // throwing inside the worker and leaving the client waiting forever.
    let err;
    let httpStatus;
    lastHttpRequest = null;
    try {
      // callAndCaptureOutput (not callMainInDir): lg2 reports git failures on
      // stderr without throwing, so only the capturing helper turns them into
      // an error. Skip the merge when the fetch brought nothing, as push does.
      callAndCaptureOutput(['fetch', 'origin']);
      if (stdout.indexOf('Received 0/0 objects') === -1) {
        callAndCaptureOutput(['merge', 'FETCH_HEAD']);
      }
    } catch (e) {
      err = e.message;
      if (lastHttpRequest) {
        httpStatus = lastHttpRequest.status;
        err += ` http status: ${httpStatus}`;
      }
    }
    console.log(currentRepoDir, 'persisted via OPFS');
    postMessage({ id: msg.data.id, error: err ? err : undefined, httpStatus, dircontents: readdir(), lastHttpStatus: lastHttpRequest ? lastHttpRequest.status : undefined });
  } else if (msg.data.command === 'listfiles') {
    // List files matching an optional prefix (e.g. "faust/"). Returns an
    // array of paths (strings) relative to the repo root. Walks the working
    // tree directly via FS so both committed and just-staged files appear.
    try {
      ensureChdir(currentRepoDir);
      const prefix = msg.data.prefix || '';
      // `.git` is skipped by default — callers want the working tree. The zip
      // export opts in, because a repo without its history is not a repo you
      // can push from later.
      const includeGit = !!msg.data.includeGit;
      // Directories are normally uninteresting, but an archive that omits the
      // EMPTY ones is not a faithful copy: a fresh repo's `.git/refs` has no
      // files in it, and without that directory git does not recognise the
      // result as a repository at all. Reported with a trailing slash.
      const includeDirs = !!msg.data.includeDirs;
      // Standard Unix mode bitmask — Emscripten's FS exposes `mode` from
      // FS.stat() but FS.isDir() isn't always available on the helper.
      const S_IFMT = 0o170000;
      const S_IFDIR = 0o040000;
      const result = [];
      function walk(virtBase, relBase) {
        let entries;
        try { entries = FS.readdir(virtBase); } catch (e) { return; }
        for (const entry of entries) {
          if (entry === '.' || entry === '..') continue;
          if (entry === '.git' && !includeGit) continue;
          const childVirt = virtBase === '.' ? entry : virtBase + '/' + entry;
          const childRel = relBase ? relBase + '/' + entry : entry;
          let stat;
          try { stat = FS.stat(childVirt); } catch (e) { continue; }
          if ((stat.mode & S_IFMT) === S_IFDIR) {
            if (includeDirs && (!prefix || childRel.indexOf(prefix) === 0)) {
              result.push(childRel + '/');
            }
            walk(childVirt, childRel);
          } else {
            if (!prefix || childRel.indexOf(prefix) === 0) {
              result.push(childRel);
            }
          }
        }
      }
      walk('.', '');
      postMessage({ id: msg.data.id, files: result });
    } catch (e) {
      postMessage({ id: msg.data.id, error: e && e.message ? e.message : String(e) });
    }
  } else if (msg.data.command === 'readfile') {
    try {
      ensureChdir(currentRepoDir);
      const options = msg.data.binary ? undefined : { encoding: 'utf8' };
      postMessage({
        filename: msg.data.filename,
        filecontents: FS.readFile(msg.data.filename, options)
      });
    } catch (e) {
      // Echo the filename so the client-side readfile listener only rejects
      // the matching call. Without it, concurrent readfile() Promise.all
      // chains would all reject on any single ENOENT.
      postMessage({ filename: msg.data.filename, error: JSON.stringify(e) });
    }
  } else if (msg.data.command === 'log') {
    // A repo with no commits has no HEAD, and `git log` FAILS there rather than
    // printing nothing. Uncaught, that exception escapes onmessage, { log } is
    // never posted, and gitLog() — whose promise has no reject path — hangs its
    // caller forever. That stalled a whole studio-agent turn: the agent called
    // git_log on a fresh workspace and the turn never came back. An empty log is
    // the honest answer for a repo with no commits, which is what git_log's own
    // `|| '(no commits yet)'` was already written to expect.
    try {
      callAndCaptureOutput(['log']);
      postMessage({ log: stdout });
    } catch (e) {
      postMessage({ log: '', error: stderr || (e && e.message) || String(e) });
    }
  } else {
    const args = msg.data.args || [];
    try {
      callAndCaptureOutput([msg.data.command, ...args]);
      if (msg.data.id) {
        postMessage({ id: msg.data.id, result: stdout });
      }
    } catch (e) {
      if (msg.data.id) {
        postMessage({ id: msg.data.id, error: stderr });
      }
    }
  }
};
