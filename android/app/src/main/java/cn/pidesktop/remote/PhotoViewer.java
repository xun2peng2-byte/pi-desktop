package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.drawable.ColorDrawable;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.widget.FrameLayout;
import android.widget.ImageView;

import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import static cn.pidesktop.remote.Ui.M;

/** Zoom the already decoded preview without allocating a second full-size bitmap. */
final class PhotoViewer extends ImageView {
    private final Matrix transform = new Matrix();
    private final GestureDetector gestures;
    private final ScaleGestureDetector pinch;
    private float zoom = 1, dx, dy;

    public PhotoViewer(Context context) {
        super(context);
        setScaleType(ScaleType.MATRIX);
        setContentDescription("双击或双指缩放图片");
        gestures = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent event) { return true; }
            @Override public boolean onSingleTapConfirmed(MotionEvent event) { return performClick(); }
            @Override public boolean onDoubleTap(MotionEvent event) {
                scale(zoom > 1 ? 1 : 2.8f, event.getX(), event.getY());
                return true;
            }
            @Override public boolean onScroll(MotionEvent first, MotionEvent event, float x, float y) {
                if (event.getPointerCount() == 1) {
                    dx -= x;
                    dy -= y;
                    applyTransform();
                }
                return true;
            }
        });
        pinch = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override public boolean onScale(ScaleGestureDetector detector) {
                scale(zoom * detector.getScaleFactor(), detector.getFocusX(), detector.getFocusY());
                return true;
            }
        });
        pinch.setQuickScaleEnabled(false);
    }

    private void scale(float target, float x, float y) {
        float next = Math.max(1, Math.min(6, target));
        dx += (x - getWidth() / 2f - dx) * (1 - next / zoom);
        dy += (y - getHeight() / 2f - dy) * (1 - next / zoom);
        zoom = next;
        applyTransform();
    }

    private void applyTransform() {
        int w = getDrawable().getIntrinsicWidth(), h = getDrawable().getIntrinsicHeight();
        float scale = zoom * Math.min((float) getWidth() / w, (float) getHeight() / h);
        float x = (getWidth() - w * scale) / 2, y = (getHeight() - h * scale) / 2;
        dx = x >= 0 ? 0 : Math.max(x, Math.min(-x, dx));
        dy = y >= 0 ? 0 : Math.max(y, Math.min(-y, dy));
        transform.setScale(scale, scale);
        transform.postTranslate(x + dx, y + dy);
        setImageMatrix(transform);
    }

    @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        super.onSizeChanged(w, h, oldW, oldH);
        applyTransform();
    }

    // Single taps call performClick in onSingleTapConfirmed, after ruling out a double tap.
    @SuppressLint("ClickableViewAccessibility")
    @Override public boolean onTouchEvent(MotionEvent event) {
        pinch.onTouchEvent(event);
        gestures.onTouchEvent(event);
        return true;
    }

    @Override public boolean performClick() { return super.performClick(); }

    static Dialog open(Ui ui, Bitmap bitmap) {
        Dialog viewer = new Dialog(ui.a, R.style.AppTheme);
        FrameLayout frame = new FrameLayout(ui.a);
        PhotoViewer image = new PhotoViewer(ui.a);
        image.setImageBitmap(bitmap);
        image.setOnClickListener(v -> viewer.dismiss());
        frame.addView(image, new FrameLayout.LayoutParams(M, M));
        ImageView close = ui.action("close", "关闭大图", viewer::dismiss);
        close.setImageDrawable(ui.glyph("close", Color.WHITE, 23));
        close.setBackground(ui.ripple(0x99232323, 24, 0));
        frame.addView(close, new FrameLayout.LayoutParams(ui.dp(48), ui.dp(48), Gravity.END | Gravity.TOP));
        viewer.setContentView(frame);
        var window = viewer.getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.BLACK));
        WindowCompat.setDecorFitsSystemWindows(window, false);
        var bars = WindowCompat.getInsetsController(window, frame);
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);
        ViewCompat.setOnApplyWindowInsetsListener(frame, (v, insets) -> {
            var edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            frame.setPadding(edges.left, edges.top, edges.right, edges.bottom);
            return insets;
        });
        viewer.show();
        window.setLayout(M, M);
        return viewer;
    }
}
