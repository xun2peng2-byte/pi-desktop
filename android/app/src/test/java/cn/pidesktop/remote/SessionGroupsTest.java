package cn.pidesktop.remote;

import org.json.JSONObject;
import org.junit.Test;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;
import java.util.stream.Collectors;

import static org.junit.Assert.*;

public class SessionGroupsTest {
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");

    private static long at(int day, int hour) {
        return LocalDateTime.of(2026, 3, day, hour, 0).atZone(ZONE).toInstant().toEpochMilli();
    }

    private static JSONObject session(String file, long time, Object... extra) {
        JSONObject item = Wire.obj("file", file, "updatedAt", time);
        for (int i = 0; i < extra.length; i += 2) {
            try { item.put((String) extra[i], extra[i + 1]); } catch (Exception e) { throw new AssertionError(e); }
        }
        return item;
    }

    private static List<String> arrange(JSONObject... sessions) {
        return SessionGroups.arrange(List.of(sessions), at(20, 1), ZONE).stream()
                .map(row -> row.session() != null ? row.session().optString("file") : "#" + row.title()).collect(Collectors.toList());
    }

    @Test public void usesCalendarDaysInsteadOfElapsedHours() {
        assertEquals(List.of("#今天", "ahead", "today", "#昨天", "yesterday", "#近 7 天", "week", "#更早", "old", "unknown"),
                arrange(session("unknown", 0), session("old", at(13, 23)), session("week", at(14, 0)),
                        session("yesterday", at(19, 23)), session("today", at(20, 0)), session("ahead", at(20, 2))));
    }

    @Test public void keepsWaitingAndRunningSessionsOnTop() {
        assertEquals(List.of("#待确认", "both", "#运行中", "old-run", "#今天", "error"),
                arrange(session("error", at(20, 0), "state", "error"), session("old-run", at(1, 0), "running", true),
                        session("both", at(2, 0), "running", true, "attention", true)));
        assertEquals(List.of(), arrange());
    }
}
