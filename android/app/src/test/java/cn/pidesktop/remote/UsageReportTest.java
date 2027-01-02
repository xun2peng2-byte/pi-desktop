package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

import static cn.pidesktop.remote.UsageReport.Range.*;
import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/** Verifies the mobile usage contract, enriched TPS/analytics parsing, formatting, and legacy compatibility. */
public class UsageReportTest {
    private static final long LARGE_TOTAL = 4_000_000_032L;

    /** Legacy minimal desktop report (no new fields) with partial cost and missing generation TPS. */
    private JSONObject legacyReport() {
        JSONObject summary = obj("total", LARGE_TOTAL, "requests", 2, "input", 4_000_000_000L,
                "output", 30, "cacheRead", 2, "cacheWrite", 0, "unpriced", 1, "cost", .003,
                "successRate", 50, "cacheRate", 0, "avgTokensPerSecond", 12.5,
                "avgGenerationTokensPerSecond", JSONObject.NULL, "avgFirstTokenMs", 250,
                "avgTotalDurationMs", 1250);
        JSONObject model = obj("name", "vendor/model", "total", 30, "cost", 0, "unpriced", 1, "requests", 1);
        return obj("range", WEEK.id, "generatedAt", 1798701602049L, "summary", summary,
                "models", new JSONArray().put(model), "providers", new JSONArray(), "agents", new JSONArray(),
                "sourceErrors", new JSONArray().put("OpenCode"),
                "trend", new JSONArray().put(obj("label", "12/31", "total", LARGE_TOTAL)));
    }

    /** Full enriched desktop report matching the remote-usage.js v2 schema. */
    private JSONObject enrichedReport() {
        JSONObject summary = obj(
                "total", 42_800_000L,
                "input", 5_200_000L,
                "output", 1_800_000L,
                "cacheRead", 31_600_000L,
                "cacheWrite", 4_200_000L,
                "requests", 342,
                "unpriced", 0,
                "cost", 18.42,
                "successRate", 99.1,
                "cacheRate", 85.9,
                "avgFirstTokenMs", 1240,
                "avgTotalDurationMs", 8600,
                "avgTokensPerSecond", 41.2,
                "avgGenerationTokensPerSecond", 68.4,
                "success", 339,
                "failed", 3,
                "fastRequests", 48,
                "fastTokens", 6_400_000L,
                "fastCost", 2.15,
                "sessions", 28,
                "activeDays", 7,
                "longestStreakDays", 5,
                "avgTokensPerRequest", 125_146.2,
                "avgOutputPerRequest", 5_263.1,
                "avgCostPerRequest", 0.0538,
                "outputInputRatio", 0.0439,
                "firstTokenSamples", 320,
                "totalDurationSamples", 340,
                "tpsSamples", 315,
                "tpsOutputTokens", 1_750_000L,
                "tpsDurationMs", 25_584_795.3,
                "medianGenerationTokensPerSecond", 64.2,
                "peakGenerationTokensPerSecond", 112.5,
                "overallTpsSamples", 340,
                "overallTpsOutputTokens", 1_800_000L,
                "overallTpsDurationMs", 43_689_320.4,
                "medianTokensPerSecond", 38.5,
                "peakTokensPerSecond", 79.0,
                "peakBucket", obj("label", "4/18", "total", 8_400_000L, "requests", 74, "cost", 3.62),
                "peakHour", obj("hour", 15, "label", "15:00", "total", 6_200_000L, "requests", 52)
        );

        JSONObject m1 = obj(
                "name", "claude-sonnet-4-5",
                "total", 24_600_000L,
                "requests", 148,
                "cost", 11.20,
                "unpriced", 0,
                "input", 2_800_000L,
                "output", 1_050_000L,
                "cacheRead", 18_350_000L,
                "cacheWrite", 2_400_000L,
                "fastRequests", 12,
                "cacheRate", 88.2,
                "successRate", 99.3,
                "share", 57.5,
                "costShare", 60.8,
                "avgFirstTokenMs", 1180,
                "avgTotalDurationMs", 8200,
                "avgTokensPerSecond", 43.0,
                "avgGenerationTokensPerSecond", 68.4,
                "peakTokensPerSecond", 76.5,
                "peakGenerationTokensPerSecond", 112.5,
                "tpsSamples", 140,
                "overallTpsSamples", 148
        );

        JSONArray modes = new JSONArray()
                .put(obj("mode", "standard", "total", 36_400_000L, "requests", 294, "cost", 16.27, "unpriced", 0, "share", 85.0))
                .put(obj("mode", "fast", "total", 6_400_000L, "requests", 48, "cost", 2.15, "unpriced", 0, "share", 15.0));

        JSONArray trend = new JSONArray()
                .put(obj("label", "4/17", "total", 5_100_000L, "input", 700_000L, "output", 250_000L,
                        "cacheRead", 3_600_000L, "cacheWrite", 550_000L, "requests", 44, "unpriced", 0,
                        "fastRequests", 6, "cost", 2.18, "avgTokensPerSecond", 39.0,
                        "avgGenerationTokensPerSecond", 65.0, "tpsSamples", 42, "overallTpsSamples", 44))
                .put(obj("label", "4/18", "total", 8_400_000L, "input", 1_100_000L, "output", 420_000L,
                        "cacheRead", 6_100_000L, "cacheWrite", 780_000L, "requests", 74, "unpriced", 0,
                        "fastRequests", 10, "cost", 3.62, "avgTokensPerSecond", 44.5,
                        "avgGenerationTokensPerSecond", 72.1, "tpsSamples", 70, "overallTpsSamples", 74));

        JSONArray hourly = new JSONArray();
        for (int h = 0; h < 24; h++) {
            hourly.put(obj("hour", h, "total", h == 15 ? 6_200_000L : (h >= 9 && h <= 21 ? 2_000_000L : 0L),
                    "requests", h == 15 ? 52 : (h >= 9 && h <= 21 ? 20 : 0),
                    "cost", h == 15 ? 2.65 : (h >= 9 && h <= 21 ? 0.85 : 0.0)));
        }

        return obj(
                "range", WEEK.id,
                "period", "day",
                "generatedAt", 1798701602049L,
                "summary", summary,
                "models", new JSONArray().put(m1),
                "providers", new JSONArray().put(obj("name", "Anthropic", "total", 24_600_000L, "requests", 148, "cost", 11.20, "unpriced", 0)),
                "agents", new JSONArray().put(obj("name", "Antigravity", "total", 42_800_000L, "requests", 342, "cost", 18.42, "unpriced", 0)),
                "modes", modes,
                "sourceErrors", new JSONArray(),
                "trend", trend,
                "hourly", hourly
        );
    }

    /** Legacy desktop payloads without enriched fields parse cleanly with safe defaults. */
    @Test public void readsLegacyReportWithBackwardCompatibleDefaults() throws Exception {
        UsageReport usage = new UsageReport(legacyReport(), WEEK);
        assertEquals(LARGE_TOTAL, usage.total);
        assertEquals("50.0%", usage.successRate);
        assertEquals("250 ms", usage.first);
        assertEquals("1.25 秒", usage.duration);
        assertEquals("12.5", usage.sessionSpeed);
        assertEquals("—", usage.generationSpeed);
        assertEquals(new UsageReport.Bucket("12/31", LARGE_TOTAL), usage.trend.get(0));
        assertEquals("OpenCode", usage.incomplete);

        // Falls back to overall TPS when generation TPS is null
        assertFalse(usage.usesGenerationTps());
        assertEquals(Double.valueOf(12.5), usage.primaryAvgTps());
        assertNull(usage.primaryMedianTps());
        assertNull(usage.primaryPeakTps());
        assertEquals(0, usage.sessions);
        assertEquals(0, usage.activeDays);
        assertNull(usage.peakBucket);
        assertNull(usage.peakHour);
        assertTrue(usage.modes.isEmpty());
        assertTrue(usage.hourly.isEmpty());
    }

    /** Parses full enriched TPS, efficiency, breakdown, trend, mode, and hourly analytics. */
    @Test public void readsEnrichedTpsAndAnalytics() throws Exception {
        UsageReport usage = new UsageReport(enrichedReport(), WEEK);
        assertEquals("day", usage.period);
        assertTrue(usage.usesGenerationTps());
        assertEquals(68.4, usage.primaryAvgTps(), 0.001);
        assertEquals(64.2, usage.primaryMedianTps(), 0.001);
        assertEquals(112.5, usage.primaryPeakTps(), 0.001);
        assertEquals(315, usage.primaryTpsSamples());
        assertEquals(41.2, usage.avgTps, 0.001);
        assertEquals(38.5, usage.medianTps, 0.001);
        assertEquals(79.0, usage.peakTps, 0.001);

        assertEquals(28, usage.sessions);
        assertEquals(7, usage.activeDays);
        assertEquals(5, usage.longestStreakDays);
        assertEquals(48, usage.fastRequests);
        assertEquals(6_400_000L, usage.fastTokens);
        assertEquals(2.15, usage.fastCost, 0.001);
        assertEquals(0.0538, usage.avgCostPerRequest, 0.0001);
        assertEquals(0.0439, usage.outputInputRatio, 0.0001);

        assertNotNull(usage.peakBucket);
        assertEquals("4/18", usage.peakBucket.label());
        assertEquals(8_400_000L, usage.peakBucket.total());
        assertNotNull(usage.peakHour);
        assertEquals(15, usage.peakHour.hour());
        assertEquals("15:00", usage.peakHour.label());

        assertEquals(1, usage.models.size());
        UsageReport.Row m = usage.models.get(0);
        assertEquals("claude-sonnet-4-5", m.name());
        assertEquals("$11.20", m.priceText());
        assertEquals(68.4, m.primaryTps(), 0.001);
        assertEquals(112.5, m.primaryPeakTps(), 0.001);
        assertEquals(88.2, m.cacheRate(), 0.001);
        assertEquals(57.5, m.share(), 0.001);
        assertTrue(m.hasTokenSplit());

        assertEquals(2, usage.modes.size());
        assertEquals("标准模式", usage.modes.get(0).displayName());
        assertEquals("Fast 模式", usage.modes.get(1).displayName());

        assertTrue(usage.hasTrendTps());
        assertTrue(usage.hasTrendCost());
        assertEquals(2, usage.trend.size());
        assertEquals(72.1, usage.trend.get(1).primaryTps(), 0.001);
        assertEquals(3.62, usage.trend.get(1).cost(), 0.001);

        assertEquals(24, usage.hourly.size());
        assertEquals(6_200_000L, usage.hourly.get(15).total());
    }

    /** Falls back cleanly to overall TPS/median/peak when generation TPS is absent. */
    @Test public void fallsBackToOverallTpsWhenGenerationTpsMissing() throws Exception {
        JSONObject data = enrichedReport();
        JSONObject summary = data.getJSONObject("summary");
        summary.put("avgGenerationTokensPerSecond", JSONObject.NULL);
        summary.put("medianGenerationTokensPerSecond", JSONObject.NULL);
        summary.put("peakGenerationTokensPerSecond", JSONObject.NULL);
        JSONObject model = data.getJSONArray("models").getJSONObject(0);
        model.put("avgGenerationTokensPerSecond", JSONObject.NULL);
        model.put("peakGenerationTokensPerSecond", JSONObject.NULL);
        JSONObject bucket = data.getJSONArray("trend").getJSONObject(1);
        bucket.put("avgGenerationTokensPerSecond", JSONObject.NULL);

        UsageReport usage = new UsageReport(data, WEEK);
        assertFalse(usage.usesGenerationTps());
        assertEquals(41.2, usage.primaryAvgTps(), 0.001);
        assertEquals(38.5, usage.primaryMedianTps(), 0.001);
        assertEquals(79.0, usage.primaryPeakTps(), 0.001);
        assertEquals(340, usage.primaryTpsSamples());
        assertEquals(43.0, usage.models.get(0).primaryTps(), 0.001);
        assertEquals(76.5, usage.models.get(0).primaryPeakTps(), 0.001);
        assertEquals(44.5, usage.trend.get(1).primaryTps(), 0.001);
    }

    /** Small counts stay whole, rounding at a boundary moves up, and TPS/duration/cost format cleanly. */
    @Test public void abbreviatesCountsAndFormatsMetrics() {
        assertEquals("0", UsageReport.number(0));
        assertEquals("999", UsageReport.number(999));
        assertEquals("1K", UsageReport.number(1_000));
        assertEquals("12.3K", UsageReport.number(12_345));
        assertEquals("999.9K", UsageReport.number(999_949));
        assertEquals("1M", UsageReport.number(999_950));
        assertEquals("100M", UsageReport.number(100_000_000));
        assertEquals("4B", UsageReport.number(LARGE_TOTAL));

        assertEquals("—", UsageReport.formatTps(null));
        assertEquals("68.4", UsageReport.formatTps(68.44));
        assertEquals("1,250", UsageReport.formatTps(1250.2));
        assertEquals("68.4 t/s", UsageReport.formatTpsUnit(68.4));
        assertEquals("68.4 tok/s", UsageReport.formatTpsBadge(68.4));
        assertEquals("—", UsageReport.formatTpsBadge(null));

        assertEquals("$0.00", UsageReport.formatCost(0));
        assertEquals("<$0.01", UsageReport.formatCost(0.003));
        assertEquals("$18.42", UsageReport.formatCost(18.42));
        assertEquals("$1,234.50", UsageReport.formatCost(1234.5));

        assertEquals("86%", UsageReport.formatPercentCompact(85.9));
        assertEquals("100%", UsageReport.formatPercentCompact(99.98));
        assertEquals("0%", UsageReport.formatPercentCompact(0.01));

        assertEquals("—", UsageReport.formatDurationCompact(null));
        assertEquals("250 ms", UsageReport.formatDurationCompact(250.0));
        assertEquals("1.24 s", UsageReport.formatDurationCompact(1240.0));
        assertEquals("12.5 s", UsageReport.formatDurationCompact(12500.0));
        assertEquals("1m 15s", UsageReport.formatDurationCompact(75000.0));
    }

    /** A partial bill and a wholly unpriced model must never look like zero spend. */
    @Test public void distinguishesPartialAndUnknownCost() throws Exception {
        UsageReport usage = new UsageReport(legacyReport(), WEEK);
        assertEquals("<$0.01（部分）", usage.price);
        assertEquals("1 次请求 · 未定价", usage.models.get(0).detail());
        assertEquals("未定价", usage.models.get(0).priceText());
    }

    /** Reject stale range replies and nonsensical counts/hours instead of rendering invented zeroes. */
    @Test public void rejectsIncorrectRangeAndInvalidMetrics() throws Exception {
        assertThrows(JSONException.class, () -> new UsageReport(legacyReport(), TODAY));
        JSONObject data = legacyReport();
        for (Object invalid : new Object[]{-1, "10", 1.5, JSONObject.NULL}) {
            data.getJSONObject("summary").put("requests", invalid);
            assertThrows(JSONException.class, () -> new UsageReport(data, WEEK));
        }

        // Reject out-of-range hour in hourly / peakHour
        JSONObject badHour = enrichedReport();
        badHour.getJSONArray("hourly").getJSONObject(0).put("hour", 24);
        assertThrows(JSONException.class, () -> new UsageReport(badHour, WEEK));

        JSONObject badPeakHour = enrichedReport();
        badPeakHour.getJSONObject("summary").getJSONObject("peakHour").put("hour", 25);
        assertThrows(JSONException.class, () -> new UsageReport(badPeakHour, WEEK));

        // Reject negative optional TPS
        JSONObject badTps = enrichedReport();
        badTps.getJSONObject("summary").put("peakGenerationTokensPerSecond", -5.0);
        assertThrows(JSONException.class, () -> new UsageReport(badTps, WEEK));
    }
}
