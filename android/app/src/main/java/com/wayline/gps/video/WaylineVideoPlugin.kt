package com.wayline.gps.video

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(
    name = "WaylineVideo",
    permissions = [
        Permission(
            strings = [Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO],
            alias = "cameraAndMic"
        )
    ]
)
class WaylineVideoPlugin : Plugin() {
    companion object {
        private const val PREFS_NAME = "wayline_video_prefs"
        private const val KEY_ASKED_CAMERA_MIC = "asked_camera_and_mic"
    }

    override fun handleOnPause() {
        super.handleOnPause()
        notifyListeners(
            "recordingInterrupted",
            JSObject().put("reason", "app_backgrounded")
        )
    }

    @PluginMethod
    fun checkPermission(call: PluginCall) {
        call.resolve(buildPermissionPayload())
    }

    @PluginMethod
    fun requestPermission(call: PluginCall) {
        if (hasCameraAndMicPermissions()) {
            call.resolve(buildPermissionPayload())
            return
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_ASKED_CAMERA_MIC, true)
            .apply()
        requestPermissionForAlias("cameraAndMic", call, "cameraMicPermissionCallback")
    }

    @PermissionCallback
    private fun cameraMicPermissionCallback(call: PluginCall) {
        call.resolve(buildPermissionPayload())
    }

    @PluginMethod
    fun getCameraCapabilities(call: PluginCall) {
        call.resolve(resolveCameraCapabilities())
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        try {
            val intent = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", context.packageName, null)
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("opened", true))
        } catch (error: Exception) {
            call.reject("Unable to open application settings.", error)
        }
    }

    private fun hasCameraPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasMicrophonePermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasModifyAudioSettingsPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.MODIFY_AUDIO_SETTINGS
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasCameraAndMicPermissions(): Boolean {
        return hasCameraPermission() && hasMicrophonePermission()
    }

    private fun hasMicrophoneHardware(): Boolean {
        val hasFeature = context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)
        try {
            val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (audioManager != null) {
                val inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                if (inputs.isNotEmpty()) {
                    return true
                }
                return hasFeature
            }
        } catch (_: Exception) {
            // Fall back safely to PackageManager feature check
        }
        return hasFeature
    }

    private fun resolvePermissionState(caps: JSObject, hasMic: Boolean): String {
        if (!caps.optBoolean("hasCamera", false) || !hasMic) {
            return "unsupported"
        }
        if (hasCameraAndMicPermissions()) {
            return "granted"
        }
        val askedBefore = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_ASKED_CAMERA_MIC, false)
        val act = activity ?: return if (askedBefore) "denied" else "prompt"
        val camRationale = !hasCameraPermission() &&
            ActivityCompat.shouldShowRequestPermissionRationale(act, Manifest.permission.CAMERA)
        val micRationale = !hasMicrophonePermission() &&
            ActivityCompat.shouldShowRequestPermissionRationale(act, Manifest.permission.RECORD_AUDIO)
        return when {
            !askedBefore && !camRationale && !micRationale -> "prompt"
            camRationale || micRationale -> "denied"
            else -> "permanently_denied"
        }
    }

    private fun resolveCameraCapabilities(): JSObject {
        var hasFront = false
        var hasRear = false
        var cameraCount = 0
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
            if (manager != null) {
                for (cameraId in manager.cameraIdList) {
                    cameraCount += 1
                    val characteristics = manager.getCameraCharacteristics(cameraId)
                    when (characteristics.get(CameraCharacteristics.LENS_FACING)) {
                        CameraCharacteristics.LENS_FACING_FRONT -> hasFront = true
                        CameraCharacteristics.LENS_FACING_BACK -> hasRear = true
                    }
                }
            }
        } catch (_: Exception) {
            // Fall back safely if CameraManager is unavailable
        }
        return JSObject()
            .put("hasCamera", cameraCount > 0)
            .put("hasFrontCamera", hasFront)
            .put("hasRearCamera", hasRear)
    }

    private fun buildPermissionPayload(): JSObject {
        val caps = resolveCameraCapabilities()
        val hasMic = hasMicrophoneHardware()
        val state = resolvePermissionState(caps, hasMic)
        return JSObject()
            .put("granted", state == "granted")
            .put("state", state)
            .put("hasCamera", caps.optBoolean("hasCamera", false))
            .put("hasFrontCamera", caps.optBoolean("hasFrontCamera", false))
            .put("hasRearCamera", caps.optBoolean("hasRearCamera", false))
            .put("hasMicrophone", hasMic)
            .put("cameraGranted", hasCameraPermission())
            .put("microphoneGranted", hasMicrophonePermission())
            .put("modifyAudioSettingsGranted", hasModifyAudioSettingsPermission())
    }
}
