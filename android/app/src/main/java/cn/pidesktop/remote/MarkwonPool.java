package cn.pidesktop.remote;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.SpannableString;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.util.LruCache;
import android.widget.TextView;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import io.noties.markwon.Markwon;

/**
 * Per-Transcript Markwon & syntax-highlight LruCache backed by a shared single-thread executor.
 * Throttles live streaming full-block re-parses (~80ms) while appending live deltas immediately
 * so streaming never flickers, stalls, or hijacks scroll, and offloads TTS markdown stripping off UI.
 */
final class MarkwonPool {
    private static final int MAX_SYNC_CHARS = 700;
    private static final int MAX_SYNC_CODE_CHARS = 1500;
    private static final int CACHE_CHAR_BUDGET = 262_144;
    private static final int CODE_CACHE_CHAR_BUDGET = 196_608;
    private static final long STREAM_THROTTLE_MS = 48L;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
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

    private final LruCache<String, CharSequence> codeCache = new LruCache<>(CODE_CACHE_CHAR_BUDGET) {
        @Override protected int sizeOf(String key, CharSequence value) {
            return Math.max(64, key.length() + (value == null ? 0 : value.length()));
        }
    };

    private static final class ViewState {
        final AtomicInteger clearGen = new AtomicInteger();
        String renderedSource = "";
        Spanned renderedSpanned;
        String latestSource = "";
        Markwon latestParser;
        boolean latestDark;
        boolean latestStreaming;
        Runnable latestOnApplied;
        long lastParseMs;
        boolean parseInFlight;
        Runnable scheduledParse;
    }

    void evictAll() {
        cache.evictAll();
        codeCache.evictAll();
    }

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
            s.clearGen.incrementAndGet();
            if (s.scheduledParse != null) {
                view.removeCallbacks(s.scheduledParse);
                s.scheduledParse = null;
            }
            s.renderedSource = "";
            s.renderedSpanned = null;
            s.latestSource = "";
            s.latestParser = null;
            s.latestOnApplied = null;
            s.parseInFlight = false;
            s.lastParseMs = 0L;
        }
    }

    void render(TextView view, Markwon parser, boolean dark, String source, boolean table, Runnable onApplied) {
        render(view, parser, dark, source, table, false, onApplied);
    }

    void render(TextView view, Markwon parser, boolean dark, String source, boolean table, boolean streaming, Runnable onApplied) {
        ViewState state = stateOf(view);
        if (source.equals(state.renderedSource) && state.renderedSpanned != null) {
            state.latestSource = source;
            return;
        }
        String key = (dark ? "D:" : "L:") + source;
        Spanned cached = cache.get(key);
        if (cached != null) {
            cancelScheduled(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            state.renderedSource = source;
            state.renderedSpanned = cached;
            state.latestSource = source;
            state.lastParseMs = SystemClock.uptimeMillis();
            parser.setParsedMarkdown(view, cached);
            if (onApplied != null) onApplied.run();
            return;
        }

        // Non-streaming small prose without tables parses in <1ms on UI thread with zero latency.
        if (!streaming && !table && source.length() < MAX_SYNC_CHARS) {
            cancelScheduled(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            Spanned rich = parser.toMarkdown(source);
            cache.put(key, rich);
            state.renderedSource = source;
            state.renderedSpanned = rich;
            state.latestSource = source;
            state.lastParseMs = SystemClock.uptimeMillis();
            parser.setParsedMarkdown(view, rich);
            if (onApplied != null) onApplied.run();
            return;
        }

        // Zero-flicker streaming preview: preserve formatted Spanned prefix and append live delta.
        boolean incrementalAppend = state.renderedSpanned != null
                && !state.renderedSource.isEmpty()
                && source.startsWith(state.renderedSource);
        if (incrementalAppend) {
            String delta = source.substring(state.renderedSource.length());
            if (!delta.isEmpty()) {
                SpannableStringBuilder preview = new SpannableStringBuilder(state.renderedSpanned);
                preview.append(delta);
                view.setText(preview);
            }
        } else {
            // Unrelated content (or fresh block): reset generation so stale parses are ignored.
            cancelScheduled(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            if (view.length() == 0 || state.renderedSpanned == null) {
                view.setText(source);
            }
        }

        state.latestSource = source;
        state.latestParser = parser;
        state.latestDark = dark;
        state.latestStreaming = streaming;
        state.latestOnApplied = onApplied;

        if (state.parseInFlight) {
            // Let the active parse finish and immediately follow up with the newer tail.
            return;
        }

        long now = SystemClock.uptimeMillis();
        long elapsed = now - state.lastParseMs;
        if (streaming && incrementalAppend && elapsed < STREAM_THROTTLE_MS) {
            if (state.scheduledParse == null) {
                long delay = Math.max(16L, STREAM_THROTTLE_MS - elapsed);
                state.scheduledParse = () -> {
                    state.scheduledParse = null;
                    if (!state.parseInFlight && !state.latestSource.equals(state.renderedSource)) {
                        dispatchParse(view, state);
                    }
                };
                view.postDelayed(state.scheduledParse, delay);
            }
            return;
        }

        cancelScheduled(view, state);
        dispatchParse(view, state);
    }

    private void cancelScheduled(TextView view, ViewState state) {
        if (state.scheduledParse != null) {
            view.removeCallbacks(state.scheduledParse);
            state.scheduledParse = null;
        }
    }

    private void dispatchParse(TextView view, ViewState state) {
        final String parseSource = state.latestSource;
        final Markwon parser = state.latestParser;
        final boolean dark = state.latestDark;
        final boolean streaming = state.latestStreaming;
        if (parser == null || parseSource == null) return;
        final int gen = state.clearGen.get();
        final String key = (dark ? "D:" : "L:") + parseSource;
        state.parseInFlight = true;
        state.lastParseMs = SystemClock.uptimeMillis();

        EXECUTOR.execute(() -> {
            if (state.clearGen.get() != gen) return;
            Spanned rich = cache.get(key);
            if (rich == null) {
                rich = parser.toMarkdown(parseSource);
                if (!streaming) cache.put(key, rich);
            }
            if (state.clearGen.get() != gen) return;
            final Spanned parsed = rich;
            view.post(() -> {
                if (state.clearGen.get() != gen) return;
                state.parseInFlight = false;
                if (state.latestSource.equals(parseSource)) {
                    state.renderedSource = parseSource;
                    state.renderedSpanned = parsed;
                    parser.setParsedMarkdown(view, parsed);
                    if (state.latestOnApplied != null) state.latestOnApplied.run();
                } else if (state.latestSource.startsWith(parseSource)) {
                    // Apply newly parsed prefix + keep newest live tail without flicker, then schedule follow-up.
                    state.renderedSource = parseSource;
                    state.renderedSpanned = parsed;
                    String delta = state.latestSource.substring(parseSource.length());
                    SpannableStringBuilder combined = new SpannableStringBuilder(parsed);
                    combined.append(delta);
                    view.setText(combined);
                    if (state.latestOnApplied != null) state.latestOnApplied.run();
                    if (state.scheduledParse == null) {
                        long delay = Math.max(16L, STREAM_THROTTLE_MS - (SystemClock.uptimeMillis() - state.lastParseMs));
                        state.scheduledParse = () -> {
                            state.scheduledParse = null;
                            if (!state.parseInFlight && !state.latestSource.equals(state.renderedSource)) {
                                dispatchParse(view, state);
                            }
                        };
                        view.postDelayed(state.scheduledParse, delay);
                    }
                } else {
                    // Source changed completely; parse latest immediately.
                    dispatchParse(view, state);
                }
            });
        });
    }

    /** Offloads Markwon plain-text extraction for Read Aloud off the main UI thread. */
    void extractPlainTextAsync(Markwon parser, String markdown, Consumer<String> onResult) {
        if (markdown == null || markdown.isEmpty()) {
            onResult.accept("");
            return;
        }
        EXECUTOR.execute(() -> {
            String plain;
            try {
                plain = parser.toMarkdown(markdown).toString().trim();
            } catch (Exception ignored) {
                plain = markdown;
            }
            String result = plain;
            MAIN.post(() -> onResult.accept(result));
        });
    }

    private static final class CodeState {
        final AtomicInteger clearGen = new AtomicInteger();
        String key = "";
        String renderedCode = "";
        CharSequence renderedHighlighted;
        String latestKey = "";
        String latestLang = "";
        String latestCode = "";
        boolean latestStreaming;
        int synKeyword, synString, synMethod, synType, synComment;
        Runnable latestOnApplied;
        long lastParseMs;
        boolean parseInFlight;
        Runnable scheduledParse;
    }

    static void clearCodeView(TextView view) {
        if (view != null && view.getTag() instanceof CodeState s) {
            s.clearGen.incrementAndGet();
            if (s.scheduledParse != null) {
                view.removeCallbacks(s.scheduledParse);
                s.scheduledParse = null;
            }
            s.key = "";
            s.renderedCode = "";
            s.renderedHighlighted = null;
            s.latestKey = "";
            s.latestLang = "";
            s.latestCode = "";
            s.latestOnApplied = null;
            s.parseInFlight = false;
            s.lastParseMs = 0L;
        }
    }

    /** Renders cached syntax-highlighted code spans into a code block TextView. */
    void renderCode(TextView view, boolean dark, String language, String code,
                    int synKeyword, int synString, int synMethod, int synType, int synComment) {
        renderCode(view, dark, language, code, synKeyword, synString, synMethod, synType, synComment, false, null);
    }

    /** Renders cached syntax-highlighted code spans and notifies when layout height may have changed. */
    void renderCode(TextView view, boolean dark, String language, String code,
                    int synKeyword, int synString, int synMethod, int synType, int synComment,
                    Runnable onApplied) {
        renderCode(view, dark, language, code, synKeyword, synString, synMethod, synType, synComment, false, onApplied);
    }

    /**
     * Renders syntax-highlighted code spans off the UI thread during live streaming (throttled at
     * {@link #STREAM_THROTTLE_MS}) with instant plain-text incremental append preview and zero LRU thrashing.
     */
    void renderCode(TextView view, boolean dark, String language, String code,
                    int synKeyword, int synString, int synMethod, int synType, int synComment,
                    boolean streaming, Runnable onApplied) {
        String safeCode = code == null ? "" : code;
        String safeLang = language == null ? "" : language;
        String key = (dark ? "CD:" : "CL:") + safeLang + ":" + safeCode;
        CodeState state;
        Object tag = view.getTag();
        if (tag instanceof CodeState cs) {
            state = cs;
        } else {
            state = new CodeState();
            view.setTag(state);
        }
        if (key.equals(state.key) && state.renderedHighlighted != null) {
            state.latestKey = key;
            state.latestCode = safeCode;
            return;
        }

        CharSequence cached = codeCache.get(key);
        if (cached != null) {
            cancelScheduledCode(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            state.key = key;
            state.renderedCode = safeCode;
            state.renderedHighlighted = cached;
            state.latestKey = key;
            state.latestCode = safeCode;
            state.lastParseMs = SystemClock.uptimeMillis();
            if (!TextUtils.equals(view.getText(), cached) || view.getText() instanceof String) {
                view.setText(cached, TextView.BufferType.SPANNABLE);
                if (onApplied != null) onApplied.run();
            }
            return;
        }

        // Small non-streaming code blocks highlight synchronously in <0.3ms with zero latency.
        if (!streaming && safeCode.length() < MAX_SYNC_CODE_CHARS) {
            cancelScheduledCode(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            CharSequence highlighted = highlightCode(safeLang, safeCode,
                    synKeyword, synString, synMethod, synType, synComment);
            codeCache.put(key, highlighted);
            state.key = key;
            state.renderedCode = safeCode;
            state.renderedHighlighted = highlighted;
            state.latestKey = key;
            state.latestCode = safeCode;
            state.lastParseMs = SystemClock.uptimeMillis();
            if (!TextUtils.equals(view.getText(), highlighted) || view.getText() instanceof String) {
                view.setText(highlighted, TextView.BufferType.SPANNABLE);
                if (onApplied != null) onApplied.run();
            }
            return;
        }

        // Zero-flicker live preview: preserve highlighted prefix and append new raw delta immediately.
        boolean incrementalAppend = state.renderedHighlighted != null
                && !state.renderedCode.isEmpty()
                && safeCode.startsWith(state.renderedCode);
        if (incrementalAppend) {
            String delta = safeCode.substring(state.renderedCode.length());
            if (!delta.isEmpty()) {
                SpannableStringBuilder preview = new SpannableStringBuilder(state.renderedHighlighted);
                preview.append(delta);
                view.setText(preview, TextView.BufferType.SPANNABLE);
                if (onApplied != null) onApplied.run();
            }
        } else {
            cancelScheduledCode(view, state);
            state.clearGen.incrementAndGet();
            state.parseInFlight = false;
            if (!TextUtils.equals(view.getText(), safeCode)) {
                view.setText(safeCode);
                if (onApplied != null) onApplied.run();
            }
        }

        state.latestKey = key;
        state.latestLang = safeLang;
        state.latestCode = safeCode;
        state.latestStreaming = streaming;
        state.synKeyword = synKeyword;
        state.synString = synString;
        state.synMethod = synMethod;
        state.synType = synType;
        state.synComment = synComment;
        state.latestOnApplied = onApplied;

        if (state.parseInFlight) return;

        long now = SystemClock.uptimeMillis();
        long elapsed = now - state.lastParseMs;
        if (streaming && incrementalAppend && elapsed < STREAM_THROTTLE_MS) {
            if (state.scheduledParse == null) {
                long delay = Math.max(16L, STREAM_THROTTLE_MS - elapsed);
                state.scheduledParse = () -> {
                    state.scheduledParse = null;
                    if (!state.parseInFlight && !state.latestKey.equals(state.key)) {
                        dispatchCodeHighlight(view, state);
                    }
                };
                view.postDelayed(state.scheduledParse, delay);
            }
            return;
        }

        cancelScheduledCode(view, state);
        dispatchCodeHighlight(view, state);
    }

    private void cancelScheduledCode(TextView view, CodeState state) {
        if (state.scheduledParse != null) {
            view.removeCallbacks(state.scheduledParse);
            state.scheduledParse = null;
        }
    }

    private void dispatchCodeHighlight(TextView view, CodeState state) {
        final String parseKey = state.latestKey;
        final String parseLang = state.latestLang;
        final String parseCode = state.latestCode;
        final boolean streaming = state.latestStreaming;
        final int kw = state.synKeyword, str = state.synString, mth = state.synMethod,
                typ = state.synType, cmt = state.synComment;
        final int gen = state.clearGen.get();
        state.parseInFlight = true;
        state.lastParseMs = SystemClock.uptimeMillis();

        EXECUTOR.execute(() -> {
            if (state.clearGen.get() != gen) return;
            CharSequence highlighted = codeCache.get(parseKey);
            if (highlighted == null) {
                highlighted = highlightCode(parseLang, parseCode, kw, str, mth, typ, cmt);
                if (!streaming) codeCache.put(parseKey, highlighted);
            }
            if (state.clearGen.get() != gen) return;
            final CharSequence parsed = highlighted;
            view.post(() -> {
                if (state.clearGen.get() != gen) return;
                state.parseInFlight = false;
                if (state.latestKey.equals(parseKey)) {
                    state.key = parseKey;
                    state.renderedCode = parseCode;
                    state.renderedHighlighted = parsed;
                    view.setText(parsed, TextView.BufferType.SPANNABLE);
                    if (state.latestOnApplied != null) state.latestOnApplied.run();
                } else if (state.latestCode.startsWith(parseCode)) {
                    state.key = parseKey;
                    state.renderedCode = parseCode;
                    state.renderedHighlighted = parsed;
                    String delta = state.latestCode.substring(parseCode.length());
                    SpannableStringBuilder combined = new SpannableStringBuilder(parsed);
                    combined.append(delta);
                    view.setText(combined, TextView.BufferType.SPANNABLE);
                    if (state.latestOnApplied != null) state.latestOnApplied.run();
                    if (state.scheduledParse == null) {
                        long delay = Math.max(16L, STREAM_THROTTLE_MS - (SystemClock.uptimeMillis() - state.lastParseMs));
                        state.scheduledParse = () -> {
                            state.scheduledParse = null;
                            if (!state.parseInFlight && !state.latestKey.equals(state.key)) {
                                dispatchCodeHighlight(view, state);
                            }
                        };
                        view.postDelayed(state.scheduledParse, delay);
                    }
                } else {
                    dispatchCodeHighlight(view, state);
                }
            });
        });
    }

    private static CharSequence highlightCode(String language, String code,
                                              int synKeyword, int synString, int synMethod,
                                              int synType, int synComment) {
        List<MarkdownBlocks.SyntaxToken> tokens = MarkdownBlocks.highlight(language, code);
        if (tokens.isEmpty()) return code;
        SpannableString span = new SpannableString(code);
        for (MarkdownBlocks.SyntaxToken token : tokens) {
            int color = switch (token.kind()) {
                case MarkdownBlocks.SYN_KEYWORD -> synKeyword;
                case MarkdownBlocks.SYN_STRING -> synString;
                case MarkdownBlocks.SYN_COMMENT -> synComment;
                case MarkdownBlocks.SYN_TYPE -> synType;
                case MarkdownBlocks.SYN_METHOD, MarkdownBlocks.SYN_NUMBER -> synMethod;
                default -> 0;
            };
            if (color != 0) {
                span.setSpan(new ForegroundColorSpan(color), token.start(), token.end(),
                        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
        }
        return span;
    }
}
