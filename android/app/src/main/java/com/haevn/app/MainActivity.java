package com.haevn.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        normalizeShareIntent(getIntent());
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        normalizeShareIntent(intent);
        super.onNewIntent(intent);
        setIntent(intent);
    }

    /**
     * Convert Android share-sheet payloads into the same deep-link contract
     * handled by Capacitor App. This avoids racing a JavaScript postMessage
     * against the WebView's initial load.
     */
    private void normalizeShareIntent(Intent intent) {
        if (intent == null) return;
        String type = intent.getType();
        if (!Intent.ACTION_SEND.equals(intent.getAction()) || type == null || !type.startsWith("text/")) return;

        CharSequence sharedTextValue = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (sharedTextValue == null || sharedTextValue.toString().trim().isEmpty()) return;
        String sharedText = sharedTextValue.toString();
        CharSequence sharedSubjectValue = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        String sharedSubject = sharedSubjectValue != null ? sharedSubjectValue.toString() : "";
        Uri deepLink = new Uri.Builder()
            .scheme("haevn")
            .authority("open")
            .appendQueryParameter("url", sharedText)
            .appendQueryParameter("title", sharedSubject)
            .build();
        intent.setAction(Intent.ACTION_VIEW);
        intent.setData(deepLink);
    }
}
