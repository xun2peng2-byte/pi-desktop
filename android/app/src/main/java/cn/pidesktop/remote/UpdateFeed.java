package cn.pidesktop.remote;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** The release host is independent of pairing links, relay settings and chat messages. */
record UpdateFeed(int code, String version, int minSdk, int size, String sha256, String notes) {
    private static final String SITE = "https://sub.superlower.bond/pi-desktop/";
    private static final int MAX_APK = 32 * 1024 * 1024;
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS).callTimeout(90, TimeUnit.SECONDS).build();

    static UpdateFeed parse(String json) throws Exception {
        JSONObject data = new JSONObject(json);
        if (!BuildConfig.APPLICATION_ID.equals(data.get("packageName"))
                || !(data.get("versionCode") instanceof Integer code) || code < 1
                || !(data.get("versionName") instanceof String version) || !version.matches("[0-9]{1,8}(\\.[0-9]{1,8}){2}")
                || !(data.get("minSdk") instanceof Integer minSdk) || minSdk < 26
                || !(data.get("size") instanceof Integer size) || size < 1 || size > MAX_APK
                || !(data.get("sha256") instanceof String hash) || !hash.matches("[0-9a-f]{64}"))
            throw new IOException("Invalid Android release");
        String notes = data.optString("notes", "");
        return new UpdateFeed(code, version, minSdk, size, hash, notes.substring(0, Math.min(500, notes.length())));
    }

    boolean newer(int installed, int sdk) { return code > installed && sdk >= minSdk; }

    private static Response get(String path) throws IOException {
        Request request = new Request.Builder().url(SITE + path).header("Cache-Control", "no-cache").build();
        Response response = HTTP.newCall(request).execute();
        if (response.code() == 200) return response;
        response.close();
        throw new IOException("HTTP " + response.code());
    }

    static String latest() throws IOException {
        try (Response response = get("android/latest.json")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            copy(response.body().byteStream(), out, 16 * 1024, null);
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    void download(File apk) throws Exception {
        try (Response response = get("downloads/pi-remote-android-" + version + ".apk");
             FileOutputStream out = new FileOutputStream(apk)) {
            verify(response.body().byteStream(), out);
        }
    }

    void verify(InputStream in, OutputStream out) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        if (copy(in, out, size, digest) != size) throw new IOException("Incomplete APK");
        StringBuilder actual = new StringBuilder();
        for (byte b : digest.digest()) actual.append(Integer.toHexString(256 + (b & 255)), 1, 3);
        if (!sha256.contentEquals(actual)) throw new IOException("APK digest mismatch");
    }

    static int copy(InputStream in, OutputStream out, int limit, MessageDigest digest) throws IOException {
        byte[] block = new byte[16384];
        int total = 0;
        for (int count; (count = in.read(block)) != -1; ) {
            total += count;
            if (total > limit) throw new IOException("Update exceeds limit");
            if (out != null) out.write(block, 0, count);
            if (digest != null) digest.update(block, 0, count);
        }
        return total;
    }
}
