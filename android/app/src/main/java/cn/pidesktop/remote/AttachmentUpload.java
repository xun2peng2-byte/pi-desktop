package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.RandomAccessFile;
import java.util.Base64;
import java.util.List;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Wire.obj;

/** One acknowledged chunk at a time. A failed batch never submits a partial prompt. */
final class AttachmentUpload {
    private final MainActivity a;
    private final String session;
    private final List<Attachment> files;
    private final Consumer<String> progress, complete;
    private final long total;
    private long sent, offset;
    private int index, chunk;
    private String id;
    private boolean cancelled;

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

    private void next() {
        if (index == files.size()) {
            complete.accept(id);
            return;
        }
        Attachment file = files.get(index);
        progress.accept("正在上传 " + (index + 1) + "/" + files.size() + "   ·   " + RemoteFile.sizeLabel(sent)
                + " / " + RemoteFile.sizeLabel(total) + "   ·   取消");
        Photos.IO.execute(() -> {
            try (RandomAccessFile in = new RandomAccessFile(file.file(), "r")) {
                byte[] block = new byte[(int) Math.min(file.size() - offset, chunk)];
                in.seek(offset);
                in.readFully(block);
                JSONObject part = obj("type", "upload_chunk", "uploadId", id, "index", index, "offset", offset,
                        "data", Base64.getEncoder().encodeToString(block));
                a.main.post(() -> {
                    if (cancelled) return;
                    send(part, data -> {
                        if (data.optLong("offset", -1) != offset + block.length) { fail("附件传输不完整，请重试"); return; }
                        sent += block.length;
                        offset += block.length;
                        if (offset == file.size()) { index++; offset = 0; }
                        next();
                    });
                });
            } catch (Exception unreadable) {
                a.main.post(() -> fail("无法读取附件，请重新选择"));
            }
        });
    }

    void cancel() {
        if (cancelled) return;
        cancelled = true;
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
