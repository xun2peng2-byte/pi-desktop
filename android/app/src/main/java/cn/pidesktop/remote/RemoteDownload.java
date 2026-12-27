package cn.pidesktop.remote;

import android.net.Uri;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;

import static cn.pidesktop.remote.Wire.obj;

/** One in-flight chunk at a time. Only offer the system picker for a complete file. */
final class RemoteDownload {
    private final MainActivity a;
    private final FileSheet sheet;
    private final RemoteFile file;
    private final String session;
    private volatile File staged;
    private long offset;
    private volatile boolean cancelled;

    RemoteDownload(MainActivity activity, FileSheet preview, RemoteFile info, String sessionFile) {
        a = activity;
        sheet = preview;
        file = info;
        session = sessionFile;
    }

    void start() {
        if ("too-large".equals(file.kind)) next();
        else save();
    }

    private void next() {
        sheet.progress("正在下载 " + RemoteFile.sizeLabel(offset) + " / " + RemoteFile.sizeLabel(file.size));
        a.fileCommand(obj("type", "download_file", "file", session, "path", file.path,
                "offset", offset, "expectedSize", file.size, "expectedMtime", file.mtime), response -> {
            if (cancelled) return;
            if (response == null || !response.optBoolean("success")) {
                finish(response == null ? "电脑未响应，请重试" : response.optString("error", "下载失败，请重试"));
                return;
            }
            Photos.IO.execute(() -> append(response.optJSONObject("data")));
        });
    }

    private void append(JSONObject part) {
        try {
            byte[] bytes = file.chunk(part, offset);
            if (staged == null) staged = File.createTempFile("pi-remote-", ".part", a.getCacheDir());
            try (OutputStream stream = new FileOutputStream(staged, true)) {
                stream.write(bytes);
            }
            if (cancelled) { discard(); return; }
            a.main.post(() -> {
                if (cancelled) { discard(); return; }
                offset += bytes.length;
                if (offset == file.size) save();
                else next();
            });
        } catch (IOException | IllegalArgumentException e) {
            a.main.post(() -> finish("下载失败，请重新打开文件后重试"));
        }
    }

    private void save() {
        sheet.progress("选择保存位置…");
        a.saveAs(file.name, file.mediaType, uri -> {
            if (uri == null || cancelled) { finish(""); return; }
            sheet.progress("正在保存…");
            Photos.IO.execute(() -> write(uri));
        });
    }

    private void write(Uri uri) {
        try (OutputStream stream = a.getContentResolver().openOutputStream(uri, "wt")) {
            if (stream == null) throw new IOException();
            if (staged != null) Files.copy(staged.toPath(), stream);
            else stream.write(file.bytes());
        } catch (IOException | SecurityException | IllegalArgumentException e) {
            a.main.post(() -> finish("无法保存文件，请换一个位置再试"));
            return;
        }
        a.main.post(() -> finish("已保存 " + file.name));
    }

    void cancel() {
        cancelled = true;
        discard();
    }

    private void discard() {
        File temp = staged;
        if (temp != null) Photos.IO.execute(temp::delete);
    }

    private void finish(String notice) {
        discard();
        if (!cancelled) sheet.downloadFinished(notice);
    }
}
