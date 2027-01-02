package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;

import androidx.annotation.NonNull;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.drawerlayout.widget.DrawerLayout;

import java.util.List;

import static cn.pidesktop.remote.Ui.M;

/**
 * The page with its sidebar: slides in on phones (min(320dp, 82% width)) and stays pinned on
 * >=840dp tablets, with smooth 1:1 IME keyboard inset animation via WindowInsetsAnimationCompat.
 */
final class Navigator {
    private static final int SIDE_WIDTH = 320, PAGE_WIDTH = 760;
    private static final float SIDE_WIDTH_RATIO = 0.82f;
    private static final int PINNED_WIDTH = 840, PINNED_HEIGHT = 480;
    final LinearLayout layout, page;
    private final SideContainer side;
    private final DrawerLayout drawer;
    private final MainActivity a;
    private boolean pinned;
    private boolean imeAnimating;
    private Insets lastSystemEdges = Insets.NONE;
    private int lastImeBottom;

    Navigator(MainActivity activity) {
        a = activity;
        layout = new LinearLayout(a);
        // Baseline alignment measures children without a fixed width, which DrawerLayout rejects.
        layout.setBaselineAligned(false);
        drawer = new DrawerLayout(a);
        page = new Page();
        page.setOrientation(LinearLayout.VERTICAL);
        side = new SideContainer();
        side.setOrientation(LinearLayout.VERTICAL);
        // Taps between the rows must not reach the page below.
        side.setClickable(true);
        drawer.addView(page, new DrawerLayout.LayoutParams(M, M));
        layout.addView(drawer, new LinearLayout.LayoutParams(0, M, 1));
        drawer.setDrawerLockMode(DrawerLayout.LOCK_MODE_LOCKED_CLOSED);
        drawer.addDrawerListener(new DrawerLayout.SimpleDrawerListener() {
            @Override public void onDrawerStateChanged(int state) {
                if (state != DrawerLayout.STATE_IDLE) {
                    a.dismissKeyboard();
                    a.onSidebarOpening();
                }
            }
            @Override public void onDrawerOpened(View view) { a.onSidebarOpening(); }
            @Override public void onDrawerClosed(View view) { a.closeSearch(); }
        });
        page.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (r - l != or - ol) ViewCompat.requestApplyInsets(layout);
        });
        ViewCompat.setOnApplyWindowInsetsListener(layout, (view, insets) -> {
            lastSystemEdges = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout());
            if (!imeAnimating) {
                lastImeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
            }
            applyPadding(lastSystemEdges, Math.max(lastSystemEdges.bottom, lastImeBottom));
            return insets;
        });
        ViewCompat.setWindowInsetsAnimationCallback(layout, new WindowInsetsAnimationCompat.Callback(
                WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
            @Override public void onPrepare(@NonNull WindowInsetsAnimationCompat animation) {
                if ((animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
                    imeAnimating = true;
                }
            }

            @NonNull
            @Override public WindowInsetsCompat onProgress(
                    @NonNull WindowInsetsCompat insets,
                    @NonNull List<WindowInsetsAnimationCompat> runningAnimations) {
                Insets sys = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout());
                int ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
                lastSystemEdges = sys;
                lastImeBottom = ime;
                applyPadding(sys, Math.max(sys.bottom, ime));
                return insets;
            }

            @Override public void onEnd(@NonNull WindowInsetsAnimationCompat animation) {
                if ((animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
                    imeAnimating = false;
                    WindowInsetsCompat rootInsets = ViewCompat.getRootWindowInsets(layout);
                    if (rootInsets != null) {
                        lastSystemEdges = rootInsets.getInsets(WindowInsetsCompat.Type.systemBars()
                                | WindowInsetsCompat.Type.displayCutout());
                        lastImeBottom = rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
                        applyPadding(lastSystemEdges, Math.max(lastSystemEdges.bottom, lastImeBottom));
                    }
                }
            }
        });
    }

    /** Drawer surface with distinct drawerBg and a crisp 1dp right hairline border. */
    private final class SideContainer extends LinearLayout {
        private final Paint borderPaint = new Paint();

        SideContainer() {
            super(a);
            borderPaint.setStyle(Paint.Style.FILL);
        }

        void applyTheme() {
            if (a.ui == null) return;
            setBackgroundColor(a.ui.drawerBg);
            borderPaint.setColor(a.ui.hairline);
            invalidate();
        }

        @Override protected void dispatchDraw(Canvas canvas) {
            super.dispatchDraw(canvas);
            if (a.ui == null) return;
            int w = getWidth(), h = getHeight();
            int stroke = Math.max(1, a.ui.dp(1));
            canvas.drawRect(w - stroke, 0, w, h, borderPaint);
        }
    }

    /** A swipe to the right opens the sidebar from anywhere, since the screen edge belongs to the back gesture. */
    private final class Page extends LinearLayout {
        private final int slop = ViewConfiguration.get(a).getScaledPagingTouchSlop();
        private float x, y;
        private boolean blocked;

        Page() { super(a); }

        @Override public boolean onInterceptTouchEvent(MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    x = event.getX();
                    y = event.getY();
                    blocked = !drawable() || scrollable(this, (int) x, (int) y);
                }
                case MotionEvent.ACTION_POINTER_DOWN -> blocked = true;
                case MotionEvent.ACTION_MOVE -> {
                    float dx = event.getX() - x, dy = Math.abs(event.getY() - y);
                    if (!blocked && Math.max(Math.abs(dx), dy) > slop) {
                        blocked = true;
                        if (dx > 2 * dy) { open(); return true; }
                    }
                }
                default -> { }
            }
            return false;
        }

        // The rest of the swipe is consumed after the sidebar starts to open.
        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent event) { return true; }
    }

    /** Code blocks, attachments and text fields keep their own horizontal gestures. */
    private static boolean scrollable(ViewGroup parent, int x, int y) {
        for (int i = parent.getChildCount() - 1; i >= 0; i--) {
            View child = parent.getChildAt(i);
            int cx = x + parent.getScrollX() - child.getLeft(), cy = y + parent.getScrollY() - child.getTop();
            if (child.getVisibility() != View.VISIBLE || cx < 0 || cy < 0 || cx >= child.getWidth() || cy >= child.getHeight()) continue;
            if (child instanceof EditText || child.canScrollHorizontally(1) || child.canScrollHorizontally(-1)
                    || child instanceof ViewGroup group && scrollable(group, cx, cy)) return true;
        }
        return false;
    }

    private void applyPadding(Insets edges, int bottom) {
        int gutter = a.ui == null ? 0 : Math.max(0, (page.getWidth() - a.ui.dp(PAGE_WIDTH)) / 2);
        page.setPadding(Math.max(pinned ? 0 : edges.left, gutter), edges.top, Math.max(edges.right, gutter), bottom);
        side.setPadding(edges.left, edges.top, 0, edges.bottom);
    }

    void refreshTheme() {
        if (a.ui == null) return;
        drawer.setScrimColor(a.ui.scrim);
        side.applyTheme();
    }

    boolean pinned() { return pinned; }
    boolean isOpen() { return drawable() && drawer.isDrawerVisible(side); }

    /** Null hides the sidebar until a computer is selected. */
    void sidebar(View content) {
        side.removeAllViews();
        if (content != null) {
            refreshTheme();
            side.addView(content, new LinearLayout.LayoutParams(M, M));
        }
        arrange(a.getResources().getConfiguration());
    }

    void arrange(Configuration config) {
        boolean available = side.getChildCount() > 0;
        pinned = available && config.screenWidthDp >= PINNED_WIDTH && config.screenHeightDp >= PINNED_HEIGHT;
        if (side.getParent() instanceof ViewGroup parent) {
            if (parent == drawer) drawer.closeDrawer(side, false);
            parent.removeView(side);
        }
        drawer.setDrawerLockMode(available && !pinned ? DrawerLayout.LOCK_MODE_UNLOCKED : DrawerLayout.LOCK_MODE_LOCKED_CLOSED);
        if (available) {
            int screenPx = a.getResources().getDisplayMetrics().widthPixels;
            int maxPx = a.ui.dp(SIDE_WIDTH);
            int width = pinned ? maxPx : Math.min(maxPx, Math.round(screenPx * SIDE_WIDTH_RATIO));
            if (pinned) layout.addView(side, 0, new LinearLayout.LayoutParams(width, M));
            else drawer.addView(side, new DrawerLayout.LayoutParams(width, M, Gravity.START));
        }
        refreshTheme();
        ViewCompat.requestApplyInsets(layout);
    }

    private boolean drawable() { return side.getParent() == drawer; }

    void open() {
        a.dismissKeyboard();
        a.onSidebarOpening();
        if (drawable()) drawer.openDrawer(side);
    }

    void openImmediate() {
        a.dismissKeyboard();
        a.onSidebarOpening();
        if (drawable()) drawer.openDrawer(side, false);
    }

    /** Returns whether the sidebar was covering the page. */
    boolean close() {
        if (!drawable() || !drawer.isDrawerVisible(side)) return false;
        a.dismissKeyboard();
        drawer.closeDrawer(side);
        return true;
    }
}
