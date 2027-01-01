package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Collections;
import java.util.List;
import java.util.stream.Collectors;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/** A message sent during a turn stays visible exactly until the desktop transcript contains it. */
public class MessageQueueTest {
    private static JSONObject user(String text, long time) {
        return obj("role", "user", "content", text, "timestamp", time);
    }

    private static JSONObject snapshot(String backend, boolean running, JSONObject... messages) {
        return obj("bundle", obj("state", obj("isStreaming", running, "backend", backend),
                "messages", new JSONArray(List.of(messages))));
    }

    private static Conversation running(String backend) {
        Conversation chat = new Conversation(obj("file", "chat.jsonl"));
        chat.snapshot(snapshot(backend, true, user("开始", 10)));
        return chat;
    }

    private static Conversation.Row send(Conversation chat, String text) {
        Conversation.Row row = chat.enqueueMessage(text, Collections.emptyList(), Collections.emptyList());
        chat.queue.accept(row, chat.running);
        return row;
    }

    private static void deliver(Conversation chat, String text, long time) {
        chat.event(obj("type", "message_start", "message", user(text, time)));
        chat.event(obj("type", "message_end", "message", user(text, time)));
    }

    private static String shown(Conversation chat) {
        return chat.queue.items().stream().map(i -> i.row().text + ":" + i.state().label).collect(Collectors.joining(","));
    }

    @Test public void showsImmediatelyAndReplacesOneByOne() {
        Conversation chat = running("pi");
        Conversation.Row first = chat.enqueueMessage("继续", Collections.emptyList(), Collections.emptyList());
        assertEquals("继续:发送中", shown(chat));
        chat.queue.accept(first, true);
        send(chat, "继续");
        assertEquals("继续:排队中,继续:排队中", shown(chat));
        deliver(chat, "继续", 20);
        assertEquals("继续:排队中", shown(chat));
        assertEquals(2, chat.rows.size());
        // A refresh still contains the first copy, which must not hide the second.
        chat.snapshot(snapshot("pi", true, user("开始", 10), user("继续", 20)));
        assertEquals("继续:排队中", shown(chat));
        chat.snapshot(snapshot("pi", true, user("开始", 10), user("继续", 20), user("继续", 30)));
        assertEquals("", shown(chat));
    }

    @Test public void olderIdenticalMessageIsNotADelivery() {
        Conversation chat = running("pi");
        send(chat, "开始");
        chat.snapshot(snapshot("pi", true, user("开始", 10)));
        assertEquals("开始:排队中", shown(chat));
    }

    @Test public void mergedDeliveryClearsEveryIncludedMessage() {
        Conversation chat = running("antigravity-acp");
        send(chat, "一");
        send(chat, "二");
        deliver(chat, "一\n二", 20);
        assertEquals("", shown(chat));
    }

    @Test public void stoppedTurnKeepsUndeliveredTextUntilTheNextTurn() {
        Conversation chat = running("pi");
        send(chat, "补充");
        chat.event(obj("type", "agent_settled"));
        chat.snapshot(snapshot("pi", false, user("开始", 10)));
        assertEquals("补充:本轮未处理", shown(chat));
        chat.event(obj("type", "agent_start"));
        assertEquals("", shown(chat));
    }

    @Test public void expandedTemplateReplacesTheTypedCommand() {
        Conversation chat = running("pi");
        send(chat, "/review");
        send(chat, "继续");
        deliver(chat, "请审查代码", 20);
        assertEquals("继续:排队中", shown(chat));
    }

    @Test public void idlePageStartingLaterDropsUnverifiableMessages() throws Exception {
        Conversation chat = running("pi");
        send(chat, "补充");
        JSONObject later = snapshot("pi", false, user("别的", 90));
        later.optJSONObject("bundle").put("history", obj("hasMore", true, "cursor", obj("position", 1)));
        chat.snapshot(later);
        assertEquals("", shown(chat));
    }

    @Test public void failureCanOnlyRestoreAnUndeliveredMessage() {
        Conversation chat = running("pi");
        Conversation.Row lost = chat.enqueueMessage("甲", Collections.emptyList(), Collections.emptyList());
        chat.event(obj("type", "agent_settled"));
        assertTrue(chat.queue.remove(lost));
        Conversation.Row seen = chat.enqueueMessage("乙", Collections.emptyList(), Collections.emptyList());
        deliver(chat, "乙", 20);
        assertFalse(chat.queue.remove(seen));
    }

    @Test public void acceptDispositionClearsHandledAndDeduplicatedImmediately() {
        Conversation chat = new Conversation(obj("file", "chat.jsonl"));
        chat.snapshot(snapshot("pi", false));

        Conversation.Row r1 = chat.enqueueMessage("/compact", Collections.emptyList(), Collections.emptyList(), "cid-h1", false);
        assertTrue(chat.queue.acceptDisposition("cid-h1", "handled", false));
        assertTrue(chat.queue.isEmpty());
        assertFalse(chat.queue.remove(r1));

        Conversation.Row r2 = chat.enqueueMessage("重复发送", Collections.emptyList(), Collections.emptyList(), "cid-d1", true);
        chat.queue.acceptDisposition(r2, "deduplicated", true);
        assertTrue(chat.queue.isEmpty());

        assertEquals("handled", MessageQueue.dispositionOf(obj("success", true, "data", obj("disposition", "handled"))));
        assertEquals("queued", MessageQueue.dispositionOf(obj("disposition", "queued")));
        assertEquals("", MessageQueue.dispositionOf(null));
    }

    @Test public void lateCommandResultAfterAgentSettledNeverSticksInWaiting() {
        Conversation chat = new Conversation(obj("file", "chat.jsonl"));
        chat.snapshot(snapshot("antigravity-acp", false));

        Conversation.Row r = chat.enqueueMessage("快速指令", Collections.emptyList(), Collections.emptyList(), "cid-fast", false);
        // Fast turn settles BEFORE command_result arrives.
        chat.event(obj("type", "agent_start"));
        chat.event(obj("type", "agent_settled"));
        // Late command_result arrives with running=false -> must NOT stick in WAITING ("已发送")!
        chat.queue.acceptDisposition("cid-fast", "queued", false);
        assertEquals(1, chat.queue.items().size());
        assertEquals(MessageQueue.State.MISSED, chat.queue.items().get(0).state());
        assertEquals(r, chat.queue.items().get(0).row());

        // Retrying resets turnEpoch so a normal idle accept works again.
        chat.queue.retry(r, 100, "cid-fast-2", false);
        chat.queue.acceptDisposition("cid-fast-2", "", false);
        assertEquals(MessageQueue.State.WAITING, chat.queue.items().get(0).state());
    }
}
