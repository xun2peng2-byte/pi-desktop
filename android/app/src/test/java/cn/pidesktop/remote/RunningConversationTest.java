package cn.pidesktop.remote;

import org.json.JSONObject;
import org.junit.Test;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/** Regressions for compact previews, running drafts and upload completion during a turn change. */
public class RunningConversationTest {
    /** Create a running conversation using the same capability fields as a desktop snapshot. */
    private Conversation running() {
        Conversation chat = new Conversation(obj("file", "chat.jsonl"));
        chat.snapshot(obj("bundle", obj("state", obj("isStreaming", true)),
                "fileUploads", true, "steerAttachments", true));
        return chat;
    }

    /** Text, attachment-only and mixed drafts are valid, but approvals still block submission. */
    @Test public void runningAcceptsAttachmentsAndText() {
        Conversation chat = running();
        assertFalse(ComposerActions.canSend(chat, false, false));
        assertTrue(ComposerActions.canSend(chat, true, false));
        assertTrue(ComposerActions.canSend(chat, false, true));
        assertTrue(ComposerActions.canSend(chat, true, true));
        assertTrue(ComposerActions.canFinishUpload(chat, "steer"));
        assertFalse(ComposerActions.canFinishUpload(chat, "prompt"));
        chat.event(obj("type", "extension_ui_request", "id", "ask", "method", "confirm"));
        assertFalse(ComposerActions.canSend(chat, true, true));
        assertFalse(ComposerActions.canFinishUpload(chat, "steer"));
    }

    /** Reconnecting to an older desktop must drop stale capabilities and keep the draft local. */
    @Test public void olderDesktopAllowsOnlyTextUntilIdle() {
        Conversation chat = running();
        chat.snapshot(obj("bundle", obj("state", obj("isStreaming", true)), "fileUploads", true));
        assertTrue(ComposerActions.canSend(chat, true, false));
        assertFalse(ComposerActions.canSend(chat, true, true));
        chat.event(obj("type", "agent_settled"));
        assertTrue(ComposerActions.canSend(chat, false, true));
    }

    /** Transfer completion cannot change which kind of message was requested. */
    @Test public void uploadMustStillMatchTurn() {
        Conversation chat = running();
        chat.event(obj("type", "agent_end"));
        assertFalse(ComposerActions.canFinishUpload(chat, "steer"));
        assertTrue(ComposerActions.canFinishUpload(chat, "prompt"));
        chat.event(obj("type", "agent_start"));
        assertFalse(ComposerActions.canFinishUpload(chat, "prompt"));
        chat.snapshot(obj("error", "lost"));
        assertFalse(ComposerActions.canFinishUpload(chat, "steer"));
    }

    /** Preview text never contains output or alters the original command. */
    @Test public void summaryIsASingleCommandLine() {
        String shell = "git status\n\tgit log --oneline";
        JSONObject entry = obj("command", shell, "output", "log\nmore log");
        Conversation.Step step = Conversation.Step.from(obj("ref", "git"));
        assertEquals("$ git status git log --oneline", CommandPanel.preview(step, entry));
        assertEquals(shell, entry.optString("command"));
        assertEquals(step.label(), CommandPanel.preview(step, null));
        Conversation.Step screenshot = Conversation.Step.from(obj("label", "浏览器截图"));
        assertEquals("浏览器截图", CommandPanel.preview(screenshot, entry));
    }
}
