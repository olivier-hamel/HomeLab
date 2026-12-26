package ca.olivierhamel.homelab;

import android.net.Uri;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.Timeline;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.source.ForwardingTimeline;

/** FFmpeg sends a fragmented MP4 starting at zero for each requested time.
 * Present a single movie clock to the controller, subtitles and watch history. */
@UnstableApi
final class ServerSeekPlayer extends ForwardingPlayer {
    private final MediaItem item;
    private final long durationMs;
    private long startMs;

    ServerSeekPlayer(Player engine, MediaItem item, long durationMs) {
        super(engine);
        this.item = item;
        this.durationMs = durationMs;
    }

    @Override public void seekTo(long positionMs) {
        startMs = Math.max(0, Math.min(positionMs, durationMs - 1));
        Uri url = item.localConfiguration.uri.buildUpon()
            .appendQueryParameter("start", Double.toString(startMs / 1000.0)).build();
        super.setMediaItem(item.buildUpon().setUri(url).build(), 0);
        super.prepare();
    }

    @Override public void seekTo(int index, long positionMs) { seekTo(positionMs); }
    @Override public void seekBack() { seekTo(getCurrentPosition() - getSeekBackIncrement()); }
    @Override public void seekForward() { seekTo(getCurrentPosition() + getSeekForwardIncrement()); }
    @Override public void seekToPrevious() { seekTo(0); }
    @Override public long getDuration() { return durationMs; }
    @Override public long getContentDuration() { return durationMs; }
    @Override public long getCurrentPosition() { return Math.min(durationMs, startMs + super.getCurrentPosition()); }
    @Override public long getContentPosition() { return getCurrentPosition(); }
    @Override public long getBufferedPosition() { return Math.min(durationMs, startMs + super.getBufferedPosition()); }
    @Override public long getContentBufferedPosition() { return getBufferedPosition(); }
    @Override public boolean isCurrentMediaItemSeekable() { return true; }

    @Override public Commands getAvailableCommands() {
        return super.getAvailableCommands().buildUpon()
            .addAll(COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, COMMAND_SEEK_BACK, COMMAND_SEEK_FORWARD).build();
    }

    @Override public boolean isCommandAvailable(int command) {
        return command == COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM || command == COMMAND_SEEK_BACK ||
            command == COMMAND_SEEK_FORWARD || super.isCommandAvailable(command);
    }

    @Override public Timeline getCurrentTimeline() {
        return new ForwardingTimeline(super.getCurrentTimeline()) {
            @Override public Window getWindow(int index, Window window, long projectionUs) {
                super.getWindow(index, window, projectionUs);
                window.durationUs = durationMs * 1000;
                window.isSeekable = true;
                return window;
            }
        };
    }
}
