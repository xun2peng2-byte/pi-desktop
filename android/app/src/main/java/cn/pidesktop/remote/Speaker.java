package cn.pidesktop.remote;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.concurrent.atomic.AtomicLong;

/** Reads one reply aloud with the system voice. Created on first use, with main-thread state callbacks. */
final class Speaker {
    interface Listener {
        void onSpeakingChanged(boolean speaking, String activeKey);
    }

    private final Context context;
    private final Runnable failed;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicLong sessionGen = new AtomicLong();
    private TextToSpeech engine;
    private Listener listener;
    private String pending;
    private String activeKey = "";
    private String lastUtteranceId = "";
    private boolean ready;
    private boolean speaking;

    Speaker(Context context, Runnable failed) {
        this.context = context.getApplicationContext();
        this.failed = failed;
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    boolean isSpeaking() {
        return speaking || pending != null;
    }

    boolean isSpeaking(String key) {
        return isSpeaking() && key != null && key.equals(activeKey);
    }

    String activeKey() {
        return isSpeaking() ? activeKey : "";
    }

    /** Starts reading, or stops when something is already being read. */
    void toggle(String text) {
        toggle("", text);
    }

    /**
     * Starts reading the identified message, stops if that same message is currently speaking,
     * or switches smoothly when a different message is tapped.
     */
    void toggle(String key, String text) {
        String normalizedKey = key == null ? "" : key;
        if (isSpeaking() && (normalizedKey.isEmpty() || normalizedKey.equals(activeKey))) {
            stop();
            return;
        }
        start(normalizedKey, text);
    }

    void start(String key, String text) {
        String content = text == null ? "" : text.trim();
        if (content.isEmpty()) {
            stop();
            return;
        }
        if (engine != null) engine.stop();
        sessionGen.incrementAndGet();
        activeKey = key == null ? "" : key;
        pending = content;
        setSpeaking(true);
        if (ready && engine != null) {
            speak();
        } else if (engine == null) {
            engine = new TextToSpeech(context, status -> main.post(() -> {
                if (engine == null) return;
                ready = status == TextToSpeech.SUCCESS;
                if (ready) {
                    attachProgressListener();
                    if (pending != null) speak();
                } else {
                    close();
                    failed.run();
                }
            }));
        }
    }

    private void attachProgressListener() {
        if (engine == null) return;
        engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String utteranceId) {
                // Already marked speaking on start().
            }

            @Override public void onDone(String utteranceId) {
                main.post(() -> {
                    if (utteranceId != null && utteranceId.equals(lastUtteranceId)) {
                        activeKey = "";
                        lastUtteranceId = "";
                        setSpeaking(false);
                    }
                });
            }

            @Override public void onError(String utteranceId) {
                onError(utteranceId, TextToSpeech.ERROR);
            }

            @Override public void onError(String utteranceId, int errorCode) {
                main.post(() -> {
                    if (utteranceId != null && utteranceId.startsWith("reply-" + sessionGen.get() + "-")) {
                        stop();
                        failed.run();
                    }
                });
            }

            @Override public void onStop(String utteranceId, boolean interrupted) {
                main.post(() -> {
                    if (!interrupted && utteranceId != null && utteranceId.equals(lastUtteranceId)) {
                        activeKey = "";
                        lastUtteranceId = "";
                        setSpeaking(false);
                    }
                });
            }
        });
    }

    private void speak() {
        String text = pending;
        pending = null;
        if (text == null || text.isEmpty() || engine == null) {
            setSpeaking(false);
            return;
        }
        long gen = sessionGen.get();
        int limit = Math.max(256, TextToSpeech.getMaxSpeechInputLength() - 1);
        int chunkIndex = 0;
        String finalId = "";
        for (int from = 0; from < text.length(); from += limit) {
            String uid = "reply-" + gen + "-" + chunkIndex;
            int mode = chunkIndex == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
            int result = engine.speak(text.substring(from, Math.min(text.length(), from + limit)), mode, null, uid);
            if (result == TextToSpeech.ERROR) {
                stop();
                failed.run();
                return;
            }
            finalId = uid;
            chunkIndex++;
        }
        lastUtteranceId = finalId;
        if (chunkIndex == 0) {
            activeKey = "";
            setSpeaking(false);
        }
    }

    private void setSpeaking(boolean next) {
        if (speaking == next && !next) return;
        speaking = next;
        Listener l = listener;
        if (l != null) l.onSpeakingChanged(speaking, speaking ? activeKey : "");
    }

    void stop() {
        boolean wasActive = speaking || pending != null || !activeKey.isEmpty();
        sessionGen.incrementAndGet();
        pending = null;
        activeKey = "";
        lastUtteranceId = "";
        if (engine != null) engine.stop();
        speaking = false;
        if (wasActive && listener != null) {
            listener.onSpeakingChanged(false, "");
        }
    }

    void close() {
        listener = null;
        stop();
        if (engine != null) engine.shutdown();
        engine = null;
        ready = false;
    }
}
