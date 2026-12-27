package cn.pidesktop.remote;

import android.content.Context;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.provider.OpenableColumns;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

import static cn.pidesktop.remote.Wire.obj;

/** A private snapshot keeps the exact bytes available for retries after a picker grant ends. */
record Attachment(String name, File file, long size, String sha256, String image, Bitmap thumbnail) {
    static final int MAX_COUNT = 8;
    static final int MAX_BYTES = 64 * 1024 * 1024;
    static final int MAX_IMAGE_CHARS = 4 * 1024 * 1024;

    private static String displayName(Context context, Uri uri, String fallback) {
        try (Cursor cursor = context.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.trim().isEmpty()) return name.trim().replaceAll("[\\p{Cntrl}]", "_");
            }
        } catch (RuntimeException ignored) { /* some cloud providers do not return names */ }
        return fallback;
    }

    static List<Attachment> prepare(Context context, List<Uri> uris, boolean photos, List<Attachment> existing) throws Exception {
        if (uris.size() + existing.size() > MAX_COUNT) throw new IllegalArgumentException("一次最多添加 8 个附件");
        int remaining = MAX_BYTES, images = MAX_IMAGE_CHARS;
        for (Attachment item : existing) {
            if (item.file != null) remaining -= (int) item.size;
            else images -= item.image.length();
        }
        List<Attachment> result = new ArrayList<>();
        try {
            for (Uri uri : uris) {
                if (!"content".equals(uri.getScheme())) throw new IOException();
                String name = displayName(context, uri, photos ? "照片.jpg" : "附件");
                if (photos) {
                    String data = Photos.prepare(context, uri);
                    images -= data.length();
                    if (images < 0) throw new IllegalArgumentException("照片较多，请分次发送或作为文件上传");
                    result.add(new Attachment(name, null, data.length() * 3L / 4, "", data, Photos.fromBase64(data, 96)));
                } else {
                    Attachment item = copy(context, uri, name, remaining);
                    remaining -= (int) item.size;
                    result.add(item);
                }
            }
            return result;
        } catch (Exception error) {
            result.forEach(Attachment::discard);
            throw error;
        }
    }

    private static Attachment copy(Context context, Uri uri, String name, int limit) throws Exception {
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        File temp = File.createTempFile("pi-attachment-", ".part", context.getCacheDir());
        try (InputStream in = context.getContentResolver().openInputStream(uri);
             FileOutputStream out = new FileOutputStream(temp)) {
            if (in == null) throw new IOException();
            byte[] bytes = new byte[32768];
            int length = 0;
            for (int count; (count = in.read(bytes)) != -1; ) {
                if ((length += count) > limit) throw new IllegalArgumentException("文件合计不能超过 64 MB");
                out.write(bytes, 0, count);
                hash.update(bytes, 0, count);
            }
            return new Attachment(name, temp, length, hex(hash.digest()), "", null);
        } catch (Exception error) {
            temp.delete();
            throw error;
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder();
        for (byte b : bytes) result.append(Integer.toHexString(256 + (b & 255)), 1, 3);
        return result.toString();
    }

    JSONObject metadata() { return obj("name", name, "size", size, "sha256", sha256); }

    void discard() {
        if (file != null) Photos.IO.execute(file::delete);
    }
}
