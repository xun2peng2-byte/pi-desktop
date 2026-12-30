package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;

/** Lives only in the activity. Identical session paths on two hosts never share input. */
final class Drafts {
    record Tool(String id, String name) {}
    static final class Draft {
        String text = "";
        Tool tool;
        final ArrayList<Attachment> attachments = new ArrayList<>();
        boolean pending() { return !text.isEmpty() || tool != null || !attachments.isEmpty(); }
    }

    private final Map<Wire.Host, Map<String, Draft>> byHost = new HashMap<>();

    Draft forSession(Wire.Host host, String file) {
        return byHost.computeIfAbsent(host, h -> new HashMap<>()).computeIfAbsent(file, f -> new Draft());
    }

    boolean pending() {
        return byHost.values().stream().anyMatch(sessions -> sessions.values().stream().anyMatch(Draft::pending));
    }

    void prune(Wire.Host host, String file) {
        Map<String, Draft> sessions = byHost.get(host);
        if (sessions != null && !sessions.get(file).pending()) sessions.remove(file);
    }

    void discard(Wire.Host host) {
        Map<String, Draft> sessions = byHost.remove(host);
        if (sessions != null) sessions.values().forEach(d -> d.attachments.forEach(Attachment::discard));
    }

    void clear() {
        new ArrayList<>(byHost.keySet()).forEach(this::discard);
    }
}
