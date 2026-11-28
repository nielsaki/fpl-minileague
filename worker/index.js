// Lets the published site's Live tab read the FPL API from the browser.
//
// FPL's API sends no CORS headers, so a page on another site (GitHub Pages) isn't allowed to read its
// answers. This Cloudflare Worker asks FPL on the page's behalf and adds the headers. It passes on only
// the few public, read-only endpoints the Live tab uses, so it can't be used as an open proxy, and it
// trims bootstrap-static (about 1.8 MB) down to the fields the page needs.
//
// Deploy and test: see "Live scores" in the README.

const FPL = 'https://fantasy.premierleague.com/api/';

/**
 * The endpoints the Live tab uses. ttl: seconds an answer may be reused, by Cloudflare and by the
 * browser (the page asks at most once a minute, so many viewers cost FPL about one request each).
 */
export const ROUTES = [
    { path: /^bootstrap-static\/$/, ttl: 300, trim: trimBootstrap },
    { path: /^fixtures\/$/, query: /^event=\d{1,2}$/, ttl: 30 },
    { path: /^event\/\d{1,2}\/live\/$/, ttl: 30 },
    { path: /^entry\/\d{1,10}\/event\/\d{1,2}\/picks\/$/, ttl: 120 },
];

/** The route for an FPL path (no leading slash) and query (no "?"), or null if it isn't passed on. */
export function findRoute(path, query) {
    return ROUTES.find((route) => route.path.test(path) && (route.query ? route.query.test(query) : query === '')) ?? null;
}

/** Only what the Live tab reads: gameweeks, clubs and players' names. */
export function trimBootstrap(data) {
    return {
        events: (data.events ?? []).map((e) => ({
            id: e.id,
            deadline_time: e.deadline_time,
            finished: e.finished,
            data_checked: e.data_checked,
            is_current: e.is_current,
            is_next: e.is_next,
        })),
        teams: (data.teams ?? []).map((t) => ({ id: t.id, name: t.name, short_name: t.short_name })),
        element_types: (data.element_types ?? []).map((t) => ({ id: t.id, singular_name_short: t.singular_name_short })),
        elements: (data.elements ?? []).map((e) => ({ id: e.id, web_name: e.web_name, team: e.team, element_type: e.element_type })),
    };
}

/**
 * CORS headers for a request from <origin>. allowed: the ALLOWED_ORIGINS setting, a comma-separated
 * list of sites ("https://name.github.io"), or "*" (or nothing) for any site.
 */
export function corsHeaders(origin, allowed) {
    const sites = (allowed ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
    const headers = {
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
    };
    if (sites.length === 0 || sites.includes('*')) {
        headers['Access-Control-Allow-Origin'] = '*';
    } else if (origin && sites.includes(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
    }

    return headers;
}

function reply(body, status, headers) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

export default {
    async fetch(request, env) {
        const cors = corsHeaders(request.headers.get('Origin'), env?.ALLOWED_ORIGINS);
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: cors });
        }

        if (request.method !== 'GET') {
            return reply({ error: 'Only GET is allowed.' }, 405, cors);
        }

        const url = new URL(request.url);
        const path = url.pathname.replace(/^\/+/, '');
        const query = url.search.replace(/^\?/, '');
        const route = findRoute(path, query);
        if (!route) {
            return reply({ error: 'Not one of the FPL endpoints this proxy passes on.' }, 404, cors);
        }

        let upstream;
        try {
            upstream = await fetch(FPL + path + (query ? `?${query}` : ''), {
                headers: { 'User-Agent': 'FplMiniLeague/1.0', Accept: 'application/json' },
                // Reuse FPL's good answers for a little while; never keep an error.
                cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': route.ttl, '404': 60, '500-599': 0 } },
            });
        } catch {
            return reply({ error: "Couldn't reach the FPL API." }, 502, cors);
        }

        // FPL answers 503 for a while around deadlines ("the game is being updated"); the page says so.
        if (!upstream.ok) {
            return reply({ error: `FPL answered ${upstream.status}.` }, upstream.status, cors);
        }

        let body = await upstream.text();
        if (route.trim) {
            try {
                body = JSON.stringify(route.trim(JSON.parse(body)));
            } catch {
                return reply({ error: 'FPL sent something unexpected.' }, 502, cors);
            }
        }

        return new Response(body, {
            status: 200,
            headers: {
                ...cors,
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${Math.min(route.ttl, 60)}`,
            },
        });
    },
};
