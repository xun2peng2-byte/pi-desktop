package cn.pidesktop.remote;

import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;

/** Local receipt for the first tap. It is never inserted into the desktop transcript. */
final class FirstMessage {
    private static final int PREVIEW_LINES = 4;
    private final Ui ui;
    private final TextView bubble;
    private String submitted;

    FirstMessage(Ui ui, FrameLayout parent) {
        this.ui = ui;
        bubble = ui.text("", 15, ui.ink, false);
        bubble.setBackground(ui.shape(ui.soft, 20, 0));
        bubble.setMaxLines(PREVIEW_LINES);
        bubble.setEllipsize(TextUtils.TruncateAt.END);
        ui.pad(bubble, 16, 12);
        bubble.setVisibility(View.GONE);
        parent.addView(bubble);
    }

    /** Keep the sending indicator below the header and out of the keyboard's way. */
    void resize(int header) {
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(Ui.W, Ui.W, Gravity.TOP | Gravity.END);
        params.setMargins(ui.dp(54), ui.dp(header + 12), ui.dp(16), 0);
        bubble.setLayoutParams(params);
    }

    /** Show an unconfirmed first message until the host supplies a row or rejects it. */
    void begin(android.widget.EditText input) {
        String text = input.getText().toString();
        submitted = text;
        input.setText("");
        bubble.setText(bubble.getContext().getString(R.string.sending_first, text.isEmpty() ? "[附件]" : text));
    }

    /** Hide the local indicator immediately when the actual transcript arrives. */
    boolean show(boolean blank) {
        boolean visible = submitted != null && blank;
        bubble.setVisibility(visible ? View.VISIBLE : View.GONE);
        return visible;
    }

    /** Return the original text above any new typing on failure. Never clear a later edit on success. */
    void finish(android.widget.EditText input, boolean accepted) {
        if (!accepted && submitted != null) restore(input, submitted);
        submitted = null;
        bubble.setText("");
        bubble.setVisibility(View.GONE);
    }

    static void restore(android.widget.EditText input, String text) {
        if (text.isEmpty()) return;
        // Both drafts fit separately. Restoration must not truncate them when combined.
        android.text.InputFilter[] filters = input.getFilters();
        input.setFilters(new android.text.InputFilter[0]);
        try { input.getText().insert(0, text + (input.length() == 0 ? "" : "\n")); }
        finally { input.setFilters(filters); }
    }
}
