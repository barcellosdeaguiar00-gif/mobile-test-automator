package dev.mta.probe;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Scanner;

/**
 * Shows the result of two HTTPS requests: one mocked, one passed through.
 * It has no network_security_config, so it trusts only the system CA store.
 */
public class ProbeActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView view = new TextView(this);
        view.setTextSize(20);
        view.setPadding(48, 240, 48, 48);
        setContentView(view);
        new Thread(() -> {
            String text = "mock: " + get("https://example.com/mta-mock")
                    + "\npassthrough: " + get("https://example.com/");
            runOnUiThread(() -> view.setText(text));
        }).start();
    }

    private static String get(String url) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(15000);
            try (InputStream body = connection.getInputStream();
                    Scanner scanner = new Scanner(body, "UTF-8").useDelimiter("\\A")) {
                String text = scanner.hasNext() ? scanner.next() : "";
                return text.contains("Example Domain") ? "Example Domain" : text;
            }
        } catch (Exception e) {
            return e.toString();
        }
    }
}
