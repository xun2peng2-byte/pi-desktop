package cn.pidesktop.remote;

import android.animation.ValueAnimator;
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
import android.view.VelocityTracker;
import android.view.ViewConfiguration;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;

import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import static cn.pidesktop.remote.Ui.M;

/** Zoom & swipe-down-to-dismiss fullscreen photo viewer without allocating a second full-size bitmap. */
final class PhotoViewer extends ImageView {
    private final Matrix transform = new Matrix();
    private final GestureDetector gestures;
    private final ScaleGestureDetector pinch;
    private final int touchSlop;
    private float zoom = 1f, dx, dy;
    private float downX, downY;
    private boolean swipingDismiss;
    private VelocityTracker velocityTracker;
    private Runnable onDismiss;
    private java.util.function.Consumer<Float> onDragProgress;

    public PhotoViewer(Context context) {
        super(context);
        touchSlop = ViewConfiguration.get(context).getScaledTouchSlop();
        setScaleType(ScaleType.MATRIX);
        setContentDescription("双击或双指缩放图片，下拉关闭");
        gestures = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent event) { return true; }
            @Override public boolean onSingleTapConfirmed(MotionEvent event) { return performClick(); }
            @Override public boolean onDoubleTap(MotionEvent event) {
                animateScale(zoom > 1.05f ? 1f : 2.8f, event.getX(), event.getY());
                return true;
            }
            @Override public boolean onScroll(MotionEvent first, MotionEvent event, float x, float y) {
                if (event.getPointerCount() == 1 && zoom > 1.01f && !swipingDismiss) {
                    dx -= x;
                    dy -= y;
                    applyTransform();
                }
                return true;
            }
        });
        pinch = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override public boolean onScale(ScaleGestureDetector detector) {
                if (swipingDismiss) return false;
                scale(zoom * detector.getScaleFactor(), detector.getFocusX(), detector.getFocusY());
                return true;
            }
        });
        pinch.setQuickScaleEnabled(false);
    }

    private void animateScale(float target, float focusX, float focusY) {
        float startZoom = zoom;
        ValueAnimator anim = ValueAnimator.ofFloat(startZoom, target);
        anim.setDuration(200);
        anim.setInterpolator(new DecelerateInterpolator(1.4f));
        anim.addUpdateListener(a -> {
            float z = (float) a.getAnimatedValue();
            if (target <= 1f) {
                float f = a.getAnimatedFraction();
                dx *= (1f - f * 0.4f);
                dy *= (1f - f * 0.4f);
            }
            scale(z, focusX, focusY);
        });
        anim.start();
    }

    private void scale(float target, float x, float y) {
        float next = Math.max(1f, Math.min(6f, target));
        dx += (x - getWidth() / 2f - dx) * (1f - next / zoom);
        dy += (y - getHeight() / 2f - dy) * (1f - next / zoom);
        zoom = next;
        applyTransform();
    }

    private void applyTransform() {
        if (getDrawable() == null || getWidth() == 0 || getHeight() == 0) return;
        int w = getDrawable().getIntrinsicWidth(), h = getDrawable().getIntrinsicHeight();
        if (w <= 0 || h <= 0) return;
        float scale = zoom * Math.min((float) getWidth() / w, (float) getHeight() / h);
        float x = (getWidth() - w * scale) / 2f, y = (getHeight() - h * scale) / 2f;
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

    @SuppressLint("ClickableViewAccessibility")
    @Override public boolean onTouchEvent(MotionEvent event) {
        pinch.onTouchEvent(event);
        if (!pinch.isInProgress() && zoom <= 1.01f) {
            handleSwipeDismiss(event);
        } else if (swipingDismiss) {
            resetSwipe();
        }
        if (!swipingDismiss) {
            gestures.onTouchEvent(event);
        }
        return true;
    }

    private void handleSwipeDismiss(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN -> {
                animate().cancel();
                downX = event.getRawX();
                downY = event.getRawY();
                swipingDismiss = false;
                if (velocityTracker != null) velocityTracker.recycle();
                velocityTracker = VelocityTracker.obtain();
                velocityTracker.addMovement(event);
            }
            case MotionEvent.ACTION_MOVE -> {
                if (event.getPointerCount() > 1) {
                    resetSwipe();
                    return;
                }
                if (velocityTracker != null) velocityTracker.addMovement(event);
                float deltaX = event.getRawX() - downX;
                float deltaY = event.getRawY() - downY;
                if (!swipingDismiss && deltaY > touchSlop && Math.abs(deltaY) > Math.abs(deltaX) * 1.4f) {
                    swipingDismiss = true;
                }
                if (swipingDismiss) {
                    float ty = Math.max(0f, deltaY);
                    setTranslationY(ty);
                    float progress = Math.min(1f, ty / Math.max(300f, getHeight() * 0.45f));
                    float s = 1f - progress * 0.14f;
                    setScaleX(s);
                    setScaleY(s);
                    if (onDragProgress != null) onDragProgress.accept(progress);
                }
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
                if (swipingDismiss) {
                    boolean dismiss = event.getActionMasked() == MotionEvent.ACTION_UP
                            && (getTranslationY() > getResources().getDisplayMetrics().density * 110 || yVel > 1200f);
                    swipingDismiss = false;
                    if (dismiss && onDismiss != null) {
                        animate().translationY(getHeight()).alpha(0f).setDuration(170)
                                .setInterpolator(new AccelerateInterpolator())
                                .withEndAction(onDismiss).start();
                    } else {
                        resetSwipe();
                    }
                }
            }
        }
    }

    private void resetSwipe() {
        swipingDismiss = false;
        animate().translationY(0f).scaleX(1f).scaleY(1f).setDuration(180)
                .setInterpolator(new DecelerateInterpolator()).start();
        if (onDragProgress != null) onDragProgress.accept(0f);
    }

    @Override public boolean performClick() { return super.performClick(); }

    static Dialog open(Ui ui, Bitmap bitmap) {
        Dialog viewer = new Dialog(ui.a, R.style.AppTheme);
        FrameLayout frame = new FrameLayout(ui.a);
        ColorDrawable bg = new ColorDrawable(Color.BLACK);
        frame.setBackground(bg);

        PhotoViewer image = new PhotoViewer(ui.a);
        image.setImageBitmap(bitmap);
        image.onDismiss = viewer::dismiss;
        image.onDragProgress = progress -> bg.setAlpha(Math.round((1f - progress * 0.72f) * 255));
        frame.addView(image, new FrameLayout.LayoutParams(M, M));

        ImageView close = ui.action("close", "关闭大图", viewer::dismiss);
        close.setImageDrawable(ui.glyph("close", Color.WHITE, 21));
        close.setBackground(ui.rippleCircle(0x99232323, 0));
        FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(ui.dp(44), ui.dp(44), Gravity.END | Gravity.TOP);
        clp.setMargins(0, ui.dp(12), ui.dp(12), 0);
        frame.addView(close, clp);

        viewer.setContentView(frame);
        var window = viewer.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            WindowCompat.setDecorFitsSystemWindows(window, false);
            var bars = WindowCompat.getInsetsController(window, frame);
            bars.setAppearanceLightStatusBars(false);
            bars.setAppearanceLightNavigationBars(false);
        }
        ViewCompat.setOnApplyWindowInsetsListener(frame, (v, insets) -> {
            var edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            frame.setPadding(edges.left, edges.top, edges.right, edges.bottom);
            return insets;
        });
        viewer.show();
        if (window != null) window.setLayout(M, M);
        return viewer;
    }
}
