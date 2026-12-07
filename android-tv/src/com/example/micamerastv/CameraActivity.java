package com.example.micamerastv;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Ultra-lightweight Android TV live camera viewer (~30 KB, zero third-party deps).
 *
 * Video rendering architecture:
 * - Connects directly to authenticated LAN proxy `/api/stream.mp4?src=<cam>` with X-API-Key header.
 * - Demuxes ISO BMFF fMP4 boxes (`moov`/`hvcC` -> VPS/SPS/PPS, `mdat` -> length-prefixed HEVC NALs)
 *   in ~100 lines of zero-allocation-friendly Java.
 * - Feeds Annex-B HEVC frames straight into Android's native MediaCodec (`video/hevc`) attached
 *   directly to a SurfaceView (hardware overlay to SurfaceFlinger, zero GPU texture copy, ~200ms latency).
 * - Falls back automatically to `c2.android.hevc.decoder` if hardware HEVC instance limit is reached
 *   when decoding 4 simultaneous 1080p streams.
 * - Fullscreen mode immediately releases the other 3 decoders so the focused camera gets primary HW decode.
 */
public class CameraActivity extends Activity {

    private static final String TAG = "MiCamerasTV";
    private static final String PREFS = "mi_cameras_tv";
    private static final String KEY_SERVER = "server_url";
    private static final String DEFAULT_SERVER = ServerConfig.DEFAULT_URL;
    private static final String API_KEY = ServerConfig.API_KEY;
    private static final int STAGGER_MS = 250;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService net = Executors.newCachedThreadPool();
    private final ExecutorService ptzExec = Executors.newSingleThreadExecutor();
    private final List<CameraTile> tiles = new ArrayList<>();
    /**
     * Many Android TV SoCs (e.g. MStar/MediaTek OMX.MS.HEVC.Decoder) silently wedge when >1
     * hardware HEVC instance runs concurrently. Limit hardware decoder to 1 active slot at a time;
     * remaining grid tiles use c2.android.hevc.decoder cleanly, while fullscreen always gets HW.
     */
    private final java.util.concurrent.atomic.AtomicBoolean hwDecoderInUse =
            new java.util.concurrent.atomic.AtomicBoolean(false);

    private FrameLayout root;
    private LinearLayout gridContainer;
    private FrameLayout fullContainer;
    private TextView hudBadge;
    private TextView ptzBadge;
    private final Runnable hidePtzBadge = () -> {
        if (ptzBadge != null) ptzBadge.setVisibility(View.GONE);
    };

    // ---- Siren icon & >5-click (6-click) all-camera emergency siren trigger ----
    private static final int SIREN_REQUIRED_CLICKS = 6; // > 5 clicks
    private static final long SIREN_CLICK_WINDOW_MS = 5000L;
    private static final long SIREN_FOCUS_TIMEOUT_MS = 6000L;
    private static final int SIREN_DURATION_SEC = 30;
    private LinearLayout sirenDock;
    private TextView sirenHintPill;
    private SirenIconView sirenIcon;
    private boolean sirenFocused = false;
    private int sirenClickCount = 0;
    private long sirenActiveUntilMs = 0L;
    private boolean sirenPulseOn = false;
    private final Runnable resetSirenClicks = () -> {
        sirenClickCount = 0;
        updateSirenUi();
    };
    private final Runnable blurSirenFocus = () -> {
        if (sirenFocused && System.currentTimeMillis() >= sirenActiveUntilMs) {
            sirenFocused = false;
            sirenClickCount = 0;
            updateSirenUi();
        }
    };
    private final Runnable sirenPulseTick = new Runnable() {
        @Override
        public void run() {
            long remMs = sirenActiveUntilMs - System.currentTimeMillis();
            if (remMs > 0) {
                sirenPulseOn = !sirenPulseOn;
                int remSec = (int) ((remMs + 999L) / 1000L);
                if (ptzBadge != null) {
                    ptzBadge.setText("SIREN ACTIVE — ALL CAMERAS (" + remSec + "s)");
                    ptzBadge.setTextColor(sirenPulseOn ? 0xFFFCA5A5 : Color.WHITE);
                    ptzBadge.setVisibility(View.VISIBLE);
                }
                updateSirenUi();
                main.postDelayed(this, 500L);
            } else {
                sirenActiveUntilMs = 0L;
                sirenPulseOn = false;
                if (ptzBadge != null) ptzBadge.setVisibility(View.GONE);
                updateSirenUi();
            }
        }
    };

    /**
     * Grid-first mode: the grid view plays ONE composite `grid` stream (1 decoder, ~4 Mbps).
     * Individual camera streams are only opened when the user presses OK on a quadrant, and closed
     * again on BACK. tiles[0] = grid tile, tiles[1..n] = camera tiles that are NOT attached or
     * started until fullscreen is requested.
     */
    private boolean gridMode = false;
    private final List<String> camNames = new ArrayList<>();
    private int quadFocus = 0;
    private QuadOverlay quadOverlay;
    /** The green quadrant border is hidden until an arrow key is pressed, then hides again after 3 s. */
    private boolean quadVisible = false;
    private final Runnable hideQuad = () -> {
        quadVisible = false;
        if (quadOverlay != null) quadOverlay.invalidate();
    };

    private String serverBase;
    private int focusedIndex = 0;
    private int fullscreenIndex = -1;
    private boolean resumed = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        serverBase = normalizeBase(sp.getString(KEY_SERVER, DEFAULT_SERVER));

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        gridContainer = new LinearLayout(this);
        gridContainer.setOrientation(LinearLayout.VERTICAL);
        gridContainer.setBackgroundColor(Color.BLACK);
        root.addView(gridContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        fullContainer = new FrameLayout(this);
        fullContainer.setBackgroundColor(Color.BLACK);
        fullContainer.setVisibility(View.GONE);
        root.addView(fullContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        hudBadge = new TextView(this);
        hudBadge.setTextColor(0xDDFFFFFF);
        hudBadge.setTextSize(12);
        hudBadge.setGravity(Gravity.END);
        hudBadge.setPadding(dp(8), dp(4), dp(8), dp(4));
        hudBadge.setBackgroundColor(Color.TRANSPARENT);
        hudBadge.setShadowLayer(4f, 0f, 1.5f, 0xEE000000);
        setHud("Connecting to " + serverBase + " ...");
        FrameLayout.LayoutParams hp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.END);
        hp.setMargins(dp(10), dp(6), dp(12), dp(6));
        root.addView(hudBadge, hp);

        ptzBadge = new TextView(this);
        ptzBadge.setTextColor(Color.WHITE);
        ptzBadge.setTextSize(18);
        ptzBadge.setTypeface(Typeface.DEFAULT_BOLD);
        ptzBadge.setPadding(dp(18), dp(10), dp(18), dp(10));
        GradientDrawable ptzBg = new GradientDrawable();
        ptzBg.setColor(0xAA0F172A);
        ptzBg.setCornerRadius(dp(12));
        ptzBg.setStroke(dp(2), 0xFF34D399);
        ptzBadge.setBackground(ptzBg);
        ptzBadge.setVisibility(View.GONE);
        FrameLayout.LayoutParams pp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        pp.setMargins(dp(16), dp(40), dp(16), dp(16));
        root.addView(ptzBadge, pp);

        // Bottom-right Siren icon dock (click/OK >5 times = 6 clicks -> play siren on all cameras)
        sirenDock = new LinearLayout(this);
        sirenDock.setOrientation(LinearLayout.HORIZONTAL);
        sirenDock.setGravity(Gravity.CENTER_VERTICAL);

        sirenHintPill = new TextView(this);
        sirenHintPill.setTextColor(Color.WHITE);
        sirenHintPill.setTextSize(13);
        sirenHintPill.setTypeface(Typeface.DEFAULT_BOLD);
        sirenHintPill.setPadding(dp(12), dp(6), dp(12), dp(6));
        GradientDrawable hintBg = new GradientDrawable();
        hintBg.setColor(0xDD0F172A);
        hintBg.setCornerRadius(dp(18));
        hintBg.setStroke(dp(1), 0xFFEF4444);
        sirenHintPill.setBackground(hintBg);
        sirenHintPill.setVisibility(View.GONE);
        LinearLayout.LayoutParams shLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        shLp.setMargins(0, 0, dp(8), 0);
        sirenDock.addView(sirenHintPill, shLp);

        sirenIcon = new SirenIconView(this);
        sirenIcon.setFocusable(false);
        sirenIcon.setFocusableInTouchMode(false);
        sirenIcon.setClickable(true);
        sirenIcon.setOnClickListener(v -> {
            enterSirenFocus();
            onSirenClicked();
        });
        int iconSize = dp(48);
        sirenDock.addView(sirenIcon, new LinearLayout.LayoutParams(iconSize, iconSize));

        FrameLayout.LayoutParams spLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.END);
        spLp.setMargins(dp(14), dp(14), dp(14), dp(14));
        root.addView(sirenDock, spLp);
        updateSirenUi();

        setContentView(root);
        loadStreamsFromServer();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        main.post(this::refreshInfo);
        main.removeCallbacks(periodicRefresh);
        main.postDelayed(periodicRefresh, REFRESH_MS);
        if (!tiles.isEmpty()) {
            if (fullscreenIndex >= 0) {
                startSingleTile(fullscreenIndex);
            } else {
                startAllGridTiles();
            }
        }
    }

    @Override
    protected void onPause() {
        resumed = false;
        main.removeCallbacks(infoTick);
        main.removeCallbacks(periodicRefresh);
        stopAllTiles();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        stopAllTiles();
        main.removeCallbacksAndMessages(null);
        net.shutdownNow();
        ptzExec.shutdownNow();
        super.onDestroy();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (sirenFocused) {
            exitSirenFocus();
            return;
        }
        if (fullscreenIndex >= 0) {
            exitFullscreen();
            return;
        }
        super.onBackPressed();
    }

    // ---- Periodic live-edge refresh: reconnect the playing stream so any accumulated delay resets ----
    private static final long REFRESH_MS = 30L * 60L * 1000L;
    private final Runnable periodicRefresh = this::periodicRefreshNow;

    private void periodicRefreshNow() {
        main.removeCallbacks(periodicRefresh);
        if (!resumed) return;
        Log.i(TAG, "periodic live-edge refresh");
        if (fullscreenIndex >= 0 && fullscreenIndex < tiles.size()) {
            tiles.get(fullscreenIndex).reconnectNow();
        } else if (gridMode && !tiles.isEmpty()) {
            tiles.get(0).reconnectNow();
        } else {
            for (CameraTile t : tiles) t.reconnectNow();
        }
        main.postDelayed(periodicRefresh, REFRESH_MS);
    }

    // ---- Corner status line: AQI + backup status (refreshed every 60 s, independent of streaming) ----
    private String hintText = "";
    private String infoText = "";
    private final Runnable infoTick = this::refreshInfo;

    private void setHud(String hint) {
        hintText = hint;
        renderHud();
    }

    private void renderHud() {
        String t;
        if (infoText.isEmpty()) t = hintText;
        else if (hintText.isEmpty()) t = infoText;
        else t = infoText + "\n" + hintText;
        hudBadge.setText(t);
    }

    private static String fmtSize(double mb) {
        return mb >= 1024 ? String.format(java.util.Locale.US, "%.1f GB", mb / 1024.0)
                : String.format(java.util.Locale.US, "%.0f MB", mb);
    }

    private static String formatBackup(JSONObject b) {
        if (!b.optBoolean("active", false)) return "Backup: not running";
        if (!b.optBoolean("driveAvailable", true)) return "Backup: Google Drive not found";
        String s = "Backup: " + b.optInt("queuedClips", 0) + " queued (" + fmtSize(b.optDouble("queuedMB", 0))
                + ") • " + b.optInt("totalFilesBackedUp", 0) + " uploaded";
        if (b.optBoolean("uploadWindowActive", false)) s += " • uploading now";
        int dropped = b.optInt("totalFilesDropped", 0);
        if (dropped > 0) s += " • " + dropped + " dropped";
        return s;
    }

    private void refreshInfo() {
        main.removeCallbacks(infoTick);
        if (!resumed) return;
        try {
            net.execute(() -> {
                String backupPart = null;
                String aqiPart = null;
                String webPart = null;
                try {
                    backupPart = formatBackup(new JSONObject(httpGet(serverBase + "/api/backup", 3000)));
                } catch (Exception ignored) {
                }
                try {
                    JSONObject a = new JSONObject(httpGet(serverBase + "/aqi", 6000));
                    if (a.optBoolean("ok", false)) {
                        aqiPart = a.optString("place", "") + " AQI " + a.optInt("aqi") + " • "
                                + a.optString("category", "") + (a.optBoolean("stale", false) ? " (old)" : "");
                    }
                } catch (Exception ignored) {
                }
                try {
                    JSONObject w = new JSONObject(httpGet(serverBase + "/api/web-stats", 3000));
                    if (w.optBoolean("ok", false)) {
                        int uniq = w.optInt("uniqueToday", 0);
                        int live = w.optInt("activeNow", 0);
                        int bad = w.optInt("invalidToday", 0);
                        int blk = w.optInt("blockedToday", 0);
                        webPart = "Web today: " + uniq + (uniq == 1 ? " host" : " hosts")
                                + (live > 0 ? " • " + live + " live" : "")
                                + " • " + bad + " invalid"
                                + (blk > 0 ? " (" + blk + " blocked)" : "");
                    }
                } catch (Exception ignored) {
                }
                StringBuilder sb = new StringBuilder();
                if (aqiPart != null) sb.append(aqiPart);
                if (backupPart != null) {
                    if (sb.length() > 0) sb.append('\n');
                    sb.append(backupPart);
                }
                if (webPart != null) {
                    if (sb.length() > 0) sb.append('\n');
                    sb.append(webPart);
                }
                final String text = sb.toString();
                main.post(() -> {
                    infoText = text;
                    renderHud();
                    if (resumed) main.postDelayed(infoTick, 30000);
                });
            });
        } catch (Exception ignored) {
        }
    }

    private void loadStreamsFromServer() {
        setHud("Loading cameras...");
        net.execute(() -> {
            List<String> names = new ArrayList<>();
            try {
                // v=2: ask for the full list (cameras + grid); older servers/apps get grid-only or all.
                String json = httpGet(serverBase + "/api/streams?v=2", 5000);
                JSONObject obj = new JSONObject(json);
                Iterator<String> it = obj.keys();
                while (it.hasNext()) {
                    names.add(it.next());
                }
            } catch (Exception e) {
                final String err = e.getMessage();
                Log.e(TAG, "loadStreams failed", e);
                main.post(() -> {
                    setHud("Server unreachable (" + serverBase + ") • MENU: Server");
                    Toast.makeText(this, "Cannot reach " + serverBase + ": " + err, Toast.LENGTH_LONG).show();
                    main.postDelayed(this::loadStreamsFromServer, 6000);
                });
                return;
            }

            main.post(() -> {
                if (names.isEmpty()) {
                    setHud("No cameras configured on " + serverBase);
                    main.postDelayed(this::loadStreamsFromServer, 6000);
                    return;
                }
                if (names.size() > 1 && names.contains("grid")) {
                    buildGridMode(names);
                    setHud("");
                } else {
                    buildGrid(names);
                    setHud("");
                }
                if (resumed) {
                    startAllGridTiles();
                }
            });

            // Backup + AQI status line is refreshed independently; it never blocks streaming.
            main.post(this::refreshInfo);
        });
    }

    /** Grid-first layout: one composite grid tile + quadrant highlight; camera tiles are created idle. */
    private void buildGridMode(List<String> names) {
        stopAllTiles();
        tiles.clear();
        gridContainer.removeAllViews();
        fullContainer.removeAllViews();
        fullContainer.setVisibility(View.GONE);
        gridContainer.setVisibility(View.VISIBLE);
        fullscreenIndex = -1;
        focusedIndex = 0;
        quadFocus = 0;
        quadVisible = false;
        gridMode = true;

        camNames.clear();
        for (String n : names) {
            if (!"grid".equals(n) && camNames.size() < 4) camNames.add(n);
        }

        CameraTile gridTile = new CameraTile(0, "grid");
        tiles.add(gridTile);
        for (int i = 0; i < camNames.size(); i++) {
            // Constructed but never attached/started here => no connection, no decoder, no bandwidth.
            tiles.add(new CameraTile(i + 1, camNames.get(i)));
        }

        FrameLayout stack = new FrameLayout(this);
        stack.addView(gridTile.container, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        quadOverlay = new QuadOverlay(this);
        stack.addView(quadOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        gridContainer.addView(stack, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        updateFocusHighlights();
    }

    /** Draws a highlight rectangle over the focused quadrant of the composite grid. */
    private final class QuadOverlay extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        QuadOverlay(Context c) {
            super(c);
            paint.setStyle(Paint.Style.STROKE);
            paint.setColor(0xFF34D399);
            paint.setStrokeWidth(dp(4));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            if (!gridMode || fullscreenIndex >= 0 || !quadVisible) return;
            int w = getWidth();
            int h = getHeight();
            int col = quadFocus & 1;
            int row = quadFocus >> 1;
            float in = dp(3);
            canvas.drawRect(col * w / 2f + in, row * h / 2f + in,
                    (col + 1) * w / 2f - in, (row + 1) * h / 2f - in, paint);
        }
    }

    private void moveQuad(int toggleBit) {
        sirenFocused = false;
        sirenClickCount = 0;
        main.removeCallbacks(resetSirenClicks);
        main.removeCallbacks(blurSirenFocus);
        updateSirenUi();
        int next = quadFocus ^ toggleBit;
        if (next < camNames.size()) {
            quadFocus = next;
        }
        quadVisible = true;
        main.removeCallbacks(hideQuad);
        main.postDelayed(hideQuad, 3000);
        updateFocusHighlights();
    }

    private void focusQuad(int targetQuad) {
        sirenFocused = false;
        sirenClickCount = 0;
        main.removeCallbacks(resetSirenClicks);
        main.removeCallbacks(blurSirenFocus);
        updateSirenUi();
        if (targetQuad >= 0 && targetQuad < camNames.size()) {
            quadFocus = targetQuad;
        }
        quadVisible = true;
        main.removeCallbacks(hideQuad);
        main.postDelayed(hideQuad, 3000);
        updateFocusHighlights();
    }

    private void enterSirenFocus() {
        sirenFocused = true;
        quadVisible = false;
        main.removeCallbacks(hideQuad);
        if (quadOverlay != null) quadOverlay.invalidate();
        main.removeCallbacks(blurSirenFocus);
        main.postDelayed(blurSirenFocus, SIREN_FOCUS_TIMEOUT_MS);
        updateSirenUi();
    }

    private void exitSirenFocus() {
        sirenFocused = false;
        sirenClickCount = 0;
        main.removeCallbacks(resetSirenClicks);
        main.removeCallbacks(blurSirenFocus);
        updateSirenUi();
    }

    private void updateSirenUi() {
        if (sirenIcon == null || sirenHintPill == null) return;
        long remMs = sirenActiveUntilMs - System.currentTimeMillis();
        boolean active = remMs > 0;
        if (active) {
            int remSec = (int) ((remMs + 999L) / 1000L);
            sirenHintPill.setText("SIREN ON  •  " + remSec + "s");
            sirenHintPill.setTextColor(0xFFFCA5A5);
            sirenHintPill.setVisibility(View.VISIBLE);
        } else if (sirenClickCount > 0) {
            int left = SIREN_REQUIRED_CLICKS - sirenClickCount;
            String suffix = left == 1 ? " (1 more!)" : " (" + left + " more)";
            sirenHintPill.setText("SIREN " + sirenClickCount + "/" + SIREN_REQUIRED_CLICKS + suffix);
            sirenHintPill.setTextColor(0xFFFBBF24);
            sirenHintPill.setVisibility(View.VISIBLE);
        } else if (sirenFocused) {
            sirenHintPill.setText("Press OK 6× for All-Camera Siren");
            sirenHintPill.setTextColor(Color.WHITE);
            sirenHintPill.setVisibility(View.VISIBLE);
        } else {
            sirenHintPill.setVisibility(View.GONE);
        }
        sirenIcon.invalidate();
    }

    private void onSirenClicked() {
        long now = System.currentTimeMillis();
        main.removeCallbacks(blurSirenFocus);
        main.postDelayed(blurSirenFocus, SIREN_FOCUS_TIMEOUT_MS);

        if (now < sirenActiveUntilMs - 1000L) {
            updateSirenUi();
            return;
        }

        sirenClickCount++;
        main.removeCallbacks(resetSirenClicks);
        if (sirenClickCount >= SIREN_REQUIRED_CLICKS) {
            sirenClickCount = 0;
            updateSirenUi();
            triggerAllCamerasSiren();
        } else {
            main.postDelayed(resetSirenClicks, SIREN_CLICK_WINDOW_MS);
            updateSirenUi();
        }
    }

    private void triggerAllCamerasSiren() {
        showPtzFeedback("Starting siren on all cameras...", 0xFFFBBF24, 10000);
        net.execute(() -> {
            try {
                String urlStr = serverBase + "/api/siren?target=all&duration=" + SIREN_DURATION_SEC;
                HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("X-API-Key", API_KEY);
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(12000);
                int code = conn.getResponseCode();
                String body = "";
                try {
                    InputStream is = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
                    if (is != null) {
                        BufferedReader br = new BufferedReader(new InputStreamReader(is));
                        StringBuilder sb = new StringBuilder();
                        String line;
                        while ((line = br.readLine()) != null) sb.append(line);
                        br.close();
                        body = sb.toString();
                    }
                } catch (Exception ignored) {
                }
                conn.disconnect();

                if (code >= 200 && code < 300) {
                    int remSec = SIREN_DURATION_SEC;
                    try {
                        JSONObject j = new JSONObject(body);
                        remSec = Math.max(1, j.optInt("remainingSec", SIREN_DURATION_SEC));
                    } catch (Exception ignored) {
                    }
                    final int finalRemSec = remSec;
                    main.post(() -> {
                        main.removeCallbacks(hidePtzBadge);
                        main.removeCallbacks(sirenPulseTick);
                        sirenActiveUntilMs = System.currentTimeMillis() + finalRemSec * 1000L;
                        sirenPulseOn = true;
                        sirenPulseTick.run();
                    });
                } else {
                    showPtzFeedback("Siren failed (HTTP " + code + ")", 0xFFF87171, 3000);
                }
            } catch (Exception e) {
                Log.w(TAG, "Siren trigger error: " + e.getMessage());
                showPtzFeedback("Siren error — server unreachable", 0xFFF87171, 3000);
            }
        });
    }

    /** Crisp custom-drawn emergency siren beacon icon (zero external drawable deps). */
    private final class SirenIconView extends View {
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint iconPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint rayPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF domeRect = new RectF();
        private final RectF baseRect = new RectF();

        SirenIconView(Context c) {
            super(c);
            fillPaint.setStyle(Paint.Style.FILL);
            strokePaint.setStyle(Paint.Style.STROKE);
            iconPaint.setStyle(Paint.Style.FILL);
            rayPaint.setStyle(Paint.Style.STROKE);
            rayPaint.setStrokeCap(Paint.Cap.ROUND);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth();
            float h = getHeight();
            float cx = w / 2f;
            float cy = h / 2f;
            float radius = Math.min(w, h) / 2f - dp(2);

            boolean active = System.currentTimeMillis() < sirenActiveUntilMs;
            boolean counting = sirenClickCount > 0;

            if (active) {
                fillPaint.setColor(sirenPulseOn ? 0xEEB91C1C : 0xCC7F1D1D);
                strokePaint.setColor(sirenPulseOn ? 0xFFFCA5A5 : 0xFFEF4444);
                strokePaint.setStrokeWidth(dp(3));
            } else if (counting) {
                fillPaint.setColor(0xDD7F1D1D);
                strokePaint.setColor(0xFFFBBF24);
                strokePaint.setStrokeWidth(dp(3));
            } else if (sirenFocused) {
                fillPaint.setColor(0xDD1E293B);
                strokePaint.setColor(0xFFEF4444);
                strokePaint.setStrokeWidth(dp(3));
            } else {
                fillPaint.setColor(0x880F172A);
                strokePaint.setColor(0x55FFFFFF);
                strokePaint.setStrokeWidth(dp(1));
            }

            canvas.drawCircle(cx, cy, radius, fillPaint);
            canvas.drawCircle(cx, cy, radius, strokePaint);

            // Beacon dome
            float domeW = w * 0.36f;
            float domeH = h * 0.34f;
            float domeTop = cy - h * 0.14f;
            domeRect.set(cx - domeW / 2f, domeTop, cx + domeW / 2f, domeTop + domeH);
            iconPaint.setColor(active ? (sirenPulseOn ? 0xFFFFFFFF : 0xFFFCA5A5)
                    : (sirenFocused || counting ? 0xFFEF4444 : 0xCCF87171));
            canvas.drawRoundRect(domeRect, domeW * 0.48f, domeW * 0.48f, iconPaint);
            // Flatten bottom of dome into base
            canvas.drawRect(domeRect.left, domeTop + domeH * 0.52f, domeRect.right, domeTop + domeH, iconPaint);

            // Base plate
            float baseW = w * 0.48f;
            float baseH = h * 0.10f;
            baseRect.set(cx - baseW / 2f, domeTop + domeH - dp(1), cx + baseW / 2f, domeTop + domeH + baseH);
            iconPaint.setColor(active || sirenFocused || counting ? 0xFFE2E8F0 : 0xBBFFFFFF);
            canvas.drawRoundRect(baseRect, dp(2), dp(2), iconPaint);

            // Light rays around top of beacon
            rayPaint.setColor(active ? 0xFFFDE047 : (counting ? 0xFFFBBF24 : (sirenFocused ? 0xFFFCA5A5 : 0xAAFFFFFF)));
            rayPaint.setStrokeWidth(dp(2));
            float rayCenterY = domeTop + domeH * 0.38f;
            float r1 = w * 0.25f;
            float r2 = w * 0.35f;
            double[] angles = { -155, -125, -90, -55, -25 };
            for (double deg : angles) {
                double rad = Math.toRadians(deg);
                float x1 = cx + (float) (Math.cos(rad) * r1);
                float y1 = rayCenterY + (float) (Math.sin(rad) * r1);
                float x2 = cx + (float) (Math.cos(rad) * r2);
                float y2 = rayCenterY + (float) (Math.sin(rad) * r2);
                canvas.drawLine(x1, y1, x2, y2, rayPaint);
            }
        }
    }

    private void buildGrid(List<String> names) {
        gridMode = false;
        stopAllTiles();
        tiles.clear();
        gridContainer.removeAllViews();
        fullContainer.removeAllViews();
        fullContainer.setVisibility(View.GONE);
        gridContainer.setVisibility(View.VISIBLE);
        fullscreenIndex = -1;
        focusedIndex = 0;

        int count = names.size();
        int cols = count <= 1 ? 1 : 2;
        int rows = (int) Math.ceil(count / (double) cols);

        int idx = 0;
        for (int r = 0; r < rows; r++) {
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setLayoutParams(new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            for (int c = 0; c < cols; c++) {
                if (idx < count) {
                    CameraTile tile = new CameraTile(idx, names.get(idx));
                    tiles.add(tile);
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.MATCH_PARENT, 1f);
                    lp.setMargins(dp(2), dp(2), dp(2), dp(2));
                    row.addView(tile.container, lp);
                    idx++;
                } else {
                    row.addView(new View(this), new LinearLayout.LayoutParams(
                            0, ViewGroup.LayoutParams.MATCH_PARENT, 1f));
                }
            }
            gridContainer.addView(row);
        }
        updateFocusHighlights();
    }

    private void startAllGridTiles() {
        if (gridMode) {
            // Only the single composite grid stream plays in grid view; camera tiles stay idle.
            if (resumed && fullscreenIndex == -1 && !tiles.isEmpty()) {
                tiles.get(0).start();
            }
            return;
        }
        for (int i = 0; i < tiles.size(); i++) {
            final CameraTile t = tiles.get(i);
            final int delay = i * STAGGER_MS;
            main.postDelayed(() -> {
                if (resumed && fullscreenIndex == -1) {
                    t.start();
                }
            }, delay);
        }
    }

    private void startSingleTile(int index) {
        for (int i = 0; i < tiles.size(); i++) {
            if (i == index) {
                tiles.get(i).start();
            } else {
                tiles.get(i).stop();
            }
        }
    }

    private void stopAllTiles() {
        for (CameraTile t : tiles) {
            t.stop();
        }
    }

    private void enterFullscreen(int index) {
        if (index < 0 || index >= tiles.size()) return;
        fullscreenIndex = index;

        for (int i = 0; i < tiles.size(); i++) {
            if (i != index) tiles.get(i).stop();
        }

        CameraTile tile = tiles.get(index);
        tile.stop();
        tile.detachFromParent();
        fullContainer.removeAllViews();
        fullContainer.addView(tile.container, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        gridContainer.setVisibility(View.GONE);
        fullContainer.setVisibility(View.VISIBLE);
        tile.setFocusedStyle(false);
        setHud(tile.name + "  •  D-Pad: Pan/Tilt  •  BACK: Grid");
        tile.start();
    }

    private void exitFullscreen() {
        if (fullscreenIndex < 0) return;
        main.removeCallbacks(hidePtzBadge);
        ptzBadge.setVisibility(View.GONE);
        CameraTile tile = tiles.get(fullscreenIndex);
        tile.stop();
        fullContainer.removeAllViews();
        fullContainer.setVisibility(View.GONE);
        tile.reattachToGrid();
        gridContainer.setVisibility(View.VISIBLE);
        if (gridMode) {
            // Camera stream is stopped (tile.stop() above); go back to the single grid stream.
            quadFocus = Math.max(0, Math.min(fullscreenIndex - 1, camNames.size() - 1));
            quadVisible = false; // border stays hidden until an arrow key is pressed
            focusedIndex = 0;
            fullscreenIndex = -1;
            updateFocusHighlights();
            setHud("");
            startAllGridTiles();
            return;
        }
        focusedIndex = fullscreenIndex;
        fullscreenIndex = -1;
        updateFocusHighlights();
        setHud("");
        startAllGridTiles();
    }

    private void updateFocusHighlights() {
        if (gridMode) {
            if (quadOverlay != null) quadOverlay.invalidate();
            return;
        }
        for (int i = 0; i < tiles.size(); i++) {
            tiles.get(i).setFocusedStyle(i == focusedIndex);
        }
    }

    private void showPtzFeedback(String msg, int color, int hideAfterMs) {
        main.post(() -> {
            main.removeCallbacks(hidePtzBadge);
            ptzBadge.setText(msg);
            ptzBadge.setTextColor(color);
            ptzBadge.setVisibility(View.VISIBLE);
            if (hideAfterMs > 0) {
                main.postDelayed(hidePtzBadge, hideAfterMs);
            }
        });
    }

    private void sendPtz(String cameraName, String dir) {
        String arrow;
        switch (dir) {
            case "up": arrow = "▲"; break;
            case "down": arrow = "▼"; break;
            case "left": arrow = "◀"; break;
            case "right": arrow = "▶"; break;
            default: arrow = "•"; break;
        }
        showPtzFeedback(arrow + "  Rotating " + dir + "...", Color.WHITE, 12000);
        ptzExec.execute(() -> {
            try {
                String urlStr = serverBase + "/api/xiaomi/ptz?src="
                        + URLEncoder.encode(cameraName, "UTF-8").replace("+", "%20")
                        + "&dir=" + dir;
                HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("X-API-Key", API_KEY);
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(12000);
                int code = conn.getResponseCode();
                conn.disconnect();
                if (code >= 200 && code < 300) {
                    showPtzFeedback(arrow + "  Moved " + dir, 0xFF34D399, 1500);
                } else {
                    showPtzFeedback("PTZ failed (HTTP " + code + ")", 0xFFF87171, 2500);
                }
            } catch (Exception e) {
                Log.w(TAG, "PTZ error on " + cameraName + " " + dir + ": " + e.getMessage());
                showPtzFeedback("PTZ busy — try again", 0xFFFBBF24, 2000);
            }
        });
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_SETTINGS || keyCode == KeyEvent.KEYCODE_M) {
            showServerDialog();
            return true;
        }

        if (fullscreenIndex >= 0) {
            CameraTile active = tiles.get(fullscreenIndex);
            switch (keyCode) {
                case KeyEvent.KEYCODE_BACK:
                case KeyEvent.KEYCODE_ESCAPE:
                    exitFullscreen();
                    return true;
                case KeyEvent.KEYCODE_DPAD_UP:
                    sendPtz(active.name, "up");
                    return true;
                case KeyEvent.KEYCODE_DPAD_DOWN:
                    sendPtz(active.name, "down");
                    return true;
                case KeyEvent.KEYCODE_DPAD_LEFT:
                    sendPtz(active.name, "left");
                    return true;
                case KeyEvent.KEYCODE_DPAD_RIGHT:
                    sendPtz(active.name, "right");
                    return true;
                case KeyEvent.KEYCODE_DPAD_CENTER:
                case KeyEvent.KEYCODE_ENTER:
                    active.reconnectNow();
                    return true;
                default:
                    return super.onKeyDown(keyCode, event);
            }
        }

        if (gridMode) {
            switch (keyCode) {
                case KeyEvent.KEYCODE_BACK:
                case KeyEvent.KEYCODE_ESCAPE:
                    if (sirenFocused) {
                        exitSirenFocus();
                        return true;
                    }
                    return super.onKeyDown(keyCode, event);
                case KeyEvent.KEYCODE_DPAD_RIGHT:
                    if (sirenFocused) {
                        enterSirenFocus();
                    } else {
                        moveQuad(1);
                    }
                    return true;
                case KeyEvent.KEYCODE_DPAD_LEFT:
                    if (sirenFocused) {
                        focusQuad(Math.min(3, camNames.size() - 1));
                    } else {
                        moveQuad(1);
                    }
                    return true;
                case KeyEvent.KEYCODE_DPAD_DOWN:
                    if (sirenFocused) {
                        enterSirenFocus();
                    } else if (quadFocus < 2 && (quadFocus + 2) < camNames.size()) {
                        focusQuad(quadFocus + 2);
                    } else {
                        enterSirenFocus();
                    }
                    return true;
                case KeyEvent.KEYCODE_DPAD_UP:
                    if (sirenFocused) {
                        focusQuad(quadFocus);
                    } else if (quadFocus >= 2) {
                        focusQuad(quadFocus - 2);
                    } else {
                        focusQuad(quadFocus);
                    }
                    return true;
                case KeyEvent.KEYCODE_DPAD_CENTER:
                case KeyEvent.KEYCODE_ENTER:
                    if (sirenFocused) {
                        onSirenClicked();
                        return true;
                    }
                    if (quadFocus < camNames.size()) {
                        main.removeCallbacks(hideQuad);
                        quadVisible = false;
                        focusedIndex = quadFocus + 1;
                        enterFullscreen(quadFocus + 1); // starts ONLY this camera; grid stream stops
                    }
                    return true;
                default:
                    return super.onKeyDown(keyCode, event);
            }
        }

        int count = tiles.size();
        if (count == 0) return super.onKeyDown(keyCode, event);
        int cols = count <= 1 ? 1 : 2;

        switch (keyCode) {
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                focusedIndex = (focusedIndex + 1) % count;
                updateFocusHighlights();
                return true;
            case KeyEvent.KEYCODE_DPAD_LEFT:
                focusedIndex = (focusedIndex - 1 + count) % count;
                updateFocusHighlights();
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
                focusedIndex = (focusedIndex + cols) % count;
                updateFocusHighlights();
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
                focusedIndex = (focusedIndex - cols + count) % count;
                updateFocusHighlights();
                return true;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
                enterFullscreen(focusedIndex);
                return true;
            default:
                return super.onKeyDown(keyCode, event);
        }
    }

    private void showServerDialog() {
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(serverBase);
        input.setSelection(serverBase.length());

        new AlertDialog.Builder(this)
                .setTitle("Camera Server URL")
                .setMessage("LAN proxy address on your Mac (default port 1985):")
                .setView(input)
                .setPositiveButton("Save & Reload", (d, w) -> {
                    String val = normalizeBase(input.getText().toString());
                    if (!val.isEmpty()) {
                        serverBase = val;
                        getSharedPreferences(PREFS, MODE_PRIVATE)
                                .edit().putString(KEY_SERVER, serverBase).apply();
                        loadStreamsFromServer();
                    }
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private static String normalizeBase(String s) {
        if (s == null) return DEFAULT_SERVER;
        s = s.trim();
        if (s.isEmpty()) return DEFAULT_SERVER;
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "http://" + s;
        }
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    private static String httpGet(String urlStr, int timeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestProperty("X-API-Key", API_KEY);
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();
            return sb.toString();
        } finally {
            conn.disconnect();
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    /**
     * One camera tile backed by a SurfaceView + direct low-latency MediaCodec HEVC fMP4 stream decoder.
     */
    private final class CameraTile implements SurfaceHolder.Callback {
        final int index;
        final String name;
        final FrameLayout container;
        final SurfaceView surfaceView;
        final TextView label;
        final View focusBorder;

        private ViewGroup originalParent;
        private ViewGroup.LayoutParams originalParams;
        private int originalChildIndex;

        private volatile boolean wantPlay = false;
        private volatile Surface activeSurface = null;
        private volatile StreamWorker worker = null;

        CameraTile(int index, String name) {
            this.index = index;
            this.name = name;

            container = new FrameLayout(CameraActivity.this);
            container.setBackgroundColor(0xFF0A0A0A);
            // Keys are handled by the Activity (onKeyDown). A clickable, focusable tile would take
            // D-pad focus after a fullscreen round trip and swallow OK before the Activity sees it.
            container.setFocusable(false);
            container.setFocusableInTouchMode(false);

            surfaceView = new SurfaceView(CameraActivity.this);
            surfaceView.setFocusable(false);
            surfaceView.getHolder().addCallback(this);
            container.addView(surfaceView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
                    Gravity.CENTER));

            label = new TextView(CameraActivity.this);
            label.setText(name + "  •  connecting");
            label.setTextColor(Color.WHITE);
            label.setTextSize(13);
            label.setTypeface(Typeface.DEFAULT_BOLD);
            label.setPadding(dp(8), dp(3), dp(8), dp(3));
            label.setBackgroundColor(0x99000000);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.BOTTOM | Gravity.START);
            lp.setMargins(dp(8), dp(8), dp(8), dp(8));
            container.addView(label, lp);

            focusBorder = new View(CameraActivity.this);
            container.addView(focusBorder, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            focusBorder.setFocusable(false);
            label.setFocusable(false);
            container.setOnClickListener(v -> {
                if (fullscreenIndex == -1 && !(gridMode && this.index == 0)) {
                    focusedIndex = this.index;
                    enterFullscreen(this.index);
                }
            });
        }

        void detachFromParent() {
            ViewGroup parent = (ViewGroup) container.getParent();
            if (parent != null) {
                originalParent = parent;
                originalParams = container.getLayoutParams();
                originalChildIndex = parent.indexOfChild(container);
                parent.removeView(container);
            }
        }

        void reattachToGrid() {
            if (originalParent != null) {
                ViewGroup cur = (ViewGroup) container.getParent();
                if (cur != null) cur.removeView(container);
                originalParent.addView(container, originalChildIndex, originalParams);
            }
        }

        void setFocusedStyle(boolean focused) {
            GradientDrawable gd = new GradientDrawable();
            gd.setColor(Color.TRANSPARENT);
            gd.setStroke(focused ? dp(3) : dp(1), focused ? 0xFF34D399 : 0x33FFFFFF);
            focusBorder.setBackground(gd);
        }

        void setStatus(String text, int color) {
            main.post(() -> {
                label.setText(text);
                label.setTextColor(color);
            });
        }

        void start() {
            wantPlay = true;
            if (activeSurface != null && activeSurface.isValid() && worker == null) {
                launchWorker(activeSurface);
            }
        }

        void stop() {
            wantPlay = false;
            stopWorker();
        }

        void reconnectNow() {
            stopWorker();
            if (wantPlay && activeSurface != null && activeSurface.isValid()) {
                launchWorker(activeSurface);
            }
        }

        private synchronized void launchWorker(Surface surface) {
            stopWorker();
            StreamWorker w = new StreamWorker(this, surface);
            worker = w;
            w.start();
        }

        private synchronized void stopWorker() {
            if (worker != null) {
                worker.cancel();
                worker = null;
            }
        }

        @Override
        public void surfaceCreated(SurfaceHolder holder) {
            activeSurface = holder.getSurface();
            if (wantPlay) {
                launchWorker(activeSurface);
            }
        }

        @Override
        public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
            activeSurface = holder.getSurface();
        }

        @Override
        public void surfaceDestroyed(SurfaceHolder holder) {
            activeSurface = null;
            stopWorker();
        }
    }

    /**
     * Dedicated low-latency fMP4 -> HEVC Annex-B -> MediaCodec hardware decoder worker.
     */
    private final class StreamWorker extends Thread {
        private final CameraTile tile;
        private final Surface surface;
        private volatile boolean cancelled = false;
        private volatile HttpURLConnection activeConn = null;

        StreamWorker(CameraTile tile, Surface surface) {
            super("cam-" + tile.name);
            this.tile = tile;
            this.surface = surface;
        }

        void cancel() {
            cancelled = true;
            HttpURLConnection c = activeConn;
            if (c != null) {
                try {
                    c.disconnect();
                } catch (Exception ignored) {
                }
            }
            interrupt();
        }

        @Override
        public void run() {
            int backoffMs = 1500;
            while (!cancelled && tile.wantPlay && surface.isValid()) {
                try {
                    streamOnce();
                    backoffMs = 1500;
                } catch (Exception e) {
                    if (cancelled || !tile.wantPlay) break;
                    Log.w(TAG, tile.name + " stream interrupted: " + e.getMessage());
                    tile.setStatus(tile.name + "  •  reconnecting...", 0xFFFBBF24);
                    try {
                        Thread.sleep(backoffMs);
                    } catch (InterruptedException ie) {
                        break;
                    }
                    backoffMs = Math.min(backoffMs * 2, 10000);
                }
            }
        }

        private void streamOnce() throws Exception {
            tile.setStatus(tile.name + "  •  connecting...", Color.WHITE);
            String encoded = URLEncoder.encode(tile.name, "UTF-8").replace("+", "%20");
            String urlStr = serverBase + "/api/stream.mp4?src=" + encoded;

            HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
            activeConn = conn;
            conn.setRequestProperty("X-API-Key", API_KEY);
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(12000);

            int code = conn.getResponseCode();
            if (code != 200) {
                conn.disconnect();
                throw new IOException("HTTP " + code);
            }

            InputStream in = new BufferedInputStream(conn.getInputStream(), 65536);
            MediaCodec codec = null;
            boolean ownsHwSlot = false;
            MediaCodec.BufferInfo outInfo = new MediaCodec.BufferInfo();
            byte[] header = new byte[8];
            byte[] boxBuf = new byte[128 * 1024];
            byte[] annexBuf = new byte[128 * 1024];
            int nalLenSize = 4;
            long frameCount = 0;
            boolean firstFrameShown = false;
            boolean waitingForKeyFrame = true;
            long lastOutputMs = System.currentTimeMillis();

            try {
                while (!cancelled && tile.wantPlay && surface.isValid()) {
                    readFully(in, header, 0, 8);
                    int boxSize = ((header[0] & 0xFF) << 24)
                            | ((header[1] & 0xFF) << 16)
                            | ((header[2] & 0xFF) << 8)
                            | (header[3] & 0xFF);
                    if (boxSize < 8 || boxSize > 16 * 1024 * 1024) {
                        throw new IOException("Invalid MP4 box size: " + boxSize);
                    }
                    int payloadLen = boxSize - 8;
                    if (payloadLen > boxBuf.length) {
                        boxBuf = new byte[Math.max(payloadLen, boxBuf.length * 2)];
                    }
                    if (payloadLen > 0) {
                        readFully(in, boxBuf, 0, payloadLen);
                    }

                    // Box fourcc check
                    char c0 = (char) header[4], c1 = (char) header[5],
                         c2 = (char) header[6], c3 = (char) header[7];

                    if (c0 == 'm' && c1 == 'o' && c2 == 'o' && c3 == 'v') {
                        HvccInfo info = parseMoovForHevc(boxBuf, payloadLen);
                        if (info == null) {
                            throw new IOException("No hvcC found in moov");
                        }
                        nalLenSize = info.nalLenSize;
                        if (codec != null) {
                            releaseCodec(codec);
                            codec = null;
                            if (ownsHwSlot) {
                                hwDecoderInUse.set(false);
                                ownsHwSlot = false;
                            }
                        }
                        boolean wantHw = hwDecoderInUse.compareAndSet(false, true);
                        try {
                            codec = openHevcCodec(info, surface, wantHw);
                            ownsHwSlot = wantHw && isHardwareCodec(codec.getName());
                            if (wantHw && !ownsHwSlot) {
                                hwDecoderInUse.set(false);
                            }
                        } catch (Exception e) {
                            if (wantHw) hwDecoderInUse.set(false);
                            throw e;
                        }
                        lastOutputMs = System.currentTimeMillis();
                        Log.i(TAG, tile.name + " decoder opened: " + codec.getName()
                                + " hw=" + ownsHwSlot
                                + " " + info.width + "x" + info.height + " csd=" + info.csd.length + "B");
                    } else if (c0 == 'm' && c1 == 'd' && c2 == 'a' && c3 == 't' && codec != null) {
                        // Convert length-prefixed HVCC NALs to Annex-B (00 00 00 01 + NAL)
                        int needed = payloadLen + 64;
                        if (annexBuf.length < needed) {
                            annexBuf = new byte[Math.max(needed, annexBuf.length * 2)];
                        }
                        int outLen = 0;
                        boolean isKey = false;
                        int p = 0;
                        while (p + nalLenSize <= payloadLen) {
                            int nlen = 0;
                            for (int b = 0; b < nalLenSize; b++) {
                                nlen = (nlen << 8) | (boxBuf[p + b] & 0xFF);
                            }
                            p += nalLenSize;
                            if (nlen <= 0 || p + nlen > payloadLen) break;
                            int nalType = (boxBuf[p] >> 1) & 0x3F;
                            if (nalType == 19 || nalType == 20 || nalType == 21) isKey = true;

                            annexBuf[outLen++] = 0;
                            annexBuf[outLen++] = 0;
                            annexBuf[outLen++] = 0;
                            annexBuf[outLen++] = 1;
                            System.arraycopy(boxBuf, p, annexBuf, outLen, nlen);
                            outLen += nlen;
                            p += nlen;
                        }

                        if (outLen > 0) {
                            // Drain output queue and render ONLY the newest frame to eliminate latency drift
                            if (drainLatestOutput(codec, outInfo)) {
                                lastOutputMs = System.currentTimeMillis();
                                if (!firstFrameShown) {
                                    firstFrameShown = true;
                                    Log.i(TAG, "LIVE first frame rendered: " + tile.name);
                                    tile.setStatus("● " + tile.name, 0xFF34D399);
                                }
                            }

                            // If a P-frame was skipped under load, wait for the next IDR keyframe
                            // so the decoder never wastes CPU or produces smeared/corrupted frames.
                            if (waitingForKeyFrame && !isKey) {
                                continue;
                            }

                            // Wait generously for a free decoder input slot. The old 12 ms budget made any
                            // brief hiccup on this weak TV SoC drop frames until the next keyframe,
                            // which froze the picture for up to a full GOP (~2 s).
                            int waitUs = isKey ? 200000 : 100000;
                            long waitStart = System.nanoTime();
                            int inIdx = codec.dequeueInputBuffer(waitUs);
                            if (inIdx < 0) {
                                drainLatestOutput(codec, outInfo);
                                inIdx = codec.dequeueInputBuffer(waitUs);
                            }
                            if (inIdx >= 0 && (System.nanoTime() - waitStart) > 40_000_000L) {
                                Log.w(TAG, tile.name + " decoder input slow: "
                                        + ((System.nanoTime() - waitStart) / 1_000_000L) + " ms");
                            }
                            if (inIdx >= 0) {
                                ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                                if (inBuf != null) {
                                    inBuf.clear();
                                    if (outLen <= inBuf.capacity()) {
                                        inBuf.put(annexBuf, 0, outLen);
                                        long ptsUs = (frameCount++) * 50000L;
                                        int flags = isKey ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
                                        codec.queueInputBuffer(inIdx, 0, outLen, ptsUs, flags);
                                        if (isKey) waitingForKeyFrame = false;
                                    } else {
                                        codec.queueInputBuffer(inIdx, 0, 0, 0, 0);
                                    }
                                }
                            } else {
                                // Input queue still full after ~2x the wait — resync on next keyframe
                                Log.w(TAG, tile.name + " decoder input stalled, dropping to next keyframe");
                                waitingForKeyFrame = true;
                            }

                            if (drainLatestOutput(codec, outInfo)) {
                                lastOutputMs = System.currentTimeMillis();
                                if (!firstFrameShown) {
                                    firstFrameShown = true;
                                    Log.i(TAG, "LIVE first frame rendered: " + tile.name);
                                    tile.setStatus("● " + tile.name, 0xFF34D399);
                                }
                            }

                            // Detect silent decoder stall (no rendered frame for >7s)
                            if (System.currentTimeMillis() - lastOutputMs > 7000) {
                                throw new IOException("Decoder stalled (>7s without output frame)");
                            }
                        }
                    }
                }
            } finally {
                releaseCodec(codec);
                if (ownsHwSlot) {
                    hwDecoderInUse.set(false);
                }
                try {
                    in.close();
                } catch (Exception ignored) {
                }
                conn.disconnect();
                activeConn = null;
            }
        }

        private boolean drainLatestOutput(MediaCodec codec, MediaCodec.BufferInfo info) {
            int latestIdx = -1;
            int idx;
            while ((idx = codec.dequeueOutputBuffer(info, 0)) >= 0) {
                if (latestIdx >= 0) {
                    codec.releaseOutputBuffer(latestIdx, false);
                }
                latestIdx = idx;
            }
            if (latestIdx >= 0) {
                codec.releaseOutputBuffer(latestIdx, true);
                return true;
            }
            return false;
        }

        private boolean isHardwareCodec(String name) {
            if (name == null) return false;
            String n = name.toLowerCase();
            return !n.startsWith("c2.android.") && !n.startsWith("omx.google.");
        }

        private MediaCodec openHevcCodec(HvccInfo info, Surface surf, boolean allowHw) throws Exception {
            MediaFormat fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_HEVC, info.width, info.height);
            fmt.setByteBuffer("csd-0", ByteBuffer.wrap(info.csd));
            if (Build.VERSION.SDK_INT >= 30) {
                fmt.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
            }
            Exception lastErr = null;
            String[] candidates = allowHw
                    ? new String[] { null, "c2.android.hevc.decoder" }
                    : new String[] { "c2.android.hevc.decoder", null };
            for (String codecName : candidates) {
                MediaCodec mc = null;
                try {
                    mc = (codecName == null)
                            ? MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_HEVC)
                            : MediaCodec.createByCodecName(codecName);
                    mc.configure(fmt, surf, null, 0);
                    mc.start();
                    return mc;
                } catch (Exception e) {
                    lastErr = e;
                    Log.w(TAG, tile.name + " codec " + (codecName == null ? "default-hw" : codecName)
                            + " failed: " + e.getMessage());
                    releaseCodec(mc);
                }
            }
            throw lastErr != null ? lastErr : new IOException("No HEVC decoder available");
        }

        private void releaseCodec(MediaCodec mc) {
            if (mc == null) return;
            try {
                mc.stop();
            } catch (Exception ignored) {
            }
            try {
                mc.release();
            } catch (Exception ignored) {
            }
        }
    }

    private static final class HvccInfo {
        final int width;
        final int height;
        final int nalLenSize;
        final byte[] csd;

        HvccInfo(int width, int height, int nalLenSize, byte[] csd) {
            this.width = width;
            this.height = height;
            this.nalLenSize = nalLenSize;
            this.csd = csd;
        }
    }

    private static HvccInfo parseMoovForHevc(byte[] buf, int len) {
        int width = 1920;
        int height = 1080;

        int hvc1 = indexOfFourcc(buf, len, 'h', 'v', 'c', '1');
        if (hvc1 < 0) hvc1 = indexOfFourcc(buf, len, 'h', 'e', 'v', '1');
        if (hvc1 >= 0 && hvc1 + 32 <= len) {
            int w = ((buf[hvc1 + 28] & 0xFF) << 8) | (buf[hvc1 + 29] & 0xFF);
            int h = ((buf[hvc1 + 30] & 0xFF) << 8) | (buf[hvc1 + 31] & 0xFF);
            if (w > 0 && h > 0) {
                width = w;
                height = h;
            }
        }

        int hvcc = indexOfFourcc(buf, len, 'h', 'v', 'c', 'C');
        if (hvcc < 4 || hvcc + 27 > len) return null;

        int hvccSize = ((buf[hvcc - 4] & 0xFF) << 24)
                | ((buf[hvcc - 3] & 0xFF) << 16)
                | ((buf[hvcc - 2] & 0xFF) << 8)
                | (buf[hvcc - 1] & 0xFF);
        int end = Math.min(len, hvcc - 4 + hvccSize);
        int base = hvcc + 4;
        int nalLenSize = (buf[base + 21] & 0x03) + 1;
        int numArrays = buf[base + 22] & 0xFF;

        ByteArrayOutputStream csd = new ByteArrayOutputStream(128);
        int p = base + 23;
        for (int a = 0; a < numArrays && p + 3 <= end; a++) {
            int numNals = ((buf[p + 1] & 0xFF) << 8) | (buf[p + 2] & 0xFF);
            p += 3;
            for (int n = 0; n < numNals && p + 2 <= end; n++) {
                int nlen = ((buf[p] & 0xFF) << 8) | (buf[p + 1] & 0xFF);
                p += 2;
                if (p + nlen > end) break;
                csd.write(0);
                csd.write(0);
                csd.write(0);
                csd.write(1);
                csd.write(buf, p, nlen);
                p += nlen;
            }
        }
        if (csd.size() == 0) return null;
        return new HvccInfo(width, height, nalLenSize, csd.toByteArray());
    }

    private static int indexOfFourcc(byte[] buf, int len, char a, char b, char c, char d) {
        for (int i = 0; i <= len - 4; i++) {
            if (buf[i] == (byte) a && buf[i + 1] == (byte) b
                    && buf[i + 2] == (byte) c && buf[i + 3] == (byte) d) {
                return i;
            }
        }
        return -1;
    }

    private static void readFully(InputStream in, byte[] dst, int off, int len) throws IOException {
        int rem = len;
        while (rem > 0) {
            int n = in.read(dst, off, rem);
            if (n < 0) throw new EOFException("EOF reading stream");
            off += n;
            rem -= n;
        }
    }
}
