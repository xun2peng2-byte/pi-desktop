package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class RemoteComposerTest {
    private static final class Roster extends HostRoster {
        boolean fail;
        @Override void save() throws Exception {
            if (fail) throw new java.io.IOException();
        }
    }

    private Wire.Host host(String suffix) throws Exception {
        return new Wire.Host(Wire.obj("relayUrl", "wss://example.org/relay", "hostName", "Desktop",
                "sessionId", "test-session-id-12345678" + suffix, "secret", Wire.encode(new byte[32]),
                "note", "not supplied by the host", "lastConnected", 987654), false);
    }

    @Test public void editAnotherHostAndRestoreWithoutChangingSelection() throws Exception {
        Roster roster = new Roster();
        Wire.Host other = roster.select(host("a")), active = roster.select(host("b"));
        assertEquals("", other.note);
        assertEquals(0, other.lastConnected);
        roster.edit(other, " A ", "用途");
        assertSame(active, roster.active);
        assertEquals("Desktop", other.original);
        assertEquals("A", other.name);
        assertSame(other, roster.select(host("a")));
        assertEquals(2, roster.hosts.size());
        assertEquals("用途", other.note);
        roster.select(active);
        Roster restored = new Roster();
        restored.restore(roster.snapshot());
        assertEquals(active.device, restored.active.device);
        assertEquals(other.device, restored.hosts.get(0).device);
        restored.remove(restored.active);
        Roster afterRemoval = new Roster();
        afterRemoval.restore(restored.snapshot());
        assertNull(afterRemoval.active);
        assertEquals("A", afterRemoval.hosts.get(0).name);
        afterRemoval.remove(afterRemoval.hosts.get(0));
        assertTrue(afterRemoval.hosts.isEmpty());
    }

    @Test public void legacyAndFailedWritesKeepIdentityAndSelection() throws Exception {
        JSONObject legacy = host("a").saved();
        legacy.remove("original");
        legacy.put("hostName", "旧名称");
        Roster r = new Roster();
        r.restore(new JSONArray().put(legacy));
        Wire.Host first = r.active;
        assertEquals("", first.original);
        assertSame(first, r.select(host("a")));
        assertEquals("Desktop", first.original);
        assertThrows(IllegalArgumentException.class, () -> r.edit(first, "  ", ""));
        r.fail = true;
        assertThrows(java.io.IOException.class, () -> r.edit(first, "新名称", "1"));
        assertThrows(java.io.IOException.class, () -> r.remove(first));
        assertThrows(java.io.IOException.class, () -> r.select(host("b")));
        assertEquals(1, r.hosts.size());
        assertSame(first, r.active);
        assertEquals("旧名称", first.name);
        assertEquals("", first.note);
    }

    @Test public void draftsBelongToHostAndSessionEvenWhenAliasesMatch() throws Exception {
        Wire.Host a = host("a"), b = host("b");
        Drafts drafts = new Drafts();
        Drafts.Draft input = drafts.forSession(a, "same");
        input.text = "text";
        input.tool = new Drafts.Tool("id", "pdf");
        input.attachments.add(new Attachment("file", null, 7, "", "image", null));
        assertFalse(drafts.forSession(a, "other").pending());
        assertFalse(drafts.forSession(b, "same").pending());
        drafts.discard(b);
        assertSame(input, drafts.forSession(a, "same"));
        assertEquals(1, input.attachments.size());
        assertEquals("pdf", input.tool.name());
        drafts.discard(a);
        assertFalse(drafts.pending());
    }

    @Test public void draftFollowsThePendingSession() throws Exception {
        Wire.Host a = host("a");
        Drafts drafts = new Drafts();
        String failed = Conversation.pending("/p").file, retry = Conversation.pending("/p").file;
        Drafts.Draft input = drafts.forSession(a, failed);
        input.text = "text";
        drafts.resume(a, retry);
        assertSame(input, drafts.forSession(a, retry));
        drafts.move(a, retry, "created");
        assertSame(input, drafts.forSession(a, "created"));
        assertFalse(drafts.forSession(a, retry).pending());
        drafts.move(a, "missing", "created");
        assertSame(input, drafts.forSession(a, "created"));
    }

    @Test public void planEventsAndLegacyCapabilityDetection() {
        Conversation c = new Conversation(Wire.obj("file", "sample"));
        c.snapshot(Wire.obj("bundle", Wire.obj("state", Wire.obj("planMode", false)), "composerTools", true));
        assertTrue(c.composerTools);
        assertTrue(c.planSupported);
        c.event(Wire.obj("type", "plan_mode", "enabled", true));
        assertTrue(c.planMode);
        c.snapshot(Wire.obj("bundle", Wire.obj("state", new JSONObject())));
        assertFalse(c.planMode);
        assertFalse(c.planSupported);
        assertFalse(c.composerTools);
    }
}
