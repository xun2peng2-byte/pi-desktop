package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.content.res.Configuration;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.drawerlayout.widget.DrawerLayout;

import static cn.pidesktop.remote.Ui.M;

/** The page with its sidebar, which slides in on phones and stays visible on large screens. */
final class Navigator {
    private static final int SIDE_WIDTH = 320, SIDE_MARGIN = 56, PAGE_WIDTH = 760;
    private static final int PINNED_WIDTH = 840, PINNED_HEIGHT = 480;
    final LinearLayout layout, page;
    private final LinearLayout side;
    private final DrawerLayout drawer;
    private final MainActivity a;
    private boolean pinned;

    Navigator(MainActivity activity) {
        a = activity;
        layout = new LinearLayout(a);
        // Baseline alignment measures children without a fixed width, which DrawerLayout rejects.
        layout.setBaselineAligned(false);
        drawer = new DrawerLayout(a);
        page = new Page();
        page.setOrientation(LinearLayout.VERTICAL);
        side = column();
        // Taps between the rows must not reach the page below.
        side.setClickable(true);
        drawer.addView(page, new DrawerLayout.LayoutParams(M, M));
        layout.addView(drawer, new LinearLayout.LayoutParams(0, M, 1));
        drawer.setDrawerLockMode(DrawerLayout.LOCK_MODE_LOCKED_CLOSED);
        drawer.addDrawerListener(new DrawerLayout.SimpleDrawerListener() {
            @Override public void onDrawerStateChanged(int state) {
                if (state != DrawerLayout.STATE_IDLE) a.dismissKeyboard();
            }
            @Override public void onDrawerClosed(View view) { a.closeSearch(); }
        });
        page.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (r - l != or - ol) ViewCompat.requestApplyInsets(layout);
        });
        ViewCompat.setOnApplyWindowInsetsListener(layout, (view, insets) -> {
            pad(insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.ime() | WindowInsetsCompat.Type.displayCutout()));
            return insets;
        });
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

    private LinearLayout column() {
        LinearLayout column = new LinearLayout(a);
        column.setOrientation(LinearLayout.VERTICAL);
        return column;
    }

    private void pad(Insets edges) {
        int gutter = a.ui == null ? 0 : Math.max(0, (page.getWidth() - a.ui.dp(PAGE_WIDTH)) / 2);
        page.setPadding(Math.max(pinned ? 0 : edges.left, gutter), edges.top, Math.max(edges.right, gutter), edges.bottom);
        side.setPadding(edges.left, edges.top, 0, edges.bottom);
    }

    boolean pinned() { return pinned; }

    /** Null hides the sidebar until a computer is selected. */
    void sidebar(View content) {
        side.removeAllViews();
        if (content != null) {
            side.setBackgroundColor(a.ui.bg);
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
            int width = a.ui.dp(Math.min(SIDE_WIDTH, config.screenWidthDp - SIDE_MARGIN));
            if (pinned) layout.addView(side, 0, new LinearLayout.LayoutParams(width, M));
            else drawer.addView(side, new DrawerLayout.LayoutParams(width, M, Gravity.START));
        }
        ViewCompat.requestApplyInsets(layout);
    }

    private boolean drawable() { return side.getParent() == drawer; }

    void open() {
        a.dismissKeyboard();
        if (drawable()) drawer.openDrawer(side);
    }

    /** Returns whether the sidebar was covering the page. */
    boolean close() {
        if (!drawable() || !drawer.isDrawerVisible(side)) return false;
        a.dismissKeyboard();
        drawer.closeDrawer(side);
        return true;
    }
}
