package cn.pidesktop.remote;

import org.json.JSONObject;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Orders the sidebar: attention, running, pinned, then history by day. Excludes archived by default. */
final class SessionGroups {
    private static final int RECENT_DAYS = 7;
    private static final String[] TITLES = {"待确认", "运行中", "已置顶", "今天", "昨天", "近 7 天", "更早"};

    /** A section title, or a session when the title is null. */
    record Row(String title, JSONObject session) {}

    private SessionGroups() {}

    static boolean isPinned(JSONObject session) {
        return session != null && session.optBoolean("pinned");
    }

    static boolean isArchived(JSONObject session) {
        return session != null && session.optBoolean("archived");
    }

    static List<Row> arrange(List<JSONObject> sessions, long now, ZoneId zone) {
        return arrange(sessions, now, zone, false);
    }

    static List<Row> arrange(List<JSONObject> sessions, long now, ZoneId zone, boolean includeArchived) {
        Map<String, List<JSONObject>> groups = new LinkedHashMap<>();
        for (String title : TITLES) groups.put(title, new ArrayList<>());
        List<JSONObject> sorted = new ArrayList<>();
        for (JSONObject item : sessions) {
            if (item == null) continue;
            if (!includeArchived && isArchived(item)) continue;
            sorted.add(item);
        }
        sorted.sort(Comparator.comparingLong((JSONObject item) -> item.optLong("updatedAt")).reversed());
        LocalDate today = day(now, zone);
        for (JSONObject item : sorted) groups.get(title(item, today, zone)).add(item);
        List<Row> rows = new ArrayList<>();
        groups.forEach((title, items) -> {
            if (items.isEmpty()) return;
            rows.add(new Row(title, null));
            items.forEach(item -> rows.add(new Row(null, item)));
        });
        return rows;
    }

    private static String title(JSONObject item, LocalDate today, ZoneId zone) {
        if (item.optBoolean("attention")) return TITLES[0];
        if (item.optBoolean("running")) return TITLES[1];
        if (isPinned(item)) return TITLES[2];
        LocalDate date = day(item.optLong("updatedAt"), zone);
        // The computer's clock can be slightly ahead of the phone.
        if (!date.isBefore(today)) return TITLES[3];
        if (date.equals(today.minusDays(1))) return TITLES[4];
        return date.isAfter(today.minusDays(RECENT_DAYS)) ? TITLES[5] : TITLES[6];
    }

    private static LocalDate day(long time, ZoneId zone) { return Instant.ofEpochMilli(time).atZone(zone).toLocalDate(); }
}
