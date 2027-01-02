package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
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
    private static final byte[] INFLATE_DUMMY = new byte[1];
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ThreadLocal<Cipher> CIPHER = ThreadLocal.withInitial(() -> {
        try { return Cipher.getInstance("AES/GCM/NoPadding"); }
        catch (GeneralSecurityException e) { return null; }
    });
    private static final ThreadLocal<Deflater> DEFLATER = ThreadLocal.withInitial(() -> new Deflater(Deflater.BEST_SPEED, true));
    private static final ThreadLocal<Inflater> INFLATER = ThreadLocal.withInitial(() -> new Inflater(true));
    private static final ThreadLocal<byte[]> IO_BUF = ThreadLocal.withInitial(() -> new byte[8192]);
    private final SecretKeySpec key;
    private final String device;
    private final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private volatile boolean compressDeflate;

    static final class Host {
        final String sessionId, relay, secret, device;
        /** Ordered candidate relay URLs (e.g. private LAN ws:// first, then public wss://). */
        final List<String> relays;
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

        private static String normalizeRelay(String address) {
            if (address == null) return "";
            String trimmed = address.trim();
            return trimmed.matches("wss://140\\.233\\.175\\.39/pi-desktop/remote-ws")
                    ? "wss://sub.superlower.bond/pi-desktop/remote-ws" : trimmed;
        }

        /** True only for loopback, RFC1918 private IPv4, IPv4 link-local, or IPv6 local/ULA literals. */
        static boolean isPrivateLanHost(String host) {
            if (host == null || host.isEmpty()) return false;
            String h = host.toLowerCase(Locale.ROOT);
            if ("localhost".equals(h)) return true;
            if (h.startsWith("[") && h.endsWith("]")) {
                String inner = h.substring(1, h.length() - 1);
                return "::1".equals(inner) || inner.startsWith("fe80:")
                        || inner.startsWith("fc") || inner.startsWith("fd");
            }
            String[] parts = h.split("\\.", -1);
            if (parts.length != 4) return false;
            int[] octets = new int[4];
            for (int i = 0; i < 4; i++) {
                if (parts[i].isEmpty() || parts[i].length() > 3) return false;
                for (int j = 0; j < parts[i].length(); j++) {
                    char c = parts[i].charAt(j);
                    if (c < '0' || c > '9') return false;
                }
                int val = Integer.parseInt(parts[i]);
                if (val < 0 || val > 255) return false;
                octets[i] = val;
            }
            int a = octets[0], b = octets[1];
            return a == 10
                    || a == 127
                    || (a == 172 && b >= 16 && b <= 31)
                    || (a == 192 && b == 168)
                    || (a == 169 && b == 254);
        }

        /** Enforce wss:// for all public relays; allow ws:// ONLY for private LAN / loopback hosts. */
        static boolean isValidRelayUrl(String candidate) {
            if (candidate == null || candidate.isEmpty()) return false;
            try {
                URI url = URI.create(candidate);
                String scheme = url.getScheme();
                String host = url.getHost();
                if (scheme == null || host == null || host.isEmpty()
                        || url.getUserInfo() != null || url.getRawFragment() != null) return false;
                if ("wss".equalsIgnoreCase(scheme)) return true;
                return "ws".equalsIgnoreCase(scheme) && isPrivateLanHost(host);
            } catch (IllegalArgumentException invalid) {
                return false;
            }
        }

        /** True when candidate is a private/loopback LAN ws:// URL eligible for fast local racing. */
        static boolean isLanRelayUrl(String candidate) {
            if (candidate == null || candidate.isEmpty()) return false;
            try {
                URI url = URI.create(candidate);
                return "ws".equalsIgnoreCase(url.getScheme()) && isPrivateLanHost(url.getHost());
            } catch (IllegalArgumentException invalid) {
                return false;
            }
        }

        boolean samePairing(Host other) {
            return sessionId.equals(other.sessionId) && secret.equals(other.secret) && relay.equals(other.relay);
        }

        Host(JSONObject p, boolean stored) throws JSONException {
            sessionId = p.getString("sessionId");
            relay = normalizeRelay(p.getString("relayUrl"));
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
            if (!isValidRelayUrl(relay)
                    || !sessionId.matches("[A-Za-z0-9_-]{20,64}")
                    || !secret.matches("[A-Za-z0-9_-]{43}") || decode(secret).length != 32
                    || !device.matches("[A-Za-z0-9_-]{8,64}"))
                throw new IllegalArgumentException("无效的 PI Desktop 安全配对信息");
            LinkedHashSet<String> candidates = new LinkedHashSet<>();
            JSONArray rawUrls = p.optJSONArray("relayUrls");
            if (rawUrls != null) {
                for (int i = 0; i < rawUrls.length(); i++) {
                    String candidate = normalizeRelay(rawUrls.optString(i));
                    if (isValidRelayUrl(candidate)) candidates.add(candidate);
                }
            }
            candidates.add(relay);
            relays = Collections.unmodifiableList(new ArrayList<>(candidates));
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
            JSONObject out = obj("sessionId", sessionId, "secret", secret, "relayUrl", relay,
                    "device", device, "hostName", name, "original", original, "note", note, "composer", composer,
                    "preferredProvider", preferredProvider, "preferredModelId", preferredModelId,
                    "preferredThinking", preferredThinking, "lastConnected", lastConnected);
            if (relays.size() > 1) {
                JSONArray list = new JSONArray();
                for (String u : relays) list.put(u);
                try { out.put("relayUrls", list); } catch (JSONException ignored) {}
            }
            return out;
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
        Deflater deflater = DEFLATER.get();
        deflater.reset();
        try {
            deflater.setInput(input);
            deflater.finish();
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.max(256, input.length / 2));
            byte[] buf = IO_BUF.get();
            while (!deflater.finished()) {
                int n = deflater.deflate(buf);
                if (n > 0) out.write(buf, 0, n);
                else if (deflater.needsInput()) break;
            }
            return out.toByteArray();
        } finally {
            deflater.reset();
        }
    }

    static byte[] inflateRaw(byte[] compressed) throws GeneralSecurityException {
        Inflater inflater = INFLATER.get();
        inflater.reset();
        try {
            inflater.setInput(compressed);
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(Math.max(256, compressed.length * 3), 65536));
            byte[] buf = IO_BUF.get();
            int total = 0;
            boolean fedDummy = false;
            while (!inflater.finished()) {
                int n = inflater.inflate(buf);
                if (n > 0) {
                    total += n;
                    if (total > MAX_INFLATED_BYTES) throw new GeneralSecurityException("消息解压后过大");
                    out.write(buf, 0, n);
                } else if (inflater.needsDictionary()) {
                    throw new GeneralSecurityException("不支持的压缩格式");
                } else if (inflater.needsInput()) {
                    // Extra dummy byte required by zlib nowrap=true on all Android/JDK versions.
                    if (!fedDummy) {
                        fedDummy = true;
                        inflater.setInput(INFLATE_DUMMY);
                    } else {
                        break;
                    }
                }
            }
            if (!inflater.finished()) throw new GeneralSecurityException("压缩消息不完整");
            return out.toByteArray();
        } catch (DataFormatException error) {
            throw new GeneralSecurityException("压缩消息损坏", error);
        } finally {
            inflater.reset();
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
