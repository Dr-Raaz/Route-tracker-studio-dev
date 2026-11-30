package com.wayline.gps;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.wayline.gps.tracking.bridge.WaylineTrackingPlugin;
import com.wayline.gps.notifications.WaylinePushPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(WaylineTrackingPlugin.class);
        registerPlugin(WaylinePushPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
