package cn.pidesktop.remote;

import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Locale;

import static cn.pidesktop.remote.Wire.obj;

/** Metadata shared by an inline picture, the file sheet and the download. */
final class RemoteFile {
    final String path, fullPath, name, kind, mediaType;
    final long size, downloadLimit;
    final double mtime;
    final String content;

    RemoteFile(JSONObject info, String cwd) {
        path = info.optString("path");
        fullPath = info.optString("fullPath", absolute(cwd, path));
        name = info.optString("name");
        kind = info.optString("kind");
        mediaType = info.optString("mediaType");
        size = info.optLong("size");
        mtime = info.optDouble("mtimeMs");
        downloadLimit = info.optLong("downloadLimit");
        content = info.optString(switch (kind) {
            case "text" -> "text";
            case "too-large" -> "thumbnail";
            default -> "data";
        });
    }

    boolean hasPreview() {
        return "image".equals(kind) || ("too-large".equals(kind) && !content.isEmpty());
    }

    static RemoteFile inline(Conversation.Picture picture, String cwd) {
        String data = picture.data();
        String ext = "image/jpeg".equals(picture.mediaType()) ? "jpg" : picture.mediaType().substring("image/".length());
        String path = picture.path();
        String name = path.isEmpty() ? "图片." + ext : path.substring(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
        int size = data.length() * 3 / 4 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
        return new RemoteFile(obj("path", path, "name", name, "size", size, "kind", "image",
                "mediaType", picture.mediaType(), "data", data), cwd);
    }

    static String absolute(String cwd, String path) {
        if (cwd.isEmpty() || path.isEmpty() || path.startsWith("/") || path.startsWith("\\")
                || path.length() > 1 && path.charAt(1) == ':') return path;
        String separator = cwd.contains("\\") ? "\\" : "/";
        return cwd + (cwd.endsWith(separator) ? "" : separator) + path;
    }

    static String sizeLabel(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format(Locale.ROOT, "%.1f KB", bytes / 1024d);
        return String.format(Locale.ROOT, "%.1f MB", bytes / 1048576d);
    }

    byte[] bytes() {
        return "text".equals(kind) ? content.getBytes(StandardCharsets.UTF_8) : Base64.getDecoder().decode(content);
    }

    byte[] chunk(JSONObject part, long offset) throws IOException {
        if (part == null || !path.equals(part.optString("path")) || part.optLong("size") != size
                || part.optDouble("mtimeMs") != mtime || part.optLong("offset", -1) != offset)
            throw new IOException("文件已更改，请重新打开后下载");
        byte[] bytes = Base64.getDecoder().decode(part.optString("data"));
        if (bytes.length == 0 || bytes.length > 128 * 1024 || offset + bytes.length > size)
            throw new IOException("文件分块不完整，请重新下载");
        return bytes;
    }
}
