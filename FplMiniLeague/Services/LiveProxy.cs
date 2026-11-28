using System.Net;
using System.Text.RegularExpressions;

namespace FplMiniLeague.Services;

/// <summary>
/// Locally, the Live tab reads FPL through the app itself (<c>fpl-api/…</c>): the browser can't ask
/// FPL directly, because FPL sends no CORS headers. It's the same job the Cloudflare Worker in worker/
/// does for the published copy, and it passes on the same few public endpoints the Live tab uses, so
/// it isn't an open proxy.
/// </summary>
public static partial class LiveProxy
{
    /// <summary>Where the proxy lives, relative to the site.</summary>
    public const string Prefix = "fpl-api/";

    [GeneratedRegex(@"^(bootstrap-static/|event/\d{1,2}/live/|entry/\d{1,10}/event/\d{1,2}/picks/)$")]
    private static partial Regex PlainPath();

    [GeneratedRegex(@"^\?event=\d{1,2}$")]
    private static partial Regex FixturesQuery();

    /// <param name="path">The FPL path, e.g. "event/12/live/".</param>
    /// <param name="query">The query string with its "?", or "" for none.</param>
    public static bool IsAllowed(string path, string query) =>
        query.Length == 0 ? PlainPath().IsMatch(path) : path == "fixtures/" && FixturesQuery().IsMatch(query);

    /// <summary>Serves <see cref="Prefix"/> on the local app (not in the published copy).</summary>
    public static void MapLiveProxy(this WebApplication app) =>
        app.MapGet(Prefix + "{**rest}", async (HttpContext context, IHttpClientFactory httpFactory) =>
        {
            // The raw path keeps its trailing slash, which FPL needs.
            var path = context.Request.Path.Value![(Prefix.Length + 1)..];
            var query = context.Request.QueryString.Value ?? "";
            if (!IsAllowed(path, query))
            {
                return Results.NotFound();
            }

            try
            {
                using var response = await httpFactory.CreateClient(FplFetcher.HttpClientName)
                    .GetAsync(path + query, context.RequestAborted);
                var body = await response.Content.ReadAsByteArrayAsync(context.RequestAborted);
                return response.IsSuccessStatusCode
                    ? Results.Bytes(body, "application/json; charset=utf-8")
                    : Results.StatusCode((int)response.StatusCode);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !context.RequestAborted.IsCancellationRequested)
            {
                return Results.StatusCode((int)HttpStatusCode.BadGateway);
            }
        });
}
