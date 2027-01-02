package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.core.view.ViewCompat;

import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;
import static cn.pidesktop.remote.UsageReport.formatCost;
import static cn.pidesktop.remote.UsageReport.formatDurationCompact;
import static cn.pidesktop.remote.UsageReport.formatPercent;
import static cn.pidesktop.remote.UsageReport.formatPercentCompact;
import static cn.pidesktop.remote.UsageReport.formatTps;
import static cn.pidesktop.remote.UsageReport.formatTpsBadge;
import static cn.pidesktop.remote.UsageReport.formatTpsUnit;
import static cn.pidesktop.remote.UsageReport.number;

/**
 * ChatGPT-style monochrome Light/Dark usage statistics bottom sheet.
 * Uses a self-contained neutral palette (zero green) with tabular numerals and interactive Canvas charts.
 */
final class UsagePanel {
    private static final int RANGE_TAB_HEIGHT = 36;
    private static final int MINI_TAB_HEIGHT = 28;
    private static final int TREND_CHART_HEIGHT = 132;
    private static final int HOURLY_CHART_HEIGHT = 64;

    private enum ChartMetric {
        TOKENS("Tokens"), TPS("TPS"), COST("费用");
        final String label;
        ChartMetric(String label) { this.label = label; }
    }

    /** Scoped ChatGPT monochrome Light/Dark palette — strictly zero green anywhere. */
    private static final class Palette {
        final boolean dark;
        final int sheetBg, cardBg, bentoBg;
        final int pillTrackBg, pillActiveBg, pillActiveStroke, pillActiveFg, pillInactiveFg;
        final int tpsBadgeBg, tpsBadgeFg;
        final int border, bentoBorder, divider;
        final int textPrimary, textSecondary, textMuted;
        final int calloutBg, chartActive, chartInactive, chartGrid, chartAvgLine;
        final int tokInput, tokOutput, tokCacheRead, tokCacheWrite;
        final int shareTrack, shareFillPrimary, shareFillSecondary;
        final int warnText, warnBg, warnBorder;
        final int dangerText, dangerBg, dangerBorder;

        Palette(boolean dark) {
            this.dark = dark;
            sheetBg = dark ? 0xFF171717 : 0xFFFFFFFF;
            cardBg = dark ? 0xFF212121 : 0xFFFFFFFF;
            bentoBg = dark ? 0xFF212121 : 0xFFF5F5F7;

            pillTrackBg = dark ? 0xFF242424 : 0xFFF4F4F5;
            pillActiveBg = dark ? 0xFF323232 : 0xFFFFFFFF;
            pillActiveStroke = dark ? 0xFF3F3F42 : 0xFFE5E5E5;
            pillActiveFg = dark ? 0xFFFFFFFF : 0xFF0D0D0D;
            pillInactiveFg = dark ? 0xFF9B9B9B : 0xFF6E6E80;

            tpsBadgeBg = dark ? 0xFFFFFFFF : 0xFF0D0D0D;
            tpsBadgeFg = dark ? 0xFF171717 : 0xFFFFFFFF;

            border = dark ? 0xFF2F2F2F : 0xFFE5E5E5;
            bentoBorder = dark ? 0xFF2F2F2F : 0xFFECECEF;
            divider = dark ? 0xFF2B2B2B : 0xFFEFEFEF;

            textPrimary = dark ? 0xFFECECEC : 0xFF0D0D0D;
            textSecondary = dark ? 0xFF9B9B9B : 0xFF6E6E80;
            textMuted = dark ? 0xFF6E6E6E : 0xFF8E8E93;

            calloutBg = dark ? 0xFF2B2B2B : 0xFFF4F4F5;
            chartActive = dark ? 0xFFECECEC : 0xFF0D0D0D;
            chartInactive = dark ? 0xFF3A3A3D : 0xFFE4E4E7;
            chartGrid = dark ? 0xFF2A2A2A : 0xFFEFEFEF;
            chartAvgLine = dark ? 0xFF6E6E73 : 0xFFA1A1AA;

            // Non-green 4-series token breakdown palette
            tokInput = dark ? 0xFFE4E4E7 : 0xFF18181B;
            tokOutput = dark ? 0xFF60A5FA : 0xFF2563EB;
            tokCacheRead = dark ? 0xFF818CF8 : 0xFF6366F1;
            tokCacheWrite = dark ? 0xFFF59E0B : 0xFFD97706;

            shareTrack = dark ? 0xFF2C2C2E : 0xFFEFEFF1;
            shareFillPrimary = dark ? 0xFF60A5FA : 0xFF2563EB;
            shareFillSecondary = dark ? 0xFFE4E4E7 : 0xFF18181B;

            warnText = dark ? 0xFFFBBF24 : 0xFFB54708;
            warnBg = dark ? 0xFF332611 : 0xFFFFFAEB;
            warnBorder = dark ? 0xFF4D3816 : 0xFFFDE68A;

            dangerText = dark ? 0xFFF87171 : 0xFFD92D20;
            dangerBg = dark ? 0xFF381E1E : 0xFFFEF3F2;
            dangerBorder = dark ? 0xFF542929 : 0xFFFECACA;
        }
    }

    private final Ui u;
    private final Palette p;
    private final Ui.Sheet sheet;
    private final String host;
    private final BiConsumer<String, Consumer<JSONObject>> query;
    private final LinearLayout content, ranges;
    private final TextView status;
    private final ImageView refresh;
    private UsageReport.Range range = UsageReport.Range.WEEK;
    private ChartMetric chartMetric = ChartMetric.TOKENS;
    private int breakdownTabIndex = 0;
    private long request;

    /** Build the ChatGPT-styled sheet header and persistent range controls. */
    UsagePanel(Ui ui, String host, BiConsumer<String, Consumer<JSONObject>> query) {
        u = ui;
        p = new Palette(ui.dark);
        this.host = host;
        this.query = query;

        sheet = ui.new Sheet();
        sheet.surface.setBackground(u.topRounded(p.sheetBg, 24));

        // Sticky header: Title + Host/Updated subtitle on left; Refresh + Close on right
        LinearLayout hdr = sheet.header("用量统计", null);
        hdr.removeAllViews();
        u.pad(hdr, 20, 4, 10, 10);

        LinearLayout titleCol = u.add(hdr, u.col(), 0, W, 1);
        TextView title = u.add(titleCol, u.label("用量统计", 19, p.textPrimary, true), M, W);
        ViewCompat.setAccessibilityHeading(title, true);
        u.gap(titleCol, 2);
        status = u.add(titleCol, tnum(u.label(host, 12, p.textSecondary, false)), M, W);

        refresh = u.add(hdr, iconAction("refresh", "刷新用量", p.textPrimary, () -> load(range)), 40, 40);
        u.gap(hdr, 2);
        u.add(hdr, iconAction("close", "关闭", p.textPrimary, sheet::dismiss), 40, 40);

        LinearLayout body = sheet.body;
        u.pad(body, 16, 4, 16, 20);

        ranges = u.add(body, u.row(), M, W);
        ranges.setBackground(u.card(p.pillTrackBg, 14, 0));
        u.pad(ranges, 3, 3);

        content = u.add(body, u.col(), M, W);
        u.margin(content, 0, 12, 0, 0);
    }

    /** Display the report and release the owner reference when dismissed. */
    void show(Runnable dismissed) {
        sheet.dialog.setOnDismissListener(ignored -> dismissed.run());
        sheet.show();
        load(range);
    }

    void close() { sheet.dialog.dismiss(); }

    /** Keep range tabs responsive; ignore stale replies from superseded requests. */
    private void load(UsageReport.Range selected) {
        range = selected;
        long id = ++request;
        status.setText(host);
        renderRangeTabs();
        u.enable(refresh, false);
        content.setMinimumHeight(content.getHeight());
        content.removeAllViews();
        renderLoading();
        query.accept(range.id, result -> {
            if (!sheet.dialog.isShowing() || request != id) return;
            u.enable(refresh, true);
            content.setMinimumHeight(0);
            content.removeAllViews();
            receive(result);
        });
    }

    private void renderRangeTabs() {
        ranges.removeAllViews();
        for (UsageReport.Range choice : UsageReport.Range.values()) {
            boolean active = choice == range;
            TextView tab = u.add(ranges, u.label(choice.label, 13, active ? p.pillActiveFg : p.pillInactiveFg, active),
                    0, RANGE_TAB_HEIGHT, 1);
            tab.setGravity(Gravity.CENTER);
            stylePillItem(tab, active, 11);
            tab.setOnClickListener(v -> {
                if (choice != range) {
                    u.hapticTap(v);
                    load(choice);
                }
            });
        }
    }

    /** Distinguish empty data from connection, protocol, and source errors. */
    private void receive(JSONObject result) {
        if (result == null) {
            renderError("没有收到电脑回复，请检查网络连接。");
            return;
        }
        if (!result.optBoolean("success")) {
            renderError(result.optString("error", "查询失败") + "\n请确认电脑端已更新并支持手机查看用量。");
            return;
        }
        try {
            UsageReport report = new UsageReport(result.getJSONObject("data"), range);
            String time = new SimpleDateFormat("HH:mm", Locale.ROOT).format(new Date(report.generatedAt));
            status.setText(host + " · " + time + " 更新");
            if (!report.incomplete.isEmpty()) {
                renderWarning("未能读取 " + report.incomplete + "，统计结果可能不完整。");
            }
            if (report.requests == 0) {
                renderEmpty();
                return;
            }
            renderHero(report);
            renderKpiGrid(report);
            renderInsightsStrip(report);
            if (!report.trend.isEmpty()) renderTrendCard(report);
            if (!report.hourly.isEmpty()) renderHourlyCard(report);
            renderBreakdownSection(report);
            renderFootnote();
        } catch (JSONException error) {
            renderError("用量数据格式有误：" + error.getMessage());
        }
    }

    // -------------------------------------------------------------------------
    // Hero Summary Card
    // -------------------------------------------------------------------------

    private void renderHero(UsageReport report) {
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.cardBg, 18, p.border));
        u.pad(card, 16, 16);

        // Top row: label + high-contrast monochrome TPS pill badge
        LinearLayout topRow = u.add(card, u.row(), M, W);
        u.add(topRow, u.label("Token 总量", 12.5f, p.textSecondary, true), 0, W, 1);

        Double primaryTps = report.primaryAvgTps();
        LinearLayout tpsBadge = u.add(topRow, u.row(), W, 28);
        tpsBadge.setBackground(u.pill(p.tpsBadgeBg, 0));
        tpsBadge.setGravity(Gravity.CENTER);
        u.pad(tpsBadge, 10, 0);
        u.add(tpsBadge, u.icon("fast", p.tpsBadgeFg, 13), 13, 13);
        u.gap(tpsBadge, 4);
        TextView tpsVal = u.add(tpsBadge, tnum(u.label(formatTpsBadge(primaryTps), 12.5f, p.tpsBadgeFg, true)), W, W);
        tpsVal.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));

        u.gap(card, 6);
        TextView heroTotal = u.add(card, tnum(u.label(number(report.total), 31, p.textPrimary, true)), M, W);
        heroTotal.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        heroTotal.setLetterSpacing(-0.025f);

        u.gap(card, 4);
        List<String> metaParts = new ArrayList<>();
        metaParts.add("估算费用 " + report.price);
        Double peakTps = report.primaryPeakTps();
        if (peakTps != null) metaParts.add("峰值 " + formatTpsUnit(peakTps));
        metaParts.add(number(report.requests) + " 次请求");
        u.add(card, tnum(u.text(String.join(" · ", metaParts), 12.5f, p.textSecondary, false)), M, W);

        // 4-segment stacked token composition bar
        u.gap(card, 14);
        TokenCompositionBar bar = new TokenCompositionBar(u.a, p,
                report.inputTokens, report.outputTokens, report.cacheReadTokens, report.cacheWriteTokens);
        bar.setContentDescription("输入 " + report.input + "，输出 " + report.output
                + "，缓存读取 " + report.read + "，缓存写入 " + report.write);
        u.add(card, bar, M, 8);

        // 4-column compact legend with dots + counts
        u.gap(card, 10);
        LinearLayout legend = u.add(card, u.row(), M, W);
        legendItem(legend, p.tokInput, "输入", report.input);
        legendItem(legend, p.tokOutput, "输出", report.output);
        legendItem(legend, p.tokCacheRead, "缓存读", report.read);
        legendItem(legend, p.tokCacheWrite, "缓存写", report.write);
    }

    private void legendItem(LinearLayout parent, int dotColor, String label, String value) {
        LinearLayout col = u.add(parent, u.col(), 0, W, 1);
        LinearLayout head = u.add(col, u.row(), M, W);
        View dot = u.add(head, new View(u.a), 7, 7);
        dot.setBackground(u.circle(dotColor, 0));
        u.gap(head, 5);
        u.add(head, u.label(label, 11.5f, p.textSecondary, false), 0, W, 1);
        u.gap(col, 2);
        TextView val = u.add(col, tnum(u.label(value, 12.5f, p.textPrimary, true)), M, W);
        u.pad(val, 12, 0, 0, 0);
    }

    // -------------------------------------------------------------------------
    // 2x2 KPI Bento Grid
    // -------------------------------------------------------------------------

    private void renderKpiGrid(UsageReport report) {
        u.gap(content, 12);

        // Row 1: TPS | Cache Hit Rate
        LinearLayout row1 = u.add(content, u.row(), M, W);

        String tpsTitle = report.usesGenerationTps() ? "生成速度 TPS" : "平均速度 TPS";
        String tpsMain = formatTpsUnit(report.primaryAvgTps());
        String tpsSub = buildTpsSub(report);
        kpiTile(row1, tpsTitle, tpsMain, tpsSub);

        u.gap(row1, 10);

        String cacheSub = report.cacheReadTokens > 0
                ? "节省读取 " + report.read
                : report.cacheWriteTokens > 0
                ? "缓存写入 " + report.write
                : "输入 " + report.input;
        kpiTile(row1, "缓存命中率", report.cacheRate, cacheSub);

        u.gap(content, 10);

        // Row 2: Requests & Sessions | Latency
        LinearLayout row2 = u.add(content, u.row(), M, W);

        String reqSub = buildRequestsSub(report);
        kpiTile(row2, "请求与会话", number(report.requests) + " 次", reqSub);

        u.gap(row2, 10);

        String latMain = report.avgFirstTokenMs != null
                ? formatDurationCompact(report.avgFirstTokenMs)
                : formatDurationCompact(report.avgTotalDurationMs);
        String latSub = buildLatencySub(report);
        kpiTile(row2, "响应延迟", latMain, latSub);
    }

    private String buildTpsSub(UsageReport r) {
        Double med = r.primaryMedianTps();
        Double peak = r.primaryPeakTps();
        if (med != null && peak != null) {
            return "P50 " + formatTps(med) + " · 峰值 " + formatTps(peak);
        }
        if (peak != null) return "峰值 " + formatTpsUnit(peak);
        if (med != null) return "P50 " + formatTpsUnit(med);
        if (r.usesGenerationTps() && r.avgTps != null) return "端到端 " + formatTpsUnit(r.avgTps);
        long samples = r.primaryTpsSamples();
        if (samples > 0) return number(samples) + " 个耗时样本";
        return "暂无耗时样本";
    }

    private String buildRequestsSub(UsageReport r) {
        List<String> parts = new ArrayList<>();
        parts.add("成功率 " + r.successRate);
        if (r.sessions > 0) parts.add(number(r.sessions) + " 会话");
        else if (r.activeDays > 0) parts.add(r.activeDays + " 活跃天");
        else if (r.unpricedCount > 0) parts.add(r.unpriced + " 未定价");
        return String.join(" · ", parts);
    }

    private String buildLatencySub(UsageReport r) {
        if (r.avgFirstTokenMs != null && r.avgTotalDurationMs != null) {
            return "首字 " + compactNoSpace(r.avgFirstTokenMs) + " · 均耗时 " + compactNoSpace(r.avgTotalDurationMs);
        }
        if (r.avgTotalDurationMs != null) return "平均总耗时";
        if (r.avgFirstTokenMs != null) return "平均首字延迟";
        return "均次 " + number(Math.round(r.avgTokensPerRequest)) + " tok";
    }

    private static String compactNoSpace(Double ms) {
        return formatDurationCompact(ms).replace(" s", "s");
    }

    private void kpiTile(LinearLayout parent, String title, String value, String sub) {
        LinearLayout tile = u.add(parent, u.col(), 0, W, 1);
        tile.setBackground(u.card(p.bentoBg, 14, p.bentoBorder));
        u.pad(tile, 14, 12);
        u.add(tile, u.label(title, 12, p.textSecondary, false), M, W);
        u.gap(tile, 5);
        TextView val = u.add(tile, tnum(u.label(value, 20, p.textPrimary, true)), M, W);
        val.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        val.setLetterSpacing(-0.015f);
        u.gap(tile, 4);
        u.add(tile, tnum(u.label(sub, 11.5f, p.textMuted, false)), M, W);
    }

    // -------------------------------------------------------------------------
    // Compact Activity & Efficiency Insights Strip
    // -------------------------------------------------------------------------

    private void renderInsightsStrip(UsageReport report) {
        boolean hasRich = report.activeDays > 0 || report.peakHour != null
                || report.avgCostPerRequest != null || report.fastRequests > 0
                || report.outputInputRatio != null;
        if (!hasRich) return;

        u.gap(content, 10);
        LinearLayout strip = u.add(content, u.row(), M, W);
        strip.setBackground(u.card(p.bentoBg, 14, p.bentoBorder));
        u.pad(strip, 12, 10);

        String col1Val = number(Math.round(report.avgTokensPerRequest));
        String col1Sub = report.avgCostPerRequest != null
                ? formatCost(report.avgCostPerRequest) + "/次"
                : report.outputInputRatio != null
                ? String.format(Locale.US, "出/入 %.2f", report.outputInputRatio)
                : "均输出 " + number(Math.round(report.avgOutputPerRequest));
        insightCell(strip, "均次 Token", col1Val, col1Sub);

        addVerticalDivider(strip);

        String col2Title = report.longestStreakDays > 1 ? "活跃 / 连登" : "活跃天数";
        String col2Val = report.activeDays > 0
                ? (report.longestStreakDays > 1 ? report.activeDays + " / " + report.longestStreakDays + "天" : report.activeDays + " 天")
                : "—";
        String col2Sub = report.peakBucket != null
                ? "峰值 " + report.peakBucket.label()
                : report.unpricedCount > 0 ? report.unpriced + " 未定价" : "统计周期内";
        insightCell(strip, col2Title, col2Val, col2Sub);

        addVerticalDivider(strip);

        if (report.peakHour != null) {
            insightCell(strip, "高峰时段", report.peakHour.label(),
                    number(report.peakHour.total()) + " · " + number(report.peakHour.requests()) + "次");
        } else if (report.fastRequests > 0) {
            insightCell(strip, "Fast 模式", number(report.fastRequests) + " 次",
                    formatCost(report.fastCost));
        } else {
            insightCell(strip, "平均输出", number(Math.round(report.avgOutputPerRequest)),
                    report.unpricedCount > 0 ? report.unpriced + " 未定价" : "tok/次");
        }
    }

    private void insightCell(LinearLayout parent, String label, String value, String sub) {
        LinearLayout col = u.add(parent, u.col(), 0, W, 1);
        u.pad(col, 4, 0);
        u.add(col, u.label(label, 11, p.textMuted, false), M, W);
        u.gap(col, 2);
        u.add(col, tnum(u.label(value, 14, p.textPrimary, true)), M, W);
        if (sub != null && !sub.isEmpty()) {
            u.gap(col, 1);
            u.add(col, tnum(u.label(sub, 11, p.textSecondary, false)), M, W);
        }
    }

    private void addVerticalDivider(LinearLayout parent) {
        View div = u.add(parent, new View(u.a), 1, 34);
        div.setBackgroundColor(p.divider);
        u.margin(div, 6, 0, 6, 0);
    }

    // -------------------------------------------------------------------------
    // Interactive Trend Distribution Card
    // -------------------------------------------------------------------------

    private void renderTrendCard(UsageReport report) {
        u.gap(content, 12);
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.cardBg, 16, p.border));
        u.pad(card, 14, 14);

        LinearLayout header = u.add(card, u.row(), M, W);
        u.add(header, u.label("趋势分布", 15, p.textPrimary, true), 0, W, 1);

        // 3-way mini segmented pill (Tokens / TPS / 费用)
        LinearLayout metricTabs = u.add(header, u.row(), W, W);
        metricTabs.setBackground(u.card(p.pillTrackBg, 10, 0));
        u.pad(metricTabs, 2, 2);

        // Selected bucket callout pill
        u.gap(card, 10);
        LinearLayout calloutWrap = u.add(card, u.row(), M, W);
        calloutWrap.setGravity(Gravity.END);
        TextView callout = u.add(calloutWrap, tnum(u.label("", 12, p.textPrimary, true)), W, W);
        callout.setBackground(u.card(p.calloutBg, 10, 0));
        u.pad(callout, 10, 5);

        u.gap(card, 8);

        // Custom interactive Canvas bar chart
        TrendChartView chartView = new TrendChartView(u.a, p, report.trend, report.primaryAvgTps());
        chartView.setOnSelectListener((idx, bucket) -> callout.setText(formatBucketCallout(bucket, chartMetric)));

        if (report.trend.size() <= 8) {
            u.add(card, chartView, M, TREND_CHART_HEIGHT);
        } else {
            HorizontalScrollView hsv = u.add(card, new HorizontalScrollView(u.a), M, TREND_CHART_HEIGHT);
            hsv.setHorizontalScrollBarEnabled(false);
            hsv.setFillViewport(true);
            int minW = report.trend.size() * u.dp(42);
            hsv.addView(chartView, new FrameLayout.LayoutParams(minW, u.dp(TREND_CHART_HEIGHT)));
            hsv.post(() -> hsv.scrollTo(chartView.getWidth(), 0));
        }

        // Wire metric pill buttons
        List<TextView> tabViews = new ArrayList<>();
        for (ChartMetric m : ChartMetric.values()) {
            boolean active = m == chartMetric;
            TextView tv = u.add(metricTabs, u.label(m.label, 12, active ? p.pillActiveFg : p.pillInactiveFg, active),
                    W, MINI_TAB_HEIGHT);
            tv.setGravity(Gravity.CENTER);
            u.pad(tv, 10, 0);
            stylePillItem(tv, active, 8);
            tabViews.add(tv);
            tv.setOnClickListener(v -> {
                if (chartMetric == m) return;
                u.hapticTap(v);
                chartMetric = m;
                for (int i = 0; i < ChartMetric.values().length; i++) {
                    stylePillItem(tabViews.get(i), ChartMetric.values()[i] == chartMetric, 8);
                }
                chartView.setMetric(chartMetric);
            });
        }

        // Initialize chart metric and callout
        chartView.setMetric(chartMetric);
    }

    private String formatBucketCallout(UsageReport.Bucket b, ChartMetric metric) {
        List<String> parts = new ArrayList<>();
        parts.add(b.label());
        Double tps = b.primaryTps();
        switch (metric) {
            case TPS -> {
                parts.add(tps != null ? formatTpsUnit(tps) : "无 TPS 样本");
                parts.add(number(b.tokens()) + " Tokens");
                if (b.cost() > 0) parts.add(formatCost(b.cost()));
            }
            case COST -> {
                parts.add(b.unpriced() == b.requests() && b.requests() > 0 ? "未定价" : formatCost(b.cost()));
                parts.add(number(b.tokens()) + " Tokens");
                if (tps != null) parts.add(formatTpsUnit(tps));
            }
            default -> {
                parts.add(number(b.tokens()) + " Tokens");
                if (tps != null) parts.add(formatTpsUnit(tps));
                if (b.cost() > 0) parts.add(formatCost(b.cost()));
                else if (b.requests() > 0) parts.add(number(b.requests()) + " 次");
            }
        }
        return String.join(" · ", parts);
    }

    // -------------------------------------------------------------------------
    // 24-Hour Distribution Card
    // -------------------------------------------------------------------------

    private void renderHourlyCard(UsageReport report) {
        u.gap(content, 12);
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.cardBg, 16, p.border));
        u.pad(card, 14, 14);

        LinearLayout header = u.add(card, u.row(), M, W);
        u.add(header, u.label("时段分布", 15, p.textPrimary, true), 0, W, 1);
        TextView readout = u.add(header, tnum(u.label("", 12, p.textSecondary, true)), W, W);
        readout.setBackground(u.card(p.calloutBg, 8, 0));
        u.pad(readout, 8, 4);

        u.gap(card, 10);
        int defaultHour = report.peakHour != null ? report.peakHour.hour() : 0;
        HourlyChartView hourlyView = new HourlyChartView(u.a, p, report.hourly, defaultHour);
        hourlyView.setOnSelectListener(hb -> {
            String hLabel = String.format(Locale.ROOT, "%02d:00", hb.hour());
            String text = hb.total() > 0
                    ? hLabel + " · " + number(hb.total()) + " · " + number(hb.requests()) + " 次"
                    : hLabel + " · 无记录";
            readout.setText(text);
        });
        u.add(card, hourlyView, M, HOURLY_CHART_HEIGHT);
        hourlyView.notifySelected();
    }

    // -------------------------------------------------------------------------
    // Breakdown Section (Models / Providers / Agents) + Modes
    // -------------------------------------------------------------------------

    private void renderBreakdownSection(UsageReport report) {
        u.gap(content, 16);

        LinearLayout header = u.add(content, u.row(), M, W);
        u.pad(header, 2, 0, 2, 8);
        u.add(header, u.label("用量明细", 15, p.textPrimary, true), 0, W, 1);

        LinearLayout tabs = u.add(header, u.row(), W, W);
        tabs.setBackground(u.card(p.pillTrackBg, 10, 0));
        u.pad(tabs, 2, 2);

        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.cardBg, 16, p.border));

        List<List<UsageReport.Row>> groups = Arrays.asList(report.models, report.providers, report.agents);
        String[] titles = {"模型", "供应商", "Agent"};
        if (breakdownTabIndex < 0 || breakdownTabIndex >= titles.length) breakdownTabIndex = 0;

        List<TextView> tabViews = new ArrayList<>();
        for (int i = 0; i < titles.length; i++) {
            final int idx = i;
            boolean active = idx == breakdownTabIndex;
            TextView tv = u.add(tabs, u.label(titles[i], 12, active ? p.pillActiveFg : p.pillInactiveFg, active),
                    W, MINI_TAB_HEIGHT);
            tv.setGravity(Gravity.CENTER);
            u.pad(tv, 10, 0);
            stylePillItem(tv, active, 8);
            tabViews.add(tv);
            tv.setOnClickListener(v -> {
                if (breakdownTabIndex == idx) return;
                u.hapticTap(v);
                breakdownTabIndex = idx;
                for (int n = 0; n < tabViews.size(); n++) {
                    stylePillItem(tabViews.get(n), n == breakdownTabIndex, 8);
                }
                renderBreakdownRows(card, groups.get(breakdownTabIndex), report.total);
            });
        }
        renderBreakdownRows(card, groups.get(breakdownTabIndex), report.total);

        // Mode breakdown strip if Fast mode or multiple modes exist
        if (report.fastRequests > 0 || report.modes.size() > 1) {
            renderModesStrip(report);
        }
    }

    private void renderBreakdownRows(LinearLayout card, List<UsageReport.Row> rows, long summaryTotal) {
        card.removeAllViews();
        if (rows.isEmpty()) {
            TextView empty = u.add(card, u.label("暂无该分类明细", 13, p.textMuted, false), M, W);
            empty.setGravity(Gravity.CENTER);
            u.pad(empty, 16, 20);
            return;
        }
        long maxTokens = 0;
        for (UsageReport.Row r : rows) {
            if (r.tokens() > maxTokens) maxTokens = r.tokens();
        }
        for (int i = 0; i < rows.size(); i++) {
            if (i > 0) {
                View sep = u.add(card, new View(u.a), M, 1);
                sep.setBackgroundColor(p.divider);
                u.margin(sep, 14, 0, 14, 0);
            }
            addBreakdownRow(card, rows.get(i), summaryTotal, maxTokens);
        }
    }

    private void addBreakdownRow(LinearLayout parent, UsageReport.Row row, long summaryTotal, long maxTokens) {
        LinearLayout container = u.add(parent, u.col(), M, W);
        container.setBackground(u.ripple(0, 12, 0));
        u.pad(container, 14, 12);

        // Line 1: Name left | Tokens · Cost right
        LinearLayout top = u.add(container, u.row(), M, W);
        TextView name = u.add(top, u.label(row.name(), 14, p.textPrimary, true), 0, W, 1);
        name.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        u.gap(top, 10);
        String rightMetric = number(row.tokens()) + " · " + row.priceText();
        u.add(top, tnum(u.label(rightMetric, 13.5f, p.textPrimary, true)), W, W);

        // Line 2: TPS · Requests · Cache % (or Share %)
        u.gap(container, 3);
        List<String> subParts = new ArrayList<>();
        Double tps = row.primaryTps();
        if (tps != null) subParts.add(formatTpsUnit(tps));
        subParts.add(number(row.requests()) + " 请求");
        if (row.cacheRate() > 0) subParts.add("缓存 " + formatPercentCompact(row.cacheRate()));
        else if (row.share() > 0) subParts.add("占比 " + formatPercent(row.share()));
        u.add(container, tnum(u.label(String.join(" · ", subParts), 12, p.textSecondary, false)), M, W);

        // Line 3: Sleek 4dp share bar
        u.gap(container, 8);
        float fraction = summaryTotal > 0
                ? (float) Math.min(1.0, (double) row.tokens() / summaryTotal)
                : maxTokens > 0 ? (float) Math.min(1.0, (double) row.tokens() / maxTokens) : 0f;
        float outputFraction = row.tokens() > 0 && row.output() > 0
                ? (float) Math.min(1.0, (double) row.output() / row.tokens())
                : 0f;
        ShareBarView bar = new ShareBarView(u.a, p, fraction, outputFraction, row.tokens() > 0);
        u.add(container, bar, M, 4);

        // Expandable inline detail strip (if enriched per-row fields exist)
        String expandedInfo = buildRowExpandedDetail(row);
        if (!expandedInfo.isEmpty()) {
            TextView detailStrip = u.add(container, tnum(u.text(expandedInfo, 11.5f, p.textSecondary, false)), M, W);
            detailStrip.setBackground(u.card(p.bentoBg, 8, 0));
            u.pad(detailStrip, 10, 7);
            u.margin(detailStrip, 0, 8, 0, 0);
            detailStrip.setVisibility(View.GONE);
            container.setOnClickListener(v -> {
                u.hapticTap(v);
                detailStrip.setVisibility(detailStrip.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE);
            });
        }
    }

    private String buildRowExpandedDetail(UsageReport.Row row) {
        List<String> parts = new ArrayList<>();
        if (row.hasTokenSplit()) {
            parts.add("输入 " + number(row.input()));
            parts.add("输出 " + number(row.output()));
            if (row.cacheRead() > 0) parts.add("缓存读 " + number(row.cacheRead()));
            if (row.cacheWrite() > 0) parts.add("缓存写 " + number(row.cacheWrite()));
        }
        if (row.avgFirstTokenMs() != null) parts.add("首字 " + compactNoSpace(row.avgFirstTokenMs()));
        if (row.avgTotalDurationMs() != null) parts.add("均耗时 " + compactNoSpace(row.avgTotalDurationMs()));
        Double peak = row.primaryPeakTps();
        if (peak != null) parts.add("峰值 " + formatTpsUnit(peak));
        if (row.share() > 0) parts.add("占比 " + formatPercent(row.share()));
        return String.join(" · ", parts);
    }

    private void renderModesStrip(UsageReport report) {
        if (report.modes.isEmpty()) return;
        u.gap(content, 10);
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.bentoBg, 14, p.bentoBorder));
        u.pad(card, 14, 10);

        u.add(card, u.label("模式分布", 12, p.textSecondary, true), M, W);
        u.gap(card, 6);
        LinearLayout row = u.add(card, u.row(), M, W);
        int shown = 0;
        for (UsageReport.ModeRow m : report.modes) {
            if (shown >= 3) break;
            if (shown > 0) addVerticalDivider(row);
            insightCell(row, m.displayName(),
                    number(m.requests()) + " 次 · " + formatPercentCompact(m.share()),
                    number(m.total()) + " · " + m.priceText());
            shown++;
        }
    }

    // -------------------------------------------------------------------------
    // Loading, Empty, Warning, Error & Footer States
    // -------------------------------------------------------------------------

    private void renderLoading() {
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.bentoBg, 16, p.bentoBorder));
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        u.pad(card, 20, 32);

        ProgressBar spinner = new ProgressBar(u.a);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(p.textSecondary));
        u.add(card, spinner, 28, 28);
        u.gap(card, 12);
        TextView msg = u.add(card, u.label("正在读取电脑上的用量…", 13.5f, p.textSecondary, false), W, W);
        msg.setGravity(Gravity.CENTER);
    }

    private void renderEmpty() {
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.bentoBg, 16, p.bentoBorder));
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        u.pad(card, 24, 32);

        u.add(card, u.icon("usage", p.textMuted, 28), 32, 32);
        u.gap(card, 10);
        TextView title = u.add(card, u.label("所选时间内暂无用量记录", 14.5f, p.textPrimary, true), W, W);
        title.setGravity(Gravity.CENTER);
        u.gap(card, 4);
        TextView sub = u.add(card, u.text("在电脑端发起对话后将自动汇总 Token 与速度统计。", 12.5f, p.textSecondary, false), M, W);
        sub.setGravity(Gravity.CENTER);
    }

    private void renderWarning(String message) {
        LinearLayout banner = u.add(content, u.row(), M, W);
        banner.setBackground(u.card(p.warnBg, 12, p.warnBorder));
        u.pad(banner, 12, 10);
        u.margin(banner, 0, 0, 0, 10);
        u.add(banner, u.text(message, 12.5f, p.warnText, false), M, W);
    }

    private void renderError(String reason) {
        LinearLayout card = u.add(content, u.col(), M, W);
        card.setBackground(u.card(p.dangerBg, 16, p.dangerBorder));
        u.pad(card, 16, 16);
        u.add(card, u.text(reason, 13.5f, p.dangerText, false), M, W);
        u.gap(card, 14);

        TextView retry = u.add(card, u.label("重新读取", 14, p.tpsBadgeFg, true), M, 44);
        retry.setGravity(Gravity.CENTER);
        retry.setBackground(u.ripple(p.tpsBadgeBg, 12, 0));
        retry.setOnClickListener(v -> {
            u.hapticTap(v);
            load(range);
        });
    }

    private void renderFootnote() {
        u.gap(content, 12);
        TextView note = u.add(content, u.text(
                "按电脑当地时间统计。费用按电脑默认价格估算，不含自定义单价。", 11.5f, p.textMuted, false), M, W);
        u.pad(note, 4, 2);
    }

    // -------------------------------------------------------------------------
    // Shared Small UI Helpers
    // -------------------------------------------------------------------------

    private ImageView iconAction(String glyphName, String hint, int color, Runnable onTap) {
        ImageView view = u.icon(glyphName, color, 20);
        view.setContentDescription(hint);
        view.setTooltipText(hint);
        view.setBackground(u.rippleCircle(0, 0));
        view.setOnClickListener(v -> {
            u.hapticTap(v);
            onTap.run();
        });
        return view;
    }

    private void stylePillItem(TextView view, boolean active, int radiusDp) {
        view.setSelected(active);
        view.setBackground(u.ripple(active ? p.pillActiveBg : 0, radiusDp, active ? p.pillActiveStroke : 0));
        view.setTextColor(active ? p.pillActiveFg : p.pillInactiveFg);
        view.setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
    }

    private static TextView tnum(TextView v) {
        v.setFontFeatureSettings("tnum");
        return v;
    }

    // -------------------------------------------------------------------------
    // Custom Canvas Views
    // -------------------------------------------------------------------------

    /** 4-segment rounded token composition stacked bar with crisp separator gaps. */
    private static final class TokenCompositionBar extends View {
        private final Palette p;
        private final long[] values;
        private final int[] colors;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path clipPath = new Path();
        private final RectF bounds = new RectF();
        private final float gapPx, minSegPx;

        TokenCompositionBar(Context ctx, Palette p, long input, long output, long cacheRead, long cacheWrite) {
            super(ctx);
            this.p = p;
            this.values = new long[]{input, output, cacheRead, cacheWrite};
            this.colors = new int[]{p.tokInput, p.tokOutput, p.tokCacheRead, p.tokCacheWrite};
            float density = ctx.getResources().getDisplayMetrics().density;
            this.gapPx = 2f * density;
            this.minSegPx = 4f * density;
        }

        @Override protected void onDraw(Canvas canvas) {
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;

            float radius = h / 2f;
            bounds.set(0, 0, w, h);
            clipPath.reset();
            clipPath.addRoundRect(bounds, radius, radius, Path.Direction.CW);

            int saved = canvas.save();
            canvas.clipPath(clipPath);

            long sum = 0;
            int nonZero = 0;
            for (long v : values) {
                if (v > 0) {
                    sum += v;
                    nonZero++;
                }
            }
            if (sum <= 0) {
                paint.setColor(p.shareTrack);
                canvas.drawRect(bounds, paint);
                canvas.restoreToCount(saved);
                return;
            }

            float totalGap = Math.max(0, nonZero - 1) * gapPx;
            float avail = Math.max(1f, w - totalGap);
            float[] widths = new float[values.length];
            float used = 0f;
            for (int i = 0; i < values.length; i++) {
                if (values[i] <= 0) continue;
                widths[i] = Math.max(minSegPx, (float) (avail * ((double) values[i] / sum)));
                used += widths[i];
            }
            if (used > avail && used > 0) {
                float scale = avail / used;
                for (int i = 0; i < widths.length; i++) widths[i] *= scale;
            }

            // Fill background gap color first
            paint.setColor(p.cardBg);
            canvas.drawRect(bounds, paint);

            float x = 0f;
            int drawn = 0;
            for (int i = 0; i < values.length; i++) {
                if (values[i] <= 0) continue;
                float segW = (drawn == nonZero - 1) ? Math.max(0f, w - x) : widths[i];
                paint.setColor(colors[i]);
                canvas.drawRect(x, 0, x + segW, h, paint);
                x += segW + gapPx;
                drawn++;
            }
            canvas.restoreToCount(saved);
        }
    }

    /** Sleek 4dp horizontal share progress bar for breakdown rows. */
    private static final class ShareBarView extends View {
        private final Palette p;
        private final float fraction, outputFraction;
        private final boolean hasTokens;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path clipPath = new Path();
        private final RectF rect = new RectF();
        private final float minFillPx, gapPx;

        ShareBarView(Context ctx, Palette p, float fraction, float outputFraction, boolean hasTokens) {
            super(ctx);
            this.p = p;
            this.fraction = Math.max(0f, Math.min(1f, fraction));
            this.outputFraction = Math.max(0f, Math.min(1f, outputFraction));
            this.hasTokens = hasTokens;
            float d = ctx.getResources().getDisplayMetrics().density;
            this.minFillPx = 6f * d;
            this.gapPx = 1.5f * d;
        }

        @Override protected void onDraw(Canvas canvas) {
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;

            float r = h / 2f;
            rect.set(0, 0, w, h);
            paint.setColor(p.shareTrack);
            canvas.drawRoundRect(rect, r, r, paint);

            if (!hasTokens || fraction <= 0f) return;
            float fillW = Math.max(minFillPx, w * fraction);
            fillW = Math.min(w, fillW);

            int saved = canvas.save();
            clipPath.reset();
            rect.set(0, 0, fillW, h);
            clipPath.addRoundRect(rect, r, r, Path.Direction.CW);
            canvas.clipPath(clipPath);

            if (outputFraction > 0.04f && outputFraction < 0.96f && fillW > minFillPx * 3) {
                float primaryW = fillW * (1f - outputFraction);
                paint.setColor(p.shareFillPrimary);
                canvas.drawRect(0, 0, Math.max(minFillPx, primaryW), h, paint);
                paint.setColor(p.shareFillSecondary);
                canvas.drawRect(Math.max(minFillPx, primaryW) + gapPx, 0, fillW, h, paint);
            } else {
                paint.setColor(p.shareFillPrimary);
                canvas.drawRect(0, 0, fillW, h, paint);
            }
            canvas.restoreToCount(saved);
        }
    }

    /** Interactive multi-metric Canvas bar chart (Tokens / TPS / Cost) with tap selection. */
    private static final class TrendChartView extends View {
        interface OnSelectListener {
            void onSelect(int index, UsageReport.Bucket bucket);
        }

        private final Palette p;
        private final List<UsageReport.Bucket> buckets;
        private final Double overallAvgTps;
        private final Paint barPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint gridPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint avgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint labelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path barPath = new Path();
        private final RectF barRect = new RectF();
        private final float density, topRadius, minBarH, labelAreaH, topPad;
        private final int touchSlop;

        private ChartMetric metric = ChartMetric.TOKENS;
        private int selectedIndex;
        private OnSelectListener listener;
        private float downX, downY;

        TrendChartView(Context ctx, Palette p, List<UsageReport.Bucket> buckets, Double overallAvgTps) {
            super(ctx);
            this.p = p;
            this.buckets = buckets;
            this.overallAvgTps = overallAvgTps;
            this.density = ctx.getResources().getDisplayMetrics().density;
            this.topRadius = 6f * density;
            this.minBarH = 3f * density;
            this.labelAreaH = 22f * density;
            this.topPad = 8f * density;
            this.touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();

            gridPaint.setColor(p.chartGrid);
            gridPaint.setStrokeWidth(Math.max(1f, density));
            gridPaint.setStyle(Paint.Style.STROKE);

            avgPaint.setColor(p.chartAvgLine);
            avgPaint.setStrokeWidth(Math.max(1f, density));
            avgPaint.setStyle(Paint.Style.STROKE);
            avgPaint.setPathEffect(new DashPathEffect(new float[]{4f * density, 4f * density}, 0));

            labelPaint.setTextSize(11f * ctx.getResources().getDisplayMetrics().scaledDensity);
            labelPaint.setTextAlign(Paint.Align.CENTER);
            labelPaint.setFontFeatureSettings("tnum");

            this.selectedIndex = findDefaultSelection(ChartMetric.TOKENS);
        }

        void setOnSelectListener(OnSelectListener listener) {
            this.listener = listener;
        }

        void setMetric(ChartMetric next) {
            this.metric = next;
            if (selectedIndex < 0 || selectedIndex >= buckets.size() || valueOf(buckets.get(selectedIndex), next) <= 0) {
                selectedIndex = findDefaultSelection(next);
            }
            invalidate();
            if (listener != null && !buckets.isEmpty()) {
                listener.onSelect(selectedIndex, buckets.get(selectedIndex));
            }
        }

        private int findDefaultSelection(ChartMetric m) {
            for (int i = buckets.size() - 1; i >= 0; i--) {
                if (valueOf(buckets.get(i), m) > 0) return i;
            }
            return Math.max(0, buckets.size() - 1);
        }

        private static double valueOf(UsageReport.Bucket b, ChartMetric m) {
            return switch (m) {
                case TOKENS -> b.tokens();
                case TPS -> b.primaryTps() != null ? b.primaryTps() : 0d;
                case COST -> b.cost();
            };
        }

        @Override protected void onDraw(Canvas canvas) {
            int n = buckets.size();
            int w = getWidth(), h = getHeight();
            if (n == 0 || w <= 0 || h <= 0) return;

            float chartBottom = h - labelAreaH;
            float chartHeight = Math.max(1f, chartBottom - topPad);

            // 3 subtle horizontal hairline gridlines
            for (int i = 0; i <= 2; i++) {
                float y = topPad + (chartHeight * i / 2f);
                canvas.drawLine(0, y, w, y, gridPaint);
            }

            double maxVal = 0d;
            for (UsageReport.Bucket b : buckets) {
                double v = valueOf(b, metric);
                if (v > maxVal) maxVal = v;
            }
            if (metric == ChartMetric.TPS && overallAvgTps != null && overallAvgTps > maxVal) {
                maxVal = overallAvgTps;
            }

            // Optional dashed average reference line in TPS mode
            if (metric == ChartMetric.TPS && overallAvgTps != null && overallAvgTps > 0 && maxVal > 0) {
                float avgY = chartBottom - (float) (chartHeight * (overallAvgTps / maxVal));
                canvas.drawLine(0, avgY, w, avgY, avgPaint);
            }

            float colW = (float) w / n;
            float barW = Math.min(28f * density, Math.max(8f * density, colW * 0.56f));
            int labelStep = colW >= 34f * density ? 1 : n <= 16 ? 2 : n <= 32 ? 4 : 6;
            float labelY = h - 4f * density;

            for (int i = 0; i < n; i++) {
                UsageReport.Bucket b = buckets.get(i);
                float cx = colW * i + colW / 2f;
                double v = valueOf(b, metric);
                boolean selected = i == selectedIndex;

                if (v > 0 && maxVal > 0) {
                    float barH = Math.max(minBarH, (float) (chartHeight * (v / maxVal)));
                    float left = cx - barW / 2f;
                    float top = chartBottom - barH;
                    float r = Math.min(topRadius, Math.min(barW / 2f, barH));

                    barPaint.setColor(selected ? p.chartActive : p.chartInactive);
                    barRect.set(left, top, left + barW, chartBottom);
                    barPath.reset();
                    barPath.addRoundRect(barRect, new float[]{r, r, r, r, 0, 0, 0, 0}, Path.Direction.CW);
                    canvas.drawPath(barPath, barPaint);
                } else {
                    // Subtle baseline tick for zero bucket
                    barPaint.setColor(selected ? p.chartActive : p.chartGrid);
                    float tickH = 2f * density;
                    canvas.drawRect(cx - barW / 2f, chartBottom - tickH, cx + barW / 2f, chartBottom, barPaint);
                }

                boolean showLabel = selected || labelStep == 1
                        || ((i == 0 || i == n - 1 || i % labelStep == 0) && Math.abs(i - selectedIndex) >= labelStep);
                if (showLabel) {
                    labelPaint.setColor(selected ? p.textPrimary : p.textMuted);
                    labelPaint.setTypeface(Typeface.create(selected ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
                    canvas.drawText(b.label(), cx, labelY, labelPaint);
                }
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent event) {
            if (buckets.isEmpty() || getWidth() <= 0) return false;
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    downX = event.getX();
                    downY = event.getY();
                    return true;
                }
                case MotionEvent.ACTION_UP -> {
                    float dx = Math.abs(event.getX() - downX);
                    float dy = Math.abs(event.getY() - downY);
                    if (dx < touchSlop && dy < touchSlop) {
                        int idx = (int) (event.getX() / ((float) getWidth() / buckets.size()));
                        idx = Math.max(0, Math.min(buckets.size() - 1, idx));
                        if (idx != selectedIndex) {
                            selectedIndex = idx;
                            performHapticFeedback(android.view.HapticFeedbackConstants.KEYBOARD_TAP);
                            invalidate();
                            if (listener != null) listener.onSelect(idx, buckets.get(idx));
                        }
                    }
                    return true;
                }
                default -> {
                    return super.onTouchEvent(event);
                }
            }
        }
    }

    /** 24-hour activity spark-bar chart with tap-to-inspect hour readout. */
    private static final class HourlyChartView extends View {
        interface OnSelectListener {
            void onSelect(UsageReport.HourlyBucket bucket);
        }

        private final Palette p;
        private final UsageReport.HourlyBucket[] hours = new UsageReport.HourlyBucket[24];
        private final Paint barPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint labelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF barRect = new RectF();
        private final float density, radius, labelAreaH, topPad;
        private final int touchSlop;
        private int selectedHour;
        private OnSelectListener listener;
        private float downX, downY;

        HourlyChartView(Context ctx, Palette p, List<UsageReport.HourlyBucket> source, int defaultHour) {
            super(ctx);
            this.p = p;
            for (int h = 0; h < 24; h++) hours[h] = new UsageReport.HourlyBucket(h, 0, 0, 0d);
            for (UsageReport.HourlyBucket hb : source) {
                if (hb.hour() >= 0 && hb.hour() < 24) hours[hb.hour()] = hb;
            }
            this.selectedHour = Math.max(0, Math.min(23, defaultHour));
            this.density = ctx.getResources().getDisplayMetrics().density;
            this.radius = 3f * density;
            this.labelAreaH = 18f * density;
            this.topPad = 4f * density;
            this.touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();

            labelPaint.setTextSize(10.5f * ctx.getResources().getDisplayMetrics().scaledDensity);
            labelPaint.setTextAlign(Paint.Align.CENTER);
            labelPaint.setFontFeatureSettings("tnum");
        }

        void setOnSelectListener(OnSelectListener listener) {
            this.listener = listener;
        }

        void notifySelected() {
            if (listener != null) listener.onSelect(hours[selectedHour]);
        }

        @Override protected void onDraw(Canvas canvas) {
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;

            float chartBottom = h - labelAreaH;
            float chartHeight = Math.max(1f, chartBottom - topPad);
            long maxTotal = 0;
            for (UsageReport.HourlyBucket hb : hours) {
                if (hb.total() > maxTotal) maxTotal = hb.total();
            }

            float colW = w / 24f;
            float barW = Math.max(4f * density, colW * 0.58f);
            float labelY = h - 2f * density;

            for (int i = 0; i < 24; i++) {
                float cx = colW * i + colW / 2f;
                long val = hours[i].total();
                boolean selected = i == selectedHour;

                if (val > 0 && maxTotal > 0) {
                    float barH = Math.max(3f * density, (float) (chartHeight * ((double) val / maxTotal)));
                    barPaint.setColor(selected ? p.chartActive : p.chartInactive);
                    barRect.set(cx - barW / 2f, chartBottom - barH, cx + barW / 2f, chartBottom);
                    canvas.drawRoundRect(barRect, radius, radius, barPaint);
                } else {
                    barPaint.setColor(selected ? p.chartActive : p.chartGrid);
                    float tickH = 2f * density;
                    barRect.set(cx - barW / 2f, chartBottom - tickH, cx + barW / 2f, chartBottom);
                    canvas.drawRoundRect(barRect, density, density, barPaint);
                }

                if (i == 0 || i == 6 || i == 12 || i == 18 || i == 23) {
                    labelPaint.setColor(selected ? p.textPrimary : p.textMuted);
                    labelPaint.setTypeface(Typeface.create(selected ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
                    canvas.drawText(String.format(Locale.ROOT, "%02d", i), cx, labelY, labelPaint);
                }
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent event) {
            if (getWidth() <= 0) return false;
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    downX = event.getX();
                    downY = event.getY();
                    return true;
                }
                case MotionEvent.ACTION_UP -> {
                    if (Math.abs(event.getX() - downX) < touchSlop && Math.abs(event.getY() - downY) < touchSlop) {
                        int h = (int) (event.getX() / (getWidth() / 24f));
                        h = Math.max(0, Math.min(23, h));
                        if (h != selectedHour) {
                            selectedHour = h;
                            performHapticFeedback(android.view.HapticFeedbackConstants.KEYBOARD_TAP);
                            invalidate();
                            notifySelected();
                        }
                    }
                    return true;
                }
                default -> {
                    return super.onTouchEvent(event);
                }
            }
        }
    }
}
