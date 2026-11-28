// The deadline countdown in the banner and the Live tab. Loaded on every page, in the published copy
// and locally (where Blazor draws pages itself, so elements are picked up whenever they appear).
//
// Countdown: the banner lists the coming deadlines (data-deadlines), and this counts down to the first
// one still ahead, so a page published hours ago still counts down to the right gameweek.
//
// Live: FPL's API can't be read from another site in a browser (it sends no CORS headers), so the page
// reads it through a proxy (data-api): the Cloudflare Worker in worker/ for the published copy, the
// app itself locally. About every minute while matches are on, it reads the gameweek's fixtures and
// every player's live points (each manager's picks less often: they're fixed at the deadline), and
// works each manager's score out the way FPL will: points × multipliers, bonus from the BPS table
// while a match is on (FPL adds the real bonus soon after full time), the auto-subs FPL will make, and
// the vice-captain taking over from a captain who didn't play.
//
// The calculations are the plain functions at the top (tested with node: FplMiniLeague.Tests/Js); the
// rest draws them.
(function () {
    'use strict';

    // ---------- Calculations ----------

    const CHIPS = {
        wildcard: 'Wildcard',
        freehit: 'Free Hit',
        bboost: 'Bench Boost',
        '3xc': 'Triple Captain',
        manager: 'Assistant Manager',
    };

    const GOALKEEPER = 1;
    const DEFENDER = 2;
    const FORWARD = 4;

    /**
     * 3, 2 and 1 bonus points for the three best BPS in one match. Equal BPS share a place and the
     * places after them are skipped, as FPL does it: two tied first get 3 each and the next one 1.
     * rows: [{ element, value }].
     */
    function bonusFromBps(rows) {
        const bonus = new Map();
        for (const row of rows) {
            const place = 1 + rows.filter((other) => other.value > row.value).length;
            if (place <= 3) {
                bonus.set(row.element, 4 - place);
            }
        }

        return bonus;
    }

    /** A fixture's figures for one stat ("bps", "bonus"), home and away together. */
    function fixtureStat(fixture, identifier) {
        const stat = (fixture.stats || []).find((s) => s.identifier === identifier);
        return stat ? [...(stat.h || []), ...(stat.a || [])] : [];
    }

    /**
     * The bonus each player is on course for in the matches FPL hasn't added bonus to yet (it adds
     * it, to the players' points and to the fixture, soon after full time). Very early in a match
     * most players have the same BPS, so while more than five players would share the bonus that
     * match is left out until the table has settled.
     */
    function provisionalBonus(fixtures) {
        const bonus = new Map();
        for (const fixture of fixtures) {
            if (!fixture.started || fixtureStat(fixture, 'bonus').length > 0) {
                continue;
            }

            const match = bonusFromBps(fixtureStat(fixture, 'bps'));
            if (match.size > 5) {
                continue;
            }

            for (const [element, points] of match) {
                bonus.set(element, (bonus.get(element) || 0) + points);
            }
        }

        return bonus;
    }

    /** Where a club's gameweek stands: 'none' (no match), 'upcoming', 'playing' or 'done'. With two
     *  matches it's 'playing' while either is on, and 'upcoming' until both have been played. */
    function clubState(club, fixtures) {
        const own = fixtures.filter((f) => f.team_h === club || f.team_a === club);
        if (own.length === 0) {
            return 'none';
        }

        if (own.some((f) => f.started && !f.finished_provisional && !f.finished)) {
            return 'playing';
        }

        return own.some((f) => !f.started) ? 'upcoming' : 'done';
    }

    /** The first kick-off of a club's that hasn't happened yet (a Date), or null. */
    function nextKickoff(club, fixtures) {
        const times = fixtures
            .filter((f) => (f.team_h === club || f.team_a === club) && !f.started && f.kickoff_time)
            .map((f) => Date.parse(f.kickoff_time));
        return times.length > 0 ? new Date(Math.min(...times)) : null;
    }

    /**
     * What the gameweek's answers are combined into for scoring: each player's name, club and position
     * (bootstrap-static), live points and minutes (event/N/live/), the fixtures, and the bonus players
     * are on course for.
     */
    function buildContext(bootstrap, live, fixtures) {
        const clubs = new Map((bootstrap.teams || []).map((t) => [t.id, t]));
        const types = new Map((bootstrap.element_types || []).map((t) => [t.id, t.singular_name_short]));
        const players = new Map((bootstrap.elements || []).map((e) => [e.id, e]));
        const stats = new Map((live.elements || []).map((e) => [e.id, e.stats || {}]));
        return { clubs, types, players, stats, fixtures, bonus: provisionalBonus(fixtures) };
    }

    /** A player didn't play and can't any more: no minutes, and his club's matches are over (or it has
     *  none). FPL replaces him from the bench. */
    function missed(pick) {
        return pick.minutes === 0 && (pick.state === 'done' || pick.state === 'none');
    }

    /** Whether the team still has a goalkeeper, 3 defenders and a forward with <sub> on for <starter>. */
    function formationHolds(team, starter, sub) {
        const count = (type) => team.filter((p) => p.type === type).length
            - (starter.type === type ? 1 : 0) + (sub.type === type ? 1 : 0);
        return count(GOALKEEPER) === 1 && count(DEFENDER) >= 3 && count(FORWARD) >= 1;
    }

    /**
     * One manager's live gameweek, from FPL's entry/<id>/event/<gw>/picks/ answer.
     * - gross: gameweek points as FPL shows them (hits not taken off), with provisional bonus.
     * - before / total: the season total before this gameweek and with it (hits taken off).
     * - toPlay: players who count whose matches aren't over yet; playing: of them, in a match now.
     */
    function scoreTeam(answer, ctx) {
        const chip = answer.active_chip || null;
        // Once FPL has made the auto-subs itself, the picks already show them.
        const processed = (answer.automatic_subs || []).length > 0;
        const picks = [...(answer.picks || [])]
            .sort((a, b) => a.position - b.position)
            .map((pick) => {
                const player = ctx.players.get(pick.element) || {};
                const stats = ctx.stats.get(pick.element) || {};
                const club = player.team ?? null;
                return {
                    element: pick.element,
                    position: pick.position,
                    type: pick.element_type ?? player.element_type,
                    name: player.web_name || `Player ${pick.element}`,
                    club,
                    minutes: stats.minutes || 0,
                    points: stats.total_points || 0,
                    bonus: ctx.bonus.get(pick.element) || 0,
                    state: club == null ? 'none' : clubState(club, ctx.fixtures),
                    multiplier: pick.multiplier,
                    captain: Boolean(pick.is_captain),
                    vice: Boolean(pick.is_vice_captain),
                    subIn: false,
                    subOut: false,
                };
            });

        // Auto-subs, as FPL makes them: each starter who didn't play, in order, is replaced by the first
        // player on the bench (in bench order) who did play and keeps the formation valid. A keeper is
        // only replaced by the bench keeper. If that bench player's match is still to come, FPL waits
        // for it, so it's too early to tell.
        const subs = [];
        if (chip !== 'bboost' && !processed) {
            const team = picks.filter((p) => p.position <= 11);
            const bench = picks.filter((p) => p.position > 11);
            for (const starter of picks.filter((p) => p.position <= 11)) {
                if (!missed(starter)) {
                    continue;
                }

                for (const sub of bench) {
                    if (sub.subIn || missed(sub) || (sub.type === GOALKEEPER) !== (starter.type === GOALKEEPER)
                        || !formationHolds(team, starter, sub)) {
                        continue;
                    }

                    if (sub.minutes > 0) {
                        starter.subOut = true;
                        starter.multiplier = 0;
                        sub.subIn = true;
                        sub.multiplier = 1;
                        team[team.indexOf(starter)] = sub;
                        subs.push({ out: starter, in: sub });
                    }

                    break;
                }
            }
        }

        // The vice-captain takes the armband (×2, ×3 with Triple Captain) if the captain didn't play.
        let armband = picks.find((p) => p.captain) || null;
        const vice = picks.find((p) => p.vice);
        if (armband && vice && missed(armband) && vice.minutes > 0) {
            if (!armband.subOut) {
                armband.multiplier = 1;
            }

            vice.multiplier = chip === '3xc' ? 3 : 2;
            armband = vice;
        }

        let gross = 0;
        let provisional = 0;
        let toPlay = 0;
        let playing = 0;
        for (const pick of picks) {
            if (pick.multiplier === 0) {
                continue;
            }

            gross += (pick.points + pick.bonus) * pick.multiplier;
            provisional += pick.bonus * pick.multiplier;
            if (pick.state === 'playing' || pick.state === 'upcoming') {
                toPlay++;
            }

            if (pick.state === 'playing') {
                playing++;
            }
        }

        // FPL's own figures for this gameweek may lag behind, but its total minus its gameweek points
        // (plus the hit it took off) is always the total before the gameweek.
        const history = answer.entry_history || {};
        const cost = history.event_transfers_cost || 0;
        const before = (history.total_points || 0) - (history.points || 0) + cost;
        return {
            chip,
            picks,
            subs,
            captain: armband,
            viceTookOver: Boolean(armband && armband.vice),
            gross,
            provisional,
            cost,
            before,
            total: before + gross - cost,
            toPlay,
            playing,
        };
    }

    /**
     * The live mini-league table: managers by live total (equal totals share a place), each with the
     * place they had before the gameweek and the points they're behind the leader. Managers without a
     * team this gameweek (score null) go last.
     */
    function standings(rows) {
        const scored = rows.filter((r) => r.score);
        const leader = Math.max(...scored.map((r) => r.score.total));
        const ranked = scored.map((row) => ({
            ...row,
            rank: 1 + scored.filter((o) => o.score.total > row.score.total).length,
            rankBefore: 1 + scored.filter((o) => o.score.before > row.score.before).length,
            behind: leader - row.score.total,
        }));
        ranked.sort((a, b) => a.rank - b.rank || b.score.gross - a.score.gross || a.name.localeCompare(b.name));
        return [...ranked, ...rows.filter((r) => !r.score).map((row) => ({ ...row, rank: null }))];
    }

    /** How long to wait before asking FPL again: a minute while a match is on or about to start, then
     *  less often the further off the next kick-off is. */
    function refreshDelay(fixtures, now) {
        const minute = 60 * 1000;
        if (fixtures.some((f) => f.started && !f.finished_provisional && !f.finished)) {
            return minute;
        }

        const kickoffs = fixtures.filter((f) => !f.started && f.kickoff_time).map((f) => Date.parse(f.kickoff_time));
        const untilKickoff = kickoffs.length > 0 ? Math.min(...kickoffs) - now : Infinity;
        if (untilKickoff < 15 * minute) {
            return minute;
        }

        return untilKickoff < 2 * 60 * minute ? 5 * minute : 15 * minute;
    }

    /** "13@2026-12-01T18:30:00Z,14@…" (data-deadlines) as [{ gameweek, time }]. */
    function parseDeadlines(text) {
        return text.split(',').filter(Boolean).map((item) => {
            const [gameweek, time] = item.split('@');
            return { gameweek: Number(gameweek), time: Date.parse(time) };
        }).filter((d) => Number.isFinite(d.gameweek) && Number.isFinite(d.time));
    }

    /** The first deadline after <now>, or null once the last one has passed. */
    function nextDeadline(deadlines, now) {
        return deadlines.filter((d) => d.time > now).sort((a, b) => a.time - b.time)[0] || null;
    }

    /** "2d 04h 12m" while it's a day or more away, then "04:12:09". */
    function formatCountdown(ms) {
        const seconds = Math.max(0, Math.floor(ms / 1000));
        const two = (n) => String(n).padStart(2, '0');
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        return days > 0
            ? `${days}d ${two(hours)}h ${two(minutes)}m`
            : `${two(hours)}:${two(minutes)}:${two(seconds % 60)}`;
    }

    const Live = {
        CHIPS,
        bonusFromBps,
        provisionalBonus,
        clubState,
        buildContext,
        scoreTeam,
        standings,
        refreshDelay,
        parseDeadlines,
        nextDeadline,
        formatCountdown,
    };

    if (typeof module === 'object' && module.exports) {
        module.exports = Live;
        return;
    }

    // ---------- In the browser ----------

    const dayTime = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const dayClock = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    function esc(value) {
        return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    }

    // The countdown. Blazor owns the fallback text (shown until this runs); this only writes into the
    // empty [data-countdown-text] and sets attributes, so Blazor's own redraws don't clash with it.
    function tickCountdowns() {
        const now = Date.now();
        document.querySelectorAll('[data-countdown]').forEach((element) => {
            const text = element.querySelector('[data-countdown-text]');
            if (!text) {
                return;
            }

            const next = nextDeadline(parseDeadlines(element.dataset.deadlines || ''), now);
            element.toggleAttribute('data-ticking', true);
            element.toggleAttribute('hidden', !next);
            if (!next) {
                return;
            }

            const left = next.time - now;
            element.toggleAttribute('data-soon', left < 60 * 60 * 1000);
            element.title = `Gameweek ${next.gameweek} deadline: ${dayTime.format(next.time)} (your time)`;
            if (!text.firstChild) {
                text.innerHTML = '<span class="deadline-label"></span> <span class="deadline-time"></span>';
            }

            // Only when it changes: writing text counts as a change to the page, which runs scan() again.
            setText(text.firstChild, `GW ${next.gameweek} deadline`);
            setText(text.lastChild, formatCountdown(left));
        });
    }

    function setText(element, value) {
        if (element.textContent !== value) {
            element.textContent = value;
        }
    }

    // FPL answers, shared by every Live tab drawn in this page's life (locally Blazor draws the page
    // twice as it starts): url → { at, promise }.
    const answers = new Map();

    function getJson(base, path, maxAge) {
        const url = new URL(path, new URL(base, document.baseURI)).href;
        const known = answers.get(url);
        if (known && Date.now() - known.at < maxAge) {
            return known.promise;
        }

        const promise = fetch(url, { headers: { Accept: 'application/json' } }).then((response) => {
            if (!response.ok) {
                const error = new Error(`FPL answered ${response.status}`);
                error.status = response.status;
                throw error;
            }

            return response.json();
        });
        answers.set(url, { at: Date.now(), promise });
        promise.catch(() => answers.delete(url));
        return promise;
    }

    function describeError(error) {
        if (error.status === 503) {
            return 'FPL is being updated (it answers 503 for a while around a deadline).';
        }

        return error.status ? `FPL answered ${error.status}.` : "The live-scores proxy didn't answer.";
    }

    function startLive(root) {
        root.setAttribute('data-live-started', '');
        const body = root.querySelector('[data-live-body]');
        const state = {
            bootstrap: null,
            bootstrapAt: 0,
            data: null,
            error: null,
            checkedAt: null,
            nextAt: null,
            timer: 0,
            paused: false,
            expanded: new Set(),
        };

        root.addEventListener('click', (event) => {
            const toggle = event.target.closest('[data-expand]');
            if (!toggle) {
                return;
            }

            const id = Number(toggle.dataset.expand);
            if (!state.expanded.delete(id)) {
                state.expanded.add(id);
            }

            draw();
            root.querySelector(`[data-expand="${id}"]`)?.focus();
        });

        const onVisible = () => {
            if (!root.isConnected) {
                document.removeEventListener('visibilitychange', onVisible);
            } else if (!document.hidden && (state.paused || Date.now() - (state.checkedAt || 0) > 60 * 1000)) {
                refresh();
            }
        };
        document.addEventListener('visibilitychange', onVisible);

        function schedule(delay) {
            clearTimeout(state.timer);
            state.nextAt = Date.now() + delay;
            state.timer = setTimeout(refresh, delay);
        }

        async function refresh() {
            clearTimeout(state.timer);
            if (!root.isConnected) {
                document.removeEventListener('visibilitychange', onVisible);
                return;
            }

            // Nobody's looking: ask again when the tab is shown.
            state.paused = document.hidden;
            if (state.paused) {
                return;
            }

            const api = root.dataset.api;
            try {
                // Gameweeks and players: on opening, then every 15 minutes (and so after a deadline).
                if (!state.bootstrap || Date.now() - state.bootstrapAt > 15 * 60 * 1000) {
                    state.bootstrap = await getJson(api, 'bootstrap-static/', 60 * 1000);
                    state.bootstrapAt = Date.now();
                    shareDeadlines(state.bootstrap.events || []);
                }

                const event = (state.bootstrap.events || []).find((e) => e.is_current);
                if (!event) {
                    state.data = { event: null };
                } else {
                    const gw = event.id;
                    const [live, fixtures] = await Promise.all([
                        getJson(api, `event/${gw}/live/`, 20 * 1000),
                        getJson(api, `fixtures/?event=${gw}`, 20 * 1000),
                    ]);
                    const managers = JSON.parse(root.dataset.managers || '[]');
                    const picks = await Promise.allSettled(
                        managers.map((m) => getJson(api, `entry/${m.id}/event/${gw}/picks/`, 30 * 60 * 1000)));
                    // 404: the manager has no team this gameweek. Anything else: FPL didn't answer.
                    const failed = picks.find((p) => p.status === 'rejected' && p.reason.status !== 404);
                    if (failed) {
                        throw failed.reason;
                    }

                    const ctx = buildContext(state.bootstrap, live, fixtures);
                    const rows = managers.map((m, i) => ({
                        ...m,
                        score: picks[i].status === 'fulfilled' ? scoreTeam(picks[i].value, ctx) : null,
                    }));
                    state.data = { event, fixtures, ctx, rows: standings(rows) };
                }

                state.error = null;
                state.checkedAt = Date.now();
                draw();
                schedule(state.data.fixtures ? refreshDelay(state.data.fixtures, Date.now()) : 15 * 60 * 1000);
            } catch (error) {
                state.error = error;
                draw();
                schedule(60 * 1000);
            }
        }

        function draw() {
            const loading = root.querySelector('[data-live-loading]');
            if (loading) {
                loading.hidden = true;
            }

            body.innerHTML = renderLive(state);
        }

        refresh();
    }

    // Deadlines can move (a postponed match); tell the banner's countdown what FPL says now.
    function shareDeadlines(events) {
        const list = events.filter((e) => e.deadline_time).map((e) => `${e.id}@${e.deadline_time}`).join(',');
        if (list) {
            document.querySelectorAll('[data-countdown]').forEach((element) => element.setAttribute('data-deadlines', list));
        }
    }

    function renderLive(state) {
        const parts = [];
        if (state.error) {
            const retry = state.checkedAt
                ? `Showing the scores from ${clock.format(state.checkedAt)}; trying again in a minute.`
                : 'Trying again in a minute.';
            parts.push(`<p class="notice ${state.data ? 'notice-warn' : 'notice-error'}">Couldn't get the latest scores. ${esc(describeError(state.error))} ${retry}</p>`);
        }

        if (!state.data) {
            return parts.join('');
        }

        if (!state.data.event) {
            parts.push('<section class="panel empty"><h3>The season hasn\'t started</h3><p>Live scores start at the first deadline.</p></section>');
            return parts.join('');
        }

        parts.push(renderTable(state), renderFixtures(state.data));
        return parts.join('');
    }

    function renderTable(state) {
        const { event, fixtures, rows } = state.data;
        const inPlay = fixtures.filter((f) => f.started && !f.finished_provisional && !f.finished).length;
        const over = fixtures.filter((f) => f.finished_provisional || f.finished).length;
        const tag = inPlay > 0
            ? '<span class="live-tag" title="A match is being played; points change as it goes">Live</span>'
            : event.finished ? `<span class="tag final-tag">${event.data_checked ? 'Final' : 'Finished'}</span>` : '';
        const summary = [
            `${over} of ${fixtures.length} matches played`,
            inPlay > 0 ? `${inPlay} on now` : null,
            state.checkedAt ? `checked ${clock.format(state.checkedAt)}` : null,
        ].filter(Boolean).join(' · ');

        const body = rows.map((row) => renderRow(row, state)).join('');
        return `<section class="panel">
    <header><h3>Gameweek ${event.id}${tag}</h3><span class="muted">${esc(summary)}</span></header>
    <div class="table-scroll"><table class="plain board live-board">
        <thead><tr>
            <th class="r">#</th>
            <th>Manager<small>Tap for the team</small></th>
            <th class="r" title="Gameweek points as FPL shows them, with the bonus players are on course for">GW<span class="wide-only"> points</span></th>
            <th class="captain">Captain</th>
            <th class="r to-play" title="Players who count whose matches aren't over yet">Still to play</th>
            <th class="r" title="Season total with this gameweek, transfer hits taken off">Total</th>
        </tr></thead>
        <tbody>${body}</tbody>
    </table></div>
</section>`;
    }

    function renderRow(row, state) {
        if (!row.score) {
            return `<tr class="not-started"><td class="r rank">–</td><td class="name">${esc(row.name)}<span class="sub">${esc(row.team || '')}</span></td>
                <td class="r muted" colspan="4">No team for this gameweek</td></tr>`;
        }

        const s = row.score;
        const open = state.expanded.has(row.id);
        const moved = row.rankBefore - row.rank;
        const move = moved > 0
            ? `<span class="move up" title="Up ${moved} since the deadline">▲${moved}</span>`
            : moved < 0 ? `<span class="move down" title="Down ${-moved} since the deadline">▼${-moved}</span>` : '';
        const teamLine = [
            row.team ? esc(row.team) : null,
            s.chip ? `<span class="chip-tag">${esc(CHIPS[s.chip] || s.chip)}</span>` : null,
        ].filter(Boolean).join(' ');
        const gwLine = [
            s.provisional ? `<span title="Bonus from the BPS table; FPL adds the real bonus soon after full time">incl. ${s.provisional} bonus</span>` : null,
            s.cost ? `−${s.cost} hit` : null,
        ].filter(Boolean).join(' · ');
        const captain = s.captain;
        const captainCell = captain
            ? `${esc(captain.name)} <span class="muted">×${captain.multiplier}</span>${captain.state === 'playing' ? '<span class="live-dot" title="Playing now"></span>' : ''}
               <span class="sub">${(captain.points + captain.bonus) * captain.multiplier} pts${s.viceTookOver ? ' · vice-captain, the captain didn\'t play' : ''}</span>`
            : '<span class="muted">–</span>';
        // On a phone the captain and players-left columns are hidden, and this line says it instead.
        const phoneLine = [
            captain ? `${esc(captain.name)} (${captain.vice ? 'V' : 'C'}) ${(captain.points + captain.bonus) * captain.multiplier}` : null,
            `${s.toPlay} to play`,
        ].filter(Boolean).join(' · ');

        return `<tr class="live-row${open ? ' open' : ''}">
            <td class="r rank">${row.rank}${move}</td>
            <td class="name"><button type="button" class="expand" data-expand="${row.id}" aria-expanded="${open}" aria-controls="picks-${row.id}">${esc(row.name)}</button>
                ${teamLine ? `<span class="sub">${teamLine}</span>` : ''}<span class="sub phone-only">${phoneLine}</span></td>
            <td class="r points">${s.gross}${gwLine ? `<span class="sub">${gwLine}</span>` : ''}</td>
            <td class="captain">${captainCell}</td>
            <td class="r to-play">${s.toPlay}${s.playing ? `<span class="sub">${s.playing} playing now</span>` : ''}</td>
            <td class="r points">${s.total.toLocaleString('en-GB')}<span class="sub">${row.behind === 0 ? 'Leader' : `${row.behind} behind`}</span></td>
        </tr>
        <tr class="picks-row" id="picks-${row.id}"${open ? '' : ' hidden'}><td colspan="6">${open ? renderPicks(s, state.data.ctx) : ''}</td></tr>`;
    }

    function renderPicks(score, ctx) {
        const item = (pick) => {
            const club = ctx.clubs.get(pick.club);
            const counts = pick.multiplier > 0;
            const role = pick.captain ? 'C' : pick.vice ? 'V' : '';
            const roleTitle = pick.captain ? 'Captain' : 'Vice-captain';
            let when;
            if (pick.state === 'playing') {
                when = pick.minutes > 0 ? `playing, ${pick.minutes} min` : 'match on, not on yet';
            } else if (pick.state === 'upcoming') {
                const kickoff = nextKickoff(pick.club, ctx.fixtures);
                when = kickoff ? dayClock.format(kickoff) : 'to come';
            } else if (pick.state === 'none') {
                when = 'no match';
            } else {
                when = pick.minutes > 0 ? `${pick.minutes} min` : "didn't play";
            }

            const flags = [
                pick.subOut ? '<span class="pick-flag" title="FPL will bring on a bench player for him">off</span>' : '',
                pick.subIn ? '<span class="pick-flag in" title="Comes on for a starter who didn\'t play">on</span>' : '',
            ].join('');
            const points = counts ? (pick.points + pick.bonus) * pick.multiplier : pick.points + pick.bonus;
            const bonus = pick.bonus ? `<span class="pick-bonus" title="Bonus from the BPS table, not added by FPL yet">+${pick.bonus}</span>` : '';
            return `<li class="pick s-${pick.state}${counts ? '' : ' benched'}">
                <span class="pick-name">${esc(pick.name)}${role ? `<abbr class="pick-role" title="${roleTitle}">${role}</abbr>` : ''}${flags}</span>
                <span class="pick-meta">${esc(club ? club.short_name : '')} · ${esc(ctx.types.get(pick.type) || '')} · ${esc(when)}</span>
                <span class="pick-pts">${points}${bonus}</span>
            </li>`;
        };

        const starters = score.picks.filter((p) => p.position <= 11).map(item).join('');
        const bench = score.picks.filter((p) => p.position > 11).map(item).join('');
        return `<div class="picks-wrap">
            <ul class="picks">${starters}</ul>
            <p class="picks-label">Bench${score.chip === 'bboost' ? ' (Bench Boost: all count)' : ''}</p>
            <ul class="picks">${bench}</ul>
        </div>`;
    }

    function renderFixtures(data) {
        const { fixtures, ctx } = data;
        const name = (id) => ctx.clubs.get(id) || { short_name: '?', name: '' };
        const items = [...fixtures]
            .sort((a, b) => Date.parse(a.kickoff_time || 0) - Date.parse(b.kickoff_time || 0) || a.id - b.id)
            .map((f) => {
                const home = name(f.team_h);
                const away = name(f.team_a);
                let state;
                let status;
                if (!f.started) {
                    state = 'upcoming';
                    status = f.kickoff_time ? dayClock.format(Date.parse(f.kickoff_time)) : 'Date to come';
                } else if (!f.finished_provisional && !f.finished) {
                    state = 'playing';
                    status = `${f.minutes}′`;
                } else {
                    state = 'done';
                    status = 'FT';
                }

                const score = f.started ? `${f.team_h_score ?? 0}–${f.team_a_score ?? 0}` : 'v';
                return `<li class="fixture s-${state}">
                    <span class="fx-team" title="${esc(home.name)}">${esc(home.short_name)}</span>
                    <span class="fx-score">${score}</span>
                    <span class="fx-team" title="${esc(away.name)}">${esc(away.short_name)}</span>
                    <span class="fx-status">${esc(status)}</span>
                </li>`;
            }).join('');

        return `<section class="panel">
    <header><h3>Matches</h3><span class="muted">Kick-off times in your time zone</span></header>
    <ul class="fixtures">${items}</ul>
</section>`;
    }

    // Pick up countdowns and Live tabs whenever they appear (Blazor draws pages after this has run).
    function scan() {
        document.querySelectorAll('[data-live]:not([data-live-started])').forEach(startLive);
        tickCountdowns();
    }

    let scanQueued = false;
    new MutationObserver(() => {
        if (!scanQueued) {
            scanQueued = true;
            requestAnimationFrame(() => {
                scanQueued = false;
                scan();
            });
        }
    }).observe(document.documentElement, { childList: true, subtree: true });

    scan();
    setInterval(tickCountdowns, 1000);
})();
