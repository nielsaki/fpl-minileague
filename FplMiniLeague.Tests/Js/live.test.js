// Tests for the calculations in wwwroot/js/live.js (the Live tab and the deadline countdown).
// Run from the repository root: node --test FplMiniLeague.Tests/Js/live.test.js worker/index.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Live = require('../../FplMiniLeague/wwwroot/js/live.js');

// ---- Builders ----

const GKP = 1;
const DEF = 2;
const MID = 3;
const FWD = 4;

/** A fixture between clubs <home> and <away>: state 'upcoming', 'playing', 'done' (FT, bonus added). */
function fixture(id, home, away, state, extra = {}) {
    return {
        id,
        team_h: home,
        team_a: away,
        kickoff_time: '2026-11-29T15:00:00Z',
        started: state !== 'upcoming',
        finished_provisional: state === 'done',
        finished: state === 'done',
        minutes: state === 'playing' ? 60 : state === 'done' ? 90 : 0,
        stats: [],
        ...extra,
    };
}

/**
 * A squad of 15 in a 4-4-2 (positions 1–11) with bench GKP, DEF, MID, FWD (12–15). Player n (1–15) is
 * element n, at position n, playing for club n. live: element → [minutes, points].
 */
function squad({ captain = 9, vice = 10, chip = null, cost = 0, before = 500, fplPoints = 0, autoSubs = [], live = {} } = {}) {
    const types = [GKP, DEF, DEF, DEF, DEF, MID, MID, MID, MID, FWD, FWD, GKP, DEF, MID, FWD];
    const picks = types.map((type, i) => ({
        element: i + 1,
        position: i + 1,
        element_type: type,
        multiplier: i + 1 === captain ? (chip === '3xc' ? 3 : 2) : i < 11 || chip === 'bboost' ? 1 : 0,
        is_captain: i + 1 === captain,
        is_vice_captain: i + 1 === vice,
    }));
    const answer = {
        active_chip: chip,
        automatic_subs: autoSubs,
        entry_history: { points: fplPoints, total_points: before + fplPoints - cost, event_transfers_cost: cost },
        picks,
    };
    const stats = types.map((_, i) => {
        const [minutes, points] = live[i + 1] ?? [90, 2];
        return { id: i + 1, stats: { minutes, total_points: points } };
    });
    return { answer, live: { elements: stats } };
}

const bootstrap = {
    teams: Array.from({ length: 20 }, (_, i) => ({ id: i + 1, short_name: `C${i + 1}`, name: `Club ${i + 1}` })),
    element_types: [{ id: 1, singular_name_short: 'GKP' }, { id: 2, singular_name_short: 'DEF' }],
    elements: Array.from({ length: 15 }, (_, i) => ({ id: i + 1, web_name: `P${i + 1}`, team: i + 1 })),
};

/** Every club 1–20 has played (fixtures 1–10: club 1 v 2, 3 v 4, …) unless <states> says otherwise
 *  for a club: { 12: 'upcoming' } leaves club 12's match (with club 11) to come. */
function fixtures(states = {}) {
    return Array.from({ length: 10 }, (_, i) => {
        const home = 2 * i + 1;
        return fixture(i + 1, home, home + 1, states[home] ?? states[home + 1] ?? 'done');
    });
}

function score(team, fixtureList = fixtures()) {
    return Live.scoreTeam(team.answer, Live.buildContext(bootstrap, team.live, fixtureList));
}

// ---- Bonus ----

test('bonus goes 3-2-1 to the best BPS in a match', () => {
    const bonus = Live.bonusFromBps([{ element: 1, value: 40 }, { element: 2, value: 30 }, { element: 3, value: 20 }, { element: 4, value: 10 }]);
    assert.deepEqual([...bonus], [[1, 3], [2, 2], [3, 1]]);
});

test('equal BPS share a place and skip the next, as FPL does', () => {
    const rows = (...values) => values.map((value, i) => ({ element: i + 1, value }));
    // Tied first: 3, 3, then 1.
    assert.deepEqual([...Live.bonusFromBps(rows(40, 40, 30, 20))], [[1, 3], [2, 3], [3, 1]]);
    // Tied second: 3, 2, 2, nothing for the fourth.
    assert.deepEqual([...Live.bonusFromBps(rows(40, 30, 30, 20))], [[1, 3], [2, 2], [3, 2]]);
    // Tied third: 3, 2, 1, 1.
    assert.deepEqual([...Live.bonusFromBps(rows(40, 30, 20, 20))], [[1, 3], [2, 2], [3, 1], [4, 1]]);
});

test('provisional bonus counts only matches FPL has not added bonus to yet', () => {
    const bps = (...rows) => ({ identifier: 'bps', h: rows.map(([element, value]) => ({ element, value })), a: [] });
    const list = [
        fixture(1, 1, 2, 'playing', { stats: [bps([10, 50], [11, 40], [12, 30])] }),
        // Full time and FPL has added the bonus: it's in the players' points already.
        fixture(2, 3, 4, 'done', { stats: [bps([20, 50], [21, 40], [22, 30]), { identifier: 'bonus', h: [{ element: 20, value: 3 }], a: [] }] }),
        // Kicked off a minute ago: nearly everyone has the same BPS, too early to tell.
        fixture(3, 5, 6, 'playing', { stats: [bps(...Array.from({ length: 22 }, (_, i) => [30 + i, i === 0 ? 6 : 3]))] }),
        fixture(4, 7, 8, 'upcoming'),
    ];
    assert.deepEqual([...Live.provisionalBonus(list)], [[10, 3], [11, 2], [12, 1]]);
});

// ---- Scoring ----

test('adds up the points with the captain doubled, and works out the totals', () => {
    // Everyone 2 points, captain (9) 10: 10 × 2 + 10 × 2 = 40.
    const result = score(squad({ before: 600, fplPoints: 12, live: { 9: [90, 10] } }));
    assert.equal(result.gross, 40);
    assert.equal(result.before, 600);
    assert.equal(result.total, 640);
    assert.equal(result.captain.element, 9);
    assert.equal(result.toPlay, 0);
});

test('takes a hit off the total but not the gameweek points', () => {
    const result = score(squad({ before: 600, cost: 4, fplPoints: 30 }));
    assert.equal(result.gross, 24);
    assert.equal(result.cost, 4);
    assert.equal(result.before, 600);
    assert.equal(result.total, 620);
});

test('Triple Captain triples, Bench Boost counts the bench', () => {
    assert.equal(score(squad({ chip: '3xc', live: { 9: [90, 10] } })).gross, 10 * 2 + 30);
    assert.equal(score(squad({ chip: 'bboost' })).gross, 16 * 2);
});

test('adds the bonus a player is on course for, times his multiplier', () => {
    const bps = { identifier: 'bps', h: [{ element: 9, value: 50 }, { element: 4, value: 40 }], a: [{ element: 99, value: 30 }] };
    const list = fixtures({ 9: 'playing' });
    list[4] = { ...list[4], team_h: 9, team_a: 4, stats: [bps] };
    const result = score(squad(), list);
    // Captain 3 bonus × 2, player 4 gets 2; 99 isn't in the team.
    assert.equal(result.provisional, 8);
    assert.equal(result.gross, 10 * 2 + 2 * 2 + 8);
});

test('counts the players still to play and those playing now', () => {
    const result = score(squad(), fixtures({ 1: 'upcoming', 3: 'playing', 5: 'playing', 13: 'upcoming' }));
    // Clubs 1–2 to come (players 1, 2), 3–4 and 5–6 on now (players 3–6); clubs 13–14 are bench only.
    assert.equal(result.toPlay, 6);
    assert.equal(result.playing, 4);
});

// ---- Auto-subs ----

test('brings on the first bench player who played for a starter who did not', () => {
    const result = score(squad({ live: { 7: [0, 0] } }));
    assert.deepEqual(result.subs.map((s) => [s.out.element, s.in.element]), [[7, 13]]);
    assert.equal(result.gross, 10 * 2 + 2 * 2);
});

test('only the bench keeper replaces the keeper', () => {
    const result = score(squad({ live: { 1: [0, 0] } }));
    assert.deepEqual(result.subs.map((s) => [s.out.element, s.in.element]), [[1, 12]]);
});

test('skips a bench player who would break the formation', () => {
    // A 3-5-2 (player 5 a midfielder) with the bench in the order GKP, MID (13), DEF (14), FWD.
    const threeFiveTwo = (live) => {
        const team = squad({ live });
        team.answer.picks[4].element_type = MID;
        team.answer.picks[12].element_type = MID;
        team.answer.picks[13].element_type = DEF;
        return team;
    };
    // A defender out: the midfielder first on the bench would leave two defenders, so the defender comes on.
    assert.deepEqual(score(threeFiveTwo({ 2: [0, 0] })).subs.map((s) => s.in.element), [14]);
    // If the bench defender didn't play either, nobody keeps three defenders: no sub.
    assert.deepEqual(score(threeFiveTwo({ 2: [0, 0], 14: [0, 0] })).subs, []);
    // A midfielder out can be replaced by the first on the bench.
    assert.deepEqual(score(threeFiveTwo({ 6: [0, 0] })).subs.map((s) => s.in.element), [13]);
});

test('waits while the first suitable bench player still has a match to come', () => {
    const result = score(squad({ live: { 7: [0, 0], 13: [0, 0] } }), fixtures({ 13: 'upcoming' }));
    assert.deepEqual(result.subs, []);
});

test('passes over bench players who did not play either', () => {
    const result = score(squad({ live: { 7: [0, 0], 13: [0, 0] } }));
    assert.deepEqual(result.subs.map((s) => s.in.element), [14]);
});

test('makes no subs while a starter can still play, with Bench Boost, or once FPL has made them', () => {
    assert.deepEqual(score(squad({ live: { 7: [0, 0] } }), fixtures({ 7: 'upcoming' })).subs, []);
    assert.deepEqual(score(squad({ chip: 'bboost', live: { 7: [0, 0] } })).subs, []);
    assert.deepEqual(score(squad({ autoSubs: [{ element_in: 13, element_out: 7 }], live: { 7: [0, 0] } })).subs, []);
});

test('a starter whose club has no match this gameweek is replaced', () => {
    const list = fixtures().filter((f) => f.team_h !== 7);
    const result = score(squad({ live: { 7: [0, 0], 8: [0, 0] } }), list);
    assert.deepEqual(result.subs.map((s) => [s.out.element, s.in.element]), [[7, 13], [8, 14]]);
});

test('the vice-captain takes the armband if the captain did not play', () => {
    const result = score(squad({ captain: 9, vice: 10, live: { 9: [0, 0], 10: [90, 8] } }));
    assert.equal(result.captain.element, 10);
    assert.equal(result.viceTookOver, true);
    assert.equal(result.captain.multiplier, 2);
    // 9 is replaced by the bench defender: 9 × 2 + 8 × 2 + 2 (sub).
    assert.equal(result.gross, 9 * 2 + 16 + 2);
});

// ---- Table ----

test('ranks by live total, ties share a place, and remembers the place before the gameweek', () => {
    const row = (id, before, total, gross = total - before) => ({ id, name: `M${id}`, score: { before, total, gross } });
    const table = Live.standings([row(1, 500, 540), row(2, 520, 530), row(3, 490, 540), { id: 4, name: 'M4', score: null }]);
    assert.deepEqual(table.map((r) => [r.id, r.rank, r.rankBefore, r.behind]), [
        [3, 1, 3, 0],
        [1, 1, 2, 0],
        [2, 3, 1, 10],
        [4, null, undefined, undefined],
    ]);
});

// ---- Timing ----

test('asks every minute while a match is on, less often the further off the next kick-off', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const at = (iso) => fixture(1, 1, 2, 'upcoming', { kickoff_time: iso });
    assert.equal(Live.refreshDelay([fixture(1, 1, 2, 'playing')], now), 60 * 1000);
    assert.equal(Live.refreshDelay([at('2026-11-29T12:10:00Z')], now), 60 * 1000);
    assert.equal(Live.refreshDelay([at('2026-11-29T13:00:00Z')], now), 5 * 60 * 1000);
    assert.equal(Live.refreshDelay([at('2026-11-30T12:00:00Z')], now), 15 * 60 * 1000);
    assert.equal(Live.refreshDelay([fixture(1, 1, 2, 'done')], now), 15 * 60 * 1000);
});

test('counts down to the first deadline still ahead', () => {
    const deadlines = Live.parseDeadlines('13@2026-12-01T18:30:00Z,14@2026-12-05T11:00:00Z,bad,15@nope');
    assert.equal(deadlines.length, 2);
    assert.equal(Live.nextDeadline(deadlines, Date.parse('2026-11-30T00:00:00Z')).gameweek, 13);
    assert.equal(Live.nextDeadline(deadlines, Date.parse('2026-12-01T18:30:00Z')).gameweek, 14);
    assert.equal(Live.nextDeadline(deadlines, Date.parse('2026-12-06T00:00:00Z')), null);
});

test('shows days, hours and minutes, then a clock in the last day', () => {
    const s = 1000;
    assert.equal(Live.formatCountdown((2 * 86400 + 4 * 3600 + 12 * 60 + 9) * s), '2d 04h 12m');
    assert.equal(Live.formatCountdown((4 * 3600 + 12 * 60 + 9) * s), '04:12:09');
    assert.equal(Live.formatCountdown(-5 * s), '00:00:00');
});
