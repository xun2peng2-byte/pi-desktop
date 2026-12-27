package cn.pidesktop.remote;

import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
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

/** A single scrollable, selectable preview. Keep the save action visible in landscape. */
final class FileSheet {
    private final MainActivity a;
    private final Ui u;
    private final String session;
    private final Dialog dialog;
    private final LinearLayout surface, content, body, details;
    private final ImageView save;
    private final TextView meta;
    private final TextView path;
    private RemoteFile file;
    private Future<?> decode;
    private ImageView image;
    private Dialog viewer;
    private RemoteDownload transfer;
    private float startY;

    FileSheet(MainActivity activity, String sessionFile, String source, Consumer<FileSheet> closed) {
        a = activity;
        u = a.ui;
        session = sessionFile;
        dialog = new Dialog(a, R.style.AppTheme);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        FrameLayout backdrop = new FrameLayout(a);
        backdrop.setOnClickListener(v -> dismiss());
        backdrop.setContentDescription("关闭文件预览");
        surface = u.col();
        surface.setClickable(true);
        backdrop.addView(surface, new FrameLayout.LayoutParams(M, W, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));
        GradientDrawable shape = u.shape(u.bg, 0, 0);
        int r = u.dp(42);
        shape.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        surface.setBackground(shape);
        u.pad(surface, 32, 16, 32, 24);
        LinearLayout head = u.add(surface, new LinearLayout(a) {
            @Override public boolean onTouchEvent(MotionEvent event) {
                if (event.getActionMasked() == MotionEvent.ACTION_UP && surface.getTranslationY() == 0)
                    performClick();
                return drag(surface, event);
            }
            @Override public boolean performClick() { return super.performClick(); }
        }, M, 48);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = u.add(head, u.label("远程文件", 17, u.ink, true), 0, M, 1);
        title.setTypeface(title.getTypeface(), Typeface.BOLD);
        ViewCompat.setAccessibilityHeading(title, true);
        save = u.add(head, u.action("download", "下载文件", this::download), 48, 48);
        u.margin(save, 0, 0, -8, 0);
        save.setVisibility(View.INVISIBLE);
        ScrollView scroll = u.add(surface, new ScrollView(a), M, W);
        content = u.col();
        scroll.addView(content, new ScrollView.LayoutParams(M, W));
        u.pad(content, 0, 10, 0, 0);
        body = u.add(content, u.col(), M, W);
        note("正在从电脑读取…");
        details = u.add(content, u.col(), M, W);
        meta = u.add(details, u.text("", 13, u.muted, false), M, W);
        u.margin(meta, 0, 10, 0, 0);
        path = u.add(details, u.text(source, 13, u.muted, false), M, W);
        u.margin(path, 0, 9, 0, 0);
        path.setTextIsSelectable(true);
        dialog.setContentView(backdrop);
        Window window = dialog.getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        WindowCompat.getInsetsController(window, backdrop).setAppearanceLightNavigationBars(!u.dark);
        WindowCompat.getInsetsController(window, backdrop).setAppearanceLightStatusBars(!u.dark);
        window.setBackgroundDrawable(new ColorDrawable(0));
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        window.setDimAmount(.5f);
        ViewCompat.setOnApplyWindowInsetsListener(backdrop, (v, insets) -> {
            var edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            v.setPadding(edges.left, edges.top + u.dp(24), edges.right, 0);
            surface.setPadding(u.dp(32), u.dp(16), u.dp(32), u.dp(18) + edges.bottom);
            return insets;
        });
        dialog.setOnDismissListener(d -> {
            if (viewer != null) viewer.dismiss();
            if (decode != null) decode.cancel(false);
            if (transfer != null) transfer.cancel();
            closed.accept(this);
        });
        dialog.show();
        window.setLayout(M, M);
        surface.setTranslationY(u.dp(56));
        surface.animate().translationY(0).setDuration(190).start();
        resize();
    }

    void resize() {
        var config = a.getResources().getConfiguration();
        boolean wide = image != null && config.screenWidthDp >= 600 && config.screenHeightDp < 520;
        surface.getLayoutParams().width = config.screenWidthDp > 760 ? u.dp(680) : M;
        content.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        body.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1.25f : 0));
        details.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1 : 0));
        u.margin(details, wide ? 22 : 0, 0, 0, 0);
        if (image != null) image.setMaxHeight(u.dp(Math.max(120, Math.min(520, config.screenHeightDp - (wide ? 180 : 265)))));
    }

    void dismiss() { dialog.dismiss(); }

    private boolean drag(View surface, MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN -> {
                surface.animate().cancel();
                startY = event.getRawY() - surface.getTranslationY();
            }
            case MotionEvent.ACTION_MOVE -> surface.setTranslationY(Math.max(0, event.getRawY() - startY));
            case MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (event.getActionMasked() == MotionEvent.ACTION_UP && surface.getTranslationY() > u.dp(68)) dismiss();
                else surface.animate().translationY(0).setDuration(160).start();
            }
        }
        return true;
    }

    private TextView note(String value) {
        TextView text = u.add(body, u.text(value, 15, u.muted, false), M, W);
        u.pad(text, 0, 10);
        return text;
    }

    void fail(String error, Runnable retry) {
        body.removeAllViews();
        note(error);
        u.add(body, u.button("重试", false, retry), M, W);
    }

    void display(RemoteFile info, Bitmap thumbnail) {
        file = info;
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
                TextView view = note(text);
                view.setTextIsSelectable(true);
                view.setTextColor(u.ink);
                view.setTypeface(Typeface.MONOSPACE);
                view.setTextSize(13);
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
        ImageView view = image = u.add(body, new ImageView(a), M, W);
        view.setAdjustViewBounds(true);
        view.setScaleType(ImageView.ScaleType.FIT_CENTER);
        resize();
        view.setContentDescription(file.name);
        if (thumbnail != null) view.setImageBitmap(thumbnail);
        else view.setMinimumHeight(u.dp(98));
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
        return file.name + " (" + RemoteFile.sizeLabel(file.size) + ")";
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
