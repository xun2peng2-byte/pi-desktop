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

/** Orders the sidebar: sessions that need the user, running ones, then history by day. */
final class SessionGroups {
    private static final int RECENT_DAYS = 7;
    private static final String[] TITLES = {"待确认", "运行中", "今天", "昨天", "近 7 天", "更早"};

    /** A section title, or a session when the title is null. */
    record Row(String title, JSONObject session) {}

    private SessionGroups() {}

    static List<Row> arrange(List<JSONObject> sessions, long now, ZoneId zone) {
        Map<String, List<JSONObject>> groups = new LinkedHashMap<>();
        for (String title : TITLES) groups.put(title, new ArrayList<>());
        List<JSONObject> sorted = new ArrayList<>(sessions);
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
        LocalDate date = day(item.optLong("updatedAt"), zone);
        // The computer's clock can be slightly ahead of the phone.
        if (!date.isBefore(today)) return TITLES[2];
        if (date.equals(today.minusDays(1))) return TITLES[3];
        return date.isAfter(today.minusDays(RECENT_DAYS)) ? TITLES[4] : TITLES[5];
    }

    private static LocalDate day(long time, ZoneId zone) { return Instant.ofEpochMilli(time).atZone(zone).toLocalDate(); }
}
