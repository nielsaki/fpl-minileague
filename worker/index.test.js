import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { findRoute, trimBootstrap } from './index.js';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

/** Stands in for FPL: records what was asked and answers with <status> and <body>. */
function fakeFpl(status, body) {
    const asked = [];
    globalThis.fetch = async (url) => {
        asked.push(String(url));
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    };
    return asked;
}

const env = { ALLOWED_ORIGINS: 'https://example.github.io' };

function get(path, origin = 'https://example.github.io') {
    return worker.fetch(new Request(`https://proxy.test/${path}`, { headers: { Origin: origin } }), env);
}

test('passes on only the endpoints the Live tab uses', () => {
    for (const ok of ['bootstrap-static/', 'event/12/live/', 'entry/1125906/event/12/picks/']) {
        assert.ok(findRoute(ok, ''), ok);
    }

    assert.ok(findRoute('fixtures/', 'event=12'));
    for (const [path, query] of [
        ['fixtures/', ''],
        ['fixtures/', 'event=12&x=1'],
        ['bootstrap-static/', 'x=1'],
        ['entry/1125906/', ''],
        ['entry/1125906/transfers/', ''],
        ['event/12/live', ''],
        ['../bootstrap-static/', ''],
        ['https://example.com/', ''],
    ]) {
        assert.equal(findRoute(path, query), null, `${path}?${query}`);
    }
});

test('forwards an allowed request to FPL and adds CORS headers for an allowed site', async () => {
    const asked = fakeFpl(200, { elements: [] });
    const response = await get('event/12/live/');

    assert.deepEqual(asked, ['https://fantasy.premierleague.com/api/event/12/live/']);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
    assert.match(response.headers.get('Cache-Control'), /max-age=30/);
    assert.deepEqual(await response.json(), { elements: [] });
});

test('keeps the query of the fixtures request', async () => {
    const asked = fakeFpl(200, []);
    await get('fixtures/?event=12');
    assert.deepEqual(asked, ['https://fantasy.premierleague.com/api/fixtures/?event=12']);
});

test('gives other sites no CORS header, so their pages cannot read the answer', async () => {
    fakeFpl(200, []);
    const response = await get('event/12/live/', 'https://someone-else.example');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});

test('allows any site when ALLOWED_ORIGINS is "*" or not set', async () => {
    fakeFpl(200, []);
    const response = await worker.fetch(new Request('https://proxy.test/event/1/live/'), {});
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
});

test('refuses anything else without asking FPL', async () => {
    const asked = fakeFpl(200, {});
    const response = await get('entry/1/transfers/');
    assert.equal(response.status, 404);
    assert.equal(asked.length, 0);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
});

test("passes FPL's 503 on, so the page can say FPL is being updated", async () => {
    fakeFpl(503, 'The game is being updated.');
    const response = await get('event/12/live/');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
});

test('answers the browser preflight', async () => {
    const response = await worker.fetch(
        new Request('https://proxy.test/event/12/live/', { method: 'OPTIONS', headers: { Origin: 'https://example.github.io' } }),
        env);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io');
});

test('trims bootstrap-static to the fields the page reads', async () => {
    fakeFpl(200, {
        events: [{ id: 12, deadline_time: '2026-11-27T18:30:00Z', finished: false, data_checked: false, is_current: true, is_next: false, average_entry_score: 3, chip_plays: [1, 2] }],
        teams: [{ id: 1, name: 'Arsenal', short_name: 'ARS', strength: 5 }],
        element_types: [{ id: 1, singular_name_short: 'GKP', squad_select: 2 }],
        elements: [{ id: 1, web_name: 'Raya', team: 1, element_type: 1, now_cost: 60, news: 'x' }],
        phases: [{ id: 1 }],
    });
    const response = await get('bootstrap-static/');
    assert.deepEqual(await response.json(), {
        events: [{ id: 12, deadline_time: '2026-11-27T18:30:00Z', finished: false, data_checked: false, is_current: true, is_next: false }],
        teams: [{ id: 1, name: 'Arsenal', short_name: 'ARS' }],
        element_types: [{ id: 1, singular_name_short: 'GKP' }],
        elements: [{ id: 1, web_name: 'Raya', team: 1, element_type: 1 }],
    });
    assert.deepEqual(trimBootstrap({}), { events: [], teams: [], element_types: [], elements: [] });
});
