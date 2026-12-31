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
    record Row(String name, String detail, long tokens) {}
    record Bucket(String label, long tokens) {}
    final long generatedAt, requests, total;
    final String price, unpriced, successRate, cacheRate, input, output, read, write;
    final String first, duration, sessionSpeed, generationSpeed;
    final List<Row> models, providers, agents;
    final List<Bucket> trend;
    final String incomplete;

    /** Validate the expected range and all displayed values. Malformed reports fail as a unit. */
    UsageReport(JSONObject data, Range expected) throws JSONException {
        if (!expected.id.equals(data.getString("range"))) throw new JSONException("统计时间范围不一致");
        generatedAt = count(data, "generatedAt");
        JSONObject summary = data.getJSONObject("summary");
        total = count(summary, "total");
        requests = count(summary, "requests");
        price = cost(summary);
        unpriced = number(count(summary, "unpriced"));
        input = number(count(summary, "input"));
        output = number(count(summary, "output"));
        read = number(count(summary, "cacheRead"));
        write = number(count(summary, "cacheWrite"));
        successRate = percent(summary, "successRate");
        cacheRate = percent(summary, "cacheRate");
        first = timing(summary, "avgFirstTokenMs");
        duration = timing(summary, "avgTotalDurationMs");
        sessionSpeed = speed(summary, "avgTokensPerSecond");
        generationSpeed = speed(summary, "avgGenerationTokensPerSecond");
        models = rows(data.getJSONArray("models"));
        providers = rows(data.getJSONArray("providers"));
        agents = rows(data.getJSONArray("agents"));
        trend = buckets(data.getJSONArray("trend"));
        JSONArray errors = data.getJSONArray("sourceErrors");
        List<String> names = new ArrayList<>();
        for (int i = 0; i < errors.length(); i++) names.add(errors.getString(i));
        incomplete = String.join("、", names);
    }

    /** Read a nonnegative numeric field, rejecting nonnumeric wire values. */
    private static double value(JSONObject item, String key) throws JSONException {
        if (!(item.get(key) instanceof Number n) || !Double.isFinite(n.doubleValue()) || n.doubleValue() < 0)
            throw new JSONException("统计值无效 " + key);
        return n.doubleValue();
    }

    /** Counts and timestamps cannot be fractional. */
    private static long count(JSONObject item, String key) throws JSONException {
        double n = value(item, key);
        if (n != Math.rint(n) || n > Long.MAX_VALUE) throw new JSONException("计数无效 " + key);
        return (long) n;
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

    /** Rates are already expressed as percentages by the desktop. */
    private static String percent(JSONObject item, String key) throws JSONException {
        return String.format(Locale.ROOT, "%.1f%%", value(item, key));
    }

    /** Show a partial cost explicitly when a model has no price. */
    private static String cost(JSONObject item) throws JSONException {
        long unpriced = count(item, "unpriced"), requests = count(item, "requests");
        if (unpriced > requests) throw new JSONException("未定价请求数无效");
        if (unpriced == requests && requests > 0) return "未定价";
        double amount = value(item, "cost");
        String text = amount > 0 && amount < 0.01 ? "<$0.01" : String.format(Locale.US, "$%,.2f", amount);
        return unpriced == 0 ? text : text + "（部分）";
    }

    /** Convert recorded milliseconds to seconds without treating absent timing as instantaneous. */
    private static String timing(JSONObject item, String key) throws JSONException {
        final int msPerSecond = 1000;
        if (item.isNull(key)) return "—";
        double ms = value(item, key);
        return ms < msPerSecond ? String.format(Locale.ROOT, "%.0f ms", ms)
                : String.format(Locale.ROOT, "%.2f 秒", ms / msPerSecond);
    }

    /** Report a speed only when the desktop has qualifying samples. */
    private static String speed(JSONObject item, String key) throws JSONException {
        return item.isNull(key) ? "—" : String.format(Locale.ROOT, "%.1f", value(item, key));
    }

    /** Copy only the group labels, costs and totals shown on the phone. */
    private static List<Row> rows(JSONArray items) throws JSONException {
        List<Row> rows = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject row = items.getJSONObject(i);
            String detail = number(count(row, "requests")) + " 次请求 · " + cost(row);
            rows.add(new Row(row.getString("name"), detail, count(row, "total")));
        }
        return Collections.unmodifiableList(rows);
    }

    /** Preserve the desktop's calendar labels even if the phone is in a different time zone. */
    private static List<Bucket> buckets(JSONArray items) throws JSONException {
        List<Bucket> buckets = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            buckets.add(new Bucket(item.getString("label"), count(item, "total")));
        }
        return Collections.unmodifiableList(buckets);
    }
}
