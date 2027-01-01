package cn.pidesktop.remote;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.PathParser;

import java.util.HashMap;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

final class Ui {
    final Activity a;
    final boolean dark;
    final int bg, ink, muted, soft, line, accent, tint, accentLine, warn, warningSurface, danger, dangerSurface, neutralPill, button;
    private static final Map<String, Path> paths = new HashMap<>();
    static final int W = WRAP_CONTENT, M = MATCH_PARENT;

    Ui(Activity activity) {
        a = activity;
        dark = (a.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        bg = dark ? 0xff151618 : 0xffffffff;
        ink = dark ? 0xfff1f2f3 : 0xff191b1e;
        muted = dark ? 0xffa6a9af : 0xff696e75;
        soft = dark ? 0xff242629 : 0xfff3f4f5;
        line = dark ? 0xff393b40 : 0xffe4e5e7;
        accent = dark ? 0xff81dec5 : 0xff107460;
        tint = dark ? 0xff1a3832 : 0xffe3f6ef;
        accentLine = dark ? 0xff2b5b51 : 0xffb9e6d8;
        warn = dark ? 0xffffc57d : 0xff935006;
        warningSurface = dark ? 0xff422d11 : 0xfffff4e3;
        danger = dark ? 0xffff9a9a : 0xffb23131;
        dangerSurface = dark ? 0xff3b2020 : 0xfffdecec;
        neutralPill = dark ? 0xff303338 : 0xffe8eaed;
        button = dark ? 0xfff1f2f3 : 0xff191b1e;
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
        boolean row = parent.getOrientation() == LinearLayout.HORIZONTAL;
        add(parent, new View(a), row ? size : 1, row ? 1 : size);
    }
    void stretch(LinearLayout parent) { add(parent, new View(a), 0, 0, 1); }
    void pad(View v, int x, int y) { v.setPadding(dp(x), dp(y), dp(x), dp(y)); }
    void pad(View v, int l, int t, int r, int b) { v.setPadding(dp(l), dp(t), dp(r), dp(b)); }
    void margin(View v, int l, int t, int r, int b) {
        ((ViewGroup.MarginLayoutParams) v.getLayoutParams()).setMargins(dp(l), dp(t), dp(r), dp(b));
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
        box.setTextSize(16);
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
        d.setCornerRadius(dp(radius));
        if (stroke != 0) d.setStroke(Math.max(1, dp(0.8f)), stroke);
        return d;
    }
    RippleDrawable ripple(int color, int radius, int stroke) {
        return new RippleDrawable(ColorStateList.valueOf(dark ? 0x33ffffff : 0x26000000),
                shape(color, radius, stroke), shape(Color.WHITE, radius, 0));
    }
    TextView button(String label, boolean primary, Runnable tap) {
        TextView action = text(label, 16, primary ? bg : ink, true);
        action.setGravity(Gravity.CENTER);
        action.setBackground(ripple(primary ? button : soft, 26, 0));
        pad(action, 18, 10);
        action.setMinHeight(dp(52));
        action.setOnClickListener(v -> tap.run());
        return action;
    }
    void enable(View view, boolean active) {
        view.setEnabled(active);
        view.setAlpha(active ? 1 : .42f);
    }

    ImageView icon(String key, int color, int size) {
        ImageView image = new ImageView(a);
        image.setImageDrawable(glyph(key, color, size));
        image.setScaleType(ImageView.ScaleType.CENTER);
        return image;
    }

    ImageView action(String icon, String hint, Runnable tap) {
        ImageView view = icon(icon, ink, 22);
        view.setContentDescription(hint);
        view.setTooltipText(hint);
        view.setBackground(ripple(0, 24, 0));
        view.setOnClickListener(v -> tap.run());
        return view;
    }

    Drawable glyph(String name, int color, int size) {
        Path shape = paths.computeIfAbsent(name, s -> PathParser.createPathFromPathData(switch (s) {
            case "arrow" -> "M12,20 V4 M5,11 L12,4 19,11";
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
            case "close" -> "M6,6 L18,18 M6,18 L18,6";
            case "check" -> "M4,12 L9.5,17.5 20,6";
            case "search" -> "M17,10.5 A6.5,6.5 0,1 1,4,10.5 A6.5,6.5 0,1 1,17,10.5 M15,15 L20.5,20.5";
            case "new" -> "M13,4 H6 Q3.5,4 3.5,6.5 V18 Q3.5,20.5 6,20.5 H17.5 Q20,20.5 20,18 V11 M10,14 L10.8,10.5 18.5,2.8 Q19.3,2 20.2,2.9 L21.2,3.9 Q22,4.8 21.2,5.6 L13.5,13.3 Z";
            case "folder" -> "M3,7 Q3,5 5,5 H9 L11.5,7.5 H19 Q21,7.5 21,9.5 V17 Q21,19 19,19 H5 Q3,19 3,17 Z";
            case "computer" -> "M5,4 H19 Q21,4 21,6 V15 Q21,17 19,17 H5 Q3,17 3,15 V6 Q3,4 5,4 Z M12,17 V20 M8,20 H16";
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
            case "stop" -> "M8,6 H16 Q18,6 18,8 V16 Q18,18 16,18 H8 Q6,18 6,16 V8 Q6,6 8,6 Z";
            default -> "M4,8 Q5,6 8,6 H20 M9,7 L8,15 Q8,17 6,18 M15,7 L14,15 Q14,19 19,17";
        }));
        return new Drawable() {
            final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            @Override public void draw(Canvas c) {
                p.setColor(color);
                p.setStyle("stop".equals(name) ? Paint.Style.FILL : Paint.Style.STROKE);
                p.setStrokeWidth("more".equals(name) || "menu".equals(name) ? 3.4f : 1.9f);
                p.setStrokeJoin(Paint.Join.ROUND);
                p.setStrokeCap(Paint.Cap.ROUND);
                int saved = c.save();
                c.translate(getBounds().left, getBounds().top);
                c.scale(getBounds().width() / 24f, getBounds().height() / 24f);
                c.drawPath(shape, p);
                c.restoreToCount(saved);
            }
            @Override public int getIntrinsicWidth() { return dp(size); }
            @Override public int getIntrinsicHeight() { return dp(size); }
            @Override public void setAlpha(int alpha) { p.setAlpha(alpha); }
            @Override public void setColorFilter(android.graphics.ColorFilter filter) { p.setColorFilter(filter); }
            @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
        };
    }

    void toast(String message) { Toast.makeText(a, message, Toast.LENGTH_SHORT).show(); }

    /** Bottom sheet containing a scrollable body so approval text is never truncated. */
    final class Sheet {
        final AlertDialog dialog;
        final LinearLayout body;
        Sheet(String title) {
            LinearLayout surface = col();
            surface.setBackground(shape(bg, 26, 0));
            pad(surface, 12, 10, 12, 16);
            LinearLayout header = add(surface, row(), M, W);
            TextView label = add(header, text(title, 19, ink, true), 0, W, 1);
            pad(label, 12, 8);
            dialog = new AlertDialog.Builder(a).setView(surface).create();
            add(header, action("close", "关闭", dialog::dismiss), 46, 46);
            ScrollView scroll = add(surface, new ScrollView(a), M, W);
            body = col();
            scroll.addView(body, new ScrollView.LayoutParams(M, W));
        }
        TextView detail(String s) {
            TextView desc = add(body, text(s, 15, muted, false), M, W);
            pad(desc, 12, 8, 12, 14);
            return desc;
        }
        TextView item(String s, boolean selected, Runnable tap) {
            TextView opt = add(body, text(s, 16, selected ? accent : ink, selected), M, W);
            pad(opt, 14, 14);
            opt.setGravity(Gravity.CENTER_VERTICAL);
            opt.setMinHeight(dp(52));
            opt.setBackground(ripple(selected ? tint : 0, 16, 0));
            if (selected) opt.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, glyph("check", accent, 18), null);
            opt.setOnClickListener(v -> { dialog.dismiss(); tap.run(); });
            return opt;
        }
        void show() {
            if (a.isFinishing() || a.isDestroyed()) return;
            dialog.show();
            Window w = dialog.getWindow();
            if (w == null) return;
            w.setBackgroundDrawable(new ColorDrawable(0));
            w.setDimAmount(.28f);
            w.setGravity(Gravity.BOTTOM);
            w.setLayout(Math.min(dp(560), a.getResources().getDisplayMetrics().widthPixels - dp(20)), W);
            w.getDecorView().setPadding(0, dp(48), 0, dp(10));
            w.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
    }

    View illustration() {
        return new View(a) {
            final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            final Drawable logo = glyph("pi", ink, 40);
            void rect(Canvas c, float l, float t, float r, float b, float radius, int color) {
                p.setStyle(Paint.Style.FILL);
                p.setColor(color);
                c.drawRoundRect(l, t, r, b, radius, radius, p);
            }
            @Override protected void onDraw(Canvas c) {
                float scale = Math.min(getWidth()/310f, getHeight()/214f);
                c.translate((getWidth() - 310*scale)/2, (getHeight() - 214*scale)/2);
                c.scale(scale, scale);
                p.setStrokeWidth(1);
                p.setStyle(Paint.Style.STROKE);
                p.setColor(line);
                for (int r = 65; r <= 103; r += 19) c.drawCircle(151,105,r,p);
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
                rect(c, 199, 117, 233, 151, 17, tint);
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeCap(Paint.Cap.ROUND);
                p.setStrokeWidth(2.7f);
                p.setColor(accent);
                c.drawLine(209,134,214,139,p);
                c.drawLine(214,139,223,129,p);
                rect(c, 166, 124, 174, 132, 4, accent);
                rect(c, 153, 124, 161, 132, 4, accent);
                rect(c, 140, 124, 148, 132, 4, accent);
            }
        };
    }
}
