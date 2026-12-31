// Run with: npm run test-repozip
import { test } from 'node:test';
import assert from 'node:assert';
import { loadCommitIdentity, storeCommitIdentity, resolveCommitIdentity } from './commitidentity.js';

const github = (status, body) => async (url) => {
    github.url = url;
    return { status, ok: status < 400, json: async () => body };
};
const noFetch = async () => { throw new Error('must not be called'); };

test('a GitHub username alone gives the noreply address of the account', async () => {
    const identity = await resolveCommitIdentity({ username: ' @OctoCat ', useremail: '' },
        github(200, { id: 583231, login: 'octocat' }));
    assert.equal(github.url, 'https://api.github.com/users/OctoCat');
    assert.deepEqual(identity, { username: 'octocat', useremail: '583231+octocat@users.noreply.github.com' });
});

test('a name with an email is used as typed, without asking GitHub', async () => {
    assert.deepEqual(await resolveCommitIdentity({ username: 'Some Name', useremail: 'a@example.com' }, noFetch),
        { username: 'Some Name', useremail: 'a@example.com' });
});

test('bad input and failed lookups say what to do', async () => {
    const bad = (input, fetchFn, pattern) => assert.rejects(resolveCommitIdentity(input, fetchFn), pattern);
    await bad({ username: ' ' }, noFetch, /Enter a name/);
    await bad({ username: 'a <b>', useremail: 'a@example.com' }, noFetch, /can not contain/);
    await bad({ username: 'a', useremail: 'nope' }, noFetch, /email address/);
    await bad({ username: 'Some Name' }, noFetch, /not a GitHub username/);
    await bad({ username: 'missing' }, github(404, {}), /no GitHub user named missing/);
    await bad({ username: 'limited' }, github(403, {}), /status 403/);
    await bad({ username: 'offline' }, noFetch, /Could not reach GitHub/);
});

test('the identity survives in storage; an incomplete or broken entry is ignored', () => {
    const data = new Map();
    const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    assert.equal(loadCommitIdentity(storage), null);
    storeCommitIdentity({ username: 'octocat', useremail: 'o@example.com' }, storage);
    assert.deepEqual(loadCommitIdentity(storage), { username: 'octocat', useremail: 'o@example.com' });
    for (const broken of ['{', '{"username":"x"}']) {
        data.set('git-commit-identity', broken);
        assert.equal(loadCommitIdentity(storage), null);
    }
});
