package com.wayline.gps;

import android.os.Bundle;
import android.content.Intent;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;
import com.getcapacitor.BridgeActivity;
import com.wayline.gps.tracking.bridge.WaylineTrackingPlugin;
import com.wayline.gps.notifications.WaylinePushPlugin;
import com.wayline.gps.notifications.WaylineVoiceAnnouncementsPlugin;
import com.wayline.gps.voice.WaylineVoicePlugin;
import com.wayline.gps.video.WaylineVideoPlugin;
import com.wayline.gps.attachment.WaylineAttachmentPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(WaylineTrackingPlugin.class);
        registerPlugin(WaylinePushPlugin.class);
        registerPlugin(WaylineVoiceAnnouncementsPlugin.class);
        registerPlugin(WaylineVoicePlugin.class);
        registerPlugin(WaylineVideoPlugin.class);
        registerPlugin(WaylineAttachmentPlugin.class);
        super.onCreate(savedInstanceState);
        ensurePushNotificationChannel();
    }

    private void ensurePushNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel("wayline_messages") != null) return;

        NotificationChannel channel = new NotificationChannel(
            "wayline_messages",
            "Messages and requests",
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("Chat messages, friend requests, and location requests");
        channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }
}
