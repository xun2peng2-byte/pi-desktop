package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

import static cn.pidesktop.remote.Wire.obj;
import static cn.pidesktop.remote.UsageReport.Range.*;
import static org.junit.Assert.*;

/** Verifies the aggregate-only mobile usage contract, including unpriced or missing values. */
public class UsageReportTest {
    private static final long LARGE_TOTAL = 4_000_000_032L;

    /** Provide a minimal desktop report with one partial cost and a missing speed measurement. */
    private JSONObject report() {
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

    /** Keep token totals, desktop calendar labels and both speed definitions. */
    @Test public void readsGroupedTotalsAndTiming() throws Exception {
        UsageReport usage = new UsageReport(report(), WEEK);
        assertEquals(LARGE_TOTAL, usage.total);
        assertEquals("50.0%", usage.successRate);
        assertEquals("250 ms", usage.first);
        assertEquals("1.25 秒", usage.duration);
        assertEquals("12.5", usage.sessionSpeed);
        assertEquals("—", usage.generationSpeed);
        assertEquals(new UsageReport.Bucket("12/31", LARGE_TOTAL), usage.trend.get(0));
        assertEquals("OpenCode", usage.incomplete);
    }

    /** Small counts stay whole, and rounding at a boundary moves to the next unit. */
    @Test public void abbreviatesCounts() {
        assertEquals("0", UsageReport.number(0));
        assertEquals("999", UsageReport.number(999));
        assertEquals("1K", UsageReport.number(1_000));
        assertEquals("12.3K", UsageReport.number(12_345));
        assertEquals("999.9K", UsageReport.number(999_949));
        assertEquals("1M", UsageReport.number(999_950));
        assertEquals("100M", UsageReport.number(100_000_000));
        assertEquals("4B", UsageReport.number(LARGE_TOTAL));
    }

    /** A partial bill and a wholly unpriced model must never look like zero spend. */
    @Test public void distinguishesPartialAndUnknownCost() throws Exception {
        UsageReport usage = new UsageReport(report(), WEEK);
        assertEquals("<$0.01（部分）", usage.price);
        assertEquals("1 次请求 · 未定价", usage.models.get(0).detail());
    }

    /** Reject stale range replies and nonsensical counts instead of rendering invented zeroes. */
    @Test public void rejectsIncorrectRangeAndInvalidMetrics() throws Exception {
        assertThrows(JSONException.class, () -> new UsageReport(report(), TODAY));
        JSONObject data = report();
        for (Object invalid : new Object[]{-1, "10", 1.5, JSONObject.NULL}) {
            data.getJSONObject("summary").put("requests", invalid);
            assertThrows(JSONException.class, () -> new UsageReport(data, WEEK));
        }
    }
}
