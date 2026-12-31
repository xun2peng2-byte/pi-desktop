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
    private int revision;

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
        revision++;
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

    /** Encrypt an immutable roster snapshot. Metadata refreshes may only use an existing key. */
    private String encrypt(String value, boolean create) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(create));
        byte[] data = cipher.doFinal(Wire.utf8(value));
        return Wire.obj("iv", Wire.encode(cipher.getIV()), "value", Wire.encode(data)).toString();
    }

    /** Keep keystore and disk writes off the input path. A newer roster edit always wins. */
    void saveMetadata(android.os.Handler main) {
        int request = ++revision;
        String before = prefs.getString("pcs", null);
        try {
            String value = snapshot().toString();
            java.util.concurrent.ForkJoinPool.commonPool().execute(() -> {
                try {
                    String encrypted = encrypt(value, false);
                    main.post(() -> {
                        if (request == revision && java.util.Objects.equals(before, prefs.getString("pcs", null)))
                            prefs.edit().putString("pcs", encrypted).apply();
                    });
                } catch (Exception error) { android.util.Log.w("PI Remote", "Cannot encrypt startup data", error); }
            });
        } catch (Exception error) { android.util.Log.w("PI Remote", "Cannot snapshot startup data", error); }
    }

    /** Commit explicit pairing edits synchronously so callers can roll them back on failure. */
    @Override void save() throws Exception {
        if (loadFailed) throw new IllegalStateException();
        revision++;
        String next = hosts.isEmpty() ? null : encrypt(snapshot().toString(), true);
        String previous = prefs.getString("pcs", null);
        if (!prefs.edit().putString("pcs", next).commit()) {
            prefs.edit().putString("pcs", previous).apply();
            throw new java.io.IOException("无法保存电脑列表");
        }
    }
}
