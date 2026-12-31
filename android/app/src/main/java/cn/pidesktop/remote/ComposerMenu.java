package cn.pidesktop.remote;

import android.graphics.Rect;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/** A bounded, scrollable menu above the composer, including when the IME is visible. */
final class ComposerMenu {
    private final MainActivity a;
    private final Chat chat;
    private final Ui ui;
    private final View anchor;
    private final PopupWindow popup;
    private final LinearLayout body;
    private final ScrollView scroll;
    private final Runnable resize = this::position;
    private final View.OnLayoutChangeListener layout = (v,l,t,r,b,ol,ot,or,ob) -> position();

    ComposerMenu(MainActivity activity, Chat owner, View anchor) {
        a = activity;
        chat = owner;
        ui = a.ui;
        this.anchor = anchor;
        scroll = new ScrollView(a);
        scroll.setBackground(ui.shape(ui.bg, 24, ui.line));
        scroll.setClipToOutline(true);
        body = ui.col();
        ui.pad(body, 10, 10);
        scroll.addView(body, new ScrollView.LayoutParams(M, W));
        popup = new PopupWindow(scroll, W, W, true);
        popup.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(0));
        popup.setOutsideTouchable(true);
        popup.setElevation(ui.dp(14));
        popup.setInputMethodMode(PopupWindow.INPUT_METHOD_NEEDED);
        popup.setOnDismissListener(() -> {
            chat.layout.removeOnLayoutChangeListener(layout);
            a.main.removeCallbacks(resize);
        });
    }

    private void position() {
        if (!a.current(chat) || !anchor.isAttachedToWindow()) { close(); return; }
        Rect frame = new Rect();
        anchor.getWindowVisibleDisplayFrame(frame);
        int[] xy = new int[2];
        anchor.getLocationOnScreen(xy);
        int gap = ui.dp(8);
        int width = Math.min(ui.dp(342), frame.width() - 2 * gap);
        int available = xy[1] - frame.top - 2 * gap;
        if (available < ui.dp(108) || width <= 0) {
            a.dismissKeyboard();
            available = Math.max(ui.dp(108), frame.height() - 2 * gap);
        }
        scroll.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(available, View.MeasureSpec.AT_MOST));
        int height = scroll.getMeasuredHeight();
        int x = Math.max(frame.left + gap, Math.min(xy[0], frame.right - width - gap));
        int y = Math.max(frame.top + gap, xy[1] - height - gap);
        if (popup.isShowing()) popup.update(x, y, width, height);
        else {
            popup.setWidth(width);
            popup.setHeight(height);
            popup.showAtLocation(anchor, Gravity.TOP | Gravity.START, x, y);
        }
    }

    void close() { popup.dismiss(); }

    private void row(String icon, String name, String subtitle, boolean active, boolean enabled, Runnable tap) {
        LinearLayout row = ui.add(body, ui.row(), M, W);
        ui.pad(row, 12, 11);
        row.setMinimumHeight(ui.dp(50));
        row.setBackground(ui.ripple(active ? ui.tint : 0, 15, 0));
        ui.add(row, ui.icon(icon, active ? ui.accent : ui.ink, 22), 24, 26);
        ui.gap(row, 15);
        LinearLayout labels = ui.add(row, ui.col(), 0, W, 1);
        ui.add(labels, ui.text(name, 16, active ? ui.accent : ui.ink, active), M, W);
        if (!subtitle.isEmpty()) ui.add(labels, ui.text(subtitle, 13, ui.muted, false), M, W).setMaxLines(2);
        if (active) ui.add(row, ui.icon("check", ui.accent, 18), 22, 24);
        row.setSelected(active);
        row.setOnClickListener(v -> {
            close();
            if (a.current(chat) && chat.available()) tap.run();
            else ui.toast("会话状态已变化，请稍后重试");
        });
        ui.enable(row, enabled);
    }

    void open() {
        Conversation data = chat.data;
        boolean idle = chat.available();
        boolean canAdd = idle && chat.draftState.attachments.size() < Attachment.MAX_COUNT;
        row("camera", "拍照", "", false, canAdd, () -> a.pickAttachments("camera"));
        row("photo", "上传照片", "", false, canAdd, () -> a.pickAttachments("photos"));
        row("document", "上传文件", data.fileUploads ? "" : "请更新电脑端 PI Desktop",
                false, canAdd && data.fileUploads, () -> a.pickAttachments("files"));
        String reason = !a.usable() || !data.ready ? "请等待电脑连接并同步会话" :
                !data.approvals.isEmpty() ? "请先处理审批请求" : !idle ? "请等待本轮操作完成" :
                        !data.planSupported ? "请更新电脑端 PI Desktop" : "";
        row("plan", "计划模式", reason, data.planMode, reason.isEmpty(), chat::togglePlan);
        if (idle && !canAdd) hint("已添加 8 个附件，移除后可继续添加");
        ui.gap(body, 6);
        ui.add(body, new View(a), M, 1).setBackgroundColor(ui.line);
        hint("插件与技能");
        TextView state = hint(!idle ? "会话空闲后可选择" : data.composerTools ? "正在读取…" : "请更新电脑端以加载插件与技能");
        chat.layout.addOnLayoutChangeListener(layout);
        position();
        if (!idle || !data.composerTools || !popup.isShowing()) return;
        a.composerTools(data.file, result -> {
            if (!popup.isShowing() || !a.current(chat)) return;
            JSONArray choices = Conversation.array(result == null ? null : result.optJSONObject("data"), "tools");
            if (result == null || !result.optBoolean("success")) state.setText("加载失败，请重新打开菜单");
            else if (choices.length() == 0) state.setText("当前会话没有可用插件或技能");
            else {
                state.setVisibility(View.GONE);
                for (int i = 0; i < choices.length(); i++) {
                    JSONObject choice = choices.optJSONObject(i);
                    if (choice == null) continue;
                    Drafts.Tool tool = new Drafts.Tool(choice.optString("id"), choice.optString("name"));
                    boolean selected = tool.equals(chat.draftState.tool);
                    String kind = "plugin".equals(choice.optString("kind")) ? "插件" : "技能";
                    String desc = choice.optString("description");
                    row("plugin", tool.name(), desc.isEmpty() ? kind : kind + " · " + desc,
                            selected, true, () -> chat.setTool(selected ? null : tool));
                }
            }
            a.main.post(resize);
        });
    }

    private TextView hint(String value) {
        TextView text = ui.add(body, ui.text(value, 14, ui.muted, false), M, W);
        ui.pad(text, 12, 9);
        return text;
    }
}
