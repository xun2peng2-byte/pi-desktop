package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.RandomAccessFile;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.Future;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Wire.obj;

/**
 * Protocol-safe sequential upload with background read+Base64 prefetch of chunk k+1
 * while chunk k is in flight over the relay (overlaps disk/encoding I/O with network RTT).
 */
final class AttachmentUpload {
    private record PreparedChunk(int index, long offset, int length, JSONObject command) {}

    private final MainActivity a;
    private final String session;
    private final List<Attachment> files;
    private final Consumer<String> progress, complete;
    private final long total;
    private long sent, offset;
    private int index, chunk;
    private String id;
    private boolean cancelled;
    private Future<PreparedChunk> prefetched;

    AttachmentUpload(MainActivity a, String session, List<Attachment> files, Consumer<String> progress, Consumer<String> complete) {
        this.a = a;
        this.session = session;
        this.files = files;
        this.progress = progress;
        this.complete = complete;
        total = files.stream().mapToLong(Attachment::size).sum();
    }

    void start() {
        JSONArray metadata = new JSONArray();
        for (Attachment file : files) metadata.put(file.metadata());
        progress.accept("准备上传…");
        send(obj("type", "upload_start", "files", metadata), data -> {
            id = data.optString("uploadId");
            chunk = data.optInt("chunkSize");
            if (id.isEmpty() || chunk <= 0 || chunk > 256 * 1024) fail("请更新 PI Desktop 后再发送附件");
            else next();
        });
    }

    private void send(JSONObject command, Consumer<JSONObject> success) {
        a.uploadCommand(session, command, response -> {
            if (cancelled) return;
            if (response == null || !response.optBoolean("success") || response.optJSONObject("data") == null)
                fail(response == null ? "上传中断，附件已保留，请重试" : response.optString("error", "上传失败，请重试"));
            else success.accept(response.optJSONObject("data"));
        });
    }

    private Future<PreparedChunk> prepareAsync(int fileIdx, long fileOffset) {
        if (fileIdx >= files.size()) return null;
        Attachment file = files.get(fileIdx);
        return Photos.IO.submit(() -> {
            try (RandomAccessFile in = new RandomAccessFile(file.file(), "r")) {
                int len = (int) Math.min(file.size() - fileOffset, chunk);
                byte[] block = new byte[len];
                in.seek(fileOffset);
                in.readFully(block);
                JSONObject part = obj("type", "upload_chunk", "uploadId", id, "index", fileIdx, "offset", fileOffset,
                        "data", Base64.getEncoder().encodeToString(block));
                return new PreparedChunk(fileIdx, fileOffset, len, part);
            }
        });
    }

    private void next() {
        if (index == files.size()) {
            complete.accept(id);
            return;
        }
        progress.accept("正在上传 " + (index + 1) + "/" + files.size() + "   ·   " + RemoteFile.sizeLabel(sent)
                + " / " + RemoteFile.sizeLabel(total) + "   ·   取消");
        Future<PreparedChunk> currentFuture = prefetched != null ? prefetched : prepareAsync(index, offset);
        prefetched = null;
        // Start preparing the next chunk immediately on Photos.IO while current chunk travels over the network.
        Attachment currentFile = files.get(index);
        long nextOffset = offset + Math.min(currentFile.size() - offset, chunk);
        int nextIndex = index;
        if (nextOffset >= currentFile.size()) { nextIndex++; nextOffset = 0; }
        final Future<PreparedChunk> lookahead = prepareAsync(nextIndex, nextOffset);
        Photos.IO.execute(() -> {
            try {
                PreparedChunk ready = currentFuture.get();
                a.main.post(() -> {
                    if (cancelled) { if (lookahead != null) lookahead.cancel(true); return; }
                    prefetched = lookahead;
                    send(ready.command(), data -> {
                        if (data.optLong("offset", -1) != ready.offset() + ready.length()) {
                            fail("附件传输不完整，请重试");
                            return;
                        }
                        sent += ready.length();
                        offset += ready.length();
                        if (offset == currentFile.size()) { index++; offset = 0; }
                        next();
                    });
                });
            } catch (Exception unreadable) {
                if (lookahead != null) lookahead.cancel(true);
                a.main.post(() -> fail("无法读取附件，请重新选择"));
            }
        });
    }

    void cancel() {
        if (cancelled) return;
        cancelled = true;
        if (prefetched != null) { prefetched.cancel(true); prefetched = null; }
        if (id != null && !id.isEmpty() && a.usable())
            a.uploadCommand(session, obj("type", "upload_cancel", "uploadId", id), ignored -> {});
    }

    private void fail(String reason) {
        if (cancelled) return;
        cancel();
        a.ui.toast(reason);
        complete.accept(null);
    }
}
