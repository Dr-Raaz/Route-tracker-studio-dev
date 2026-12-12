package com.wayline.gps.tracking.location

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.os.Build
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.tasks.await
import java.util.concurrent.atomic.AtomicBoolean

interface LocationPermissionChecker {
    fun hasLocationPermission(): Boolean
    fun hasFineLocationPermission(): Boolean = hasLocationPermission()
}

interface LocationSettingsInspector {
    fun isLocationEnabled(): Boolean
}

fun interface LocationSettingsChangeSubscription {
    fun unregister()
}

interface LocationSettingsMonitor {
    fun observeLocationSettingsChanges(onSettingsChanged: () -> Unit): LocationSettingsChangeSubscription
}

interface LocationClientSubscription {
    fun unregister()
    suspend fun updateConfig(config: LocationEngineConfig): Result<Unit> = Result.success(Unit)
}

interface LocationClientGateway {
    suspend fun registerUpdates(
        config: LocationEngineConfig,
        onLocations: (List<NativeLocationMeasurement>) -> Unit,
        onAvailability: (Boolean) -> Unit,
        onFailure: (Throwable) -> Unit
    ): Result<LocationClientSubscription>
}

class AndroidLocationPermissionChecker(
    context: Context
) : LocationPermissionChecker {
    private val appContext = context.applicationContext

    override fun hasLocationPermission(): Boolean {
        val fineGranted = hasFineLocationPermission()
        val coarseGranted = ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
        return fineGranted || coarseGranted
    }

    override fun hasFineLocationPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
    }
}

class AndroidLocationSettingsInspector(
    context: Context
) : LocationSettingsInspector {
    private val appContext = context.applicationContext

    override fun isLocationEnabled(): Boolean {
        val locationManager = appContext.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return false
        return runCatching { LocationManagerCompat.isLocationEnabled(locationManager) }
            .getOrDefault(false)
    }
}

class AndroidLocationSettingsMonitor(
    context: Context
) : LocationSettingsMonitor {
    private val appContext = context.applicationContext

    override fun observeLocationSettingsChanges(
        onSettingsChanged: () -> Unit
    ): LocationSettingsChangeSubscription {
        val filter = IntentFilter().apply {
            addAction(LocationManager.PROVIDERS_CHANGED_ACTION)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                addAction(LocationManager.MODE_CHANGED_ACTION)
            }
        }
        val unregistered = AtomicBoolean(false)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                val action = intent?.action ?: return
                val isLocationSettingsAction = action == LocationManager.PROVIDERS_CHANGED_ACTION ||
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
                        action == LocationManager.MODE_CHANGED_ACTION)
                if (isLocationSettingsAction && !unregistered.get()) {
                    onSettingsChanged()
                }
            }
        }

        val registered = runCatching {
            ContextCompat.registerReceiver(
                appContext,
                receiver,
                filter,
                ContextCompat.RECEIVER_EXPORTED
            )
            true
        }.getOrDefault(false)

        if (!registered) {
            unregistered.set(true)
            return LocationSettingsChangeSubscription {}
        }

        return LocationSettingsChangeSubscription {
            if (unregistered.compareAndSet(false, true)) {
                runCatching { appContext.unregisterReceiver(receiver) }
            }
        }
    }
}

object FusedLocationRequestFactory {
    fun build(config: LocationEngineConfig): LocationRequest {
        val valid = config.validate()
        return LocationRequest.Builder(valid.priority, valid.intervalMillis)
            .setMinUpdateIntervalMillis(valid.minUpdateIntervalMillis)
            .setMinUpdateDistanceMeters(valid.minUpdateDistanceMeters)
            .setMaxUpdateDelayMillis(valid.maxUpdateDelayMillis)
            .setWaitForAccurateLocation(valid.waitForAccurateLocation)
            .setGranularity(valid.granularity)
            .build()
    }
}

class PlayServicesLocationClientGateway(
    context: Context,
    private val fusedClient: FusedLocationProviderClient = LocationServices.getFusedLocationProviderClient(context.applicationContext),
    private val looper: Looper = Looper.getMainLooper(),
    private val settingsInspector: LocationSettingsInspector = AndroidLocationSettingsInspector(context.applicationContext),
    private val settingsMonitor: LocationSettingsMonitor = AndroidLocationSettingsMonitor(context.applicationContext),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val permissionChecker: LocationPermissionChecker = AndroidLocationPermissionChecker(context.applicationContext)
) : LocationClientGateway {

    private fun permissionSafeConfig(config: LocationEngineConfig): LocationEngineConfig {
        return if (permissionChecker.hasLocationPermission() && !permissionChecker.hasFineLocationPermission()) {
            config.copy(
                granularity = Granularity.GRANULARITY_PERMISSION_LEVEL,
                waitForAccurateLocation = false
            )
        } else {
            config
        }
    }

    @SuppressLint("MissingPermission")
    override suspend fun registerUpdates(
        config: LocationEngineConfig,
        onLocations: (List<NativeLocationMeasurement>) -> Unit,
        onAvailability: (Boolean) -> Unit,
        onFailure: (Throwable) -> Unit
    ): Result<LocationClientSubscription> {
        val request = FusedLocationRequestFactory.build(permissionSafeConfig(config))
        val callback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                val capturedAt = clockMs()
                val mapped = result.locations.mapNotNull { location ->
                    LocationSampleMapper.fromAndroidLocation(location, capturedAt)
                }
                if (mapped.isNotEmpty()) {
                    onLocations(mapped)
                }
            }

            override fun onLocationAvailability(availability: LocationAvailability) {
                onAvailability(availability.isLocationAvailable)
            }
        }

        val settingsSubscription = runCatching {
            settingsMonitor.observeLocationSettingsChanges {
                onAvailability(settingsInspector.isLocationEnabled())
            }
        }.getOrNull()

        return try {
            fusedClient.requestLocationUpdates(request, callback, looper).await()
            val cleanedUp = AtomicBoolean(false)
            Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {
                        if (cleanedUp.compareAndSet(false, true)) {
                            runCatching { fusedClient.removeLocationUpdates(callback) }
                            runCatching { settingsSubscription?.unregister() }
                        }
                    }

                    @SuppressLint("MissingPermission")
                    override suspend fun updateConfig(config: LocationEngineConfig): Result<Unit> {
                        if (cleanedUp.get()) {
                            return Result.failure(IllegalStateException("Location subscription is already closed."))
                        }
                        val updatedRequest = FusedLocationRequestFactory.build(permissionSafeConfig(config))
                        return try {
                            // Re-registering with the exact same LocationCallback updates Play Services
                            // request parameters in place without stopping GPS hardware or dropping callbacks.
                            fusedClient.requestLocationUpdates(updatedRequest, callback, looper).await()
                            Result.success(Unit)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (security: SecurityException) {
                            onFailure(security)
                            Result.failure(security)
                        } catch (failure: Throwable) {
                            Result.failure(failure)
                        }
                    }
                }
            )
        } catch (cancelled: CancellationException) {
            runCatching { fusedClient.removeLocationUpdates(callback) }
            runCatching { settingsSubscription?.unregister() }
            throw cancelled
        } catch (security: SecurityException) {
            runCatching { fusedClient.removeLocationUpdates(callback) }
            runCatching { settingsSubscription?.unregister() }
            onFailure(security)
            Result.failure(security)
        } catch (failure: Throwable) {
            runCatching { fusedClient.removeLocationUpdates(callback) }
            runCatching { settingsSubscription?.unregister() }
            Result.failure(failure)
        }
    }
}
