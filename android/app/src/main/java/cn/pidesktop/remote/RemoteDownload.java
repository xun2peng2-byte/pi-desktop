package cn.pidesktop.remote;

import android.net.Uri;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.file.Files;

import static cn.pidesktop.remote.Wire.obj;

/**
 * Pipelined sliding-window remote download (up to 4 concurrent positioned chunks in flight).
 * Only opens the system save picker once the complete file is verified and staged locally.
 */
final class RemoteDownload {
    private static final int WINDOW = 4;
    private static final int CHUNK_BYTES = 128 * 1024;
    private final MainActivity a;
    private final FileSheet sheet;
    private final RemoteFile file;
    private final String session;
    private final Object writeLock = new Object();
    private volatile File staged;
    private long nextRequestOffset;
    private long receivedBytes;
    private int inFlight;
    private volatile boolean cancelled;

    RemoteDownload(MainActivity activity, FileSheet preview, RemoteFile info, String sessionFile) {
        a = activity;
        sheet = preview;
        file = info;
        session = sessionFile;
    }

    void start() {
        if ("too-large".equals(file.kind)) pump();
        else save();
    }

    private void pump() {
        if (cancelled) return;
        if (receivedBytes >= file.size && inFlight == 0) {
            save();
            return;
        }
        sheet.progress("正在下载 " + RemoteFile.sizeLabel(receivedBytes) + " / " + RemoteFile.sizeLabel(file.size));
        while (!cancelled && inFlight < WINDOW && nextRequestOffset < file.size) {
            final long chunkOffset = nextRequestOffset;
            nextRequestOffset = Math.min(file.size, nextRequestOffset + CHUNK_BYTES);
            inFlight++;
            a.fileCommand(obj("type", "download_file", "file", session, "path", file.path,
                    "offset", chunkOffset, "expectedSize", file.size, "expectedMtime", file.mtime), response -> {
                if (cancelled) return;
                if (response == null || !response.optBoolean("success")) {
                    finish(response == null ? "电脑未响应，请重试" : response.optString("error", "下载失败，请重试"));
                    return;
                }
                Photos.IO.execute(() -> writeChunk(chunkOffset, response.optJSONObject("data")));
            });
        }
    }

    private void writeChunk(long expectedOffset, JSONObject part) {
        try {
            byte[] bytes = file.chunk(part, expectedOffset);
            synchronized (writeLock) {
                if (cancelled) { discard(); return; }
                if (staged == null) {
                    File tmp = File.createTempFile("pi-remote-", ".part", a.getCacheDir());
                    try (RandomAccessFile raf = new RandomAccessFile(tmp, "rw")) {
                        raf.setLength(file.size);
                    }
                    staged = tmp;
                }
                try (RandomAccessFile raf = new RandomAccessFile(staged, "rw")) {
                    raf.seek(expectedOffset);
                    raf.write(bytes);
                }
            }
            if (cancelled) { discard(); return; }
            a.main.post(() -> {
                if (cancelled) { discard(); return; }
                inFlight--;
                receivedBytes += bytes.length;
                if (receivedBytes >= file.size && inFlight == 0) save();
                else pump();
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
        staged = null;
        if (temp != null) Photos.IO.execute(temp::delete);
    }

    private void finish(String notice) {
        boolean wasCancelled = cancelled;
        cancelled = true;
        discard();
        if (!wasCancelled) sheet.downloadFinished(notice);
    }
}
