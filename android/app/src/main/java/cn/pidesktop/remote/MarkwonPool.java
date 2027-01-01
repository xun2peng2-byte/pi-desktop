package cn.pidesktop.remote;

import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.util.LruCache;
import android.widget.TextView;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

import io.noties.markwon.Markwon;

/**
 * Per-Transcript Markwon LruCache backed by a shared single-thread latest-wins executor.
 * Scoping the Spanned cache to each Transcript prevents leaking Chat/Activity references or
 * dispatching LinkSpans to a previously opened chat's working directory.
 */
final class MarkwonPool {
    private static final int MAX_SYNC_CHARS = 700;
    private static final int CACHE_CHAR_BUDGET = 262_144;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "pi-markwon");
        t.setDaemon(true);
        t.setPriority(Thread.NORM_PRIORITY);
        return t;
    });

    private final LruCache<String, Spanned> cache = new LruCache<>(CACHE_CHAR_BUDGET) {
        @Override protected int sizeOf(String key, Spanned value) {
            return Math.max(64, key.length() + (value == null ? 0 : value.length()));
        }
    };

    private static final class ViewState {
        final AtomicInteger gen = new AtomicInteger();
        String renderedSource = "";
        Spanned renderedSpanned;
    }

    void evictAll() { cache.evictAll(); }

    private static ViewState stateOf(TextView view) {
        Object tag = view.getTag();
        if (tag instanceof ViewState s) return s;
        ViewState s = new ViewState();
        view.setTag(s);
        return s;
    }

    static void clearView(TextView view) {
        if (view == null) return;
        Object tag = view.getTag();
        if (tag instanceof ViewState s) {
            s.gen.incrementAndGet();
            s.renderedSource = "";
            s.renderedSpanned = null;
        }
    }

    void render(TextView view, Markwon parser, boolean dark, String source, boolean table, Runnable onApplied) {
        ViewState state = stateOf(view);
        if (source.equals(state.renderedSource) && state.renderedSpanned != null) return;
        String key = (dark ? "D:" : "L:") + source;
        Spanned cached = cache.get(key);
        if (cached != null) {
            state.gen.incrementAndGet();
            state.renderedSource = source;
            state.renderedSpanned = cached;
            parser.setParsedMarkdown(view, cached);
            return;
        }
        // Small prose without tables parses in <1ms on UI thread with zero latency.
        if (!table && source.length() < MAX_SYNC_CHARS) {
            state.gen.incrementAndGet();
            Spanned rich = parser.toMarkdown(source);
            cache.put(key, rich);
            state.renderedSource = source;
            state.renderedSpanned = rich;
            parser.setParsedMarkdown(view, rich);
            return;
        }
        // Zero-flicker streaming: keep existing formatted Spanned and append only the new delta
        // until the async parse completes (never revert formatted text back to raw **markdown**).
        if (state.renderedSpanned != null && !state.renderedSource.isEmpty()
                && source.startsWith(state.renderedSource)) {
            String delta = source.substring(state.renderedSource.length());
            if (!delta.isEmpty()) {
                SpannableStringBuilder preview = new SpannableStringBuilder(state.renderedSpanned);
                preview.append(delta);
                view.setText(preview);
            }
        } else if (view.length() == 0 || state.renderedSpanned == null) {
            view.setText(source);
        }
        final int ticket = state.gen.incrementAndGet();
        EXECUTOR.execute(() -> {
            if (state.gen.get() != ticket) return; // Latest-wins conflation: skip obsolete frames!
            Spanned rich = parser.toMarkdown(source);
            cache.put(key, rich);
            if (state.gen.get() != ticket) return;
            view.post(() -> {
                if (state.gen.get() != ticket) return;
                state.renderedSource = source;
                state.renderedSpanned = rich;
                parser.setParsedMarkdown(view, rich);
                if (onApplied != null) onApplied.run();
            });
        });
    }
}
