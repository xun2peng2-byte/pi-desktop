package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/** Read-only projection of a desktop usage query. Missing measurements are distinct from zero. */
final class UsageReport {
    enum Range {
        TODAY("today", "今天"), WEEK("7d", "近 7 天"), MONTH("30d", "近 30 天"), ALL("all", "全部");
        final String id, label;
        Range(String id, String label) { this.id = id; this.label = label; }
    }

    record PeakBucket(String label, long total, long requests, double cost) {}
    record PeakHour(int hour, String label, long total, long requests) {}
    record HourlyBucket(int hour, long total, long requests, double cost) {}

    record ModeRow(
            String mode,
            long total,
            long requests,
            double cost,
            long unpriced,
            String priceText,
            double share
    ) {
        String displayName() {
            return switch (mode) {
                case "fast" -> "Fast 模式";
                case "standard" -> "标准模式";
                case "unknown" -> "未标注";
                default -> "其他";
            };
        }
    }

    record Row(
            String name,
            String detail,
            long tokens,
            long requests,
            long unpriced,
            double cost,
            String priceText,
            long input,
            long output,
            long cacheRead,
            long cacheWrite,
            long fastRequests,
            double cacheRate,
            double successRate,
            double share,
            double costShare,
            Double avgFirstTokenMs,
            Double avgTotalDurationMs,
            Double avgTps,
            Double avgGenTps,
            Double peakTps,
            Double peakGenTps,
            long tpsSamples,
            long overallTpsSamples
    ) {
        Row(String name, String detail, long tokens) {
            this(name, detail, tokens, 0, 0, 0d, "$0.00",
                    0, 0, 0, 0, 0, 0d, 0d, 0d, 0d,
                    null, null, null, null, null, null, 0, 0);
        }

        Double primaryTps() { return avgGenTps != null ? avgGenTps : avgTps; }

        Double primaryPeakTps() {
            if (avgGenTps != null && peakGenTps != null) return peakGenTps;
            return peakGenTps != null ? peakGenTps : peakTps;
        }

        boolean hasTokenSplit() { return (input + output + cacheRead + cacheWrite) > 0; }
    }

    record Bucket(
            String label,
            long tokens,
            long input,
            long output,
            long cacheRead,
            long cacheWrite,
            long requests,
            long unpriced,
            long fastRequests,
            double cost,
            Double avgTps,
            Double avgGenTps,
            long tpsSamples,
            long overallTpsSamples
    ) {
        Bucket(String label, long tokens) {
            this(label, tokens, 0, 0, 0, 0, 0, 0, 0, 0d, null, null, 0, 0);
        }

        Double primaryTps() { return avgGenTps != null ? avgGenTps : avgTps; }
    }

    final String period;
    final long generatedAt, requests, total;
    final long inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, unpricedCount;
    final double totalCost, successRateValue, cacheRateValue;
    final String price, unpriced, successRate, cacheRate, input, output, read, write;
    final String first, duration, sessionSpeed, generationSpeed;

    // Enriched summary metrics (backward-compatible defaults when absent on older desktops)
    final long successCount, failedCount, fastRequests, fastTokens, sessions, activeDays, longestStreakDays;
    final double fastCost, avgTokensPerRequest, avgOutputPerRequest;
    final Double avgCostPerRequest, outputInputRatio;
    final long firstTokenSamples, totalDurationSamples;
    final long tpsSamples, tpsOutputTokens, overallTpsSamples, overallTpsOutputTokens;
    final double tpsDurationMs, overallTpsDurationMs;
    final Double avgFirstTokenMs, avgTotalDurationMs;
    final Double avgTps, medianTps, peakTps;
    final Double avgGenTps, medianGenTps, peakGenTps;
    final PeakBucket peakBucket;
    final PeakHour peakHour;

    final List<Row> models, providers, agents;
    final List<ModeRow> modes;
    final List<Bucket> trend;
    final List<HourlyBucket> hourly;
    final String incomplete;

    /** Validate the expected range and all displayed values. Malformed reports fail as a unit. */
    UsageReport(JSONObject data, Range expected) throws JSONException {
        if (!expected.id.equals(data.getString("range"))) throw new JSONException("统计时间范围不一致");
        period = data.optString("period", "");
        generatedAt = count(data, "generatedAt");
        JSONObject summary = data.getJSONObject("summary");

        total = count(summary, "total");
        requests = count(summary, "requests");
        inputTokens = count(summary, "input");
        outputTokens = count(summary, "output");
        cacheReadTokens = count(summary, "cacheRead");
        cacheWriteTokens = count(summary, "cacheWrite");
        unpricedCount = count(summary, "unpriced");
        totalCost = value(summary, "cost");
        successRateValue = value(summary, "successRate");
        cacheRateValue = value(summary, "cacheRate");

        price = cost(summary);
        unpriced = number(unpricedCount);
        input = number(inputTokens);
        output = number(outputTokens);
        read = number(cacheReadTokens);
        write = number(cacheWriteTokens);
        successRate = formatPercent(successRateValue);
        cacheRate = formatPercent(cacheRateValue);

        avgFirstTokenMs = nullableValue(summary, "avgFirstTokenMs");
        avgTotalDurationMs = nullableValue(summary, "avgTotalDurationMs");
        avgTps = nullableValue(summary, "avgTokensPerSecond");
        avgGenTps = nullableValue(summary, "avgGenerationTokensPerSecond");

        first = timing(avgFirstTokenMs);
        duration = timing(avgTotalDurationMs);
        sessionSpeed = speed(avgTps);
        generationSpeed = speed(avgGenTps);

        // Enriched optional summary metrics
        successCount = optCount(summary, "success", 0);
        failedCount = optCount(summary, "failed", 0);
        fastRequests = optCount(summary, "fastRequests", 0);
        fastTokens = optCount(summary, "fastTokens", 0);
        fastCost = optValue(summary, "fastCost", 0d);
        sessions = optCount(summary, "sessions", 0);
        activeDays = optCount(summary, "activeDays", 0);
        longestStreakDays = optCount(summary, "longestStreakDays", 0);
        avgTokensPerRequest = optValue(summary, "avgTokensPerRequest",
                requests > 0 ? (double) total / requests : 0d);
        avgOutputPerRequest = optValue(summary, "avgOutputPerRequest",
                requests > 0 ? (double) outputTokens / requests : 0d);
        avgCostPerRequest = optNullableValue(summary, "avgCostPerRequest");
        outputInputRatio = optNullableValue(summary, "outputInputRatio");
        firstTokenSamples = optCount(summary, "firstTokenSamples", 0);
        totalDurationSamples = optCount(summary, "totalDurationSamples", 0);
        tpsSamples = optCount(summary, "tpsSamples", 0);
        tpsOutputTokens = optCount(summary, "tpsOutputTokens", 0);
        tpsDurationMs = optValue(summary, "tpsDurationMs", 0d);
        medianGenTps = optNullableValue(summary, "medianGenerationTokensPerSecond");
        peakGenTps = optNullableValue(summary, "peakGenerationTokensPerSecond");
        overallTpsSamples = optCount(summary, "overallTpsSamples", 0);
        overallTpsOutputTokens = optCount(summary, "overallTpsOutputTokens", 0);
        overallTpsDurationMs = optValue(summary, "overallTpsDurationMs", 0d);
        medianTps = optNullableValue(summary, "medianTokensPerSecond");
        peakTps = optNullableValue(summary, "peakTokensPerSecond");

        peakBucket = parsePeakBucket(summary);
        peakHour = parsePeakHour(summary);

        models = rows(data.getJSONArray("models"), total, totalCost);
        providers = rows(data.getJSONArray("providers"), total, totalCost);
        agents = rows(data.getJSONArray("agents"), total, totalCost);
        modes = parseModes(optArray(data, "modes"), total);
        trend = buckets(data.getJSONArray("trend"));
        hourly = parseHourly(optArray(data, "hourly"));

        JSONArray errors = data.getJSONArray("sourceErrors");
        List<String> names = new ArrayList<>();
        for (int i = 0; i < errors.length(); i++) names.add(errors.getString(i));
        incomplete = String.join("、", names);
    }

    /** Prefer generation TPS (excluding TTFT) when available, falling back to overall TPS. */
    boolean usesGenerationTps() { return avgGenTps != null; }

    Double primaryAvgTps() { return avgGenTps != null ? avgGenTps : avgTps; }

    Double primaryMedianTps() {
        if (avgGenTps != null && medianGenTps != null) return medianGenTps;
        return medianGenTps != null ? medianGenTps : medianTps;
    }

    Double primaryPeakTps() {
        if (avgGenTps != null && peakGenTps != null) return peakGenTps;
        return peakGenTps != null ? peakGenTps : peakTps;
    }

    long primaryTpsSamples() { return avgGenTps != null ? tpsSamples : overallTpsSamples; }

    boolean hasTrendTps() {
        for (Bucket b : trend) {
            if (b.primaryTps() != null && b.primaryTps() > 0) return true;
        }
        return false;
    }

    boolean hasTrendCost() {
        for (Bucket b : trend) {
            if (b.cost() > 0) return true;
        }
        return false;
    }

    /** Read a nonnegative numeric field, rejecting nonnumeric wire values. */
    private static double value(JSONObject item, String key) throws JSONException {
        if (!(item.get(key) instanceof Number n) || !Double.isFinite(n.doubleValue()) || n.doubleValue() < 0)
            throw new JSONException("统计值无效 " + key);
        return n.doubleValue();
    }

    private static Double nullableValue(JSONObject item, String key) throws JSONException {
        if (item.isNull(key)) return null;
        return value(item, key);
    }

    private static double optValue(JSONObject item, String key, double fallback) throws JSONException {
        if (!item.has(key) || item.isNull(key)) return fallback;
        return value(item, key);
    }

    private static Double optNullableValue(JSONObject item, String key) throws JSONException {
        if (!item.has(key) || item.isNull(key)) return null;
        return value(item, key);
    }

    /** Counts and timestamps cannot be fractional. */
    private static long count(JSONObject item, String key) throws JSONException {
        double n = value(item, key);
        if (n != Math.rint(n) || n > Long.MAX_VALUE) throw new JSONException("计数无效 " + key);
        return (long) n;
    }

    private static long optCount(JSONObject item, String key, long fallback) throws JSONException {
        if (!item.has(key) || item.isNull(key)) return fallback;
        return count(item, key);
    }

    private static JSONArray optArray(JSONObject item, String key) throws JSONException {
        if (!item.has(key) || item.isNull(key)) return new JSONArray();
        return item.getJSONArray(key);
    }

    /** Abbreviate counts to one decimal, moving up a unit before rounding could show 1000K. */
    static String number(long n) {
        final double unitLimit = 999.95;
        final String[] units = {"", "K", "M", "B", "T"};
        double scaled = n;
        int unit = 0;
        while (scaled >= unitLimit && unit < units.length - 1) {
            scaled /= 1000;
            unit++;
        }
        return String.format(Locale.US, "%.1f", scaled).replace(".0", "") + units[unit];
    }

    static String formatPercent(double pct) {
        return String.format(Locale.ROOT, "%.1f%%", pct);
    }

    static String formatPercentCompact(double pct) {
        if (pct >= 99.95) return "100%";
        if (pct < 0.05) return "0%";
        return String.format(Locale.ROOT, "%.0f%%", pct);
    }

    static String formatCost(double amount) {
        if (amount > 0 && amount < 0.01) return "<$0.01";
        return String.format(Locale.US, "$%,.2f", amount);
    }

    static String formatTps(Double tps) {
        if (tps == null) return "—";
        if (tps >= 1000) return String.format(Locale.US, "%,.0f", tps);
        return String.format(Locale.US, "%.1f", tps);
    }

    static String formatTpsUnit(Double tps) {
        return tps == null ? "—" : formatTps(tps) + " t/s";
    }

    static String formatTpsBadge(Double tps) {
        return tps == null ? "—" : formatTps(tps) + " tok/s";
    }

    static String formatDurationCompact(Double ms) {
        if (ms == null) return "—";
        if (ms < 1000) return String.format(Locale.ROOT, "%.0f ms", ms);
        double sec = ms / 1000.0;
        if (sec < 10) return String.format(Locale.US, "%.2f s", sec);
        if (sec < 60) return String.format(Locale.US, "%.1f s", sec);
        long totalSec = Math.round(sec);
        long mins = totalSec / 60;
        long rem = totalSec % 60;
        return rem == 0 ? mins + "m" : mins + "m " + rem + "s";
    }

    /** Show a partial cost explicitly when a model has no price. */
    private static String cost(JSONObject item) throws JSONException {
        long unpriced = count(item, "unpriced"), requests = count(item, "requests");
        if (unpriced > requests) throw new JSONException("未定价请求数无效");
        if (unpriced == requests && requests > 0) return "未定价";
        double amount = value(item, "cost");
        String text = formatCost(amount);
        return unpriced == 0 ? text : text + "（部分）";
    }

    /** Convert recorded milliseconds to seconds without treating absent timing as instantaneous. */
    private static String timing(Double ms) {
        final int msPerSecond = 1000;
        if (ms == null) return "—";
        return ms < msPerSecond ? String.format(Locale.ROOT, "%.0f ms", ms)
                : String.format(Locale.ROOT, "%.2f 秒", ms / msPerSecond);
    }

    /** Report a speed only when the desktop has qualifying samples. */
    private static String speed(Double tps) {
        return tps == null ? "—" : String.format(Locale.ROOT, "%.1f", tps);
    }

    private static PeakBucket parsePeakBucket(JSONObject summary) throws JSONException {
        if (!summary.has("peakBucket") || summary.isNull("peakBucket")) return null;
        JSONObject pb = summary.getJSONObject("peakBucket");
        return new PeakBucket(
                pb.getString("label"),
                count(pb, "total"),
                optCount(pb, "requests", 0),
                optValue(pb, "cost", 0d)
        );
    }

    private static PeakHour parsePeakHour(JSONObject summary) throws JSONException {
        if (!summary.has("peakHour") || summary.isNull("peakHour")) return null;
        JSONObject ph = summary.getJSONObject("peakHour");
        long hour = count(ph, "hour");
        if (hour > 23) throw new JSONException("小时范围无效");
        String label = ph.optString("label", String.format(Locale.ROOT, "%02d:00", hour));
        return new PeakHour((int) hour, label, count(ph, "total"), optCount(ph, "requests", 0));
    }

    /** Copy group labels, costs, totals, and optional enriched breakdown stats. */
    private static List<Row> rows(JSONArray items, long summaryTotal, double summaryCost) throws JSONException {
        List<Row> rows = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject row = items.getJSONObject(i);
            long reqs = count(row, "requests");
            long unp = count(row, "unpriced");
            long tot = count(row, "total");
            double c = value(row, "cost");
            String priceText = cost(row);
            String detail = number(reqs) + " 次请求 · " + priceText;
            double fallbackShare = summaryTotal > 0 ? Math.min(100.0, tot * 100.0 / summaryTotal) : 0d;
            double fallbackCostShare = summaryCost > 0 ? Math.min(100.0, c * 100.0 / summaryCost) : 0d;
            rows.add(new Row(
                    row.getString("name"),
                    detail,
                    tot,
                    reqs,
                    unp,
                    c,
                    priceText,
                    optCount(row, "input", 0),
                    optCount(row, "output", 0),
                    optCount(row, "cacheRead", 0),
                    optCount(row, "cacheWrite", 0),
                    optCount(row, "fastRequests", 0),
                    optValue(row, "cacheRate", 0d),
                    optValue(row, "successRate", 0d),
                    optValue(row, "share", fallbackShare),
                    optValue(row, "costShare", fallbackCostShare),
                    optNullableValue(row, "avgFirstTokenMs"),
                    optNullableValue(row, "avgTotalDurationMs"),
                    optNullableValue(row, "avgTokensPerSecond"),
                    optNullableValue(row, "avgGenerationTokensPerSecond"),
                    optNullableValue(row, "peakTokensPerSecond"),
                    optNullableValue(row, "peakGenerationTokensPerSecond"),
                    optCount(row, "tpsSamples", 0),
                    optCount(row, "overallTpsSamples", 0)
            ));
        }
        return Collections.unmodifiableList(rows);
    }

    private static List<ModeRow> parseModes(JSONArray items, long summaryTotal) throws JSONException {
        List<ModeRow> list = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            long tot = count(item, "total");
            long reqs = count(item, "requests");
            long unp = optCount(item, "unpriced", 0);
            double c = optValue(item, "cost", 0d);
            String pText = unp == reqs && reqs > 0 ? "未定价"
                    : unp == 0 ? formatCost(c) : formatCost(c) + "（部分）";
            double share = optValue(item, "share", summaryTotal > 0 ? tot * 100.0 / summaryTotal : 0d);
            list.add(new ModeRow(item.getString("mode"), tot, reqs, c, unp, pText, share));
        }
        return Collections.unmodifiableList(list);
    }

    /** Preserve the desktop's calendar labels even if the phone is in a different time zone. */
    private static List<Bucket> buckets(JSONArray items) throws JSONException {
        List<Bucket> buckets = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            buckets.add(new Bucket(
                    item.getString("label"),
                    count(item, "total"),
                    optCount(item, "input", 0),
                    optCount(item, "output", 0),
                    optCount(item, "cacheRead", 0),
                    optCount(item, "cacheWrite", 0),
                    optCount(item, "requests", 0),
                    optCount(item, "unpriced", 0),
                    optCount(item, "fastRequests", 0),
                    optValue(item, "cost", 0d),
                    optNullableValue(item, "avgTokensPerSecond"),
                    optNullableValue(item, "avgGenerationTokensPerSecond"),
                    optCount(item, "tpsSamples", 0),
                    optCount(item, "overallTpsSamples", 0)
            ));
        }
        return Collections.unmodifiableList(buckets);
    }

    private static List<HourlyBucket> parseHourly(JSONArray items) throws JSONException {
        List<HourlyBucket> list = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            long hour = count(item, "hour");
            if (hour > 23) throw new JSONException("小时范围无效");
            list.add(new HourlyBucket(
                    (int) hour,
                    count(item, "total"),
                    optCount(item, "requests", 0),
                    optValue(item, "cost", 0d)
            ));
        }
        return Collections.unmodifiableList(list);
    }
}
