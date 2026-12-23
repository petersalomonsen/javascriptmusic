import { test, expect } from '@playwright/test';
import { clearOPFS, waitForAppReady, readRepoFile, specRepo } from './near-git-helpers.js';

// `?gitrepo=<repo>&song=<name>` opens one of the config's `allsongs`, without
// touching wasmmusic.config.json. Needs NO NEAR sandbox: the repo is local.

const REPO = specRepo('song-url-param');
const REPO_DIR = `${REPO}.git`;
const CONFIG_FILE = 'wasmmusic.config.json';

const allsongs = ['First', 'Second Song', 'Third'].map((name, ndx) => ({
    name,
    songfilename: `song${ndx + 1}.js`,
    synthfilename: `synth${ndx + 1}.ts`,
    fragmentshader: `shader${ndx + 1}.glsl`,
}));
const CONFIG = JSON.stringify({ ...allsongs[0], allsongs }, null, 1);

async function seedRepo(page) {
    await page.goto('/');
    await clearOPFS(page, REPO_DIR);
    const files = { [CONFIG_FILE]: CONFIG };
    for (const [ndx, song] of allsongs.entries()) {
        files[song.songfilename] = `// song file ${ndx + 1}\n`;
        files[song.synthfilename] = `// synth file ${ndx + 1}\n`;
        files[song.fragmentshader] = `// shader file ${ndx + 1}\n`;
    }
    await page.evaluate(async ({ repo, files }) => {
        const url = `${location.origin}/near-repo/${repo}`;
        const worker = new Worker(new URL('/wasmgit/wasmgitworker.js', location.origin), { type: 'module' });
        const call = (message) => new Promise((resolve) => {
            worker.onmessage = (msg) => resolve(msg.data);
            worker.postMessage(message);
        });
        await call({ command: 'initlocal', url, remoteUrl: url });
        for (const [filename, contents] of Object.entries(files)) {
            await call({ command: 'writefileandstage', filename, contents });
        }
        worker.terminate();
    }, { repo: REPO_DIR, files });
}

const editors = (page) => page.evaluate(() => {
    const root = document.querySelector('app-javascriptmusic').shadowRoot;
    return ['#editor', '#assemblyscripteditor', '#shadereditor']
        .map((id) => root.querySelector(`${id} .CodeMirror`).CodeMirror.getValue().trim());
});
const filesOf = (n) => [`// song file ${n}`, `// synth file ${n}`, `// shader file ${n}`];

async function open(page, query = '') {
    await page.goto(`/?gitrepo=${REPO}${query}`);
    await waitForAppReady(page);
}

test.beforeEach(async ({ page }) => seedRepo(page));
test.afterEach(async ({ page }) => {
    await page.goto('/');
    await clearOPFS(page, REPO_DIR);
});

test('song= opens that song and leaves the config alone', async ({ page }) => {
    await open(page);
    await expect.poll(() => editors(page)).toEqual(filesOf(1));

    // By name (any case), and by song file.
    for (const [song, n] of [['Second%20Song', 2], ['second+song', 2], ['song3.js', 3]]) {
        await open(page, `&song=${song}`);
        await expect.poll(() => editors(page)).toEqual(filesOf(n));
    }
    expect(await readRepoFile(page, REPO_DIR, CONFIG_FILE)).toBe(CONFIG);
});

test('an unknown song opens the default one', async ({ page }) => {
    await open(page, '&song=nope');
    await expect.poll(() => editors(page)).toEqual(filesOf(1));
});

test('switching song in the dialog wins over the link, also after a reload', async ({ page }) => {
    await open(page, '&song=Second%20Song');
    await expect.poll(() => editors(page)).toEqual(filesOf(2));

    await page.locator('#switchSongButton').click();
    const select = page.locator('#songselect');
    await expect(select).toHaveValue('1');  // the dialog shows the linked song
    await select.selectOption({ label: 'Third' });
    await page.locator('#songSelectOkButton').click();
    await expect.poll(() => editors(page)).toEqual(filesOf(3));
    expect(new URL(page.url()).search).toBe(`?gitrepo=${REPO}`);

    await page.reload();
    await waitForAppReady(page);
    await expect.poll(() => editors(page)).toEqual(filesOf(3));
});
