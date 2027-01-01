package cn.pidesktop.remote;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.IBinder;

import java.util.HashSet;
import java.util.Set;

/**
 * Explicit, user-visible background continuation for phone messaging.
 * The activity owns the same socket throughout. No second registration,
 * no boot receiver and no content or project paths in notifications.
 */
public final class MessageService extends Service {
    private static final String ONGOING = "connection", ALERTS = "attention", STOP = "stop";
    static final String EXTRA_FILE = "cn.pidesktop.remote.FILE";
    private static final int LIVE_ID = 1, ALERT_BASE = 100;
    private static MessageService live;
    private boolean connected = true;
    private String pendingFile;
    private final Set<Integer> activeAlerts = new HashSet<>();
    private final Set<String> pendingApprovals = new HashSet<>();
    private NotificationManager manager;

    static boolean active() { return live != null; }

    static boolean allowed(Context context) {
        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            return false;
        return context.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    static void start(Context context) {
        if (allowed(context)) context.startForegroundService(new Intent(context, MessageService.class));
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, MessageService.class));
    }

    static void connection(boolean ready) {
        if (live != null && live.connected != ready) {
            live.connected = ready;
            live.manager.notify(LIVE_ID, live.ongoing());
        }
    }

    static String takeFile() {
        if (live == null) return null;
        String target = live.pendingFile;
        live.pendingFile = null;
        live.pendingApprovals.clear();
        for (int id : new HashSet<>(live.activeAlerts)) live.manager.cancel(id);
        live.activeAlerts.clear();
        return target;
    }

    private static int alertId(String file) {
        return ALERT_BASE + (Math.abs(file == null ? 0 : file.hashCode()) % 4096);
    }

    private PendingIntent open(boolean alert, String file, int requestCode) {
        Intent i = new Intent(this, MainActivity.class);
        if (alert) {
            i.setAction("cn.pidesktop.remote.SHOW_REQUEST");
            if (file != null && !file.isEmpty()) i.putExtra(EXTRA_FILE, file);
        }
        i.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, requestCode, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification ongoing() {
        PendingIntent close = PendingIntent.getService(this, 3,
                new Intent(this, MessageService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, ONGOING)
                .setSmallIcon(R.drawable.ic_status).setContentTitle("PI Remote")
                .setContentText(connected ? "后台同步会话中" : "连接中断，等待电脑重新上线")
                .setShowWhen(false).setOngoing(true).setOnlyAlertOnce(true)
                .setContentIntent(open(false, null, 1)).setVisibility(Notification.VISIBILITY_PRIVATE)
                .addAction(new Notification.Action.Builder(null, "停止后台同步", close).build()).build();
    }

    static void notifyUser(String kind, String file) {
        if (live == null || !allowed(live)) return;
        boolean approval = "approval".equals(kind);
        if (!approval && !"settled".equals(kind)) return;
        String key = file == null ? "" : file;
        if (!approval && live.pendingApprovals.contains(key)) return;
        if (approval) live.pendingApprovals.add(key);
        live.pendingFile = key;
        int id = alertId(key);
        live.activeAlerts.add(id);
        Notification notification = new Notification.Builder(live, ALERTS)
                .setSmallIcon(R.drawable.ic_status).setContentTitle(approval ? "有一步需要你确认" : "电脑上的任务已结束")
                .setContentText("点按返回 PI Remote 查看会话")
                .setContentIntent(live.open(true, key, id)).setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).build();
        live.manager.notify(id, notification);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction()) || !allowed(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(ONGOING, "后台会话连接", NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(ALERTS, "审批和任务完成", NotificationManager.IMPORTANCE_DEFAULT));
        startForeground(LIVE_ID, ongoing());
        live = this;
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        if (live == this) {
            for (int id : new HashSet<>(activeAlerts)) manager.cancel(id);
            activeAlerts.clear();
            live = null;
        }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
