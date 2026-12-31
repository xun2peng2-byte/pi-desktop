package cn.pidesktop.remote;

import android.content.Context;
import android.speech.tts.TextToSpeech;

/** Reads one reply aloud with the system voice. Created on first use. */
final class Speaker {
    private final Context context;
    private final Runnable failed;
    private TextToSpeech engine;
    private String pending;
    private boolean ready;

    Speaker(Context context, Runnable failed) {
        this.context = context.getApplicationContext();
        this.failed = failed;
    }

    /** Starts reading, or stops when something is already being read. */
    void toggle(String text) {
        if (pending != null || engine != null && engine.isSpeaking()) { stop(); return; }
        pending = text;
        if (ready) speak();
        else if (engine == null) engine = new TextToSpeech(context, status -> {
            if (engine == null) return;
            ready = status == TextToSpeech.SUCCESS;
            if (ready) { if (pending != null) speak(); }
            else { close(); failed.run(); }
        });
    }

    private void speak() {
        String text = pending;
        pending = null;
        int limit = TextToSpeech.getMaxSpeechInputLength() - 1;
        for (int from = 0; from < text.length(); from += limit) {
            int result = engine.speak(text.substring(from, Math.min(text.length(), from + limit)),
                    TextToSpeech.QUEUE_ADD, null, "reply");
            if (result == TextToSpeech.ERROR) { stop(); failed.run(); return; }
        }
    }

    void stop() {
        pending = null;
        if (engine != null) engine.stop();
    }

    void close() {
        stop();
        if (engine != null) engine.shutdown();
        engine = null;
        ready = false;
    }
}
