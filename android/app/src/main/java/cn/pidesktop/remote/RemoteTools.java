package cn.pidesktop.remote;

import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;
import static cn.pidesktop.remote.Wire.obj;

/** Manages the paired computer's power and usage sheets independently of the current chat. */
final class RemoteTools {
    private final MainActivity a;
    private Ui.Sheet sheet;
    private UsagePanel usage;
    private JSONObject screen;
    private boolean changing;

    RemoteTools(MainActivity activity) { a = activity; }

    void close() {
        if (usage != null) usage.close();
        usage = null;
        if (sheet != null) sheet.dialog.dismiss();
        sheet = null;
    }

    void reset() {
        close();
        screen = null;
        changing = false;
    }

    private void open(String title) {
        close();
        Ui.Sheet panel = a.ui.new Sheet(title);
        sheet = panel;
        panel.dialog.setOnDismissListener(ignored -> {
            if (sheet != panel) return;
            sheet = null;
        });
    }

    void update(JSONObject value) {
        screen = value;
        if (sheet != null) renderPower();
    }

    String powerLabel() {
        return screen != null && screen.optBoolean("enabled") ? "电脑电源 · 熄屏在线已开启" : "电脑电源";
    }

    /** Open the current host's read-only report, releasing the panel on dismissal. */
    void usage() {
        if (!a.usable() || a.selected == null) { a.ui.toast("请先连接电脑"); return; }
        close();
        UsagePanel panel = new UsagePanel(a.ui, a.selected.name, a::queryUsage);
        usage = panel;
        panel.show(() -> { if (usage == panel) usage = null; });
    }

    void power() {
        if (!a.usable()) { a.ui.toast("请先连接电脑"); return; }
        open("电脑电源");
        renderPower();
        sheet.show();
    }

    static String displayLabel(JSONObject status) {
        if (!status.optBoolean("enabled")) return "跟随系统设置";
        return switch (status.optString("display")) {
            case "off" -> "已熄屏";
            case "rearming" -> "检测到亮屏，正在重新熄屏";
            case "unconfirmed" -> "Windows 未确认熄屏";
            case "error" -> "熄屏服务异常";
            default -> "正在请求熄屏";
        };
    }

    private void renderPower() {
        Ui u = a.ui;
        LinearLayout body = sheet.body;
        body.removeAllViews();
        if (screen == null || !screen.optBoolean("supported")) {
            sheet.detail(screen == null ? "请更新并重启电脑上的 PI Desktop，然后重新连接。" : "熄屏在线需要 Windows 电脑。");
            return;
        }
        boolean enabled = screen.optBoolean("enabled");
        boolean error = "error".equals(screen.optString("display")) || "unconfirmed".equals(screen.optString("display"));

        LinearLayout summary = u.add(body, u.row(), M, W);
        u.margin(summary, 0, 4, 0, 12);
        u.pad(summary, 16, 14);
        int tone = error ? u.warn : enabled ? u.accentChipText : u.ink;
        int fill = error ? u.warningSurface : enabled ? u.accentTint : u.surface;
        int stroke = error ? 0 : enabled ? u.accentBorder : u.hairline;
        summary.setBackground(u.card(fill, 16, stroke));
        u.add(summary, u.icon("laptop", tone, 22), 28, 28);
        u.gap(summary, 12);
        LinearLayout lines = u.add(summary, u.col(), 0, W, 1);
        u.add(lines, u.text(displayLabel(screen), 16, tone, true), M, W);
        u.gap(lines, 3);
        String power = screen.optBoolean("onBattery") ? "电池供电" : "已接电源";
        u.add(lines, u.text(a.selected.name + " · " + power
                + (screen.optBoolean("awake") ? " · 防休眠已开启" : ""), 12.5f, u.textSecondary, false), M, W);

        sheet.detail("熄屏后电脑持续运行，手机断开也生效。键鼠可能短暂唤亮屏幕，随后自动熄屏。回到这里可关闭并亮屏。");
        if (screen.optBoolean("sessionOnly")) sheet.detail("电脑无法保存配对，本次设置仅在退出 PI Desktop 前有效。");
        else sheet.detail("重启 PI Desktop 后自动恢复，停止配对后失效。电池供电时也会防止自动睡眠，建议接通电源。");
        if (screen.optBoolean("locked")) sheet.detail("Windows 已锁定，部分桌面操作需在电脑上解锁。后台测试仍可继续。");
        if (error) sheet.detail("电脑会自动重试。熄屏不会锁定电脑，也不能保证屏幕内容始终不可见。");

        TextView toggle = u.add(body, u.button(changing ? "正在应用…" : enabled ? "关闭熄屏并亮屏" : "开启熄屏在线",
                true, () -> setMode(!enabled)), M, W);
        u.margin(toggle, 0, 8, 0, 0);
        u.enable(toggle, !changing);
        if (error) {
            TextView retry = u.add(body, u.button("立即重试熄屏", false, () -> setMode(true)), M, W);
            u.margin(retry, 0, 8, 0, 0);
            u.enable(retry, !changing);
        }
    }

    private void setMode(boolean enabled) {
        if (changing || !a.usable() || screen == null) return;
        changing = true;
        renderPower();
        a.command("", obj("type", "set_screen_mode", "enabled", enabled, "version", screen.optString("version")), result -> {
            changing = false;
            if (result != null) update(result.optJSONObject("data"));
            else if (a.usable()) a.command("", obj("type", "screen_status"), fresh -> {
                if (fresh != null) update(fresh.optJSONObject("data"));
                else if (sheet != null) renderPower();
            });
        });
    }
}
