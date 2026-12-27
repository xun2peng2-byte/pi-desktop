package cn.pidesktop.remote;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.Build;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class Photos {
    static final ExecutorService IO = Executors.newFixedThreadPool(2);

    static Bitmap fromBase64(String data, int limit) {
        if (data == null || data.isEmpty() || data.length() > 2_200_000) return null;
        try {
            byte[] bytes = Base64.getDecoder().decode(data);
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            constrain(options, limit);
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        } catch (Exception e) { return null; }
    }

    private static void constrain(BitmapFactory.Options options, int limit) throws IOException {
        int max = Math.max(options.outWidth, options.outHeight);
        if (max > 32768 || options.outWidth < 1 || options.outHeight < 1) throw new IOException();
        options.inJustDecodeBounds = false;
        options.inSampleSize = 1;
        while (max / options.inSampleSize > limit) options.inSampleSize *= 2;
    }

    static String prepare(Context c, Uri uri) throws IOException {
        if (!"content".equals(uri.getScheme())) throw new IOException();
        Bitmap scaled;
        if (Build.VERSION.SDK_INT >= 28) {
            ImageDecoder.Source source = ImageDecoder.createSource(c.getContentResolver(), uri);
            scaled = ImageDecoder.decodeBitmap(source, (decoder, info, src) -> {
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                float factor = Math.min(1f, 1440f / Math.max(w, h));
                decoder.setTargetSize(Math.max(1, Math.round(w * factor)), Math.max(1, Math.round(h * factor)));
            });
        } else {
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            try (InputStream stream = c.getContentResolver().openInputStream(uri)) {
                BitmapFactory.decodeStream(stream, null, options);
            }
            constrain(options, 1440);
            try (InputStream stream = c.getContentResolver().openInputStream(uri)) {
                scaled = BitmapFactory.decodeStream(stream, null, options);
            }
        }
        if (scaled == null) throw new IOException();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try {
            for (int quality : new int[]{88, 76, 60, 44}) {
                bytes.reset();
                if (scaled.compress(Bitmap.CompressFormat.JPEG, quality, bytes) && bytes.size() <= 950_000)
                    return Base64.getEncoder().encodeToString(bytes.toByteArray());
            }
        } finally { scaled.recycle(); }
        throw new IOException();
    }
}
