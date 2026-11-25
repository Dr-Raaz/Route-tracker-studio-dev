package com.wayline.gps.tracking.service

import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.location.LocationEngineConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackingConfigStoreTest {

    @Test
    fun inMemoryStorePersistsRestoresAndClearsAllSixConfigFields() {
        val store = InMemoryTrackingConfigStore()
        val config = LocationEngineConfig(
            intervalMillis = 3_000L,
            minUpdateIntervalMillis = 1_500L,
            maxUpdateDelayMillis = 15_000L,
            minUpdateDistanceMeters = 6.5f,
            priority = Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            waitForAccurateLocation = true
        )

        store.saveConfig("  jrn-cfg-1  ", config)
        assertEquals(config, store.loadConfig("jrn-cfg-1"))

        store.clearConfig("jrn-cfg-1")
        assertNull(store.loadConfig("jrn-cfg-1"))

        store.saveConfig("jrn-cfg-2", config)
        store.clearAll()
        assertNull(store.loadConfig("jrn-cfg-2"))
    }

    @Test
    fun startRequestValidationRejectsBlankFieldsAndNormalizesValues() {
        val normalized = TrackingStartRequest(
            sessionId = "  jrn-trim  ",
            sessionName = "  Morning Walk  "
        ).validate()
        assertEquals("jrn-trim", normalized.sessionId)
        assertEquals("Morning Walk", normalized.sessionName)

        var blankNameRejected = false
        try {
            TrackingStartRequest(sessionId = "jrn-1", sessionName = "   ").validate()
        } catch (_: IllegalArgumentException) {
            blankNameRejected = true
        }
        assertTrue(blankNameRejected)
    }
}
