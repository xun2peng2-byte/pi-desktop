package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.Window;
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import java.util.concurrent.Future;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.*;

/** A single scrollable, selectable preview sheet matching the 24dp/20dp ChatGPT bottom sheet spec. */
final class FileSheet {
    private final MainActivity a;
    private final Ui u;
    private final String session;
    private final Dialog dialog;
    private final FrameLayout backdrop;
    private final LinearLayout surface, content, body, details;
    private final ImageView save;
    private final TextView titleView, meta, path;
    private RemoteFile file;
    private Future<?> decode;
    private ImageView image;
    private Dialog viewer;
    private RemoteDownload transfer;
    private float startY;
    private boolean dragging, closing;
    private VelocityTracker velocityTracker;

    FileSheet(MainActivity activity, String sessionFile, String source, Consumer<FileSheet> closed) {
        a = activity;
        u = a.ui;
        session = sessionFile;
        dialog = new Dialog(a, R.style.AppTheme);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        backdrop = new FrameLayout(a);
        backdrop.setBackgroundColor(u.scrim);
        backdrop.setAlpha(0f);
        backdrop.setOnClickListener(v -> dismiss());
        backdrop.setContentDescription("关闭文件预览");

        surface = u.col();
        surface.setClickable(true);
        surface.setBackground(u.topRounded(u.surfaceElevated, 24));
        surface.setElevation(u.dp(u.dark ? 4 : 8));
        surface.setClipToOutline(true);
        backdrop.addView(surface, new FrameLayout.LayoutParams(M, W, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));

        // Centered 36x4dp drag handle
        FrameLayout handleWrap = new FrameLayout(a);
        View handle = new View(a);
        handle.setBackground(u.shape(u.handleColor, 2, 0));
        handleWrap.addView(handle, new FrameLayout.LayoutParams(u.dp(36), u.dp(4), Gravity.CENTER));
        surface.addView(handleWrap, new LinearLayout.LayoutParams(M, u.dp(22)));
        attachDrag(handleWrap);

        LinearLayout head = u.add(surface, u.row(), M, 48);
        u.pad(head, 20, 0, 12, 0);
        attachDrag(head);
        titleView = u.add(head, u.label("远程文件", 18, u.ink, true), 0, W, 1);
        ViewCompat.setAccessibilityHeading(titleView, true);
        save = u.add(head, u.action("download", "下载文件", this::download), 44, 44);
        save.setImageDrawable(u.glyph("download", u.ink, 20));
        save.setVisibility(View.INVISIBLE);
        ImageView close = u.add(head, u.action("close", "关闭", this::dismiss), 44, 44);
        close.setImageDrawable(u.glyph("close", u.textSecondary, 20));

        ScrollView scroll = u.add(surface, new ScrollView(a), M, W);
        scroll.setVerticalScrollBarEnabled(false);
        content = u.col();
        u.pad(content, 20, 8, 20, 18);
        scroll.addView(content, new ScrollView.LayoutParams(M, W));
        body = u.add(content, u.col(), M, W);
        note("正在从电脑读取…");
        details = u.add(content, u.col(), M, W);
        meta = u.add(details, u.text("", 13, u.textSecondary, true), M, W);
        u.margin(meta, 0, 12, 0, 0);
        path = u.add(details, u.text(source, 12.5f, u.muted, false), M, W);
        u.margin(path, 0, 4, 0, 0);
        path.setTextIsSelectable(true);

        dialog.setContentView(backdrop);
        Window window = dialog.getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            WindowCompat.getInsetsController(window, backdrop).setAppearanceLightNavigationBars(!u.dark);
            WindowCompat.getInsetsController(window, backdrop).setAppearanceLightStatusBars(!u.dark);
            window.setBackgroundDrawable(new ColorDrawable(0));
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        }
        ViewCompat.setOnApplyWindowInsetsListener(backdrop, (v, insets) -> {
            var edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            v.setPadding(edges.left, edges.top + u.dp(24), edges.right, 0);
            surface.setPadding(0, 0, 0, edges.bottom);
            return insets;
        });
        dialog.setOnDismissListener(d -> {
            if (viewer != null) viewer.dismiss();
            if (decode != null) decode.cancel(false);
            if (transfer != null) transfer.cancel();
            closed.accept(this);
        });
        dialog.show();
        if (window != null) window.setLayout(M, M);
        backdrop.animate().alpha(1f).setDuration(200).start();
        surface.setTranslationY(u.dp(120));
        surface.animate().translationY(0f).setDuration(220).setInterpolator(new DecelerateInterpolator(1.5f)).start();
        resize();
    }

    void resize() {
        var config = a.getResources().getConfiguration();
        boolean wide = image != null && config.screenWidthDp >= 600 && config.screenHeightDp < 520;
        surface.getLayoutParams().width = config.screenWidthDp > 600 ? u.dp(560) : M;
        content.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        body.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1.25f : 0));
        details.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1 : 0));
        u.margin(details, wide ? 20 : 0, 0, 0, 0);
        if (image != null) image.setMaxHeight(u.dp(Math.max(120, Math.min(520, config.screenHeightDp - (wide ? 180 : 265)))));
    }

    void dismiss() {
        if (closing || !dialog.isShowing()) {
            if (dialog.isShowing()) dialog.dismiss();
            return;
        }
        closing = true;
        int targetY = Math.max(surface.getHeight(), u.dp(240));
        backdrop.animate().alpha(0f).setDuration(180).start();
        surface.animate().translationY(targetY).setDuration(180)
                .setInterpolator(new AccelerateInterpolator(1.3f))
                .withEndAction(() -> { if (dialog.isShowing()) dialog.dismiss(); })
                .start();
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachDrag(View target) {
        final int slop = ViewConfiguration.get(a).getScaledTouchSlop();
        target.setOnTouchListener((v, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    surface.animate().cancel();
                    startY = event.getRawY();
                    dragging = false;
                    if (velocityTracker != null) velocityTracker.recycle();
                    velocityTracker = VelocityTracker.obtain();
                    velocityTracker.addMovement(event);
                    return true;
                }
                case MotionEvent.ACTION_MOVE -> {
                    if (velocityTracker != null) velocityTracker.addMovement(event);
                    float dy = event.getRawY() - startY;
                    if (!dragging && dy > slop) dragging = true;
                    if (dragging) {
                        float clamped = Math.max(0f, dy);
                        surface.setTranslationY(clamped);
                        float p = Math.min(1f, clamped / Math.max(u.dp(240), surface.getHeight()));
                        backdrop.setAlpha(1f - p * 0.65f);
                    }
                    return true;
                }
                case MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    float yVel = 0f;
                    if (velocityTracker != null) {
                        velocityTracker.addMovement(event);
                        velocityTracker.computeCurrentVelocity(1000);
                        yVel = velocityTracker.getYVelocity();
                        velocityTracker.recycle();
                        velocityTracker = null;
                    }
                    float ty = surface.getTranslationY();
                    if (event.getActionMasked() == MotionEvent.ACTION_UP && (ty > u.dp(80) || yVel > u.dp(650))) {
                        dismiss();
                    } else if (ty > 0f) {
                        surface.animate().translationY(0f).setDuration(180).setInterpolator(new DecelerateInterpolator()).start();
                        backdrop.animate().alpha(1f).setDuration(180).start();
                    }
                    return true;
                }
            }
            return false;
        });
    }

    private TextView note(String value) {
        TextView text = u.add(body, u.text(value, 14.5f, u.textSecondary, false), M, W);
        u.pad(text, 0, 8);
        return text;
    }

    void fail(String error, Runnable retry) {
        body.removeAllViews();
        note(error);
        u.add(body, u.button("重试", false, retry), M, W);
    }

    void display(RemoteFile info, Bitmap thumbnail) {
        file = info;
        if (!info.name.isEmpty()) titleView.setText(info.name);
        path.setText(info.fullPath);
        path.setVisibility(info.fullPath.isEmpty() ? View.GONE : View.VISIBLE);
        boolean available = !"too-large".equals(info.kind) || info.size <= info.downloadLimit;
        save.setVisibility(available ? View.VISIBLE : View.INVISIBLE);
        meta.setText(label());
        body.removeAllViews();
        switch (info.kind) {
            case "image" -> picture(thumbnail);
            case "text" -> {
                String text = info.content;
                if (text.length() > 120000) text = text.substring(0, 120000) + "\n\n… 下载后可查看全文";
                LinearLayout card = u.add(body, u.col(), M, W);
                card.setBackground(u.card(u.codeBg, 12, u.hairline));
                card.setClipToOutline(true);
                HorizontalScrollView hs = u.add(card, new HorizontalScrollView(a), M, W);
                TextView view = u.text(text, 13, u.ink, false);
                view.setTextIsSelectable(true);
                view.setTypeface(Typeface.MONOSPACE);
                view.setLineSpacing(u.dp(3), 1f);
                u.pad(view, 14, 12);
                hs.addView(view, new FrameLayout.LayoutParams(W, W));
            }
            case "too-large" -> {
                if (info.hasPreview()) picture(thumbnail);
                else note(available ? "文件较大，下载后可查看原文件。"
                        : "文件超出 " + RemoteFile.sizeLabel(info.downloadLimit) + " 下载上限，请在电脑上打开。");
            }
            default -> note("此格式不支持预览，可以下载原文件。");
        }
    }

    private void picture(Bitmap thumbnail) {
        FrameLayout frame = new FrameLayout(a);
        frame.setBackground(u.card(u.surface, 12, u.hairline));
        frame.setClipToOutline(true);
        body.addView(frame, new LinearLayout.LayoutParams(M, W));

        ImageView view = image = new ImageView(a);
        view.setAdjustViewBounds(true);
        view.setScaleType(ImageView.ScaleType.FIT_CENTER);
        frame.addView(view, new FrameLayout.LayoutParams(M, W));
        resize();
        view.setContentDescription(file.name);
        if (thumbnail != null) view.setImageBitmap(thumbnail);
        else view.setMinimumHeight(u.dp(120));
        decode = Photos.IO.submit(() -> {
            Bitmap bitmap = Photos.fromBase64(file.content, 2048);
            a.main.post(() -> {
                if (!dialog.isShowing()) return;
                if (bitmap != null) {
                    view.setMinimumHeight(0);
                    view.setImageBitmap(bitmap);
                    view.setOnClickListener(v -> {
                        viewer = PhotoViewer.open(u, bitmap);
                        viewer.setOnDismissListener(d -> viewer = null);
                    });
                } else {
                    body.removeAllViews();
                    note("这张图片无法预览，可以下载原文件。");
                }
            });
        });
    }

    private String label() {
        return file.name + " · " + RemoteFile.sizeLabel(file.size);
    }

    private void download() {
        u.enable(save, false);
        transfer = new RemoteDownload(a, this, file, session);
        transfer.start();
    }

    void progress(String status) { meta.setText(status); }

    void downloadFinished(String notice) {
        transfer = null;
        u.enable(save, true);
        meta.setText(label());
        if (!notice.isEmpty()) u.toast(notice);
    }
}
