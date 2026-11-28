using FplMiniLeague.Services;
using Microsoft.Extensions.Configuration;

namespace FplMiniLeague.Tests;

// The server side of the Live tab and the deadline countdown. The calculations themselves run in the
// browser (wwwroot/js/live.js) and are tested with node: FplMiniLeague.Tests/Js/live.test.js.
public sealed class LiveTests
{
    private static SiteMode Site(bool isStatic, params (string Key, string Value)[] settings) =>
        SiteMode.FromConfiguration(
            new ConfigurationBuilder()
                .AddInMemoryCollection(settings.Select(s => new KeyValuePair<string, string?>(s.Key, s.Value)))
                .Build(),
            isStatic);

    [Theory]
    [InlineData("bootstrap-static/", "")]
    [InlineData("event/12/live/", "")]
    [InlineData("entry/1125906/event/12/picks/", "")]
    [InlineData("fixtures/", "?event=12")]
    public void The_local_proxy_passes_on_the_endpoints_the_live_tab_uses(string path, string query) =>
        Assert.True(LiveProxy.IsAllowed(path, query));

    [Theory]
    [InlineData("fixtures/", "")]
    [InlineData("fixtures/", "?event=12&x=1")]
    [InlineData("bootstrap-static/", "?x=1")]
    [InlineData("entry/1125906/", "")]
    [InlineData("entry/1125906/transfers/", "")]
    [InlineData("event/12/live", "")]
    [InlineData("../bootstrap-static/", "")]
    [InlineData("me/", "")]
    public void The_local_proxy_refuses_anything_else(string path, string query) =>
        Assert.False(LiveProxy.IsAllowed(path, query));

    [Fact]
    public void Locally_the_live_tab_reads_fpl_through_the_app_itself() =>
        Assert.Equal("fpl-api/", Site(isStatic: false).LiveApiUrl);

    [Fact]
    public void The_published_copy_uses_the_configured_proxy_and_has_none_without_it()
    {
        Assert.Null(Site(isStatic: true).LiveApiUrl);
        Assert.Null(Site(isStatic: true, ("LiveApiUrl", "  ")).LiveApiUrl);
        Assert.Equal("https://fpl.example.workers.dev/",
            Site(isStatic: true, ("LiveApiUrl", "https://fpl.example.workers.dev")).LiveApiUrl);
    }

    [Fact]
    public void The_countdown_lists_the_deadlines_still_ahead_soonest_first()
    {
        // Weekly from 21 Aug 2026 17:30 UTC: GW 13's deadline is 13 Nov.
        var game = Build.Game(current: 12);
        var ahead = game.DeadlinesAfter(new DateTimeOffset(2026, 11, 13, 17, 29, 0, TimeSpan.Zero));

        Assert.Equal(13, ahead[0].Id);
        Assert.Equal(26, ahead.Count);
        Assert.Empty(game.DeadlinesAfter(game.Events[^1].Deadline));
    }
}
