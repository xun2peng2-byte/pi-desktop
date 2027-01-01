package cn.pidesktop.remote;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.graphics.PathParser;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import java.util.HashMap;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

final class Ui {
    final Activity a;
    final boolean dark;

    // Legacy tokens (preserved for full backward compatibility)
    final int bg, ink, muted, soft, line, accent, tint, accentLine, warn, warningSurface, danger, dangerSurface, neutralPill, button;

    // ChatGPT-grade Light/Dark design tokens
    final int drawerBg, surface, surfaceElevated, composerBg, fabBg, userBubble;
    final int codeBg, codeHeaderBg, tableHeaderBg, pillBg, rowSelected;
    final int hairline, divider, elevatedBorder;
    final int textSecondary, accentChipText, accentTint, accentBorder;
    final int sendBtnBg, sendBtnFg, sendBtnDisabledBg, sendBtnDisabledFg;
    final int ok, errorSurface, scrim, ripple, handleColor;

    // Syntax highlighting tokens
    final int synKeyword, synString, synMethod, synType, synComment;

    private static final Map<String, Path> paths = new HashMap<>();
    private final Map<String, Drawable> glyphCache = new HashMap<>();
    static final int W = WRAP_CONTENT, M = MATCH_PARENT;

    Ui(Activity activity) {
        a = activity;
        dark = (a.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;

        // Surfaces
        bg = dark ? 0xFF171717 : 0xFFFFFFFF;
        drawerBg = dark ? 0xFF141414 : 0xFFF9F9F9;
        surface = dark ? 0xFF262626 : 0xFFF4F4F4;
        surfaceElevated = dark ? 0xFF212121 : 0xFFFFFFFF;
        composerBg = dark ? 0xFF262626 : 0xFFFFFFFF;
        fabBg = dark ? 0xFF2F2F2F : 0xFFFFFFFF;
        userBubble = dark ? 0xFF2F2F2F : 0xFFF4F4F4;
        codeBg = dark ? 0xFF0D0D0D : 0xFFF9F9F9;
        codeHeaderBg = dark ? 0xFF242424 : 0xFFECECEC;
        tableHeaderBg = dark ? 0xFF202020 : 0xFFF7F7F7;
        pillBg = dark ? 0xFF262626 : 0xFFF4F4F4;
        rowSelected = dark ? 0xFF2A2A2A : 0xFFEFEFEF;

        // Borders & Dividers
        hairline = dark ? 0xFF333333 : 0xFFE5E5E5;
        divider = dark ? 0xFF2B2B2B : 0xFFECECEC;
        elevatedBorder = dark ? 0xFF3D3D3D : 0xFFE5E5E5;

        // Ink & Text
        ink = dark ? 0xFFECECEC : 0xFF0D0D0D;
        textSecondary = dark ? 0xFFB4B4B4 : 0xFF5D5D5D;
        muted = 0xFF8E8E8E;

        // Brand & Semantic Accents
        accent = dark ? 0xFF34D399 : 0xFF107460;
        accentChipText = dark ? 0xFF6EE7B7 : 0xFF107460;
        accentTint = dark ? 0xFF1A332C : 0xFFEAF6F1;
        accentBorder = dark ? 0xFF285447 : 0xFFCBEAD9;
        ok = dark ? 0xFF34D399 : 0xFF10A37F;

        // Send / Primary Action
        sendBtnBg = dark ? 0xFFFFFFFF : 0xFF0D0D0D;
        sendBtnFg = dark ? 0xFF171717 : 0xFFFFFFFF;
        sendBtnDisabledBg = dark ? 0xFF3D3D3D : 0xFFD4D4D4;
        sendBtnDisabledFg = dark ? 0xFF7A7A7A : 0xFFFFFFFF;

        // Status & Feedback
        danger = dark ? 0xFFF87171 : 0xFFD92D20;
        errorSurface = dark ? 0xFF3B1D1D : 0xFFFEF3F2;
        warn = dark ? 0xFFFBBF24 : 0xFFB54708;
        warningSurface = dark ? 0xFF3A2B12 : 0xFFFFFAEB;
        scrim = dark ? 0x8C000000 : 0x59000000;
        ripple = dark ? 0x29FFFFFF : 0x1F000000;
        handleColor = dark ? 0xFF4E4E4E : 0xFFD4D4D4;

        // Syntax Highlighting
        synKeyword = dark ? 0xFF93C5FD : 0xFF1D4ED8;
        synString = dark ? 0xFF86EFAC : 0xFF15803D;
        synMethod = dark ? 0xFFFCD34D : 0xFFB45309;
        synType = dark ? 0xFF5EEAD4 : 0xFF0F766E;
        synComment = dark ? 0xFF737373 : 0xFF6E6E6E;

        // Legacy aliases mapped onto the new palette
        soft = surface;
        line = hairline;
        tint = accentTint;
        accentLine = accentBorder;
        dangerSurface = errorSurface;
        neutralPill = pillBg;
        button = sendBtnBg;
    }

    int dp(float value) { return Math.round(value * a.getResources().getDisplayMetrics().density); }
    int size(int d) { return d <= 0 ? d : dp(d); }

    LinearLayout col() {
        LinearLayout layout = new LinearLayout(a);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    LinearLayout row() {
        LinearLayout layout = new LinearLayout(a);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        return layout;
    }

    <T extends View> T add(LinearLayout parent, T view, int width, int height) {
        return add(parent, view, width, height, 0);
    }

    <T extends View> T add(LinearLayout parent, T view, int width, int height, float weight) {
        parent.addView(view, new LinearLayout.LayoutParams(size(width), size(height), weight));
        return view;
    }

    void gap(LinearLayout parent, int size) {
        boolean isRow = parent.getOrientation() == LinearLayout.HORIZONTAL;
        add(parent, new View(a), isRow ? size : 1, isRow ? 1 : size);
    }

    void stretch(LinearLayout parent) { add(parent, new View(a), 0, 0, 1); }
    void pad(View v, int x, int y) { v.setPadding(dp(x), dp(y), dp(x), dp(y)); }
    void pad(View v, int l, int t, int r, int b) { v.setPadding(dp(l), dp(t), dp(r), dp(b)); }

    void margin(View v, int l, int t, int r, int b) {
        ((ViewGroup.MarginLayoutParams) v.getLayoutParams()).setMargins(dp(l), dp(t), dp(r), dp(b));
    }

    View dividerView() {
        View v = new View(a);
        v.setBackgroundColor(divider);
        return v;
    }

    void haptic(View v, int feedbackConstant) {
        if (v != null) v.performHapticFeedback(feedbackConstant);
    }

    void hapticTap(View v) {
        haptic(v, HapticFeedbackConstants.KEYBOARD_TAP);
    }

    TextView text(CharSequence s, float size, int color, boolean strong) {
        TextView v = new TextView(a);
        v.setText(s);
        v.setTextSize(size);
        v.setTextColor(color);
        v.setIncludeFontPadding(false);
        v.setLineSpacing(dp(2), 1.06f);
        if (strong) v.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return v;
    }

    TextView label(String s, float size, int color, boolean strong) {
        TextView v = text(s, size, color, strong);
        v.setSingleLine(true);
        v.setEllipsize(TextUtils.TruncateAt.END);
        v.setGravity(Gravity.CENTER_VERTICAL);
        return v;
    }

    EditText input(String hint) { return input(new EditText(a), hint); }

    EditText input(EditText box, String hint) {
        box.setBackgroundColor(Color.TRANSPARENT);
        box.setTextColor(ink);
        box.setHintTextColor(muted);
        box.setTextSize(15.5f);
        box.setHint(hint);
        box.setSaveEnabled(false);
        box.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        box.setIncludeFontPadding(false);
        pad(box, 0, 0);
        return box;
    }

    GradientDrawable shape(int color, int radius, int stroke) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        if (radius > 0) d.setCornerRadius(dp(radius));
        if (stroke != 0) d.setStroke(Math.max(1, dp(1)), stroke);
        return d;
    }

    GradientDrawable pill(int color, int stroke) {
        return shape(color, 999, stroke);
    }

    GradientDrawable card(int color, int radius, int stroke) {
        return shape(color, radius, stroke);
    }

    GradientDrawable circle(int color, int stroke) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        if (stroke != 0) d.setStroke(Math.max(1, dp(1)), stroke);
        return d;
    }

    GradientDrawable topRounded(int color, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        float r = dp(radius);
        d.setCornerRadii(new float[]{r, r, r, r, 0, 0, 0, 0});
        return d;
    }

    RippleDrawable ripple(int color, int radius, int stroke) {
        return new RippleDrawable(ColorStateList.valueOf(ripple),
                shape(color, radius, stroke), shape(Color.WHITE, radius, 0));
    }

    RippleDrawable ripplePill(int color, int stroke) {
        return ripple(color, 999, stroke);
    }

    RippleDrawable rippleCircle(int color, int stroke) {
        return new RippleDrawable(ColorStateList.valueOf(ripple),
                circle(color, stroke), circle(Color.WHITE, 0));
    }

    TextView button(String label, boolean primary, Runnable tap) {
        TextView action = text(label, 15.5f, primary ? sendBtnFg : ink, true);
        action.setGravity(Gravity.CENTER);
        action.setBackground(ripple(primary ? sendBtnBg : surface, 26, primary ? 0 : hairline));
        pad(action, 18, 10);
        action.setMinHeight(dp(50));
        action.setOnClickListener(v -> {
            hapticTap(v);
            tap.run();
        });
        return action;
    }

    void enable(View view, boolean active) {
        view.setEnabled(active);
        view.setAlpha(active ? 1f : .42f);
    }

    ImageView icon(String key, int color, int size) {
        ImageView image = new ImageView(a);
        image.setImageDrawable(glyph(key, color, size));
        image.setScaleType(ImageView.ScaleType.CENTER);
        return image;
    }

    ImageView action(String icon, String hint, Runnable tap) {
        ImageView view = icon(icon, ink, 21);
        view.setContentDescription(hint);
        view.setTooltipText(hint);
        view.setBackground(rippleCircle(0, 0));
        view.setOnClickListener(v -> {
            hapticTap(v);
            tap.run();
        });
        return view;
    }

    Drawable glyph(String name, int color, int size) {
        String key = name + '|' + color + '|' + size;
        Drawable cached = glyphCache.get(key);
        if (cached != null) return cached;
        Drawable created = createGlyph(name, color, size);
        glyphCache.put(key, created);
        return created;
    }

    private Drawable createGlyph(String name, int color, int size) {
        String canonical = canonicalIcon(name);
        Path shape = paths.computeIfAbsent(canonical, Ui::parseIconPath);
        boolean fill = "stop".equals(canonical);
        float strokeWidth = ("more".equals(canonical) || "menu".equals(canonical)) ? 3.2f : 1.85f;
        int px = dp(size);
        return new GlyphDrawable(shape, color, fill, strokeWidth, px);
    }

    private static String canonicalIcon(String name) {
        if (name == null) return "pi";
        return switch (name) {
            case "menu_staggered" -> "sidebar";
            case "new_chat" -> "new";
            case "chevron_down" -> "down";
            case "arrow_up" -> "arrow";
            case "stop_square" -> "stop";
            case "file" -> "document";
            case "pi_brand" -> "pi";
            default -> name;
        };
    }

    private static Path parseIconPath(String s) {
        return PathParser.createPathFromPathData(switch (s) {
            case "arrow" -> "M12,19 V5 M5.5,11.5 L12,5 18.5,11.5";
            case "arrow_down" -> "M12,5 V19 M5.5,12.5 L12,19 18.5,12.5";
            case "back" -> "M20,12 H4 M11,5 L4,12 11,19";
            case "add" -> "M5,12 H19 M12,5 V19";
            case "plan" -> "M3,6 L5,8 9,3 M13,6 H21 M8,17 A3,3 0,1 0,2,17 A3,3 0,1 0,8,17 M13,17 H21";
            case "swarm" -> "M12,2.7 L16.8,5.4 V10.8 L12,13.5 L7.2,10.8 V5.4 Z M7.2,10.8 L12,13.5 V18.9 L7.2,21.6 L2.4,18.9 V13.5 Z M16.8,10.8 L21.6,13.5 V18.9 L16.8,21.6 L12,18.9 V13.5 Z";
            case "plugin" -> "M8,7 V5 A4,4 0,1 1,16,5 V7 M17,8 H19 A4,4 0,1 1,19,16 H17 M16,17 V19 A4,4 0,1 1,8,19 V17 M7,16 H5 A4,4 0,1 1,5,8 H7 M12,9 L15,12 12,15 9,12 Z";
            case "fast" -> "M13.5,2 L4,13 H11 L10,22 L20,10 H13 Z";
            case "document" -> "M5,3 H14 L19,8 V21 H5 Z M14,3 V8 H19 M9,12 H15 M9,16 H13";
            case "camera" -> "M3,7 H7 L9,4 H15 L17,7 H21 V20 H3 Z M16,13 A4,4 0,1 0,8,13 A4,4 0,1 0,16,13";
            case "more" -> "M5,12 h.1 M12,12 h.1 M19,12 h.1";
            case "menu" -> "M12,5 v.1 M12,12 v.1 M12,19 v.1";
            case "download" -> "M12,3 V15 M7,10 L12,15 17,10 M4,20 H20";
            case "command" -> "M7,6 L2,12 7,18 M17,6 L22,12 17,18 M14,4 L10,20";
            case "terminal" -> "M4,5 H20 Q21,5 21,6 V18 Q21,19 20,19 H4 Q3,19 3,18 V6 Q3,5 4,5 Z M7.5,9.5 L10.5,12 7.5,14.5 M12.5,14.5 H16.5";
            case "close" -> "M6,6 L18,18 M6,18 L18,6";
            case "check" -> "M4.5,12.5 L9.5,17.5 19.5,6.5";
            case "search" -> "M17,10.5 A6.5,6.5 0,1 1,4,10.5 A6.5,6.5 0,1 1,17,10.5 M15,15 L20.5,20.5";
            case "new" -> "M13,4 H6 Q3.5,4 3.5,6.5 V18 Q3.5,20.5 6,20.5 H17.5 Q20,20.5 20,18 V11 M10,14 L10.8,10.5 18.5,2.8 Q19.3,2 20.2,2.9 L21.2,3.9 Q22,4.8 21.2,5.6 L13.5,13.3 Z";
            case "folder" -> "M3,7 Q3,5 5,5 H9 L11.5,7.5 H19 Q21,7.5 21,9.5 V17 Q21,19 19,19 H5 Q3,19 3,17 Z";
            case "computer" -> "M5,4 H19 Q21,4 21,6 V15 Q21,17 19,17 H5 Q3,17 3,15 V6 Q3,4 5,4 Z M12,17 V20 M8,20 H16";
            case "laptop" -> "M4.5,6 Q4.5,4.5 6,4.5 H18 Q19.5,4.5 19.5,6 V15.5 H4.5 Z M2,18.5 H22";
            case "scan" -> "M3,8 V5 Q3,3 5,3 H8 M16,3 H19 Q21,3 21,5 V8 M21,16 V19 Q21,21 19,21 H16 M8,21 H5 Q3,21 3,19 V16 M3,12 H21";
            case "shield" -> "M12,3 L19.5,5.8 V11.5 C19.5,16 16.3,19.4 12,21 C7.7,19.4 4.5,16 4.5,11.5 V5.8 Z";
            case "sidebar" -> "M4,8.5 H20 M4,15.5 H14";
            case "copy" -> "M9,8 H18 Q20,8 20,10 V19 Q20,21 18,21 H9 Q7,21 7,19 V10 Q7,8 9,8 Z M4,16 V5 Q4,3 6,3 H15";
            case "speak" -> "M4,9.5 H7.5 L12,5.5 V18.5 L7.5,14.5 H4 Z M15.5,9 A4.5,4.5 0,0 1,15.5,15 M18,6.5 A8,8 0,0 1,18,17.5";
            case "share" -> "M12,15 V3 M7.5,7.5 L12,3 16.5,7.5 M5,12 V19 Q5,21 7,21 H17 Q19,21 19,19 V12";
            case "lock" -> "M8,10 V8 A4,4 0,1 1,16,8 V10 M7,10 H17 Q19,10 19,12 V18 Q19,20 17,20 H7 Q5,20 5,18 V12 Q5,10 7,10 Z M12,14 V16";
            case "down" -> "M6,9 L12,15 18,9";
            case "right" -> "M9,6 L15,12 9,18";
            case "photo" -> "M6,3.5 H18 Q20.5,3.5 20.5,6 V18 Q20.5,20.5 18,20.5 H6 Q3.5,20.5 3.5,18 V6 Q3.5,3.5 6,3.5 Z M4,17 L9,12 14,17 M12,15 L16,11 20,15 M9,8 h.1";
            case "refresh" -> "M20,10 A8,8 0,1 0,19.3,16 M20,4 V10 H14";
            case "stop" -> "M7.5,6 H16.5 Q18,6 18,7.5 V16.5 Q18,18 16.5,18 H7.5 Q6,18 6,16.5 V7.5 Q6,6 7.5,6 Z";
            case "settings" -> "M15,12 A3,3 0,1 1,9,12 A3,3 0,1 1,15,12 M12,3 V5.2 M12,18.8 V21 M3,12 H5.2 M18.8,12 H21 M5.6,5.6 L7.2,7.2 M16.8,16.8 L18.4,18.4 M18.4,5.6 L16.8,7.2 M7.2,16.8 L5.6,18.4 M17.5,12 A5.5,5.5 0,1 1,6.5,12 A5.5,5.5 0,1 1,17.5,12";
            case "usage" -> "M6,19 V13 M12,19 V6 M18,19 V10 M3.5,19.5 H20.5";
            case "update" -> "M20,12 A8,8 0,1 1,4,12 A8,8 0,1 1,20,12 M12,16 V8 M8.5,11.5 L12,8 15.5,11.5";
            case "pin" -> "M14,4 L20,10 L17.5,12.5 L15,11.5 L11.5,15 L12.5,17.5 L10,20 L7.5,16.5 L4,20 L7.5,16.5 L4,14 L6.5,11.5 L9,12.5 L12.5,9 L11.5,6.5 Z";
            case "edit" -> "M4,20 L7.5,19.2 18.8,7.9 Q20,6.7 18.8,5.5 L18.5,5.2 Q17.3,4 16.1,5.2 L4.8,16.5 Z M14.5,6.8 L17.2,9.5";
            case "trash" -> "M4,6.5 H20 M9,6.5 V4.5 Q9,3.5 10,3.5 H14 Q15,3.5 15,4.5 V6.5 M6.5,6.5 L7.5,19 Q7.6,20.5 9,20.5 H15 Q16.4,20.5 16.5,19 L17.5,6.5 M10,10.5 V16.5 M14,10.5 V16.5";
            case "sliders" -> "M4,8 H9 M15,8 H20 M14,8 A2,2 0,1 1,10,8 A2,2 0,1 1,14,8 M4,16 H13 M19,16 H20 M18,16 A2,2 0,1 1,14,16 A2,2 0,1 1,18,16";
            default -> "M4,8 Q5,6 8,6 H20 M9,7 L8,15 Q8,17 6,18 M15,7 L14,15 Q14,19 19,17";
        });
    }

    private static final class GlyphDrawable extends Drawable {
        private final Path shape;
        private final Paint paint;
        private final boolean fill;
        private final float strokeWidth;
        private final int px;
        private final int color;

        GlyphDrawable(Path shape, int color, boolean fill, float strokeWidth, int px) {
            this.shape = shape;
            this.color = color;
            this.fill = fill;
            this.strokeWidth = strokeWidth;
            this.px = px;
            this.paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            this.paint.setColor(color);
            this.paint.setStyle(fill ? Paint.Style.FILL : Paint.Style.STROKE);
            this.paint.setStrokeWidth(strokeWidth);
            this.paint.setStrokeJoin(Paint.Join.ROUND);
            this.paint.setStrokeCap(Paint.Cap.ROUND);
        }

        @Override public void draw(Canvas c) {
            int w = getBounds().width();
            int h = getBounds().height();
            if (w <= 0 || h <= 0) return;
            int saved = c.save();
            c.translate(getBounds().left, getBounds().top);
            c.scale(w / 24f, h / 24f);
            c.drawPath(shape, paint);
            c.restoreToCount(saved);
        }

        @Override public int getIntrinsicWidth() { return px; }
        @Override public int getIntrinsicHeight() { return px; }
        @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
        @Override public void setColorFilter(ColorFilter filter) { paint.setColorFilter(filter); }
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }

        @Override public Drawable mutate() {
            return new GlyphDrawable(shape, color, fill, strokeWidth, px);
        }
    }

    void toast(String message) { Toast.makeText(a, message, Toast.LENGTH_SHORT).show(); }

    /**
     * Full-width edge-to-edge ChatGPT-style bottom sheet with 24dp top corners, 36x4dp drag handle,
     * interactive swipe-down-to-dismiss, smooth 220ms slide-up / 180ms slide-down animation,
     * and automatic navigation-bar / IME inset padding.
     */
    final class Sheet {
        final Dialog dialog;
        final LinearLayout surface;
        final LinearLayout body;
        private final FrameLayout backdrop;
        private final ScrollView scroll;
        private final LinearLayout headerSlot;
        private boolean closing;
        private float dragStartY;
        private boolean dragging;
        private VelocityTracker velocityTracker;

        Sheet() {
            this(null);
        }

        Sheet(String title) {
            dialog = new Dialog(a, R.style.AppTheme);
            dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
            dialog.setCancelable(true);
            dialog.setCanceledOnTouchOutside(true);

            backdrop = new FrameLayout(a);
            backdrop.setBackgroundColor(scrim);
            backdrop.setAlpha(0f);
            backdrop.setOnClickListener(v -> cancelAnimated());

            surface = col();
            surface.setClickable(true);
            surface.setBackground(topRounded(surfaceElevated, 24));
            surface.setElevation(dp(dark ? 4 : 8));
            surface.setClipToOutline(true);

            int maxW = Math.min(dp(560), a.getResources().getDisplayMetrics().widthPixels);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(maxW, W, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            backdrop.addView(surface, lp);

            // Drag handle area (generous touch zone for effortless swipe-down dismiss)
            FrameLayout handleWrap = new FrameLayout(a);
            View handle = new View(a);
            handle.setBackground(shape(handleColor, 2, 0));
            handleWrap.addView(handle, new FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER));
            surface.addView(handleWrap, new LinearLayout.LayoutParams(M, dp(22)));
            attachDragDismiss(handleWrap);

            headerSlot = add(surface, col(), M, W);
            attachDragDismiss(headerSlot);

            scroll = add(surface, new ScrollView(a), M, W);
            scroll.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
            scroll.setVerticalScrollBarEnabled(false);
            body = col();
            pad(body, 16, 4, 16, 16);
            scroll.addView(body, new ScrollView.LayoutParams(M, W));

            dialog.setContentView(backdrop);
            Window window = dialog.getWindow();
            if (window != null) {
                WindowCompat.setDecorFitsSystemWindows(window, false);
                window.setBackgroundDrawable(new ColorDrawable(0));
                window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
                window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, backdrop);
                controller.setAppearanceLightStatusBars(!dark);
                controller.setAppearanceLightNavigationBars(!dark);
            }

            ViewCompat.setOnApplyWindowInsetsListener(backdrop, (v, insets) -> {
                Insets edges = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.ime() | WindowInsetsCompat.Type.displayCutout());
                v.setPadding(edges.left, edges.top + dp(24), edges.right, 0);
                surface.setPadding(0, 0, 0, edges.bottom);
                return insets;
            });

            if (title != null && !title.isEmpty()) {
                header(title, this::dismiss);
            }
        }

        /** Adds or replaces the standard 18sp SemiBold sheet title + 44dp close button row. */
        LinearLayout header(String title, Runnable closeAction) {
            headerSlot.removeAllViews();
            LinearLayout hdr = add(headerSlot, row(), M, W);
            pad(hdr, 20, 4, 10, 8);
            TextView label = add(hdr, text(title, 18, ink, true), 0, W, 1);
            ViewCompat.setAccessibilityHeading(label, true);
            if (closeAction != null) {
                ImageView close = add(hdr, action("close", "关闭", closeAction), 44, 44);
                close.setImageDrawable(glyph("close", textSecondary, 20));
            }
            return hdr;
        }

        @SuppressLint("ClickableViewAccessibility")
        private void attachDragDismiss(View target) {
            final int slop = ViewConfiguration.get(a).getScaledTouchSlop();
            target.setOnTouchListener((v, event) -> {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN -> {
                        surface.animate().cancel();
                        dragStartY = event.getRawY();
                        dragging = false;
                        if (velocityTracker != null) velocityTracker.recycle();
                        velocityTracker = VelocityTracker.obtain();
                        velocityTracker.addMovement(event);
                        return true;
                    }
                    case MotionEvent.ACTION_MOVE -> {
                        if (velocityTracker != null) velocityTracker.addMovement(event);
                        float dy = event.getRawY() - dragStartY;
                        if (!dragging && dy > slop) dragging = true;
                        if (dragging) {
                            float clamped = Math.max(0f, dy);
                            surface.setTranslationY(clamped);
                            float progress = Math.min(1f, clamped / Math.max(dp(260), surface.getHeight()));
                            backdrop.setAlpha(1f - progress * 0.65f);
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
                        boolean shouldDismiss = event.getActionMasked() == MotionEvent.ACTION_UP
                                && (ty > dp(84) || yVel > dp(650));
                        if (shouldDismiss) {
                            cancelAnimated();
                        } else if (ty > 0f) {
                            surface.animate().translationY(0f).setDuration(180)
                                    .setInterpolator(new DecelerateInterpolator()).start();
                            backdrop.animate().alpha(1f).setDuration(180).start();
                        }
                        return true;
                    }
                }
                return false;
            });
        }

        TextView detail(String s) {
            TextView desc = add(body, text(s, 14.5f, textSecondary, false), M, W);
            pad(desc, 4, 6, 4, 12);
            return desc;
        }

        TextView item(String s, boolean selected, Runnable tap) {
            TextView opt = add(body, text(s, 15, ink, selected), M, W);
            pad(opt, 14, 13);
            opt.setGravity(Gravity.CENTER_VERTICAL);
            opt.setMinHeight(dp(52));
            opt.setBackground(ripple(selected ? rowSelected : 0, 14, 0));
            if (selected) {
                opt.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, glyph("check", ok, 18), null);
                opt.setCompoundDrawablePadding(dp(10));
            }
            opt.setOnClickListener(v -> {
                hapticTap(v);
                dialog.dismiss();
                tap.run();
            });
            return opt;
        }

        LinearLayout item(String iconKey, String title, String subtitle, boolean selected, Runnable tap) {
            LinearLayout rowView = add(body, row(), M, W);
            rowView.setMinimumHeight(dp(52));
            pad(rowView, 14, 10);
            rowView.setBackground(ripple(selected ? rowSelected : 0, 14, 0));
            if (iconKey != null && !iconKey.isEmpty()) {
                add(rowView, icon(iconKey, selected ? accent : ink, 20), 24, 24);
                gap(rowView, 14);
            }
            LinearLayout textCol = add(rowView, col(), 0, W, 1);
            add(textCol, text(title, 15, ink, true), M, W);
            if (subtitle != null && !subtitle.isEmpty()) {
                gap(textCol, 2);
                add(textCol, text(subtitle, 12.5f, textSecondary, false), M, W);
            }
            if (selected) {
                gap(rowView, 8);
                ImageView badge = add(rowView, icon("check", Color.WHITE, 12), 20, 20);
                badge.setBackground(circle(ok, 0));
            }
            rowView.setOnClickListener(v -> {
                hapticTap(v);
                dialog.dismiss();
                tap.run();
            });
            return rowView;
        }

        void show() {
            if (a.isFinishing() || a.isDestroyed()) return;
            closing = false;
            dialog.show();
            Window w = dialog.getWindow();
            if (w != null) w.setLayout(M, M);
            backdrop.setAlpha(0f);
            backdrop.animate().alpha(1f).setDuration(200).start();
            surface.setTranslationY(dp(96));
            surface.post(() -> {
                int h = surface.getHeight();
                if (h > 0 && surface.getTranslationY() == dp(96)) {
                    surface.setTranslationY(Math.min(h, dp(320)));
                }
                surface.animate()
                        .translationY(0f)
                        .setDuration(220)
                        .setInterpolator(new DecelerateInterpolator(1.6f))
                        .start();
            });
        }

        void dismiss() {
            animateOut(false);
        }

        private void cancelAnimated() {
            animateOut(true);
        }

        private void animateOut(boolean cancel) {
            if (closing || !dialog.isShowing()) {
                if (dialog.isShowing()) {
                    if (cancel) dialog.cancel();
                    else dialog.dismiss();
                }
                return;
            }
            closing = true;
            int targetY = Math.max(surface.getHeight(), dp(240));
            backdrop.animate().alpha(0f).setDuration(180).start();
            surface.animate()
                    .translationY(targetY)
                    .setDuration(180)
                    .setInterpolator(new AccelerateInterpolator(1.3f))
                    .withEndAction(() -> {
                        if (dialog.isShowing()) {
                            if (cancel) dialog.cancel();
                            else dialog.dismiss();
                        }
                    })
                    .start();
        }
    }

    View illustration() {
        return new View(a) {
            final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            final Drawable logo = createGlyph("pi", ink, 40);
            void rect(Canvas c, float l, float t, float r, float b, float radius, int color) {
                p.setStyle(Paint.Style.FILL);
                p.setColor(color);
                c.drawRoundRect(l, t, r, b, radius, radius, p);
            }
            @Override protected void onDraw(Canvas c) {
                float scale = Math.min(getWidth() / 310f, getHeight() / 214f);
                c.translate((getWidth() - 310 * scale) / 2, (getHeight() - 214 * scale) / 2);
                c.scale(scale, scale);
                p.setStrokeWidth(1);
                p.setStyle(Paint.Style.STROKE);
                p.setColor(hairline);
                for (int r = 65; r <= 103; r += 19) c.drawCircle(151, 105, r, p);
                rect(c, 40, 55, 223, 158, 12, ink);
                rect(c, 43, 58, 220, 155, 10, bg);
                rect(c, 26, 160, 235, 165, 3, ink);
                rect(c, 116, 160, 151, 162, 1, bg);
                logo.setBounds(108, 83, 154, 129);
                logo.draw(c);
                rect(c, 181, 85, 251, 192, 15, bg);
                rect(c, 186, 88, 246, 189, 12, ink);
                rect(c, 189, 91, 243, 186, 10, bg);
                rect(c, 207, 94, 225, 97, 2, ink);
                rect(c, 199, 117, 233, 151, 17, accentTint);
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeCap(Paint.Cap.ROUND);
                p.setStrokeWidth(2.7f);
                p.setColor(ok);
                c.drawLine(209, 134, 214, 139, p);
                c.drawLine(214, 139, 223, 129, p);
                rect(c, 166, 124, 174, 132, 4, ok);
                rect(c, 153, 124, 161, 132, 4, ok);
                rect(c, 140, 124, 148, 132, 4, ok);
            }
        };
    }
}
