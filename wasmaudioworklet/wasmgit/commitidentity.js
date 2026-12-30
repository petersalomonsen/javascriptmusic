// Who commits made in the app are by: a name and an email, kept in
// localStorage so they apply to every repo opened in this browser.
//
// This is separate from the credentials a push uses. The author used to travel
// only with a token (or a NEAR key), so a commit made before a token was
// entered was by "ANONYMOUS", and one made after it by "wasmmusic".
//
// GitHub and similar hosts match commits to accounts by EMAIL. A GitHub user who
// gives only a username gets GitHub's noreply address for the account, which
// links the commit to them without publishing a private address.

export const COMMIT_IDENTITY_KEY = 'git-commit-identity';

const GITHUB_USERNAME = /^[a-z\d](?:-?[a-z\d]){0,38}$/i;

export function loadCommitIdentity(storage = globalThis.localStorage) {
    try {
        const stored = JSON.parse(storage.getItem(COMMIT_IDENTITY_KEY) || 'null');
        return stored?.username && stored?.useremail
            ? { username: stored.username, useremail: stored.useremail } : null;
    } catch (e) { return null; }
}

export function storeCommitIdentity({ username, useremail }, storage = globalThis.localStorage) {
    try { storage.setItem(COMMIT_IDENTITY_KEY, JSON.stringify({ username, useremail })); } catch (e) { /* private mode */ }
}

/**
 * Turn what was typed into a complete identity. With no email, the name is
 * looked up as a GitHub username. Throws an Error worth showing to the user.
 */
export async function resolveCommitIdentity({ username, useremail }, fetchFn = (...args) => fetch(...args)) {
    const name = String(username || '').trim().replace(/^@/, '');
    const email = String(useremail || '').trim();
    if (!name) throw new Error('Enter a name or a GitHub username.');
    // These would corrupt the "Name <email>" line of the commit.
    if (/[<>\r\n]/.test(name)) throw new Error('The name can not contain < or >.');
    if (email) {
        if (!/^[^\s<>@]+@[^\s<>@]+$/.test(email)) throw new Error('That does not look like an email address.');
        return { username: name, useremail: email };
    }
    if (!GITHUB_USERNAME.test(name)) {
        throw new Error('That is not a GitHub username. Enter an email address to use it as a name.');
    }
    let response;
    try { response = await fetchFn(`https://api.github.com/users/${name}`); }
    catch (e) { throw new Error('Could not reach GitHub to look up the username. Enter an email address instead.'); }
    if (response.status === 404) throw new Error(`There is no GitHub user named ${name}.`);
    if (!response.ok) throw new Error(`GitHub could not look up the username (status ${response.status}). Enter an email address instead.`);
    const { id, login } = await response.json();
    return { username: login, useremail: `${id}+${login}@users.noreply.github.com` };
}
