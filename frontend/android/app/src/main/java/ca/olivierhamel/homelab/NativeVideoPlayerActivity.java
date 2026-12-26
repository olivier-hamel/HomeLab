package ca.olivierhamel.homelab;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.DefaultTrackNameProvider;
import androidx.media3.ui.DefaultTimeBar;
import androidx.media3.ui.PlayerView;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.FileInputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

@UnstableApi
public class NativeVideoPlayerActivity extends AppCompatActivity {
    private static final int CONTROLLER_TIMEOUT_MS = 4_000;
    private static final long TIMELINE_SEEK_INCREMENT_MS = 10_000;
    private static WeakReference<NativeVideoPlayerActivity> active = new WeakReference<>(null);
    static NativeVideoPlayerActivity current() {
        NativeVideoPlayerActivity activity = active.get();
        return activity == null || activity.isFinishing() ? null : activity;
    }

    private PlayerView playerView;
    private View playerRoot;
    private Player player;
    private boolean lightCompression;
    private NativeSubtitleOverlay subtitles;
    private Button options;
    private Button anotherSource;
    private ViewGroup playerActions;
    private AlertDialog dialog;
    private long positionMs;
    private long durationMs;
    private boolean playWhenReady = true;
    private boolean waitingForSource;
    private boolean closing;
    private boolean ended;
    private int requestId;
    private TrackSelectionParameters trackParameters;
    private float speed = 1f;
    private boolean subtitlesEnabled;
    private boolean subtitlesLoading;
    private long subtitleOffsetMs;
    private long lastProgressMs, lastPositionMs;
    private long retriedAtMs = -1;
    private final Runnable checkPlayback = new Runnable() {
        @Override public void run() {
            if (player == null || closing || waitingForSource) return;
            long now = SystemClock.elapsedRealtime();
            long position = player.getCurrentPosition();
            if (!player.getPlayWhenReady() || position != lastPositionMs) {
                lastProgressMs = now;
                lastPositionMs = position;
                if (retriedAtMs >= 0 && position >= retriedAtMs + 10_000) retriedAtMs = -1;
            } else if (now - lastProgressMs >= 30_000) {
                if (lightCompression) {
                    restoreNormalPlayback();
                } else if (retriedAtMs < 0) {
                    retriedAtMs = position;
                    Toast.makeText(NativeVideoPlayerActivity.this, "Playback stalled. Reconnecting…", Toast.LENGTH_SHORT).show();
                    releasePlayer();
                    initializePlayer();
                } else {
                    String message = "Playback stalled after reconnecting. Try another source.";
                    waitForSource(message, true);
                    NativeVideoPlayerPlugin.complete(result("error", message, 0));
                }
                return;
            }
            playerRoot.postDelayed(this, 2_000);
        }
    };
    private final Runnable saveProgress = new Runnable() {
        @Override public void run() {
            emitProgress();
            if (!closing) playerRoot.postDelayed(this, 10_000);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        active = new WeakReference<>(this);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        setContentView(R.layout.native_video_player);
        playerRoot = findViewById(R.id.native_player_root);
        playerRoot.setFocusable(true);
        playerView = findViewById(R.id.native_player);
        // Captions use the same automatic English selection as desktop.
        playerView.setShowSubtitleButton(false);
        configureTvControls();
        playerActions = findViewById(R.id.native_player_actions);
        options = findViewById(R.id.native_options);
        Button hideButton = findViewById(R.id.native_hide_controls);
        anotherSource = findViewById(R.id.native_another_source);
        Button quit = findViewById(R.id.native_quit);
        hideButton.setOnClickListener(view -> hideControls());
        updateSourceButton(getIntent());
        anotherSource.setOnClickListener(view -> nextSource());
        quit.setOnClickListener(view -> closePlayer());
        options.setOnClickListener(view -> showOptions());
        for (int i = 0; i < playerActions.getChildCount(); i++) {
            playerActions.getChildAt(i).setOnFocusChangeListener((view, focused) -> {
                playerView.setControllerShowTimeoutMs(CONTROLLER_TIMEOUT_MS);
                if (focused) playerView.showController();
            });
        }
        playerView.setControllerVisibilityListener((PlayerView.ControllerVisibilityListener) visibility -> {
            playerActions.setVisibility(waitingForSource ? View.GONE : visibility);
            if (!waitingForSource && visibility != View.VISIBLE) playerRoot.requestFocus();
        });
        findViewById(R.id.native_source_retry).setOnClickListener(view -> nextSource());
        findViewById(R.id.native_source_quit).setOnClickListener(view -> closePlayer());
        subtitles = new NativeSubtitleOverlay(findViewById(R.id.native_subtitles), () -> player == null ? positionMs : player.getCurrentPosition());
        subtitleOffsetMs = state == null ? (long) (getIntent().getDoubleExtra("subtitleOffsetSeconds", 0) * 1000) : state.getLong("subtitleOffsetMs");
        positionMs = state == null ? (long) (Math.max(0, getIntent().getDoubleExtra("position", 0)) * 1000) : state.getLong("position");
        if (state != null) {
            lightCompression = state.getBoolean("lightCompression");
            playWhenReady = state.getBoolean("playWhenReady", true);
            durationMs = state.getLong("duration");
            waitingForSource = state.getBoolean("waiting");
            speed = state.getFloat("speed", 1f);
            playerView.setResizeMode(state.getInt("resizeMode", AspectRatioFrameLayout.RESIZE_MODE_FIT));
        }
        subtitlesEnabled = state == null ? getIntent().hasExtra("subtitlePath") : state.getBoolean("subtitlesEnabled");
        if (subtitlesEnabled && !waitingForSource) {
            if (getIntent().hasExtra("subtitlePath")) loadInitialSubtitle();
            else requestAutomaticSubtitles();
        }
        if (waitingForSource) showSourceStatus("Waiting for another source…", false);
        else playerView.requestFocus();
    }

    private void configureTvControls() {
        View settings = playerView.findViewById(androidx.media3.ui.R.id.exo_settings);
        if (settings != null) settings.setVisibility(View.GONE);

        // Media3's default focus feedback is designed primarily for touch screens.
        // Give every D-pad target a high-contrast TV focus ring. Moving focus
        // refreshes the controller timeout; leaving focus on an idle control
        // must not keep the overlay visible indefinitely.
        styleFocusableControls(playerView);

        View progress = playerView.findViewById(androidx.media3.ui.R.id.exo_progress);
        if (progress instanceof DefaultTimeBar) {
            // The Media3 default divides the full duration into 20 key presses,
            // which can make one press jump several minutes in a long movie.
            ((DefaultTimeBar) progress).setKeyTimeIncrement(TIMELINE_SEEK_INCREMENT_MS);
        }
    }

    private void styleFocusableControls(View view) {
        if (view != playerView && view.isFocusable() && (view.isClickable() || view instanceof DefaultTimeBar)) {
            view.setBackgroundResource(R.drawable.player_control_focus);
            view.setOnFocusChangeListener((control, focused) -> {
                float focusedScale = control instanceof DefaultTimeBar ? 1f : 1.12f;
                control.animate().scaleX(focused ? focusedScale : 1f).scaleY(focused ? focusedScale : 1f).setDuration(120).start();
                control.setElevation(focused ? 12f : 0f);
                if (focused) {
                    playerView.setControllerShowTimeoutMs(CONTROLLER_TIMEOUT_MS);
                    playerView.showController();
                }
            });
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) styleFocusableControls(group.getChildAt(i));
        }
    }

    boolean isWaitingForSource() { return waitingForSource; }

    void replacePlayback(Intent intent) {
        dismissDialog();
        requestId++;
        releasePlayer();
        deleteInitialSubtitle();
        setIntent(intent);
        lightCompression = false;
        retriedAtMs = -1;
        subtitleOffsetMs = (long) (intent.getDoubleExtra("subtitleOffsetSeconds", 0) * 1000);
        subtitles.clear();
        positionMs = (long) (Math.max(0, intent.getDoubleExtra("position", 0)) * 1000);
        durationMs = 0;
        playWhenReady = true;
        ended = false;
        waitingForSource = false;
        trackParameters = null;
        findViewById(R.id.native_source_status).setVisibility(View.GONE);
        playerActions.setVisibility(View.VISIBLE);
        updateSourceButton(intent);
        if (getIntent().hasExtra("subtitlePath")) { subtitlesEnabled = true; loadInitialSubtitle(); }
        else if (subtitlesEnabled) requestAutomaticSubtitles();
        initializePlayer();
        subtitles.start();
        playerView.showController();
        playerView.requestFocus();
    }

    private void loadInitialSubtitle() {
        String path = getIntent().getStringExtra("subtitlePath");
        if (path == null) return;
        // Legacy bridge captions already have the source timeline offset applied.
        try (FileInputStream input = new FileInputStream(path)) {
            long size = new File(path).length();
            if (size > 2 * 1024 * 1024) return;
            byte[] bytes = new byte[(int) size];
            int read = 0, n;
            while (read < bytes.length && (n = input.read(bytes, read, bytes.length - read)) > 0) read += n;
            subtitles.load(new String(bytes, 0, read, StandardCharsets.UTF_8), getIntent().getStringExtra("subtitleName"), 0, error -> {
                subtitlesLoading = false;
                if (error == null) { subtitles.adjust(subtitleOffsetMs); disableEmbeddedText(); }
                else { subtitlesEnabled = false; showMessage(error); }
            });
        } catch (Exception error) {
            subtitlesEnabled = false;
            showMessage("The selected subtitles could not be opened.");
        }
    }

    private void initializePlayer() {
        if (player != null || waitingForSource || closing) return;
        try {
            DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent("HomeLab-TV/" + BuildConfig.VERSION_NAME).setConnectTimeoutMs(30_000).setReadTimeoutMs(90_000);
            String cookie = getIntent().getStringExtra("cookie");
            if (cookie != null && !cookie.isEmpty()) http.setDefaultRequestProperties(Collections.singletonMap("Cookie", cookie));
            ExoPlayer engine = new ExoPlayer.Builder(this, new DefaultRenderersFactory(this).setEnableDecoderFallback(true))
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, http))
                    .setLoadErrorHandlingPolicy(new DefaultLoadErrorHandlingPolicy(5)))
                .setLoadControl(new DefaultLoadControl.Builder().setBufferDurationsMs(15_000, 50_000, 2_500, 5_000)
                    .setTargetBufferBytes(32 * 1024 * 1024).setPrioritizeTimeOverSizeThresholds(false).build())
                .setSeekBackIncrementMs(TIMELINE_SEEK_INCREMENT_MS).setSeekForwardIncrementMs(TIMELINE_SEEK_INCREMENT_MS).build();
            engine.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true);
            engine.setHandleAudioBecomingNoisy(true);
            MediaItem item = new MediaItem.Builder().setUri(getIntent().getStringExtra(lightCompression ? "lightUrl" : "url"))
                .setMediaMetadata(new MediaMetadata.Builder().setTitle(getIntent().getStringExtra("title")).build()).build();
            boolean serverSeek = lightCompression || getIntent().getBooleanExtra("serverSeek", false);
            player = serverSeek ? new ServerSeekPlayer(engine, item, getIntent().getLongExtra("durationMs", 0)) : engine;
            player.setPlaybackSpeed(speed);
            if (trackParameters != null) player.setTrackSelectionParameters(trackParameters);
            disableEmbeddedText();
            playerView.setPlayer(player);
            player.addListener(new Player.Listener() {
                @Override public void onPlaybackStateChanged(int state) {
                    if (state == Player.STATE_ENDED) {
                        ended = true;
                        waitForSource("Playback finished.", true);
                        NativeVideoPlayerPlugin.complete(result("ended", null, 0));
                    }
                }
                @Override public void onPlayerError(PlaybackException error) {
                    Log.e("HomeLabPlayer", "Playback failed: " + error.getErrorCodeName());
                    if (lightCompression) {
                        restoreNormalPlayback();
                        return;
                    }
                    String message = "Playback stopped (" + error.getErrorCodeName() + "). Try another source.";
                    waitForSource(message, true);
                    NativeVideoPlayerPlugin.complete(result("error", message, error.errorCode));
                }
            });
            player.setPlayWhenReady(playWhenReady);
            if (serverSeek) player.seekTo(positionMs);
            else {
                player.setMediaItem(item, positionMs);
                player.prepare();
            }
            lastProgressMs = SystemClock.elapsedRealtime();
            lastPositionMs = positionMs;
            playerRoot.postDelayed(checkPlayback, 2_000);
        } catch (RuntimeException error) {
            waitForSource("The video could not start. Try another source.", true);
            NativeVideoPlayerPlugin.complete(result("error", "The video player could not start.", 0));
        }
    }

    private void restoreNormalPlayback() {
        Toast.makeText(this, R.string.player_compression_failed, Toast.LENGTH_LONG).show();
        switchCompression(false);
    }

    private void switchCompression(boolean enabled) {
        if (player == null || closing || waitingForSource) return;
        // Capture the full movie time and pause state, closing the previous
        // request before starting a new one. The subtitle overlay stays alive.
        releasePlayer();
        lightCompression = enabled;
        initializePlayer();
    }

    private void disableEmbeddedText() {
        if (player != null) player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build());
    }

    private void capturePosition() {
        if (player == null) return;
        positionMs = Math.max(0, player.getCurrentPosition());
        if (player.getDuration() != C.TIME_UNSET) durationMs = Math.max(0, player.getDuration());
        playWhenReady = player.getPlayWhenReady();
        trackParameters = player.getTrackSelectionParameters();
        speed = player.getPlaybackParameters().speed;
    }

    private void releasePlayer() {
        if (player == null) return;
        playerRoot.removeCallbacks(checkPlayback);
        capturePosition();
        playerView.setPlayer(null);
        player.release();
        player = null;
    }

    private JSObject result(String action, String error, int errorCode) {
        capturePosition();
        JSObject result = new JSObject();
        result.put("action", action);
        result.put("sessionId", getIntent().getStringExtra("sessionId"));
        result.put("position", positionMs / 1000.0);
        result.put("duration", durationMs / 1000.0);
        result.put("ended", ended);
        result.put("subtitleOffsetSeconds", subtitleOffsetMs / 1000.0);
        if (error != null) { result.put("error", error); result.put("errorCode", errorCode); }
        return result;
    }

    private void emitProgress() {
        if (player == null || waitingForSource || closing || player.getPlaybackState() == Player.STATE_IDLE) return;
        capturePosition();
        if (durationMs <= 0) return;
        double timeline = getIntent().getDoubleExtra("timelineOffset", 0);
        JSObject event = new JSObject();
        event.put("action", "playbackProgress");
        event.put("playbackId", getIntent().getStringExtra("playbackId"));
        event.put("playbackPositionSeconds", timeline + positionMs / 1000.0);
        event.put("durationSeconds", timeline + durationMs / 1000.0);
        NativeVideoPlayerPlugin.emit(event);
    }

    private void waitForSource(String message, boolean error) {
        dismissDialog();
        requestId++;
        waitingForSource = true;
        releasePlayer();
        subtitles.stop();
        subtitles.cancelLoad();
        subtitlesLoading = false;
        showSourceStatus(message, error);
    }

    void showSourceStatus(String message, boolean error) {
        if (!waitingForSource) return;
        findViewById(R.id.native_source_status).setVisibility(View.VISIBLE);
        ((TextView) findViewById(R.id.native_source_message)).setText(message);
        findViewById(R.id.native_source_spinner).setVisibility(error ? View.GONE : View.VISIBLE);
        boolean canRetry = error && getIntent().getBooleanExtra("allowNext", false);
        findViewById(R.id.native_source_retry).setVisibility(canRetry ? View.VISIBLE : View.GONE);
        playerActions.setVisibility(View.GONE);
        findViewById(canRetry ? R.id.native_source_retry : R.id.native_source_quit).requestFocus();
    }

    private void nextSource() {
        // Return to the WebView while it searches so the viewer sees the same
        // title/loading screen used for the initial source selection. Keeping
        // this activity open only leaves a black native-player waiting screen.
        closing = true;
        dismissDialog();
        requestId++;
        releasePlayer();
        subtitles.stop();
        subtitles.cancelLoad();
        subtitlesLoading = false;
        NativeVideoPlayerPlugin.complete(result("next", null, 0));
        finish();
    }

    private void closePlayer() {
        if (closing) return;
        closing = true;
        requestId++;
        NativeVideoPlayerPlugin.complete(result("close", null, 0));
        finish();
    }

    private void hideControls() {
        playerView.hideController();
        // Requesting focus on PlayerView selects one of its controller children.
        // That child's TV focus listener calls showController(), undoing the hide.
        // Keep remote focus on the neutral full-screen container until the viewer
        // deliberately opens or navigates the controls again.
        playerRoot.requestFocus();
    }

    private void updateSourceButton(Intent intent) {
        boolean available = intent.getBooleanExtra("allowNext", false);
        anotherSource.setVisibility(available ? View.VISIBLE : View.GONE);
        updateActionNavigation();
    }

    private void updateActionNavigation() {
        boolean sourceAvailable = anotherSource.getVisibility() == View.VISIBLE;
        findViewById(R.id.native_hide_controls).setNextFocusRightId(
            sourceAvailable ? R.id.native_another_source : R.id.native_options);
        anotherSource.setNextFocusLeftId(R.id.native_hide_controls);
        options.setNextFocusLeftId(sourceAvailable ? R.id.native_another_source : R.id.native_hide_controls);
    }

    private AlertDialog.Builder menu(String title) {
        return new AlertDialog.Builder(this, R.style.PlayerDialog).setTitle(title).setNegativeButton("Back", (d, which) -> {});
    }

    private void show(AlertDialog next) {
        dismissDialog();
        if (closing || isFinishing()) return;
        dialog = next;
        playerView.setControllerShowTimeoutMs(0);
        next.setOnDismissListener(d -> {
            if (dialog == next) dialog = null;
            if (!closing && !waitingForSource) { playerView.showController(); options.requestFocus(); }
        });
        next.show();
    }

    private void dismissDialog() {
        if (dialog != null) { AlertDialog previous = dialog; dialog = null; previous.dismiss(); }
    }

    private void showMessage(String message) { show(menu("Player").setMessage(message).create()); }

    private void showOptions() {
        if (waitingForSource) return;
        List<String> items = new ArrayList<>();
        List<Runnable> actions = new ArrayList<>();
        String qualityInfo = getIntent().getStringExtra("qualityInfo");
        if (qualityInfo != null && !qualityInfo.isEmpty()) {
            items.add("Quality info");
            actions.add(() -> show(menu("Quality info").setMessage(qualityInfo).create()));
        }
        if (getIntent().hasExtra("lightUrl")) {
            items.add(getString(lightCompression ? R.string.player_compression_on : R.string.player_compression_off));
            actions.add(() -> switchCompression(!lightCompression));
        } else {
            String reason = getIntent().getStringExtra("lightUnavailable");
            if (reason != null && !reason.isEmpty()) {
                items.add(getString(R.string.player_compression_unavailable));
                actions.add(() -> showMessage(reason));
            }
        }
        items.add(getString(subtitlesLoading ? R.string.player_subtitles_loading :
            subtitlesEnabled ? R.string.player_subtitles_on : R.string.player_subtitles_off));
        actions.add(this::toggleSubtitles);
        if (subtitles.hasSubtitle()) {
            items.add(getString(R.string.player_subtitle_timing));
            actions.add(this::showSubtitleTiming);
        }
        items.add("Audio track");
        actions.add(() -> showTracks(C.TRACK_TYPE_AUDIO));
        items.add("Picture size");
        actions.add(this::showPictureSize);
        show(menu("Player options").setItems(items.toArray(new String[0]),
            (d, which) -> actions.get(which).run()).create());
    }

    private void showSubtitleTiming() {
        if (!subtitles.hasSubtitle()) return;
        AlertDialog timingDialog = menu("Subtitle timing").setView(R.layout.native_subtitle_timing).create();
        playerView.hideController();
        show(timingDialog);
        if (timingDialog.getWindow() != null) timingDialog.getWindow().setDimAmount(0.25f);
        TextView offset = timingDialog.findViewById(R.id.native_subtitle_offset);
        View earlierFine = timingDialog.findViewById(R.id.native_subtitle_earlier_fine);
        View laterFine = timingDialog.findViewById(R.id.native_subtitle_later_fine);
        View earlierCoarse = timingDialog.findViewById(R.id.native_subtitle_earlier_coarse);
        View laterCoarse = timingDialog.findViewById(R.id.native_subtitle_later_coarse);
        View reset = timingDialog.findViewById(R.id.native_subtitle_reset);
        earlierFine.setOnClickListener(view -> adjustSubtitleTiming(-500, offset));
        laterFine.setOnClickListener(view -> adjustSubtitleTiming(500, offset));
        earlierCoarse.setOnClickListener(view -> adjustSubtitleTiming(-5_000, offset));
        laterCoarse.setOnClickListener(view -> adjustSubtitleTiming(5_000, offset));
        reset.setOnClickListener(view -> { subtitles.adjust(0); updateSubtitleTimingLabel(offset); });
        updateSubtitleTimingLabel(offset);
        earlierFine.requestFocus();
    }

    private void adjustSubtitleTiming(long amountMs, TextView label) {
        subtitles.adjust(subtitles.adjustmentMs() + amountMs);
        updateSubtitleTimingLabel(label);
    }

    private void updateSubtitleTimingLabel(TextView label) {
        subtitleOffsetMs = subtitles.adjustmentMs();
        JSObject event = new JSObject();
        event.put("action", "subtitleTiming");
        event.put("playbackId", getIntent().getStringExtra("playbackId"));
        event.put("subtitleOffsetSeconds", subtitleOffsetMs / 1000.0);
        NativeVideoPlayerPlugin.emit(event);
        label.setText(String.format(Locale.US, "%+.1f s", subtitles.adjustmentMs() / 1000.0));
    }

    private void toggleSubtitles() {
        if (waitingForSource || closing) return;
        subtitlesEnabled = !subtitlesEnabled;
        if (subtitlesEnabled) requestAutomaticSubtitles();
        else {
            subtitlesLoading = false;
            subtitles.clear();
            disableEmbeddedText();
            emitSubtitleRequest("subtitleOff");
        }
    }

    private void requestAutomaticSubtitles() {
        subtitlesLoading = true;
        subtitles.cancelLoad();
        emitSubtitleRequest("subtitleAuto");
    }

    private void emitSubtitleRequest(String action) {
        JSObject data = new JSObject();
        data.put("action", action);
        data.put("requestId", ++requestId);
        data.put("playbackId", getIntent().getStringExtra("playbackId"));
        NativeVideoPlayerPlugin.emit(data);
    }

    private void showPictureSize() {
        int[] modes = {AspectRatioFrameLayout.RESIZE_MODE_FIT, AspectRatioFrameLayout.RESIZE_MODE_ZOOM};
        show(menu("Picture size").setSingleChoiceItems(new String[] {"Fit — show the whole picture", "Zoom — fill screen, crop edges"},
            playerView.getResizeMode() == modes[0] ? 0 : 1, (d, which) -> { playerView.setResizeMode(modes[which]); d.dismiss(); }).create());
    }

    private void showTracks(int type) {
        if (player == null) return;
        List<String> names = new ArrayList<>();
        List<TrackSelectionOverride> overrides = new ArrayList<>();
        DefaultTrackNameProvider labels = new DefaultTrackNameProvider(getResources());
        int selected = -1;
        for (Tracks.Group group : player.getCurrentTracks().getGroups()) {
            if (group.getType() != type) continue;
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) continue;
                if (group.isTrackSelected(i) && !(type == C.TRACK_TYPE_TEXT && subtitles.hasSubtitle())) selected = names.size();
                names.add(labels.getTrackName(group.getTrackFormat(i)));
                overrides.add(new TrackSelectionOverride(group.getMediaTrackGroup(), i));
            }
        }
        if (names.isEmpty()) { showMessage(type == C.TRACK_TYPE_TEXT ? "No supported embedded subtitles. Find subtitles online or choose an included file." : "No other supported audio tracks in this stream."); return; }
        show(menu(type == C.TRACK_TYPE_TEXT ? "Embedded subtitles" : "Audio track")
            .setSingleChoiceItems(names.toArray(new String[0]), selected, (d, which) -> {
                if (player == null) return;
                if (type == C.TRACK_TYPE_TEXT) { requestId++; subtitles.clear(); }
                player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon().setTrackTypeDisabled(type, false)
                    .setOverrideForType(overrides.get(which)).build());
                d.dismiss();
            }).create());
    }

    void respond(JSObject data) {
        if (waitingForSource || closing || data.optInt("requestId", -1) != requestId ||
            !data.optString("playbackId").equals(getIntent().getStringExtra("playbackId"))) return;
        if (!subtitlesEnabled) return;
        if (data.has("error")) {
            subtitlesEnabled = false;
            subtitlesLoading = false;
            showMessage(data.optString("error"));
            return;
        }
        JSONObject subtitle = data.optJSONObject("subtitle");
        if (subtitle != null) {
            int version = requestId;
            subtitles.load(subtitle.optString("content"), subtitle.optString("name", "Subtitles"),
                (long) (getIntent().getDoubleExtra("timelineOffset", 0) * 1000), error -> {
                    if (version != requestId || closing || waitingForSource) return;
                    subtitlesLoading = false;
                    if (error != null) { subtitlesEnabled = false; showMessage(error); }
                    else { subtitles.adjust(subtitleOffsetMs); disableEmbeddedText(); subtitles.start(); }
                });
        }
    }

    @Override protected void onStart() {
        super.onStart();
        if (Build.VERSION.SDK_INT >= 24) initializePlayer();
        if (!waitingForSource) subtitles.start();
        playerRoot.postDelayed(saveProgress, 10_000);
    }
    @Override protected void onResume() { super.onResume(); if (Build.VERSION.SDK_INT < 24) initializePlayer(); }
    @Override protected void onPause() { if (Build.VERSION.SDK_INT < 24) releasePlayer(); super.onPause(); }
    @Override protected void onStop() { playerRoot.removeCallbacks(saveProgress); emitProgress(); subtitles.stop(); releasePlayer(); super.onStop(); }
    @Override protected void onSaveInstanceState(Bundle state) {
        capturePosition();
        state.putLong("position", positionMs); state.putLong("duration", durationMs);
        state.putBoolean("playWhenReady", playWhenReady); state.putBoolean("waiting", waitingForSource);
        state.putBoolean("lightCompression", lightCompression);
        state.putBoolean("subtitlesEnabled", subtitlesEnabled);
        state.putLong("subtitleOffsetMs", subtitleOffsetMs);
        state.putFloat("speed", speed); state.putInt("resizeMode", playerView.getResizeMode());
        super.onSaveInstanceState(state);
    }
    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        int key = event.getKeyCode();
        if (!waitingForSource && (key == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || key == KeyEvent.KEYCODE_MEDIA_PLAY ||
            key == KeyEvent.KEYCODE_MEDIA_PAUSE || key == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD || key == KeyEvent.KEYCODE_MEDIA_REWIND)) {
            return playerView.dispatchKeyEvent(event) || super.dispatchKeyEvent(event);
        }
        if (event.getKeyCode() == KeyEvent.KEYCODE_MENU) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) showOptions();
            return true;
        }
        if (!waitingForSource && !playerActions.hasFocus() && event.getKeyCode() == KeyEvent.KEYCODE_DPAD_UP && event.getAction() == KeyEvent.ACTION_DOWN) {
            playerView.showController(); options.requestFocus(); return true;
        }
        if (waitingForSource || playerActions.hasFocus()) return super.dispatchKeyEvent(event);
        return playerView.dispatchKeyEvent(event) || super.dispatchKeyEvent(event);
    }
    @Override public void onBackPressed() { closePlayer(); }
    private void deleteInitialSubtitle() {
        String path = getIntent().getStringExtra("subtitlePath");
        if (path != null) new File(path).delete();
    }
    @Override protected void onDestroy() {
        dismissDialog();
        releasePlayer();
        subtitles.destroy();
        if (isFinishing()) {
            if (!closing) NativeVideoPlayerPlugin.complete(result("close", null, 0));
            deleteInitialSubtitle();
        }
        if (active.get() == this) active.clear();
        super.onDestroy();
    }
}
