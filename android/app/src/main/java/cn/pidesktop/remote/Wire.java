package cn.pidesktop.remote;

import org.json.JSONException;
import org.json.JSONObject;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Compatible with PI Desktop's remote-crypto.js. Only the routing ID goes to the relay. */
final class Wire {
    private static final byte[] AAD = utf8("pi-desktop-remote-v1");
    private static final SecureRandom RANDOM = new SecureRandom();
    private final SecretKeySpec key;
    private final String device;
    private final LinkedHashSet<String> seen = new LinkedHashSet<>();

    static final class Host {
        final String sessionId, relay, secret, device;
        String name, note, original;
        /** Last verified first-page labels for this pairing. */
        JSONObject composer;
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

        JSONObject saved() {
            return obj("sessionId", sessionId, "secret", secret, "relayUrl", relay,
                    "device", device, "hostName", name, "original", original, "note", note, "composer", composer, "lastConnected", lastConnected);
        }
    }

    Wire(Host host) {
        key = new SecretKeySpec(decode(host.secret), "AES");
        device = host.device;
    }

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

    JSONObject encrypt(JSONObject payload) throws JSONException, GeneralSecurityException {
        byte[] iv = new byte[12], id = new byte[16];
        RANDOM.nextBytes(iv);
        RANDOM.nextBytes(id);
        payload.put("deviceId", device);
        byte[] plain = utf8(obj("id", encode(id), "payload", payload).toString());
        if (plain.length > 5 * 1024 * 1024) throw new IllegalArgumentException("消息过大");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, iv));
        cipher.updateAAD(AAD);
        return obj("v", 1, "iv", encode(iv), "data", encode(cipher.doFinal(plain)));
    }

    JSONObject decrypt(JSONObject envelope) throws JSONException, GeneralSecurityException {
        if (envelope.getInt("v") != 1 || envelope.getString("data").length() > 8 * 1024 * 1024)
            throw new GeneralSecurityException("不支持的消息格式");
        byte[] iv = decode(envelope.getString("iv"));
        if (iv.length != 12) throw new GeneralSecurityException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
        cipher.updateAAD(AAD);
        JSONObject message = new JSONObject(string(cipher.doFinal(decode(envelope.getString("data")))));
        if (!seen.add(message.getString("id"))) return null;
        if (seen.size() > 1024) seen.remove(seen.iterator().next());
        return message.getJSONObject("payload");
    }
}
