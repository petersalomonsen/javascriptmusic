import { test, expect } from '@playwright/test';
import ws from 'ws';
import { waitForAppReady, waitForStudioAgentTools, clearOPFS, specRepo } from './near-git-helpers.js';

// The agent panel is docked inside the page layout: whichever side it is on, it
// must leave the editors and the time slider uncovered. And its log reads in the
// order things happened, so the reply is the last thing in it.

const REPO = specRepo('studio-agent-dock');

function startMockAgentServer() {
    const wss = new ws.Server({ port: 0 });
    const state = { socket: null, chats: 0 };
    wss.on('connection', (socket) => {
        state.socket = socket;
        socket.on('message', (data) => { if (JSON.parse(data.toString()).t === 'chat') state.chats++; });
    });
    return {
        state,
        port: () => wss.address().port,
        send: (obj) => state.socket.send(JSON.stringify(obj)),
        close: () => new Promise((resolve) => wss.close(resolve)),
    };
}

const panel = (page) => page.locator('#studioagentpanel');
const dockButton = (page, side) => page.locator(`[data-dock-side="${side}"]`);

async function openApp(page) {
    await page.goto(`/?gitrepo=${REPO}`);
    await waitForAppReady(page);
    await waitForStudioAgentTools(page);
    await page.evaluate(() => {
        window.toggleStudioAgent(true);
        // what attachSeek does when a song starts playing
        document.querySelector('app-javascriptmusic').shadowRoot.getElementById('timeindicator').style.display = 'block';
    });
}

const overlaps = (a, b) => a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1
    && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;

async function layout(page) {
    const box = (selector) => page.locator(selector).boundingBox();
    return {
        panel: await box('#studioagentpanel'), editors: await box('.editors'), song: await box('#editor .CodeMirror'),
        slider: await box('#timeindicator'), footer: await box('.footer'), subtoolbar: await box('#subtoolbar1'),
    };
}

function expectNothingCovered(l) {
    const names = ['panel', 'editors', 'slider', 'footer', 'subtoolbar'];
    for (const a of names) for (const b of names) {
        if (a < b) expect(overlaps(l[a], l[b]), `${a} overlaps ${b}: ${JSON.stringify(l)}`).toBe(false);
    }
    expect(overlaps(l.panel, l.song)).toBe(false);
    expect(l.song.height).toBeGreaterThan(50);
}

test.describe('studio-agent panel', () => {
    let mock;
    test.beforeEach(async ({ page }) => {
        mock = startMockAgentServer();
        await page.addInitScript((port) => { window.STUDIO_AGENT_PORT = port; }, mock.port());
    });
    test.afterEach(async ({ page }) => { await clearOPFS(page, REPO); await mock.close(); });

    test('docks to the bottom at full width by default, and to either side, covering nothing', async ({ page }) => {
        await openApp(page);
        const viewport = page.viewportSize();

        let l = await layout(page);
        expectNothingCovered(l);
        expect(l.panel.width).toBe(viewport.width);
        expect(l.panel.y).toBeGreaterThan(l.song.y);
        await expect(dockButton(page, 'bottom')).toHaveAttribute('aria-pressed', 'true');

        await dockButton(page, 'right').click();
        l = await layout(page);
        expectNothingCovered(l);
        expect(l.panel.x + l.panel.width).toBe(viewport.width);

        await dockButton(page, 'left').click();
        l = await layout(page);
        expectNothingCovered(l);
        expect(l.panel.x).toBe(0);
    });

    test('dragging the edge resizes it, and side and size survive a reload', async ({ page }) => {
        await openApp(page);
        const before = await panel(page).boundingBox();
        await page.mouse.move(400, before.y + 1);
        await page.mouse.down();
        await page.mouse.move(400, before.y - 59, { steps: 4 });
        await page.mouse.up();
        const after = await panel(page).boundingBox();
        expect(Math.abs(after.height - before.height - 60)).toBeLessThanOrEqual(3);

        await dockButton(page, 'right').click();
        await openApp(page);
        await expect(dockButton(page, 'right')).toHaveAttribute('aria-pressed', 'true');
        await dockButton(page, 'bottom').click();
        expect((await panel(page).boundingBox()).height).toBeCloseTo(after.height, 0);
        expectNothingCovered(await layout(page));
    });

    test('the reply comes after the tool calls that led to it', async ({ page }) => {
        await openApp(page);
        await expect.poll(() => mock.state.socket?.readyState).toBe(ws.OPEN);
        await page.locator('#studioagentinput').fill('use my last take');
        await page.locator('#studioagentinput').press('Enter');
        await expect.poll(() => mock.state.chats).toBe(1);

        const turn = [
            { t: 'text', text: 'Looking at the takes.' },
            { t: 'tool', name: 'mcp__studio__list_takes' },
            { t: 'text', text: '\n\n' },
            { t: 'tool', name: 'mcp__studio__bake_take' },
            { t: 'text', text: 'The take ' },
        ];
        turn.forEach(mock.send);
        // a remark to the user mid-reply must not cut the reply in two
        await expect(page.locator('.sa-msg-agent')).toHaveCount(2);
        await page.locator('#studioagentinput').fill('hurry');
        await page.locator('#studioagentinput').press('Enter');
        await expect(page.locator('#studioagentlog')).toContainText('still running');
        mock.send({ t: 'text', text: 'is in.' });
        mock.send({ t: 'done', subtype: 'success' });
        await expect(page.locator('#studioagentstatus')).toHaveClass(/idle/);

        const log = await page.locator('#studioagentlog > div').allTextContents();
        expect(log.slice(0, 4)).toEqual(['use my last take', 'Looking at the takes.', '⚙ list_takes', '⚙ bake_take']);
        expect(log[4]).toContain('still running');
        expect(log.slice(5)).toEqual(['The take is in.']);

        // the saved conversation keeps everything that was said, as one reply
        const savedReply = () => page.evaluate(async (repo) => {
            try {
                const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(`${repo}.git`);
                const file = await (await dir.getFileHandle('studioagent-session.json')).getFile();
                return JSON.parse(await file.text()).conversation.at(-1).text;
            } catch { return null; }
        }, REPO);
        await expect.poll(savedReply, { timeout: 15000 }).toBe('Looking at the takes.\n\nThe take is in.');
    });
});
