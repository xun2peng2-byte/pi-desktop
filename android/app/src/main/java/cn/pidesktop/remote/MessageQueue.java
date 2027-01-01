package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/** Messages sent optimistically (idle turns or mid-turn steers), shown until the desktop transcript contains them. */
final class MessageQueue {
    enum State {
        SENDING("发送中"), WAITING("排队中"), MISSED("本轮未处理"), FAILED("发送失败");
        final String label;
        State(String label) { this.label = label; }
    }

    /** Only desktop rows newer than {@code after}, on the desktop clock, can be this message. */
    record Item(Conversation.Row row, State state, long after, String clientMsgId, boolean steer, String error) {
        Item(Conversation.Row row, State state, long after) {
            this(row, state, after, row == null ? "" : row.clientMsgId, true, "");
        }
        Item with(State next) { return new Item(row, next, after, clientMsgId, steer, next == State.FAILED ? error : ""); }
        Item failed(String reason) { return new Item(row, State.FAILED, after, clientMsgId, steer, reason == null ? "" : reason); }
        Item retrying(long nextAfter, String nextClientMsgId, boolean nextSteer) {
            return new Item(row, State.SENDING, nextAfter, nextClientMsgId == null ? "" : nextClientMsgId, nextSteer, "");
        }

        String displayLabel(boolean interruptSteer) {
            return switch (state) {
                case SENDING -> "发送中…";
                case WAITING -> !steer ? "已发送" : interruptSteer ? "将中断并继续" : "排队中";
                case MISSED -> "本轮未处理";
                case FAILED -> error.isEmpty() ? "发送失败" : "发送失败 · " + error;
            };
        }
    }

    private final ArrayList<Item> items = new ArrayList<>();
    private long delivered;

    List<Item> items() { return List.copyOf(items); }
    boolean isEmpty() { return items.isEmpty(); }
    boolean hasActive() { return items.stream().anyMatch(i -> i.state == State.SENDING || i.state == State.WAITING); }

    void add(Conversation.Row row, long after) {
        items.add(new Item(row, State.SENDING, after, row.clientMsgId, true, ""));
    }

    void add(Conversation.Row row, long after, String clientMsgId, boolean steer) {
        items.add(new Item(row, State.SENDING, after, clientMsgId == null ? "" : clientMsgId, steer, ""));
    }

    /** The desktop took the message. A turn that ended meanwhile can no longer deliver a steer. */
    void accept(Conversation.Row row, boolean running) {
        items.replaceAll(item -> item.row == row
                ? item.with((running || !item.steer) ? State.WAITING : State.MISSED) : item);
    }

    void fail(Conversation.Row row, String reason) {
        items.replaceAll(item -> item.row == row ? item.failed(reason) : item);
    }

    void retry(Conversation.Row row, long after) {
        items.replaceAll(item -> item.row == row ? item.retrying(after, item.clientMsgId, item.steer) : item);
    }

    void retry(Conversation.Row row, long after, String nextClientMsgId, boolean nextSteer) {
        items.replaceAll(item -> item.row == row ? item.retrying(after, nextClientMsgId, nextSteer) : item);
    }

    /** Returns false if the transcript already contains the message. */
    boolean remove(Conversation.Row row) { return items.removeIf(item -> item.row == row); }

    void turnEnded() {
        items.replaceAll(item -> item.state == State.WAITING ? item.with(State.MISSED) : item);
    }

    /** A new turn makes the leftovers of the previous one obsolete. */
    void turnStarted() { items.removeIf(item -> item.state == State.MISSED); }

    /** After an idle snapshot whose page starts later, delivery can no longer be checked. */
    void dropBefore(long oldest) { items.removeIf(item -> item.state != State.SENDING && item.state != State.FAILED && item.after < oldest); }

    /** Antigravity merges all waiting messages into one. The other kernels deliver them one by one. */
    void deliver(Conversation.Row row, boolean merged) {
        if (row == null || !row.user) return;
        boolean idMatched = false;
        // Deterministic match by clientMsgId when protocol v3 echoes it.
        if (!row.clientMsgId.isEmpty()) {
            for (Iterator<Item> all = items.iterator(); all.hasNext(); ) {
                Item item = all.next();
                if (row.clientMsgId.equals(item.clientMsgId)) {
                    all.remove();
                    idMatched = true;
                }
            }
            // For non-merging kernels (or when queue is now empty), deterministic ID match is complete.
            if (idMatched && (!merged || items.isEmpty())) {
                if (row.time > 0) delivered = Math.max(delivered, row.time);
                return;
            }
        }
        if (row.time > 0 && row.time <= delivered) {
            if (idMatched) delivered = Math.max(delivered, row.time);
            return;
        }
        int from = 0;
        boolean matched = false;
        // The kernel expands slash templates, so their delivered text differs from what was typed.
        boolean exact = !row.text.isEmpty() && items.stream().anyMatch(item -> !item.row.text.isEmpty() && item.row.text.equals(row.text));
        for (Iterator<Item> all = items.iterator(); all.hasNext(); ) {
            Item item = all.next();
            if (item.state == State.FAILED) continue;
            if (row.time > 0 && row.time <= item.after) continue;
            if (item.row.text.isEmpty()) {
                // Never match empty-text attachment-only sends via String.indexOf("", from).
                boolean itemHasMedia = !item.row.pictures.isEmpty() || !item.row.attachments.isEmpty();
                boolean rowHasMedia = !row.pictures.isEmpty() || !row.attachments.isEmpty();
                if (!matched && itemHasMedia && rowHasMedia && (merged || row.text.isEmpty())) {
                    matched = true;
                    all.remove();
                }
                continue;
            }
            int at = merged ? row.text.indexOf(item.row.text, from)
                    : !matched && row.text.equals(item.row.text) ? 0 : -1;
            boolean template = at < 0 && !exact && !matched && item.row.text.startsWith("/");
            if (at < 0 && !template) continue;
            if (at >= 0) from = at + item.row.text.length();
            matched = true;
            all.remove();
        }
        if ((idMatched || matched) && row.time > 0) delivered = Math.max(delivered, row.time);
    }
}
