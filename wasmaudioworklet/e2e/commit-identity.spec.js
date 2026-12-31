import { test, expect } from '@playwright/test';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearOPFS, waitForAppReady, waitForStudioAgentTools } from './near-git-helpers.js';

// Who a commit is by, and the studio agent's commit_and_push tool.
//
// The author used to come only with a push token, so commits were by
// "ANONYMOUS" or "wasmmusic"; and the agent could not commit at all.
//
// The remote is a real bare repo: requests to the git proxy are answered by
// `git http-backend`, so what is asserted is what a git host would receive.

const SONG = 'setBPM(120);\nawait createTrack(0).steps(4, [c4,,,,]);\nloopHere();\n';
const SYNTH = '// a synth\n';

function createRemote() {
    const root = mkdtempSync(join(tmpdir(), 'commit-identity-'));
    const bare = join(root, 'remote.git');
    const work = join(root, 'work');
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(bare, 'config', 'http.receivepack', 'true');
    git(root, 'clone', '-q', bare, work);
    git(work, 'checkout', '-q', '-B', 'main');
    writeFileSync(join(work, 'song.js'), SONG);
    writeFileSync(join(work, 'synth.ts'), SYNTH);
    git(work, 'add', '.');
    git(work, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'seed');
    git(work, 'push', '-q', 'origin', 'main');
    return {
        git: (...args) => git(bare, ...args),
        remove: () => rmSync(root, { recursive: true, force: true }),
        rejectPush: false,
        async handle(route) {
            const request = route.request();
            const url = new URL(request.url());
            if (this.rejectPush && url.href.includes('git-receive-pack')) {
                return route.fulfill({ status: 403, body: 'Forbidden' });
            }
            const body = request.postDataBuffer() || Buffer.alloc(0);
            const { stdout } = spawnSync('git', ['http-backend'], {
                input: body,
                maxBuffer: 1 << 26,
                env: {
                    ...process.env,
                    GIT_PROJECT_ROOT: root,
                    GIT_HTTP_EXPORT_ALL: '1',
                    PATH_INFO: url.pathname.replace(/^.*(\/remote\.git)/, '$1'),
                    QUERY_STRING: url.search.slice(1),
                    REQUEST_METHOD: request.method(),
                    CONTENT_TYPE: request.headers()['content-type'] || '',
                    CONTENT_LENGTH: String(body.length),
                    REMOTE_USER: 'test',
                },
            });
            const split = stdout.indexOf('\r\n\r\n');
            const headers = Object.fromEntries(stdout.subarray(0, split).toString().split('\r\n')
                .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
            const status = parseInt(headers.Status) || 200;
            delete headers.Status;
            return route.fulfill({ status, headers, body: stdout.subarray(split + 4) });
        },
    };
}

test.describe('commit author and the agent\'s commit_and_push', () => {
    let remote;
    let repo;

    test.beforeEach(async ({ page }, testInfo) => {
        test.setTimeout(180000);
        repo = `spec-commit-identity-${testInfo.testId}.local`;
        remote = createRemote();
        await page.route('**/gitproxy/**', (route) => remote.handle(route));
        await page.route('https://api.github.com/users/*', (route) => route.fulfill(
            route.request().url().endsWith('/OctoCat')
                ? { json: { id: 583231, login: 'octocat' }, headers: { 'access-control-allow-origin': '*' } }
                : { status: 404, json: {}, headers: { 'access-control-allow-origin': '*' } }));
        await open(page);
    });
    test.afterEach(async ({ page }) => {
        await clearOPFS(page, `${repo}.git`);
        remote.remove();
    });

    async function open(page) {
        await page.goto('/');
        const url = new URL('/gitproxy/github.com/test/remote.git', page.url());
        await page.goto(`/?gitrepo=${repo}&remote=${encodeURIComponent(url.href)}`);
        await waitForAppReady(page);
        await waitForStudioAgentTools(page);
    }
    const editSong = (page, text) => page.evaluate((t) => document.querySelector('app-javascriptmusic')
        .shadowRoot.querySelector('#editor .CodeMirror').CodeMirror.setValue(t), text);
    const commit = (page, message) => page.evaluate((m) => window.studioAgentRunTool('commit_and_push', { message: m }), message);
    const lastCommit = () => remote.git('log', '-1', '--format=%an <%ae> | %cn <%ce> | %s', 'main');

    test('a GitHub username set in the app is the author, also after a reload, for the button and the agent', async ({ page }) => {
        const authorButton = page.locator('#commitAuthorButton');
        await expect(authorButton).toHaveText('Author: not set');
        await authorButton.click();
        const dialog = page.locator('common-modal', { hasText: 'Commit author' });
        // an unknown username keeps the dialog open and says why
        await dialog.locator('#commit-identity-name').fill('nobody-here');
        await dialog.locator('#commit-identity-save').click();
        await expect(dialog.locator('#commit-identity-error')).toHaveText('There is no GitHub user named nobody-here.');
        await dialog.locator('#commit-identity-name').fill('OctoCat');
        await dialog.locator('#commit-identity-save').click();
        await expect(dialog).toHaveCount(0);
        await expect(authorButton).toHaveText('Author: octocat');

        // the agent's tool includes what is in the editor, saved or not
        const edited = SONG.replace('120', '121');
        await editSong(page, edited);
        const result = await commit(page, 'faster');
        expect(result).toContain('committed and pushed');
        expect(result).toContain('author: octocat <583231+octocat@users.noreply.github.com>');
        const octocat = 'octocat <583231+octocat@users.noreply.github.com>';
        expect(lastCommit()).toBe(`${octocat} | ${octocat} | faster`);
        expect(remote.git('show', 'main:song.js')).toBe(edited.trim());
        expect(await commit(page, 'again')).toContain('nothing to commit');

        // the button, in a fresh page
        await open(page);
        await expect(authorButton).toHaveText('Author: octocat');
        await page.evaluate(async () => (await import('/wasmgit/wasmgitclient.js')).writefileandstage('notes.txt', 'hello'));
        await page.locator('#syncRemoteButton').click();
        const commitModal = page.locator('wasmgit-commit-modal');
        await expect(commitModal.locator('#commitauthor')).toHaveText(octocat);
        // changed from the commit dialog, with a name and an email of one's own
        await commitModal.locator('#changeauthorbutton').click();
        await dialog.locator('#commit-identity-name').fill('Some Name');
        await dialog.locator('#commit-identity-email').fill('some@example.com');
        await dialog.locator('#commit-identity-save').click();
        await expect(commitModal.locator('#commitauthor')).toHaveText('Some Name <some@example.com>');
        await commitModal.locator('#commitMessageField').fill('from the button');
        await commitModal.locator('#proceedbutton').click();
        await expect.poll(lastCommit, { timeout: 30000 })
            .toBe('Some Name <some@example.com> | Some Name <some@example.com> | from the button');
    });

    test('commit_and_push says when the commit was made but the push failed, and needs a message', async ({ page }) => {
        expect((await commit(page, ' ')).__error).toContain('message is required');

        remote.rejectPush = true;
        await editSong(page, SONG.replace('120', '122'));
        const failed = await commit(page, 'not pushed yet');
        expect(failed.__error).toContain('ARE committed locally, but the push FAILED');
        expect(failed.__error).toContain('403');
        expect(remote.git('log', '-1', '--format=%s', 'main')).toBe('seed');

        // the next call pushes the commit that is waiting
        remote.rejectPush = false;
        await commit(page, 'later');
        expect(remote.git('log', '--format=%s', 'main')).toContain('not pushed yet');
    });
});
