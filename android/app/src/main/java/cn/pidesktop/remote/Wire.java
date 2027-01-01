package cn.pidesktop.remote;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.UUID;
import java.util.zip.DataFormatException;
import java.util.zip.Deflater;
import java.util.zip.Inflater;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Compatible with PI Desktop's remote-crypto.js (v1 plain & v2 raw-deflate). Only the routing ID goes to the relay. */
final class Wire {
    private static final byte[] AAD_V1 = utf8("pi-desktop-remote-v1");
    private static final byte[] AAD_V2 = utf8("pi-desktop-remote-v2");
    static final int DEFLATE_THRESHOLD = 1024;
    private static final int MAX_PLAIN_BYTES = 5 * 1024 * 1024;
    private static final int MAX_INFLATED_BYTES = 12 * 1024 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ThreadLocal<Cipher> CIPHER = ThreadLocal.withInitial(() -> {
        try { return Cipher.getInstance("AES/GCM/NoPadding"); }
        catch (GeneralSecurityException e) { return null; }
    });
    private final SecretKeySpec key;
    private final String device;
    private final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private volatile boolean compressDeflate;

    static final class Host {
        final String sessionId, relay, secret, device;
        String name, note, original;
        /** Last verified first-page labels for this pairing. */
        JSONObject composer;
        /** Explicit model/kernel/thinking preference chosen by the user on this phone. */
        String preferredProvider, preferredModelId, preferredThinking;
        long lastConnected;

        static String clean(String value, int limit) {
            String text = value.replaceAll("[\\p{Cntrl}\\p{Cf}]", "").trim();
            if (text.length() <= limit) return text;
            return text.substring(0, Character.isHighSurrogate(text.charAt(limit - 1)) ? limit - 1 : limit);
        }

        boolean samePairing(Host other) {
            return sessionId.equals(other.sessionId) && secret.equals(other.secret) && relay.equals(other.relay);
        }

        Host(JSONObject p, boolean stored) throws JSONException {
            sessionId = p.getString("sessionId");
            String address = p.getString("relayUrl");
            relay = address.matches("wss://140\\.233\\.175\\.39/pi-desktop/remote-ws")
                    ? "wss://sub.superlower.bond/pi-desktop/remote-ws" : address;
            secret = p.getString("secret");
            device = stored ? p.getString("device") : UUID.randomUUID().toString();
            name = clean(p.optString("hostName"), 48);
            original = stored ? clean(p.optString("original"), 48) : name;
            note = stored ? clean(p.optString("note"), 120) : "";
            composer = stored ? p.optJSONObject("composer") : null;
            preferredProvider = stored ? clean(p.optString("preferredProvider"), 120) : "";
            preferredModelId = stored ? clean(p.optString("preferredModelId"), 160) : "";
            preferredThinking = stored ? clean(p.optString("preferredThinking"), 64) : "";
            lastConnected = stored ? p.optLong("lastConnected") : 0;
            if (name.isEmpty()) name = "PI Desktop";
            URI url = URI.create(relay);
            if (!"wss".equalsIgnoreCase(url.getScheme()) || url.getHost() == null
                    || url.getUserInfo() != null || url.getRawFragment() != null
                    || !sessionId.matches("[A-Za-z0-9_-]{20,64}")
                    || !secret.matches("[A-Za-z0-9_-]{43}") || decode(secret).length != 32
                    || !device.matches("[A-Za-z0-9_-]{8,64}"))
                throw new IllegalArgumentException("无效的 PI Desktop 安全配对信息");
        }

        static Host fromLink(String link) throws JSONException {
            if (link == null || link.length() > 8192) throw new IllegalArgumentException();
            URI url = URI.create(link.trim());
            String fragment = url.getRawFragment();
            if (!"https".equalsIgnoreCase(url.getScheme()) || url.getHost() == null
                    || url.getUserInfo() != null || fragment == null || !fragment.startsWith("pair="))
                throw new IllegalArgumentException();
            return new Host(new JSONObject(string(decode(fragment.substring(5)))), false);
        }

        boolean hasPreferredModel() { return !preferredProvider.isEmpty() && !preferredModelId.isEmpty(); }

        JSONObject preferredModelJson() {
            return hasPreferredModel() ? obj("provider", preferredProvider, "modelId", preferredModelId) : null;
        }

        JSONObject saved() {
            return obj("sessionId", sessionId, "secret", secret, "relayUrl", relay,
                    "device", device, "hostName", name, "original", original, "note", note, "composer", composer,
                    "preferredProvider", preferredProvider, "preferredModelId", preferredModelId,
                    "preferredThinking", preferredThinking, "lastConnected", lastConnected);
        }
    }

    Wire(Host host) {
        key = new SecretKeySpec(decode(host.secret), "AES");
        device = host.device;
    }

    void setCompressDeflate(boolean enabled) { compressDeflate = enabled; }
    boolean compressDeflate() { return compressDeflate; }

    static byte[] utf8(String s) { return s.getBytes(StandardCharsets.UTF_8); }
    static String string(byte[] b) { return new String(b, StandardCharsets.UTF_8); }
    static String encode(byte[] b) { return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
    static byte[] decode(String s) { return Base64.getUrlDecoder().decode(s); }

    static JSONObject obj(Object... fields) {
        JSONObject value = new JSONObject();
        try {
            for (int i = 0; i < fields.length; i += 2) value.put((String) fields[i], fields[i + 1]);
        } catch (JSONException error) {
            throw new IllegalArgumentException(error);
        }
        return value;
    }

    private static Cipher cipher() throws GeneralSecurityException {
        Cipher cached = CIPHER.get();
        return cached != null ? cached : Cipher.getInstance("AES/GCM/NoPadding");
    }

    private static JSONObject copyWithDevice(JSONObject payload, String device) throws JSONException {
        JSONObject copy = new JSONObject();
        for (Iterator<String> keys = payload.keys(); keys.hasNext(); ) {
            String k = keys.next();
            copy.put(k, payload.get(k));
        }
        copy.put("deviceId", device);
        return copy;
    }

    static byte[] deflateRaw(byte[] input) {
        Deflater deflater = new Deflater(Deflater.DEFAULT_COMPRESSION, true);
        try {
            deflater.setInput(input);
            deflater.finish();
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.max(256, input.length / 2));
            byte[] buf = new byte[4096];
            while (!deflater.finished()) {
                int n = deflater.deflate(buf);
                if (n > 0) out.write(buf, 0, n);
                else if (deflater.needsInput()) break;
            }
            return out.toByteArray();
        } finally {
            deflater.end();
        }
    }

    static byte[] inflateRaw(byte[] compressed) throws GeneralSecurityException {
        Inflater inflater = new Inflater(true);
        try {
            // Extra dummy byte required by zlib nowrap=true on all Android/JDK versions.
            byte[] padded = Arrays.copyOf(compressed, compressed.length + 1);
            inflater.setInput(padded);
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(Math.max(256, compressed.length * 3), 65536));
            byte[] buf = new byte[8192];
            int total = 0;
            while (!inflater.finished()) {
                int n = inflater.inflate(buf);
                if (n > 0) {
                    total += n;
                    if (total > MAX_INFLATED_BYTES) throw new GeneralSecurityException("消息解压后过大");
                    out.write(buf, 0, n);
                } else if (inflater.needsDictionary()) {
                    throw new GeneralSecurityException("不支持的压缩格式");
                } else if (inflater.needsInput()) {
                    break;
                }
            }
            if (!inflater.finished()) throw new GeneralSecurityException("压缩消息不完整");
            return out.toByteArray();
        } catch (DataFormatException error) {
            throw new GeneralSecurityException("压缩消息损坏", error);
        } finally {
            inflater.end();
        }
    }

    JSONObject encrypt(JSONObject payload) throws JSONException, GeneralSecurityException {
        byte[] iv = new byte[12], id = new byte[16];
        RANDOM.nextBytes(iv);
        RANDOM.nextBytes(id);
        JSONObject bound = copyWithDevice(payload, device);
        byte[] plain = utf8(obj("id", encode(id), "payload", bound).toString());
        if (plain.length > MAX_PLAIN_BYTES) throw new IllegalArgumentException("消息过大");
        boolean useV2 = false;
        byte[] body = plain;
        if (compressDeflate && plain.length > DEFLATE_THRESHOLD) {
            byte[] deflated = deflateRaw(plain);
            if (deflated.length < plain.length) {
                body = deflated;
                useV2 = true;
            }
        }
        Cipher c = cipher();
        c.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, iv));
        c.updateAAD(useV2 ? AAD_V2 : AAD_V1);
        byte[] encrypted = c.doFinal(body);
        if (useV2) return obj("v", 2, "z", 1, "iv", encode(iv), "data", encode(encrypted));
        return obj("v", 1, "iv", encode(iv), "data", encode(encrypted));
    }

    JSONObject decrypt(JSONObject envelope) throws JSONException, GeneralSecurityException {
        int version = envelope.getInt("v");
        if ((version != 1 && version != 2) || envelope.getString("data").length() > 8 * 1024 * 1024)
            throw new GeneralSecurityException("不支持的消息格式");
        if (version == 2 && envelope.optInt("z") != 1)
            throw new GeneralSecurityException("不支持的压缩版本");
        byte[] iv = decode(envelope.getString("iv"));
        if (iv.length != 12) throw new GeneralSecurityException();
        Cipher c = cipher();
        c.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
        c.updateAAD(version == 2 ? AAD_V2 : AAD_V1);
        byte[] clear = c.doFinal(decode(envelope.getString("data")));
        if (version == 2) clear = inflateRaw(clear);
        JSONObject message = new JSONObject(string(clear));
        if (!seen.add(message.getString("id"))) return null;
        if (seen.size() > 1024) seen.remove(seen.iterator().next());
        return message.getJSONObject("payload");
    }
}
