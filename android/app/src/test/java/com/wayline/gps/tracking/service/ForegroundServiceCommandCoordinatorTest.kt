package com.wayline.gps.tracking.service

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ForegroundServiceCommandCoordinatorTest {

    @Test
    fun staleStopDoesNotDetachForegroundAfterNewerStartArrives() {
        val coordinator = ForegroundServiceCommandCoordinator()

        val stopSeq = coordinator.registerStopCommand()
        val newerStartSeq = coordinator.registerStartCommand()

        // Even while new start has not activated controller yet, stale stop must NOT remove notification
        assertFalse(coordinator.shouldDetachAfterStop(stopSeq, isControllerActive = false))
        assertFalse(coordinator.shouldDetachAfterFatalInterruption(isControllerActive = false))

        coordinator.markStartCommandFinished(newerStartSeq)
        assertFalse(coordinator.shouldDetachAfterStop(stopSeq, isControllerActive = true))
        // Even if active flag lagged briefly, stopSeq != latestCommandSeq still protects new session
        assertFalse(coordinator.shouldDetachAfterStop(stopSeq, isControllerActive = false))
    }

    @Test
    fun normalStopDetachesWhenLatestCommandAndControllerIdle() {
        val coordinator = ForegroundServiceCommandCoordinator()

        val startSeq = coordinator.registerStartCommand()
        coordinator.markStartCommandFinished(startSeq)

        val stopSeq = coordinator.registerStopCommand()
        assertTrue(coordinator.shouldDetachAfterStop(stopSeq, isControllerActive = false))
        assertFalse(coordinator.shouldDetachAfterStop(stopSeq, isControllerActive = true))
    }

    @Test
    fun staleFailedStartAndStickyFailureDoNotStopServiceAfterNewerStart() {
        val coordinator = ForegroundServiceCommandCoordinator()

        val failedStartSeq = coordinator.registerStartCommand()
        val newerStartSeq = coordinator.registerStartCommand()

        assertFalse(coordinator.shouldDetachAfterStartFailure(failedStartSeq, isControllerActive = false))
        coordinator.markStartCommandFinished(newerStartSeq)
        assertFalse(coordinator.shouldDetachAfterStartFailure(failedStartSeq, isControllerActive = false))

        val stickyFailureSeq = coordinator.registerRecoveryFailureCommand()
        val postStickyStartSeq = coordinator.registerStartCommand()
        assertFalse(coordinator.shouldStopAfterStickyFailure(stickyFailureSeq, isControllerActive = false))
        coordinator.markStartCommandFinished(postStickyStartSeq)
        assertFalse(coordinator.shouldStopAfterStickyFailure(stickyFailureSeq, isControllerActive = false))
    }
}
