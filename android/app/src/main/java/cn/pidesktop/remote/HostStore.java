package cn.pidesktop.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.KeyStore;
import java.util.ArrayList;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The roster is encrypted as a unit. No pairing link, session text or OAuth token is stored in clear. */
final class HostStore {
    private static final String ALIAS = "pi.remote.hosts.v1";
    private final SharedPreferences prefs;
    final ArrayList<Wire.Host> hosts = new ArrayList<>();
    private boolean loadFailed;

    HostStore(Context context) {
        prefs = context.getSharedPreferences("remote", Context.MODE_PRIVATE);
        String record = prefs.getString("pcs", "");
        if (record.isEmpty()) return;
        try {
            JSONObject stored = new JSONObject(record);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(false),
                    new GCMParameterSpec(128, Wire.decode(stored.getString("iv"))));
            JSONArray parsed = new JSONArray(Wire.string(cipher.doFinal(Wire.decode(stored.getString("value")))));
            for (int i = 0; i < parsed.length(); i++) hosts.add(new Wire.Host(parsed.getJSONObject(i), true));
        } catch (Exception invalidated) {
            loadFailed = true;
            hosts.clear();
        }
    }

    boolean needsReset() { return loadFailed; }

    void reset() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        ks.deleteEntry(ALIAS);
        prefs.edit().remove("pcs").apply();
        loadFailed = false;
        hosts.clear();
    }

    private SecretKey key(boolean create) throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ALIAS)) return (SecretKey) ks.getKey(ALIAS, null);
        if (!create) throw new IllegalStateException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        return generator.generateKey();
    }

    void save() throws Exception {
        if (loadFailed) throw new IllegalStateException();
        if (hosts.isEmpty()) {
            prefs.edit().remove("pcs").apply();
            return;
        }
        JSONArray list = new JSONArray();
        for (Wire.Host host : hosts) list.put(host.saved());
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] data = cipher.doFinal(Wire.utf8(list.toString()));
        prefs.edit().putString("pcs", Wire.obj("iv", Wire.encode(cipher.getIV()),
                "value", Wire.encode(data)).toString()).apply();
    }

    Wire.Host select(Wire.Host host) throws Exception {
        for (Wire.Host saved : hosts) {
            if (saved.sessionId.equals(host.sessionId) && saved.secret.equals(host.secret)
                    && saved.relay.equals(host.relay)) {
                host = saved;
                break;
            }
        }
        hosts.remove(host);
        hosts.add(0, host);
        save();
        return host;
    }
}
