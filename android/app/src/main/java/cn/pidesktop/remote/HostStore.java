package cn.pidesktop.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.KeyStore;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The roster is encrypted as a unit. No pairing link, session text or OAuth token is stored in clear. */
final class HostStore extends HostRoster {
    private static final String ALIAS = "pi.remote.hosts.v1";
    static final ExecutorService STORE_IO = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "pi-store");
        t.setDaemon(true);
        return t;
    });
    private final Context appContext;
    private final SharedPreferences prefs;
    private volatile SecretKey cachedKey;
    private boolean loadFailed;
    private int revision;

    HostStore(Context context) {
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences("remote", Context.MODE_PRIVATE);
        load();
    }

    private HostStore(Context context, boolean deferLoad) {
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences("remote", Context.MODE_PRIVATE);
        if (!deferLoad) load();
    }

    /** Load Keystore + encrypted roster off the main thread to avoid cold-start frame stalls. */
    static void loadAsync(Context context, Handler main, Consumer<HostStore> callback) {
        Context app = context.getApplicationContext();
        STORE_IO.execute(() -> {
            HostStore store = new HostStore(app, true);
            store.load();
            main.post(() -> callback.accept(store));
        });
    }

    record ColdLoad(HostStore store, SessionCache cache, SessionCache.Snapshot activeSnapshot) {}

    /**
     * Load Keystore, encrypted roster, and active host's encrypted SessionCache in a single background I/O pass
     * so hello_device immediately pipelines indexRevision + last active subscribeFile in 1 RTT.
     */
    static void loadWithCacheAsync(Context context, Handler main, Consumer<ColdLoad> callback) {
        Context app = context.getApplicationContext();
        STORE_IO.execute(() -> {
            HostStore store = new HostStore(app, true);
            store.load();
            SessionCache cache = new SessionCache(app, store, main);
            SessionCache.Snapshot snapshot = store.active != null ? cache.loadSync(store.active) : null;
            main.post(() -> callback.accept(new ColdLoad(store, cache, snapshot)));
        });
    }

    private void load() {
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
            hosts.clear();
            active = null;
        }
    }

    boolean needsReset() { return loadFailed; }

    void reset() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        revision++;
        cachedKey = null;
        ks.deleteEntry(ALIAS);
        prefs.edit().remove("pcs").apply();
        SessionCache.clearAll(appContext);
        loadFailed = false;
        hosts.clear();
        active = null;
    }

    private synchronized SecretKey key(boolean create) throws Exception {
        if (cachedKey != null) return cachedKey;
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ALIAS)) {
            cachedKey = (SecretKey) ks.getKey(ALIAS, null);
            return cachedKey;
        }
        if (!create) throw new IllegalStateException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        cachedKey = generator.generateKey();
        return cachedKey;
    }

    /** Encrypt an immutable JSON payload using the same AndroidKeyStore key (used by HostStore & SessionCache). */
    String encryptRecord(String value, boolean create) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(create));
        byte[] data = cipher.doFinal(Wire.utf8(value));
        return Wire.obj("iv", Wire.encode(cipher.getIV()), "value", Wire.encode(data)).toString();
    }

    /** Decrypt a record previously written with {@link #encryptRecord}. */
    String decryptRecord(String record) throws Exception {
        JSONObject stored = new JSONObject(record);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false),
                new GCMParameterSpec(128, Wire.decode(stored.getString("iv"))));
        return Wire.string(cipher.doFinal(Wire.decode(stored.getString("value"))));
    }

    /** Keep keystore and disk writes off the input path. A newer roster edit always wins. */
    void saveMetadata(Handler main) {
        int request = ++revision;
        String before = prefs.getString("pcs", null);
        try {
            String value = snapshot().toString();
            STORE_IO.execute(() -> {
                try {
                    String encrypted = encryptRecord(value, false);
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
        String next = hosts.isEmpty() ? null : encryptRecord(snapshot().toString(), true);
        String previous = prefs.getString("pcs", null);
        if (!prefs.edit().putString("pcs", next).commit()) {
            prefs.edit().putString("pcs", previous).apply();
            throw new java.io.IOException("无法保存电脑列表");
        }
    }
}
