package cn.pidesktop.remote;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

public final class UpdateJob extends JobService {
    private static final int PERIODIC = 501, AFTER_EXIT = 502;
    private final Set<JobParameters> running = ConcurrentHashMap.newKeySet();

    static void schedule(Context context, boolean soon) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (!AppUpdates.automatic(context)) {
            scheduler.cancel(PERIODIC);
            scheduler.cancel(AFTER_EXIT);
            return;
        }
        if (!soon && scheduler.getPendingJob(PERIODIC) != null) return;
        JobInfo.Builder job = new JobInfo.Builder(soon ? AFTER_EXIT : PERIODIC, new ComponentName(context, UpdateJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY);
        if (soon) job.setMinimumLatency(TimeUnit.MINUTES.toMillis(2));
        else job.setPeriodic(TimeUnit.HOURS.toMillis(6)).setPersisted(true);
        try { scheduler.schedule(job.build()); }
        catch (RuntimeException unavailable) { /* foreground checks still work */ }
    }

    @Override public boolean onStartJob(JobParameters params) {
        if (!AppUpdates.automatic(this)) return false;
        running.add(params);
        AppUpdates.IO.execute(() -> {
            try {
                if (!running.contains(params)) return;
                UpdateFeed release = AppUpdates.check(this, false);
                if (running.contains(params) && release != null && AppUpdates.canInstallInBackground(this, release))
                    UpdateInstaller.install(this, AppUpdates.apk(this), release, false);
            } catch (Exception ignored) {
                // No prompts or tight retries on a bad network or an invalid release.
            } finally {
                new android.os.Handler(getMainLooper()).post(() -> {
                    if (running.remove(params)) jobFinished(params, false);
                    MainActivity a = AppUpdates.visible();
                    if (a != null) a.updates.refresh();
                });
            }
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        running.remove(params);
        return false;
    }
}
