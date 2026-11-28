using System.Globalization;

namespace FplMiniLeague.Services;

/// <summary>
/// How the site is being served: the full app on your own computer (managers can be added, data
/// updated), or the read-only static copy published online, which has no Managers tab or Update
/// button and says when it was last updated.
/// </summary>
/// <param name="BasePath">Where the site lives on its host: "/" locally, "/repo-name/" on GitHub Pages.</param>
/// <param name="TimeZone">For "last updated" times; the published copy is built on a UTC server.</param>
/// <param name="LiveApiUrl">Where the Live tab reads FPL from in the browser, which can't ask FPL itself
/// (no CORS headers): the app's own <see cref="LiveProxy"/> locally, the Cloudflare Worker in worker/
/// for the published copy (the <c>LiveApiUrl</c> setting). Null: the published copy has no proxy yet.</param>
public sealed record SiteMode(bool IsStatic, string BasePath, TimeZoneInfo TimeZone, string? LiveApiUrl = null)
{
    public string FormatTime(DateTimeOffset time) =>
        TimeZoneInfo.ConvertTime(time, TimeZone).ToString("d MMM HH:mm", CultureInfo.InvariantCulture);

    /// <summary>"Tue 1 Dec 18:30".</summary>
    public string FormatDay(DateTimeOffset time) =>
        TimeZoneInfo.ConvertTime(time, TimeZone).ToString("ddd d MMM HH:mm", CultureInfo.InvariantCulture);

    public static SiteMode FromConfiguration(IConfiguration config, bool isStatic)
    {
        var basePath = (config["BasePath"] ?? "/").Trim();
        basePath = "/" + basePath.Trim('/') + "/";
        if (basePath == "//")
        {
            basePath = "/";
        }

        var zone = TimeZoneInfo.Local;
        if (config["TimeZone"] is { Length: > 0 } id)
        {
            try
            {
                zone = TimeZoneInfo.FindSystemTimeZoneById(id);
            }
            catch (TimeZoneNotFoundException)
            {
                // Fall back to the machine's own zone.
            }
        }

        isStatic = isStatic || config.GetValue<bool>("StaticSite");
        var liveApi = config["LiveApiUrl"]?.Trim() is { Length: > 0 } url
            ? url.TrimEnd('/') + "/"
            : isStatic ? null : LiveProxy.Prefix;
        return new SiteMode(isStatic, basePath, zone, liveApi);
    }
}
