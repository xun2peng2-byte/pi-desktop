package cn.pidesktop.remote;

import android.graphics.Bitmap;
import android.util.LruCache;
import android.view.Gravity;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Future;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.*;
import static cn.pidesktop.remote.Wire.obj;

/** Conversation-local previews. Off-screen rows do not start network or decode work. */
final class RemoteFiles {
    private final MainActivity a;
    private final Conversation data;
    private final Ui u;
    private final LruCache<String, RemoteFile> cache = new LruCache<>(3 * 1024 * 1024) {
        @Override protected int sizeOf(String path, RemoteFile file) { return file.content.length() + 256; }
    };
    private final LruCache<String, Bitmap> bitmapCache = new LruCache<>(8 * 1024 * 1024) {
        @Override protected int sizeOf(String key, Bitmap bmp) { return Math.max(1024, bmp.getAllocationByteCount()); }
    };
    private final Map<String, ArrayList<Thumbnail>> queued = new LinkedHashMap<>();
    private final Map<String, ArrayList<Thumbnail>> loading = new LinkedHashMap<>();
    private FileSheet sheet;
    private boolean disposed;

    RemoteFiles(MainActivity activity, Conversation conversation) {
        a = activity;
        data = conversation;
        u = a.ui;
    }

    void resize() { if (sheet != null) sheet.resize(); }

    void dispose() {
        disposed = true;
        if (sheet != null) sheet.dismiss();
        cache.evictAll();
        bitmapCache.evictAll();
        queued.clear();
        loading.clear();
    }

    private void read(String path, Consumer<JSONObject> callback) {
        a.fileCommand(obj("type", "read_file", "file", data.file, "path", path), callback);
    }

    private FileSheet show(String path) {
        a.dismissKeyboard();
        if (sheet != null) sheet.dismiss();
        sheet = new FileSheet(a, data.file, RemoteFile.absolute(data.cwd, path), closed -> {
            if (sheet == closed) sheet = null;
        });
        return sheet;
    }

    void open(String path) {
        FileSheet target = show(path);
        read(path, result -> {
            if (disposed || target != sheet) return;
            JSONObject info = result == null ? null : result.optJSONObject("data");
            if (info == null) {
                String reason = result == null ? "无法连接电脑，请稍后再试" : result.optString("error", "无法读取文件");
                target.fail(reason, () -> open(path));
            } else {
                target.display(new RemoteFile(info, data.cwd), null);
            }
        });
    }

    void attach(LinearLayout body, Conversation.Picture picture, boolean user, Runnable resized) {
        if (user) {
            attachUserThumb(body, picture, resized);
            return;
        }
        Thumbnail view = u.add(body, new Thumbnail(picture, false, resized), M, W);
        u.margin(view, 0, 10, 0, 2);
    }

    /** Attaches a crisp 64dp 12dp-radius photo thumbnail into a horizontal strip above user bubbles. */
    void attachUserThumb(LinearLayout strip, Conversation.Picture picture, Runnable resized) {
        Thumbnail view = u.add(strip, new Thumbnail(picture, true, resized), 64, 64);
        if (strip.getChildCount() > 1) u.margin(view, 6, 0, 0, 0);
    }

    private void pump() {
        while (!queued.isEmpty() && loading.size() < 2) {
            String path = queued.keySet().iterator().next();
            loading.put(path, queued.remove(path));
            read(path, response -> {
                if (disposed) return;
                ArrayList<Thumbnail> listeners = loading.remove(path);
                JSONObject info = response == null ? null : response.optJSONObject("data");
                RemoteFile file = info == null ? null : new RemoteFile(info, data.cwd);
                if (file != null && file.hasPreview()) cache.put(path, file);
                for (Thumbnail listener : listeners) listener.display(file);
                pump();
            });
        }
    }

    private final class Thumbnail extends FrameLayout {
        final Conversation.Picture picture;
        final String path;
        final boolean compactThumb;
        final Runnable resized;
        final TextView placeholder;
        final ImageView placeholderIcon;
        private Future<?> decode;
        private boolean shown;

        Thumbnail(Conversation.Picture item, boolean compact, Runnable resize) {
            super(a);
            picture = item;
            path = item.path();
            compactThumb = compact;
            resized = resize;
            setBackground(u.ripple(u.surface, 12, u.hairline));
            setClipToOutline(true);
            setContentDescription(path.isEmpty() ? "查看图片" : "查看图片 " + MainActivity.basename(path));
            if (compact) {
                placeholder = null;
                placeholderIcon = u.icon("photo", u.muted, 22);
                addView(placeholderIcon, new LayoutParams(u.dp(24), u.dp(24), Gravity.CENTER));
            } else {
                placeholderIcon = null;
                placeholder = u.text("正在读取图片…", 13.5f, u.textSecondary, false);
                placeholder.setGravity(Gravity.CENTER);
                u.pad(placeholder, 12, 18);
                addView(placeholder, new LayoutParams(M, W));
            }
        }

        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (shown || disposed) return;
            if (!picture.data().isEmpty()) { display(RemoteFile.inline(picture, data.cwd)); return; }
            RemoteFile cached = cache.get(path);
            if (cached != null) { display(cached); return; }
            ArrayList<Thumbnail> requests = loading.get(path);
            if (requests == null) requests = queued.computeIfAbsent(path, key -> new ArrayList<>());
            requests.add(this);
            pump();
        }

        @Override protected void onDetachedFromWindow() {
            if (decode != null) decode.cancel(false);
            ArrayList<Thumbnail> requests = queued.get(path);
            if (requests != null && requests.remove(this) && requests.isEmpty()) queued.remove(path);
            requests = loading.get(path);
            if (requests != null) requests.remove(this);
            super.onDetachedFromWindow();
        }

        void display(RemoteFile info) {
            if (info == null || !info.hasPreview()) {
                if (placeholder != null) {
                    placeholder.setText(a.getString(info == null ? R.string.preview_retry : R.string.preview_file,
                            MainActivity.basename(path)));
                }
                setOnClickListener(v -> open(path));
                return;
            }
            setOnClickListener(v -> show(path).display(info, null));
            int maxDim = compactThumb ? 256 : 1024;
            String bmpKey = (compactThumb ? "T:" : "F:") + path + ":" + info.content.length() + ":" + info.content.hashCode();
            Bitmap cachedBmp = bitmapCache.get(bmpKey);
            if (cachedBmp != null && !cachedBmp.isRecycled()) {
                attachBitmap(info, cachedBmp);
                return;
            }
            decode = Photos.IO.submit(() -> {
                Bitmap bitmap = Photos.fromBase64(info.content, maxDim);
                if (bitmap != null) bitmapCache.put(bmpKey, bitmap);
                a.main.post(() -> {
                    if (disposed || shown || !isAttachedToWindow()) return;
                    attachBitmap(info, bitmap);
                });
            });
        }

        private void attachBitmap(RemoteFile info, Bitmap bitmap) {
            if (shown) return;
            shown = true;
            if (bitmap == null) {
                if (placeholder != null) placeholder.setText(a.getString(R.string.preview_file, info.name));
                return;
            }
            if (placeholder != null) removeView(placeholder);
            if (placeholderIcon != null) removeView(placeholderIcon);
            ImageView image = new ImageView(a);
            if (compactThumb) {
                image.setScaleType(ImageView.ScaleType.CENTER_CROP);
                addView(image, new LayoutParams(M, M));
            } else {
                image.setAdjustViewBounds(true);
                image.setMaxHeight(u.dp(340));
                image.setScaleType(ImageView.ScaleType.FIT_CENTER);
                addView(image, new LayoutParams(M, W));
            }
            image.setImageBitmap(bitmap);
            setOnClickListener(v -> show(path).display(info, bitmap));
            resized.run();
        }
    }
}
