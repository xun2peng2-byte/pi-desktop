package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.List;

/**
 * What the pages see of the connection. Android cuts the socket of a frozen app, so a short
 * recovery keeps the page usable: commands wait here, unsent, until the computer is back.
 */
final class Link {
    static final int RECOVERY_MS = 8000;
    private final List<Runnable> deferred = new ArrayList<>();
    private boolean online, recovering, resumable;

    boolean online() { return online; }
    boolean recovering() { return recovering; }
    /** Connected, or expected to be back within {@link #RECOVERY_MS}. */
    boolean usable() { return online || recovering; }
    boolean idle() { return deferred.isEmpty(); }

    void connected() { online = resumable = true; }

    /** The socket is gone or unproven. Returns whether the page may stay as it is. */
    boolean interrupted() {
        online = false;
        if (resumable) recovering = true;
        return recovering;
    }

    /** The socket looks open after a return to the app, but has not answered yet. */
    void verify() { recovering = true; }

    void defer(Runnable command) { deferred.add(command); }

    /** Recovery is over, successfully or not. Deferred commands now run or report the failure. */
    void settle() {
        recovering = false;
        List<Runnable> commands = new ArrayList<>(deferred);
        deferred.clear();
        commands.forEach(Runnable::run);
    }

    /** A definite answer such as an offline computer, which must not be hidden. */
    void lost() {
        online = resumable = false;
        settle();
    }

    /** Another computer was selected. Its predecessor's commands must never reach it. */
    void reset() {
        online = recovering = resumable = false;
        deferred.clear();
    }
}
