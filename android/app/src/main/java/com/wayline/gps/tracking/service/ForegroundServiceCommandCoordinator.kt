package com.wayline.gps.tracking.service

/**
 * Coordinates foreground service start/stop command ordering so asynchronous cleanup from an
 * older STOP or failed START command never detaches the foreground notification or calls stopSelf
 * after a newer START command has already arrived.
 */
class ForegroundServiceCommandCoordinator {
    private val lock = Any()
    private var latestCommandSeq: Long = 0L
    private var latestStartSeq: Long = 0L
    private val inFlightStartSeqs = HashSet<Long>()

    fun registerStartCommand(): Long {
        synchronized(lock) {
            latestCommandSeq += 1L
            latestStartSeq = latestCommandSeq
            inFlightStartSeqs.add(latestCommandSeq)
            return latestCommandSeq
        }
    }

    fun markStartCommandFinished(startSeq: Long) {
        synchronized(lock) {
            inFlightStartSeqs.remove(startSeq)
        }
    }

    fun registerStopCommand(): Long {
        synchronized(lock) {
            latestCommandSeq += 1L
            return latestCommandSeq
        }
    }

    fun registerRecoveryFailureCommand(): Long {
        synchronized(lock) {
            latestCommandSeq += 1L
            return latestCommandSeq
        }
    }

    fun shouldDetachAfterStop(stopSeq: Long, isControllerActive: Boolean): Boolean {
        synchronized(lock) {
            return !isControllerActive &&
                latestCommandSeq == stopSeq &&
                inFlightStartSeqs.isEmpty()
        }
    }

    fun shouldDetachAfterStartFailure(startSeq: Long, isControllerActive: Boolean): Boolean {
        synchronized(lock) {
            inFlightStartSeqs.remove(startSeq)
            return !isControllerActive &&
                latestCommandSeq == startSeq &&
                inFlightStartSeqs.isEmpty()
        }
    }

    fun shouldStopAfterStickyFailure(stickySeq: Long, isControllerActive: Boolean): Boolean {
        synchronized(lock) {
            inFlightStartSeqs.remove(stickySeq)
            return !isControllerActive &&
                latestCommandSeq == stickySeq &&
                inFlightStartSeqs.isEmpty()
        }
    }

    fun shouldDetachAfterFatalInterruption(isControllerActive: Boolean): Boolean {
        synchronized(lock) {
            return !isControllerActive && inFlightStartSeqs.isEmpty()
        }
    }
}
