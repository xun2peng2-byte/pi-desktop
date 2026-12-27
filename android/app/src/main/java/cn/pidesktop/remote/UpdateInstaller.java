package cn.pidesktop.remote;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Arrays;

import static android.content.pm.PackageInstaller.*;

public final class UpdateInstaller extends BroadcastReceiver {
    @SuppressWarnings("deprecation")
    private static Signature[] signers(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.signingInfo.getApkContentsSigners() : info.signatures;
    }

    @SuppressWarnings("deprecation")
    static void validate(Context context, File apk, UpdateFeed release) throws Exception {
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
        PackageInfo update = pm.getPackageArchiveInfo(apk.getPath(), flags);
        if (update == null || !installed.packageName.equals(update.packageName)
                || !release.version().equals(update.versionName)
                || release.code() != (Build.VERSION.SDK_INT >= 28 ? update.getLongVersionCode() : update.versionCode)
                || !release.newer(BuildConfig.VERSION_CODE, Build.VERSION.SDK_INT)
                || update.applicationInfo == null || update.applicationInfo.minSdkVersion > Build.VERSION.SDK_INT
                || signers(installed).length == 0 || !Arrays.equals(signers(installed), signers(update)))
            throw new IOException("Unexpected APK package, version or signer");
    }

    static void install(Context context, File apk, UpdateFeed release, boolean interactive) throws Exception {
        validate(context, apk, release);
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        SessionParams params = new SessionParams(SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(release.size());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(SessionParams.USER_ACTION_NOT_REQUIRED);
        int sessionId = installer.createSession(params);
        boolean submitted = false;
        try (Session session = installer.openSession(sessionId)) {
            try (FileInputStream in = new FileInputStream(apk);
                 OutputStream out = session.openWrite("base.apk", 0, release.size())) {
                // Recheck the exact bytes going into the private PackageInstaller session.
                release.verify(in, out);
                session.fsync(out);
            }
            if (!interactive && !AppUpdates.canInstallInBackground(context, release)) return;
            Intent status = new Intent(context, UpdateInstaller.class)
                    .putExtra("interactive", interactive).putExtra("version", release.code());
            // The OS fills in the result and, on some ROMs, a confirmation intent.
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            session.commit(PendingIntent.getBroadcast(context, sessionId, status, flags).getIntentSender());
            submitted = true;
        } finally {
            if (!submitted) abandon(installer, sessionId);
        }
    }

    private static void abandon(PackageInstaller installer, int id) {
        try { installer.abandonSession(id); } catch (RuntimeException ignored) { /* already finalized */ }
    }

    @Override public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(EXTRA_STATUS, STATUS_FAILURE);
        if (status == STATUS_SUCCESS) return;
        int version = intent.getIntExtra("version", 0);
        if (version <= BuildConfig.VERSION_CODE) return;
        // A background job must never open system UI over another app.
        AppUpdates.prefs(context).edit().putInt("confirm", version).apply();
        MainActivity activity = AppUpdates.visible();
        if (status == STATUS_PENDING_USER_ACTION) {
            Intent confirm = androidx.core.content.IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent.class);
            if (activity != null && confirm != null && intent.getBooleanExtra("interactive", false)) {
                try {
                    activity.startActivity(confirm);
                    return;
                } catch (RuntimeException ignored) { /* leave the verified update available */ }
            }
            abandon(context.getPackageManager().getPackageInstaller(), intent.getIntExtra(EXTRA_SESSION_ID, -1));
        }
        if (activity != null) activity.updates.installStopped(status == STATUS_FAILURE_ABORTED
                ? "已取消安装，可稍后继续" : "系统未完成安装，请检查安装权限和可用空间后重试");
    }
}
