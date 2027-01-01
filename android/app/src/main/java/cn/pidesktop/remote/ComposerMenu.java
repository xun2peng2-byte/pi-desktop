package cn.pidesktop.remote;

import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.SystemClock;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.animation.DecelerateInterpolator;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/**
 * Unified ChatGPT-grade full-width bottom sheets for Model & Mode, Composer "+",
 * Slash Commands, Plugins & Skills, Workspace Projects, and Permissions.
 */
final class ComposerMenu {
    enum Kind { ADD, PROJECT, PERMISSION, MODEL, EFFORT, SLASH, TOOLS }

    static final boolean BACK_CALLBACK = Build.VERSION.SDK_INT >= 36;
    private static final int REOPEN_GUARD_MS = 260;

    final Kind kind;
    private final MainActivity a;
    private final Chat chat;
    private Ui.Sheet activeSheet;
    private long closedAt;

    ComposerMenu(MainActivity activity, Chat owner, Kind kind) {
        this.a = activity;
        this.chat = owner;
        this.kind = kind;
    }

    void open() {
        activeSheet = switch (kind) {
            case MODEL, EFFORT -> openModelSheet(a, chat);
            case PROJECT -> openProjectSheet(a, chat);
            case PERMISSION -> openPermissionSheet(a, chat);
            case SLASH -> openSlashCommandsSheet(a, chat);
            case TOOLS -> openToolsSheet(a, chat);
            default -> openPlusSheet(a, chat);
        };
        if (activeSheet != null) {
            activeSheet.dialog.setOnDismissListener(d -> {
                closedAt = SystemClock.uptimeMillis();
                activeSheet = null;
            });
        }
    }

    boolean showing() { return activeSheet != null && activeSheet.dialog.isShowing(); }
    boolean justClosed() { return SystemClock.uptimeMillis() - closedAt < REOPEN_GUARD_MS; }
    Ui.Sheet sheet() { return activeSheet; }

    void close() {
        if (activeSheet != null) {
            Ui.Sheet s = activeSheet;
            activeSheet = null;
            closedAt = SystemClock.uptimeMillis();
            if (s.dialog.isShowing()) s.dialog.dismiss();
        }
    }

    void back() {
        if (activeSheet != null) activeSheet.dismiss();
    }

    void refresh() { /* Sheets reflect live state when opened; close if invalidated via sync(). */ }

    void sync() {
        if (!showing()) return;
        if (kind == Kind.PERMISSION && !chat.permissionAvailable()) close();
    }

    // -------------------------------------------------------------------------
    // 1. Model & Mode Bottom Sheet
    // -------------------------------------------------------------------------

    /** Opens the ChatGPT-grade Model & Mode full-width bottom sheet. */
    static Ui.Sheet openModelSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Conversation data = chat.data;
        Ui.Sheet sheet = ui.new Sheet("模型与模式");
        LinearLayout body = sheet.body;

        List<JSONObject> allModels = new ArrayList<>();
        Set<String> dedupe = new HashSet<>();
        boolean hasAgy = false, hasCodex = false, hasPi = false;
        for (int i = 0; i < data.models.length(); i++) {
            JSONObject m = data.models.optJSONObject(i);
            if (m == null || m.optString("id").isEmpty() || m.optString("provider").isEmpty()) continue;
            String key = m.optString("provider") + "/" + m.optString("id");
            if (!dedupe.add(key)) continue;
            allModels.add(m);
            String k = kernelBucket(m.optString("provider"));
            if ("agy".equals(k)) hasAgy = true;
            else if ("codex".equals(k)) hasCodex = true;
            else hasPi = true;
        }

        String activeProvider = data.model.optString("provider");
        String activeId = data.model.optString("id");
        String defaultBucket = kernelBucket(activeProvider);
        if (allModels.isEmpty() || ("agy".equals(defaultBucket) && !hasAgy)
                || ("codex".equals(defaultBucket) && !hasCodex) || ("pi".equals(defaultBucket) && !hasPi)) {
            defaultBucket = hasAgy ? "agy" : hasCodex ? "codex" : hasPi ? "pi" : "all";
        }
        final String[] selectedTab = new String[]{defaultBucket};
        final String[] filter = new String[]{""};

        // Optional Antigravity login status / selectionError banner
        JSONObject googleKernel = data.kernels != null ? data.kernels.optJSONObject("google") : null;
        if (!data.selectionError.isEmpty() || googleKernel != null) {
            boolean err = !data.selectionError.isEmpty()
                    || (googleKernel != null && !googleKernel.optString("error").isEmpty());
            boolean connected = googleKernel != null && googleKernel.optBoolean("connected");
            String msg = !data.selectionError.isEmpty() ? data.selectionError
                    : err ? "Antigravity 官方登录异常 · " + googleKernel.optString("error")
                    : connected ? "Antigravity 官方登录 · 已连接"
                    : (googleKernel != null && !googleKernel.optBoolean("installed", true))
                    ? "电脑未检测到 Antigravity CLI" : "Antigravity 官方登录 · 未登录";
            TextView banner = ui.add(body, ui.text(msg, 12.5f,
                    err ? ui.warn : connected ? ui.accentChipText : ui.textSecondary, true), M, W);
            banner.setBackground(ui.shape(
                    err ? ui.warningSurface : connected ? ui.accentTint : ui.surface,
                    12, err ? 0 : connected ? ui.accentBorder : 0));
            ui.pad(banner, 12, 10);
            ui.margin(banner, 0, 2, 0, 12);
        }

        // 4-segment kernel pill (Antigravity | Codex | Pi | 全部)
        int kernelCount = (hasAgy ? 1 : 0) + (hasCodex ? 1 : 0) + (hasPi ? 1 : 0);
        LinearLayout tabBar = null;
        List<String> tabKeys = new ArrayList<>();
        List<String> tabLabels = new ArrayList<>();
        if (kernelCount > 1) {
            if (hasAgy) { tabKeys.add("agy"); tabLabels.add("Antigravity"); }
            if (hasCodex) { tabKeys.add("codex"); tabLabels.add("Codex"); }
            if (hasPi) { tabKeys.add("pi"); tabLabels.add("Pi"); }
            tabKeys.add("all"); tabLabels.add("全部");
            tabBar = ui.add(body, ui.row(), M, 38);
            tabBar.setBackground(ui.pill(ui.dark ? ui.bg : ui.surface, ui.hairline));
            ui.pad(tabBar, 3, 3);
            ui.margin(tabBar, 0, 0, 0, 12);
        }

        // Quick search when model list is long
        EditText queryInput = null;
        if (allModels.size() > 8) {
            LinearLayout searchBox = ui.add(body, ui.row(), M, 40);
            searchBox.setBackground(ui.pill(ui.surface, ui.hairline));
            ui.pad(searchBox, 12, 0);
            ui.margin(searchBox, 0, 0, 0, 10);
            ui.add(searchBox, ui.icon("search", ui.muted, 16), 18, 18);
            ui.gap(searchBox, 8);
            queryInput = ui.add(searchBox, ui.input("筛选模型"), 0, M, 1);
            queryInput.setSingleLine(true);
            queryInput.setTextSize(14f);
        }

        LinearLayout listBox = ui.add(body, ui.col(), M, W);
        final LinearLayout finalTabBar = tabBar;
        Runnable renderList = () -> {
            listBox.removeAllViews();
            String q = filter[0].toLowerCase(Locale.ROOT).trim();
            int shown = 0;
            for (boolean currentFirst : new boolean[]{true, false}) {
                for (JSONObject m : allModels) {
                    String provider = m.optString("provider"), id = m.optString("id");
                    String bucket = kernelBucket(provider);
                    if (!"all".equals(selectedTab[0]) && !selectedTab[0].equals(bucket)) continue;
                    boolean active = activeProvider.equals(provider) && activeId.equals(id);
                    if (active != currentFirst) continue;
                    String name = m.optString("displayName", m.optString("name", id));
                    String source = providerLabel(provider, data);
                    if (!q.isEmpty() && !(name + " " + id + " " + source).toLowerCase(Locale.ROOT).contains(q)) continue;
                    shown++;

                    LinearLayout row = ui.add(listBox, ui.row(), M, W);
                    row.setMinimumHeight(ui.dp(52));
                    ui.pad(row, 14, 10);
                    if (shown > 1) ui.margin(row, 0, 4, 0, 0);
                    row.setBackground(ui.ripple(active ? ui.rowSelected : 0, 14, 0));

                    LinearLayout labels = ui.add(row, ui.col(), 0, W, 1);
                    ui.add(labels, ui.label(name, 15f, ui.ink, true), M, W);
                    String sub = modelSubtitle(m, source, id, name);
                    if (!sub.isEmpty()) {
                        ui.gap(labels, 2);
                        ui.add(labels, ui.label(sub, 12.5f, ui.textSecondary, false), M, W);
                    }
                    if (active) {
                        ui.gap(row, 10);
                        ImageView check = ui.add(row, ui.icon("check", ui.dark ? ui.bg : Color.WHITE, 12), 20, 20);
                        check.setBackground(ui.circle(ui.ok, 0));
                    }
                    row.setSelected(active);
                    row.setOnClickListener(v -> {
                        ui.hapticTap(v);
                        sheet.dismiss();
                        if (!active && a.current(chat)) {
                            chat.change(Wire.obj("type", "set_model", "provider", provider, "modelId", id));
                        }
                    });
                }
            }
            if (shown == 0) {
                String empty = !q.isEmpty() ? "没有匹配的模型"
                        : !data.issue.isEmpty() ? data.issue
                        : data.ready ? "请先在电脑端登录模型服务。" : a.connectionLabel();
                TextView h = ui.add(listBox, ui.text(empty, 13.5f, ui.muted, false), M, W);
                ui.pad(h, 6, 12);
            } else if (kernelCount > 1) {
                TextView note = ui.add(listBox, ui.text("切换其他内核会在同一项目新建会话，原会话保留。", 12f, ui.muted, false), M, W);
                ui.pad(note, 4, 8, 4, 2);
            }
        };

        if (finalTabBar != null) {
            for (int i = 0; i < tabKeys.size(); i++) {
                String key = tabKeys.get(i);
                TextView tab = ui.add(finalTabBar, ui.label(tabLabels.get(i), 13f, ui.textSecondary, false), 0, M, 1);
                tab.setGravity(Gravity.CENTER);
                styleSegment(ui, tab, key.equals(selectedTab[0]));
                tab.setOnClickListener(v -> {
                    ui.hapticTap(v);
                    selectedTab[0] = key;
                    for (int n = 0; n < finalTabBar.getChildCount(); n++) {
                        styleSegment(ui, (TextView) finalTabBar.getChildAt(n), tabKeys.get(n).equals(key));
                    }
                    renderList.run();
                });
            }
        }

        if (queryInput != null) {
            queryInput.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int st, int c, int af) {}
                @Override public void onTextChanged(CharSequence s, int st, int b, int c) {}
                @Override public void afterTextChanged(Editable s) { filter[0] = s.toString(); renderList.run(); }
            });
        }
        renderList.run();

        // Reasoning Effort 3-segment (or N-segment) pill
        boolean canModify = chat.available() || chat.unstarted();
        if (data.levels.length() > 1) {
            View div = ui.add(body, ui.dividerView(), M, 1);
            ui.margin(div, 0, 12, 0, 12);
            TextView effortTitle = ui.add(body, ui.label("思考强度", 12.5f, ui.textSecondary, true), M, W);
            ui.pad(effortTitle, 4, 0, 4, 8);

            LinearLayout segBar = ui.add(body, ui.row(), M, 36);
            segBar.setBackground(ui.pill(ui.dark ? ui.bg : ui.surface, ui.hairline));
            ui.pad(segBar, 3, 3);
            final String[] selectedLevel = new String[]{data.effort};
            List<String> levelValues = new ArrayList<>();
            for (int i = 0; i < data.levels.length(); i++) {
                String lv = data.levels.optString(i);
                if (lv.isEmpty()) continue;
                levelValues.add(lv);
                TextView seg = ui.add(segBar, ui.label(Chat.levelLabel(lv), 13f, ui.textSecondary, false), 0, M, 1);
                seg.setGravity(Gravity.CENTER);
                styleSegment(ui, seg, lv.equals(selectedLevel[0]));
                seg.setOnClickListener(v -> {
                    if (!canModify) { ui.toast("请等待本轮完成后再切换思考强度"); return; }
                    ui.hapticTap(v);
                    if (lv.equals(selectedLevel[0])) return;
                    selectedLevel[0] = lv;
                    for (int n = 0; n < segBar.getChildCount(); n++) {
                        styleSegment(ui, (TextView) segBar.getChildAt(n), levelValues.get(n).equals(lv));
                    }
                    if (a.current(chat)) {
                        chat.change(Wire.obj("type", "set_thinking_level", "level", lv));
                    }
                });
            }
            ui.enable(segBar, canModify);
        }

        // Mode toggles: Swarm Mode, Plan Mode, Fast Mode (Codex)
        boolean showSwarm = chat.isAcp() && data.swarmModeSupported;
        boolean showPlan = data.planSupported || chat.unstarted();
        boolean showFast = chat.isCodex();
        if (showSwarm || showPlan || showFast) {
            View div = ui.add(body, ui.dividerView(), M, 1);
            ui.margin(div, 0, 14, 0, 8);
            if (showSwarm) {
                toggleRow(ui, body, "swarm", "蜂群模式", "多代理并行协作处理复杂任务",
                        data.swarmMode, canModify, next -> {
                            if (a.current(chat)) chat.setSwarm(next);
                            sheet.surface.postDelayed(sheet::dismiss, 160);
                        });
            }
            if (showPlan) {
                boolean planEnabled = chat.unstarted() ? a.usable() : (chat.available() && data.planSupported);
                toggleRow(ui, body, "plan", "计划模式", "先制定实施方案，确认后再执行修改",
                        data.planMode, planEnabled, next -> {
                            if (a.current(chat)) chat.whenReady(chat::togglePlan);
                            sheet.surface.postDelayed(sheet::dismiss, 160);
                        });
            }
            if (showFast) {
                boolean fastEnabled = canModify && data.model.optBoolean("fastAvailable");
                toggleRow(ui, body, "fast", "极速模式",
                        data.model.optBoolean("fastAvailable") ? "更快响应，可能增加额度消耗" : chat.speedLabel(),
                        data.fastMode && data.model.optBoolean("fastAvailable"), fastEnabled, next -> {
                            if (a.current(chat)) chat.setFast(next);
                            sheet.surface.postDelayed(sheet::dismiss, 160);
                        });
            }
        }

        sheet.show();
        return sheet;
    }

    // -------------------------------------------------------------------------
    // 2. Composer "+" Bottom Sheet
    // -------------------------------------------------------------------------

    /** Opens the ChatGPT-grade Composer "+" bottom sheet with 3 quick-action tiles + 4 vertical rows. */
    static Ui.Sheet openPlusSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Conversation data = chat.data;
        Ui.Sheet sheet = ui.new Sheet();
        LinearLayout body = sheet.body;

        boolean pickable = canPick(a, chat);
        boolean full = chat.draftState.attachments.size() >= Attachment.MAX_COUNT;
        if (!pickable) {
            TextView tip = ui.add(body, ui.text("请等待电脑连接并同步会话", 12.5f, ui.muted, false), M, W);
            ui.pad(tip, 4, 2, 4, 8);
        } else if (full) {
            TextView tip = ui.add(body, ui.text("附件已满 " + Attachment.MAX_COUNT + " 个", 12.5f, ui.warn, false), M, W);
            ui.pad(tip, 4, 2, 4, 8);
        } else if (data.running && !data.steerAttachments) {
            TextView tip = ui.add(body, ui.text("当前电脑端需等本轮结束后才能发送附件", 12.5f, ui.muted, false), M, W);
            ui.pad(tip, 4, 2, 4, 8);
        }

        // Top 3-column equal 82dp quick-action tiles
        LinearLayout tiles = ui.add(body, ui.row(), M, W);
        ui.margin(tiles, 0, 4, 0, 0);
        boolean imgAllowed = pickable && !full;
        boolean fileAllowed = pickable && !full && (chat.unstarted() || data.fileUploads);

        quickTile(ui, tiles, "camera", "拍照", imgAllowed, () -> {
            sheet.dismiss();
            if (canPick(a, chat)) a.pickAttachments("camera");
            else ui.toast("会话状态已变化，请稍后重试");
        });
        ui.gap(tiles, 10);
        quickTile(ui, tiles, "photo", "相册", imgAllowed, () -> {
            sheet.dismiss();
            if (canPick(a, chat)) a.pickAttachments("photos");
            else ui.toast("会话状态已变化，请稍后重试");
        });
        ui.gap(tiles, 10);
        boolean remoteAllowed = fileAllowed || (a.usable() && data.ready);
        quickTile(ui, tiles, "folder", "远程文件", remoteAllowed, () -> {
            sheet.dismiss();
            if (fileAllowed && canPick(a, chat)) a.pickAttachments("files");
            else if (a.usable() && data.ready) chat.pickFile();
            else ui.toast("会话状态已变化，请稍后重试");
        });

        // 1dp hairline divider
        View divider = ui.add(body, ui.dividerView(), M, 1);
        ui.margin(divider, 0, 14, 0, 8);

        // 4 vertical action rows with subtitles
        boolean idleOrFresh = chat.unstarted() ? a.usable() : chat.available();

        actionRow(ui, body, "command", ui.ink, "斜杠命令", "/review、/test、/plan 快捷命令", true, () -> {
            sheet.dismiss();
            openSlashCommandsSheet(a, chat);
        });

        Drafts.Tool activeTool = chat.draftState.tool;
        String pluginSub = activeTool != null ? "已选择：" + activeTool.name()
                : (!chat.unstarted() && !data.composerTools ? "需更新电脑端支持插件" : "挂载电脑端工具与技能");
        actionRow(ui, body, "plugin", activeTool != null ? ui.accent : ui.ink,
                "插件与技能", pluginSub, chat.unstarted() ? a.usable() : (idleOrFresh && data.composerTools), () -> {
                    sheet.dismiss();
                    openToolsSheet(a, chat);
                });

        String hostName = a.selected != null ? a.selected.name : "";
        String wsSub = hostName.isEmpty() ? chat.projectLabel() : chat.projectLabel() + " · " + hostName;
        actionRow(ui, body, "folder", ui.ink, "工作区项目", wsSub, true, () -> {
            sheet.dismiss();
            openProjectSheet(a, chat);
        });

        String permLabel = data.permissionLabel();
        String permSub = permLabel.isEmpty() ? "查看或调整当前会话权限" : permLabel;
        boolean permEnabled = chat.unstarted() || chat.permissionAvailable();
        actionRow(ui, body, "shield", data.elevated() ? ui.danger : ui.ink,
                "权限模式", permSub, permEnabled, () -> {
                    sheet.dismiss();
                    openPermissionSheet(a, chat);
                });

        sheet.show();
        return sheet;
    }

    // -------------------------------------------------------------------------
    // 3. Slash Commands, Plugins & Skills, Workspace Project, Permissions Sheets
    // -------------------------------------------------------------------------

    static Ui.Sheet openSlashCommandsSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Ui.Sheet sheet = ui.new Sheet("斜杠命令");
        for (ComposerActions.SlashCommand cmd : ComposerActions.slashCommands()) {
            sheet.item("command", cmd.command(), cmd.description(), false, () -> {
                if (a.current(chat)) chat.insertSlashCommand(cmd.command());
            });
        }
        sheet.show();
        return sheet;
    }

    static Ui.Sheet openToolsSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Ui.Sheet sheet = ui.new Sheet("插件与技能");
        TextView state = sheet.detail(chat.data.issue.isEmpty() ? "正在读取可用插件与技能…" : chat.data.issue);
        sheet.show();
        if (!chat.data.ready && !chat.unstarted()) return sheet;
        chat.catalog(result -> {
            if (!sheet.dialog.isShowing() || !a.current(chat)) return;
            JSONArray choices = Conversation.array(result == null ? null : result.optJSONObject("data"), "tools");
            if (result == null || !result.optBoolean("success")) {
                state.setText("加载失败，请关闭后重试");
            } else if (choices.length() == 0) {
                state.setText("当前会话没有可用插件或技能");
            } else {
                sheet.body.removeView(state);
                for (int i = 0; i < choices.length(); i++) {
                    JSONObject choice = choices.optJSONObject(i);
                    if (choice == null) continue;
                    Drafts.Tool tool = new Drafts.Tool(choice.optString("id"), choice.optString("name"));
                    String desc = choice.optString("description", "");
                    boolean selected = tool.equals(chat.draftState.tool);
                    sheet.item("plugin", tool.name(), desc, selected, () -> {
                        if (a.current(chat)) chat.setTool(selected ? null : tool);
                    });
                }
            }
        });
        return sheet;
    }

    static Ui.Sheet openProjectSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Ui.Sheet sheet = ui.new Sheet("工作区项目");
        if (a.usable() && chat.data.ready) {
            sheet.item("document", "预览项目内文件", "输入相对路径查看电脑端代码或日志", false, () -> {
                if (a.current(chat)) chat.pickFile();
            });
            View div = ui.add(sheet.body, ui.dividerView(), M, 1);
            ui.margin(div, 0, 8, 0, 8);
        }
        List<String> entries = a.projects();
        if (entries.isEmpty()) {
            sheet.detail(a.usable() ? "请在电脑上打开项目" : a.connectionLabel());
        } else {
            for (String path : entries) {
                boolean active = path.equals(chat.data.cwd);
                sheet.item("folder", MainActivity.basename(path), path, active, () -> {
                    if (!a.current(chat)) return;
                    if (chat.unstarted()) a.startup.choose(chat, path);
                    else ui.toast("已开始会话的项目不可更改，新建会话可切换项目");
                });
            }
        }
        sheet.show();
        return sheet;
    }

    static Ui.Sheet openPermissionSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Ui.Sheet sheet = ui.new Sheet("权限模式");
        renderPermissionsInto(a, chat, sheet);
        sheet.show();
        return sheet;
    }

    private static void renderPermissionsInto(MainActivity a, Chat chat, Ui.Sheet sheet) {
        Ui ui = a.ui;
        Conversation data = chat.data;
        sheet.body.removeAllViews();
        boolean hasCachedAcp = chat.isAcp() && data.acpModes.length() > 0;
        if (!data.ready && !hasCachedAcp) {
            sheet.detail(data.issue.isEmpty() ? "会话权限由电脑确认" : data.issue);
            return;
        }
        if (data.fullAccess) {
            sheet.detail("完全权限已开启，对这台电脑的所有项目生效。");
            if (data.fullAccessSupported) {
                sheet.item("shield", "关闭完全权限", "恢复各会话原来的权限设置", false, () -> {
                    if (a.current(chat)) chat.fullAccess(false);
                });
            } else {
                sheet.detail("请在电脑的「设置 → 工作环境」中关闭。");
            }
            return;
        }
        if (chat.isCodex()) {
            for (String mode : new String[]{"read-only", "workspace-write", "danger-full-access"}) {
                permissionModeRow(a, chat, sheet, mode, mode);
            }
        } else if (chat.isAcp()) {
            for (int i = 0; i < data.acpModes.length(); i++) {
                JSONObject row = data.acpModes.optJSONObject(i);
                if (row != null) permissionModeRow(a, chat, sheet, row.optString("id"), row.optString("name", row.optString("id")));
            }
        }
        if (data.fullAccessSupported) {
            View div = ui.add(sheet.body, ui.dividerView(), M, 1);
            ui.margin(div, 0, 8, 0, 8);
            actionRow(ui, sheet.body, "shield", ui.danger, "完全权限", "所有项目生效，高危操作也不再确认", true, () ->
                    renderPermissionConfirm(a, chat, sheet, "开启完全权限？",
                            "「" + a.selected.name + "」上所有项目的 AI 都可直接执行命令、联网、读写项目外文件、调用工具和修改数据库，高危操作也不再询问。"
                                    + "计划模式和数据源只读保护仍然有效，可随时关闭。",
                            "开启完全权限", () -> chat.fullAccess(true)));
        } else if (data.ready) {
            sheet.detail("更新电脑端 PI Desktop 后，可在这里开启完全权限。");
        }
    }

    private static void permissionModeRow(MainActivity a, Chat chat, Ui.Sheet sheet, String mode, String name) {
        Ui ui = a.ui;
        String label = Conversation.permissionLabel(mode, name);
        String hint = Conversation.permissionHint(mode);
        boolean active = chat.data.permission.equals(mode);
        if (Conversation.elevated(mode) && !active) {
            actionRow(ui, sheet.body, "shield", ui.danger, label, hint, true, () ->
                    renderPermissionConfirm(a, chat, sheet, "切换为「" + label + "」？",
                            "这个模式可能允许直接修改文件、执行命令和联网。",
                            "确认切换", () -> chat.permission(mode)));
        } else {
            sheet.item("shield", label, hint, active, () -> {
                if (!active && a.current(chat)) chat.permission(mode);
            });
        }
    }

    private static void renderPermissionConfirm(MainActivity a, Chat chat, Ui.Sheet sheet,
                                                String title, String detail, String actionLabel, Runnable apply) {
        Ui ui = a.ui;
        sheet.body.removeAllViews();
        actionRow(ui, sheet.body, "back", ui.ink, title, "返回权限列表", true,
                () -> renderPermissionsInto(a, chat, sheet));
        sheet.detail(detail);
        TextView confirmBtn = ui.add(sheet.body, ui.text(actionLabel, 15.5f, Color.WHITE, true), M, W);
        confirmBtn.setGravity(Gravity.CENTER);
        confirmBtn.setMinHeight(ui.dp(48));
        confirmBtn.setBackground(ui.ripple(ui.danger, 24, 0));
        ui.pad(confirmBtn, 16, 10);
        ui.margin(confirmBtn, 0, 8, 0, 4);
        confirmBtn.setOnClickListener(v -> {
            ui.hapticTap(v);
            sheet.dismiss();
            if (a.current(chat)) apply.run();
        });
    }

    // -------------------------------------------------------------------------
    // Shared UI Builders
    // -------------------------------------------------------------------------

    private static void quickTile(Ui ui, LinearLayout parent, String iconKey, String label,
                                  boolean enabled, Runnable tap) {
        LinearLayout tile = ui.add(parent, ui.col(), 0, 82, 1);
        tile.setGravity(Gravity.CENTER);
        int bg = ui.dark ? 0xFF2A2A2A : 0xFFF5F5F5;
        tile.setBackground(ui.ripple(bg, 16, 0));
        ui.add(tile, ui.icon(iconKey, ui.ink, 22), 24, 24);
        ui.gap(tile, 7);
        TextView text = ui.add(tile, ui.label(label, 13f, ui.ink, true), W, W);
        text.setGravity(Gravity.CENTER);
        tile.setContentDescription(label);
        ui.enable(tile, enabled);
        tile.setOnClickListener(v -> {
            if (!enabled) return;
            ui.hapticTap(v);
            tap.run();
        });
    }

    private static LinearLayout actionRow(Ui ui, LinearLayout parent, String iconKey, int iconColor,
                                          String title, String subtitle, boolean enabled, Runnable tap) {
        LinearLayout row = ui.add(parent, ui.row(), M, W);
        row.setMinimumHeight(ui.dp(52));
        ui.pad(row, 8, 10);
        row.setBackground(ui.ripple(0, 14, 0));
        ui.add(row, ui.icon(iconKey, iconColor, 20), 24, 24);
        ui.gap(row, 14);
        LinearLayout col = ui.add(row, ui.col(), 0, W, 1);
        ui.add(col, ui.label(title, 15f, iconColor == ui.danger ? ui.danger : ui.ink, true), M, W);
        if (subtitle != null && !subtitle.isEmpty()) {
            ui.gap(col, 2);
            ui.add(col, ui.label(subtitle, 12.5f, ui.textSecondary, false), M, W);
        }
        ui.enable(row, enabled);
        row.setOnClickListener(v -> {
            if (!enabled) return;
            ui.hapticTap(v);
            tap.run();
        });
        return row;
    }

    private static void toggleRow(Ui ui, LinearLayout parent, String iconKey, String title, String subtitle,
                                  boolean initialChecked, boolean enabled, java.util.function.Consumer<Boolean> onToggle) {
        LinearLayout row = ui.add(parent, ui.row(), M, W);
        row.setMinimumHeight(ui.dp(52));
        ui.pad(row, 6, 10);
        row.setBackground(ui.ripple(0, 14, 0));
        ui.add(row, ui.icon(iconKey, ui.ink, 20), 24, 24);
        ui.gap(row, 14);
        LinearLayout col = ui.add(row, ui.col(), 0, W, 1);
        ui.add(col, ui.label(title, 15f, ui.ink, true), M, W);
        if (subtitle != null && !subtitle.isEmpty()) {
            ui.gap(col, 2);
            ui.add(col, ui.label(subtitle, 12.5f, ui.textSecondary, false), M, W);
        }
        ui.gap(row, 12);

        final boolean[] state = new boolean[]{initialChecked};
        FrameLayout sw = ui.add(row, new FrameLayout(ui.a), 44, 24);
        View thumb = new View(ui.a);
        thumb.setBackground(ui.circle(Color.WHITE, 0));
        thumb.setElevation(ui.dp(1));
        FrameLayout.LayoutParams thumbLp = new FrameLayout.LayoutParams(ui.dp(18), ui.dp(18), Gravity.CENTER_VERTICAL | Gravity.START);
        sw.addView(thumb, thumbLp);
        applySwitchVisual(ui, sw, thumb, initialChecked, false);

        ui.enable(row, enabled);
        row.setOnClickListener(v -> {
            if (!enabled) return;
            ui.hapticTap(v);
            state[0] = !state[0];
            applySwitchVisual(ui, sw, thumb, state[0], true);
            onToggle.accept(state[0]);
        });
    }

    private static void applySwitchVisual(Ui ui, FrameLayout track, View thumb, boolean checked, boolean animate) {
        int trackColor = checked ? ui.ok : (ui.dark ? 0xFF4A4A4A : 0xFFD4D4D4);
        track.setBackground(ui.pill(trackColor, 0));
        float targetX = ui.dp(checked ? 23 : 3);
        if (animate) {
            thumb.animate().translationX(targetX).setDuration(150)
                    .setInterpolator(new DecelerateInterpolator()).start();
        } else {
            thumb.setTranslationX(targetX);
        }
    }

    private static void styleSegment(Ui ui, TextView tab, boolean active) {
        tab.setSelected(active);
        if (active) {
            int thumbBg = ui.dark ? 0xFF333333 : 0xFFFFFFFF;
            int stroke = ui.dark ? 0 : ui.hairline;
            tab.setBackground(ui.ripple(thumbBg, 16, stroke));
            tab.setTextColor(ui.ink);
            tab.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        } else {
            tab.setBackground(ui.ripple(0, 16, 0));
            tab.setTextColor(ui.textSecondary);
            tab.setTypeface(Typeface.create("sans-serif", Typeface.NORMAL));
        }
    }

    private static boolean canPick(MainActivity a, Chat chat) {
        return a.current(chat) && (chat.unstarted() || a.usable() && chat.data.ready && !chat.busy());
    }

    private static String kernelBucket(String provider) {
        return switch (provider) {
            case "antigravity-acp" -> "agy";
            case "codex-app-server", "codex" -> "codex";
            default -> "pi";
        };
    }

    private static String providerLabel(String provider, Conversation data) {
        return switch (provider) {
            case "codex", "codex-app-server" -> "Codex";
            case "antigravity-acp" -> "Antigravity";
            case "pi" -> "Pi";
            default -> data.providers.optString(provider, provider);
        };
    }

    private static String modelSubtitle(JSONObject m, String source, String id, String name) {
        String desc = m.optString("description").trim();
        if (!desc.isEmpty()) return desc;
        if (!name.equals(id)) return source + " · " + id;
        return source;
    }
}
