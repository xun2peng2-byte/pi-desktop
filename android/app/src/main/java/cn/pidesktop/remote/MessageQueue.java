package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/** Messages sent during a turn, shown until the desktop transcript contains them. */
final class MessageQueue {
    enum State {
        SENDING("发送中"), WAITING("排队中"), MISSED("本轮未处理");
        final String label;
        State(String label) { this.label = label; }
    }
    /** Only desktop rows newer than {@code after}, on the desktop clock, can be this message. */
    record Item(Conversation.Row row, State state, long after) {
        Item with(State next) { return new Item(row, next, after); }
    }

    private final ArrayList<Item> items = new ArrayList<>();
    private long delivered;

    List<Item> items() { return List.copyOf(items); }
    boolean isEmpty() { return items.isEmpty(); }

    void add(Conversation.Row row, long after) { items.add(new Item(row, State.SENDING, after)); }

    /** The desktop took the message. A turn that ended meanwhile can no longer deliver it. */
    void accept(Conversation.Row row, boolean running) {
        items.replaceAll(item -> item.row == row ? item.with(running ? State.WAITING : State.MISSED) : item);
    }

    /** Returns false if the transcript already contains the message. */
    boolean remove(Conversation.Row row) { return items.removeIf(item -> item.row == row); }

    void turnEnded() {
        items.replaceAll(item -> item.state == State.WAITING ? item.with(State.MISSED) : item);
    }

    /** A new turn makes the leftovers of the previous one obsolete. */
    void turnStarted() { items.removeIf(item -> item.state == State.MISSED); }

    /** After an idle snapshot whose page starts later, delivery can no longer be checked. */
    void dropBefore(long oldest) { items.removeIf(item -> item.state != State.SENDING && item.after < oldest); }

    /** Antigravity merges all waiting messages into one. The other kernels deliver them one by one. */
    void deliver(Conversation.Row row, boolean merged) {
        if (row == null || !row.user || row.time > 0 && row.time <= delivered) return;
        int from = 0;
        boolean matched = false;
        // The kernel expands slash templates, so their delivered text differs from what was typed.
        boolean exact = items.stream().anyMatch(item -> item.row.text.equals(row.text));
        for (Iterator<Item> all = items.iterator(); all.hasNext(); ) {
            Item item = all.next();
            if (row.time > 0 && row.time <= item.after) continue;
            int at = merged ? row.text.indexOf(item.row.text, from)
                    : !matched && row.text.equals(item.row.text) ? 0 : -1;
            boolean template = at < 0 && !exact && !matched && item.row.text.startsWith("/");
            if (at < 0 && !template) continue;
            if (at >= 0) from = at + item.row.text.length();
            matched = true;
            all.remove();
        }
        if (matched) delivered = Math.max(delivered, row.time);
    }
}
