package cn.pidesktop.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The roster is encrypted as a unit. No pairing link, session text or OAuth token is stored in clear. */
final class HostStore extends HostRoster {
    private static final String ALIAS = "pi.remote.hosts.v1";
    private final SharedPreferences prefs;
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
            restore(parsed);
        } catch (Exception invalidated) {
            loadFailed = true;
            hosts.clear(); active = null;
        }
    }

    boolean needsReset() { return loadFailed; }

    void reset() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        ks.deleteEntry(ALIAS);
        prefs.edit().remove("pcs").apply();
        loadFailed = false;
        hosts.clear(); active = null;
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

    @Override void save() throws Exception {
        if (loadFailed) throw new IllegalStateException();
        String next = null;
        if (!hosts.isEmpty()) {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            byte[] data = cipher.doFinal(Wire.utf8(snapshot().toString()));
            next = Wire.obj("iv", Wire.encode(cipher.getIV()), "value", Wire.encode(data)).toString();
        }
        String previous = prefs.getString("pcs", null);
        if (!prefs.edit().putString("pcs", next).commit()) {
            prefs.edit().putString("pcs", previous).apply();
            throw new java.io.IOException("无法保存电脑列表");
        }
    }
}
