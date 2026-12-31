package cn.pidesktop.remote;

/** Decides when a local draft can be submitted without changing which turn it targets. */
final class ComposerActions {
    private ComposerActions() {}

    /** Text and attachments both count as content. Older hosts accept only text during a turn. */
    static boolean canSend(Conversation session, boolean hasText, boolean hasAttachments) {
        if (!session.ready || !session.approvals.isEmpty() || !(hasText || hasAttachments)) return false;
        return !hasAttachments || !session.running || session.steerAttachments;
    }

    /** Check the initial action again after transfer. Never silently turn a steer into a new prompt. */
    static boolean canFinishUpload(Conversation session, String action) {
        return session.fileUploads && session.running == "steer".equals(action) && canSend(session, false, true);
    }
}
