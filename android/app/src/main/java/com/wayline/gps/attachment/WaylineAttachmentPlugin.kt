package com.wayline.gps.attachment

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ext.SdkExtensions
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.Locale
import java.util.concurrent.Executors

@CapacitorPlugin(
    name = "WaylineAttachment",
    permissions = [
        Permission(
            strings = [Manifest.permission.CAMERA],
            alias = "camera"
        )
    ]
)
class WaylineAttachmentPlugin : Plugin() {
    companion object {
        private const val MAX_FILE_SIZE_BYTES = 26_214_400L // 25 MB
        private const val DEFAULT_MAX_BATCH = 10
        private val BLOCKED_EXTENSIONS = setOf(
            "apk", "aab", "apks", "xapk",
            "exe", "dll", "sys", "drv", "ocx", "cpl", "scr", "com", "pif", "msi", "msp", "mst",
            "bat", "cmd", "ps1", "psm1", "psd1", "vbs", "vbe", "vba", "wsf", "wsh", "hta",
            "sh", "bash", "zsh", "csh", "ksh", "fish", "run", "bin", "elf", "appimage",
            "js", "mjs", "cjs", "jsx", "ts", "tsx", "jse",
            "jar", "jad", "class", "war", "ear",
            "deb", "rpm", "dmg", "pkg", "ipa", "iso", "img",
            "reg", "inf", "lnk", "url", "scf",
            "py", "pyc", "pyo", "rb", "pl", "php", "phtml", "asp", "aspx", "jsp", "wasm"
        )
    }

    private val ioExecutor = Executors.newSingleThreadExecutor()
    @Volatile
    private var pendingCameraFile: File? = null

    override fun handleOnDestroy() {
        ioExecutor.shutdownNow()
        pendingCameraFile?.delete()
        pendingCameraFile = null
        super.handleOnDestroy()
    }

    @PluginMethod
    fun pickVisualMedia(call: PluginCall) {
        val maxItems = call.getInt("maxItems", DEFAULT_MAX_BATCH) ?: DEFAULT_MAX_BATCH
        val safeMax = maxItems.coerceIn(1, DEFAULT_MAX_BATCH)
        val usePhotoPicker = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            true
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2
        } else {
            false
        }

        val intent = if (usePhotoPicker) {
            Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                type = "*/*"
                if (safeMax > 1) {
                    putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, safeMax)
                }
            }
        } else {
            Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, safeMax > 1)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }

        startActivityForResult(call, intent, "handlePickMultipleResult")
    }

    @PluginMethod
    fun pickDocuments(call: PluginCall) {
        val maxItems = call.getInt("maxItems", DEFAULT_MAX_BATCH) ?: DEFAULT_MAX_BATCH
        val safeMax = maxItems.coerceIn(1, DEFAULT_MAX_BATCH)
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, safeMax > 1)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivityForResult(call, intent, "handlePickMultipleResult")
    }

    @ActivityCallback
    private fun handlePickMultipleResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        if (result.resultCode != Activity.RESULT_OK) {
            call.resolve(JSObject().put("canceled", true).put("items", JSArray()).put("rejectedCount", 0))
            return
        }

        val uris = collectUris(result.data)
        if (uris.isEmpty()) {
            call.resolve(JSObject().put("canceled", true).put("items", JSArray()).put("rejectedCount", 0))
            return
        }

        val maxItems = (call.getInt("maxItems", DEFAULT_MAX_BATCH) ?: DEFAULT_MAX_BATCH).coerceIn(1, DEFAULT_MAX_BATCH)
        ioExecutor.execute {
            val items = JSArray()
            var rejected = 0
            for (uri in uris.take(maxItems)) {
                val itemObj = readContentUriAsJsObject(uri)
                if (itemObj != null) {
                    items.put(itemObj)
                } else {
                    rejected += 1
                }
            }
            if (uris.size > maxItems) {
                rejected += (uris.size - maxItems)
            }
            call.resolve(
                JSObject()
                    .put("canceled", false)
                    .put("items", items)
                    .put("rejectedCount", rejected)
            )
        }
    }

    @PluginMethod
    fun capturePhoto(call: PluginCall) {
        val hasCamera = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (!hasCamera) {
            requestPermissionForAlias("camera", call, "handleCameraPermission")
            return
        }
        launchCameraCapture(call)
    }

    @PermissionCallback
    private fun handleCameraPermission(call: PluginCall) {
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) {
            call.reject("Camera permission is required to take a photo.")
            return
        }
        launchCameraCapture(call)
    }

    private fun launchCameraCapture(call: PluginCall) {
        try {
            val dir = File(context.cacheDir, "attachment_picker")
            if (!dir.exists()) dir.mkdirs()
            val photoFile = File(dir, "photo_${System.currentTimeMillis()}.jpg")
            pendingCameraFile = photoFile

            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                photoFile
            )

            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivityForResult(call, intent, "handleCameraCaptureResult")
        } catch (error: Exception) {
            pendingCameraFile?.delete()
            pendingCameraFile = null
            call.reject("Unable to launch camera.", error)
        }
    }

    @ActivityCallback
    private fun handleCameraCaptureResult(call: PluginCall?, result: ActivityResult) {
        val file = pendingCameraFile
        pendingCameraFile = null
        if (call == null) {
            file?.delete()
            return
        }
        if (result.resultCode != Activity.RESULT_OK || file == null || !file.exists() || file.length() <= 0L) {
            file?.delete()
            call.resolve(JSObject().put("canceled", true))
            return
        }

        ioExecutor.execute {
            try {
                if (file.length() > MAX_FILE_SIZE_BYTES) {
                    call.reject("Captured photo exceeds the 25 MB limit.")
                    return@execute
                }
                val bytes = file.readBytes()
                val encoded = Base64.encodeToString(bytes, Base64.NO_WRAP)
                val item = JSObject()
                    .put("fileName", file.name)
                    .put("mimeType", "image/jpeg")
                    .put("sizeBytes", bytes.size)
                    .put("base64Data", encoded)
                call.resolve(JSObject().put("canceled", false).put("item", item))
            } catch (error: Exception) {
                call.reject("Failed to read captured photo.", error)
            } finally {
                file.delete()
            }
        }
    }

    @PluginMethod
    fun savePrivateAttachment(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val fileName = sanitizeFileName(call.getString("fileName") ?: "attachment.bin")
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val base64Data = call.getString("base64Data") ?: ""
        if (messageId.isEmpty() || base64Data.isEmpty()) {
            call.reject("Missing attachment data.")
            return
        }

        ioExecutor.execute {
            try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                val dir = File(context.filesDir, "attachments/$messageId")
                if (!dir.exists()) dir.mkdirs()
                val targetFile = File(dir, fileName)
                targetFile.writeBytes(bytes)
                writeMeta(messageId, fileName, mimeType)
                call.resolve(
                    JSObject()
                        .put("saved", true)
                        .put("filePath", targetFile.absolutePath)
                        .put("sizeBytes", bytes.size)
                )
            } catch (error: Exception) {
                call.reject("Could not save private attachment.", error)
            }
        }
    }

    @PluginMethod
    fun hasPrivateAttachment(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val requestedName = call.getString("fileName")?.let { sanitizeFileName(it) }
        if (messageId.isEmpty()) {
            call.resolve(JSObject().put("exists", false))
            return
        }

        ioExecutor.execute {
            val target = resolvePrivateFile(messageId, requestedName)
            if (target == null || !target.exists()) {
                call.resolve(JSObject().put("exists", false))
                return@execute
            }
            val meta = readMeta(messageId)
            call.resolve(
                JSObject()
                    .put("exists", true)
                    .put("filePath", target.absolutePath)
                    .put("fileName", meta?.optString("fileName", target.name) ?: target.name)
                    .put("mimeType", meta?.optString("mimeType") ?: guessMime(target.name))
                    .put("sizeBytes", target.length())
            )
        }
    }

    @PluginMethod
    fun readPrivateAttachment(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val requestedName = call.getString("fileName")?.let { sanitizeFileName(it) }
        if (messageId.isEmpty()) {
            call.resolve(JSObject().put("exists", false))
            return
        }

        ioExecutor.execute {
            try {
                val target = resolvePrivateFile(messageId, requestedName)
                if (target == null || !target.exists()) {
                    call.resolve(JSObject().put("exists", false))
                    return@execute
                }
                val bytes = target.readBytes()
                val meta = readMeta(messageId)
                val mimeType = meta?.optString("mimeType")?.takeIf { it.isNotBlank() } ?: guessMime(target.name)
                call.resolve(
                    JSObject()
                        .put("exists", true)
                        .put("filePath", target.absolutePath)
                        .put("fileName", meta?.optString("fileName", target.name) ?: target.name)
                        .put("mimeType", mimeType)
                        .put("sizeBytes", bytes.size)
                        .put("base64Data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                )
            } catch (error: Exception) {
                call.reject("Could not read private attachment.", error)
            }
        }
    }

    @PluginMethod
    fun deletePrivateAttachment(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        if (messageId.isEmpty()) {
            call.resolve(JSObject().put("deleted", false))
            return
        }

        ioExecutor.execute {
            val dir = File(context.filesDir, "attachments/$messageId")
            val meta = File(context.filesDir, "attachment_meta/$messageId.json")
            val deletedDir = if (dir.exists()) dir.deleteRecursively() else false
            if (meta.exists()) meta.delete()
            call.resolve(JSObject().put("deleted", deletedDir))
        }
    }

    @PluginMethod
    fun saveToMediaStore(call: PluginCall) {
        val messageId = call.getString("messageId")?.let { sanitizePathSegment(it) } ?: ""
        val rawName = sanitizeFileName(call.getString("fileName") ?: "attachment.bin")
        val mimeType = call.getString("mimeType") ?: guessMime(rawName)
        val category = call.getString("category") ?: "document"
        val base64Data = call.getString("base64Data")

        ioExecutor.execute {
            try {
                val bytes = if (!base64Data.isNullOrEmpty()) {
                    Base64.decode(base64Data, Base64.DEFAULT)
                } else if (messageId.isNotEmpty()) {
                    val privateFile = resolvePrivateFile(messageId, rawName)
                        ?: throw IllegalStateException("Local attachment copy missing.")
                    privateFile.readBytes()
                } else {
                    throw IllegalArgumentException("Missing file payload.")
                }

                val saved = writeToDeviceMediaStore(rawName, mimeType, category, bytes)
                call.resolve(saved)
            } catch (error: Exception) {
                call.reject("Could not save file to device storage.", error)
            }
        }
    }

    private fun writeToDeviceMediaStore(
        requestedName: String,
        mimeType: String,
        category: String,
        bytes: ByteArray
    ): JSObject {
        val resolver = context.contentResolver
        val baseFolder = when (category) {
            "image" -> Environment.DIRECTORY_PICTURES
            "video" -> Environment.DIRECTORY_MOVIES
            else -> Environment.DIRECTORY_DOWNLOADS
        }
        val relativePath = "$baseFolder/Wayline"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val collection = when (category) {
                "image" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                "video" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                else -> MediaStore.Downloads.EXTERNAL_CONTENT_URI
            }
            val uniqueName = deduplicateMediaStoreName(collection, relativePath, requestedName)
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, uniqueName)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = resolver.insert(collection, values)
                ?: throw IllegalStateException("Could not create MediaStore entry.")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                } ?: throw IllegalStateException("Could not open MediaStore output stream.")
                values.clear()
                values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
            } catch (error: Exception) {
                resolver.delete(uri, null, null)
                throw error
            }
            return JSObject()
                .put("saved", true)
                .put("fileName", uniqueName)
                .put("relativePath", relativePath)
        }

        @Suppress("DEPRECATION")
        val targetDir = File(Environment.getExternalStoragePublicDirectory(baseFolder), "Wayline")
        if (!targetDir.exists()) targetDir.mkdirs()
        val uniqueFile = deduplicateLegacyFile(targetDir, requestedName)
        uniqueFile.writeBytes(bytes)
        return JSObject()
            .put("saved", true)
            .put("fileName", uniqueFile.name)
            .put("relativePath", relativePath)
    }

    private fun deduplicateMediaStoreName(uri: Uri, relativePath: String, fileName: String): String {
        val resolver = context.contentResolver
        val dot = fileName.lastIndexOf('.')
        val stem = if (dot > 0) fileName.substring(0, dot) else fileName
        val ext = if (dot > 0) fileName.substring(dot) else ""
        val existing = HashSet<String>()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val projection = arrayOf(MediaStore.MediaColumns.DISPLAY_NAME)
            val selection = "${MediaStore.MediaColumns.RELATIVE_PATH} LIKE ?"
            val args = arrayOf("$relativePath%")
            resolver.query(uri, projection, selection, args, null)?.use { cursor ->
                val idx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                while (idx >= 0 && cursor.moveToNext()) {
                    cursor.getString(idx)?.let { existing.add(it.lowercase(Locale.US)) }
                }
            }
        }

        if (!existing.contains(fileName.lowercase(Locale.US))) return fileName
        var counter = 1
        while (counter < 1000) {
            val candidate = "$stem ($counter)$ext"
            if (!existing.contains(candidate.lowercase(Locale.US))) return candidate
            counter += 1
        }
        return "$stem (${System.currentTimeMillis()})$ext"
    }

    private fun deduplicateLegacyFile(dir: File, fileName: String): File {
        val candidate = File(dir, fileName)
        if (!candidate.exists()) return candidate
        val dot = fileName.lastIndexOf('.')
        val stem = if (dot > 0) fileName.substring(0, dot) else fileName
        val ext = if (dot > 0) fileName.substring(dot) else ""
        var counter = 1
        while (counter < 1000) {
            val next = File(dir, "$stem ($counter)$ext")
            if (!next.exists()) return next
            counter += 1
        }
        return File(dir, "$stem (${System.currentTimeMillis()})$ext")
    }

    private fun collectUris(data: Intent?): List<Uri> {
        if (data == null) return emptyList()
        val list = ArrayList<Uri>()
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { list.add(it) }
            }
        } else {
            data.data?.let { list.add(it) }
        }
        return list
    }

    private fun readContentUriAsJsObject(uri: Uri): JSObject? {
        return try {
            val resolver = context.contentResolver
            var displayName: String? = null
            var reportedSize = -1L

            resolver.query(uri, null, null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIdx >= 0) displayName = cursor.getString(nameIdx)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) reportedSize = cursor.getLong(sizeIdx)
                }
            }

            if (reportedSize > MAX_FILE_SIZE_BYTES) {
                return null
            }

            val rawMime = resolver.getType(uri)
            val fallbackExt = rawMime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
            val rawDisplayName = displayName
            val candidateName = when {
                rawDisplayName.isNullOrBlank() && !fallbackExt.isNullOrBlank() -> "attachment.$fallbackExt"
                rawDisplayName.isNullOrBlank() -> "attachment.bin"
                !rawDisplayName.contains('.') && !fallbackExt.isNullOrBlank() -> "$rawDisplayName.$fallbackExt"
                else -> rawDisplayName
            }
            val resolvedName = sanitizeFileName(candidateName)
            val ext = resolvedName.substringAfterLast('.', "").lowercase(Locale.US)
            if (ext.isEmpty() || BLOCKED_EXTENSIONS.contains(ext)) {
                return null
            }

            val bytes = resolver.openInputStream(uri)?.use { readBoundedBytes(it, MAX_FILE_SIZE_BYTES) }
                ?: return null
            if (bytes.isEmpty() || bytes.size.toLong() > MAX_FILE_SIZE_BYTES) {
                return null
            }

            val mimeType = rawMime?.takeIf { it.isNotBlank() } ?: guessMime(resolvedName)
            JSObject()
                .put("fileName", resolvedName)
                .put("mimeType", mimeType)
                .put("sizeBytes", bytes.size)
                .put("base64Data", Base64.encodeToString(bytes, Base64.NO_WRAP))
        } catch (_: Exception) {
            null
        }
    }

    private fun readBoundedBytes(stream: InputStream, maxBytes: Long): ByteArray? {
        val buffer = ByteArray(16_384)
        val output = ByteArrayOutputStream()
        var total = 0L
        while (true) {
            val read = stream.read(buffer)
            if (read <= 0) break
            total += read
            if (total > maxBytes) return null
            output.write(buffer, 0, read)
        }
        return output.toByteArray()
    }

    private fun resolvePrivateFile(messageId: String, requestedName: String?): File? {
        val dir = File(context.filesDir, "attachments/$messageId")
        if (!dir.exists() || !dir.isDirectory) return null
        if (!requestedName.isNullOrBlank()) {
            val exact = File(dir, requestedName)
            if (exact.exists() && exact.isFile) return exact
        }
        return dir.listFiles()?.firstOrNull { it.isFile }
    }

    private fun writeMeta(messageId: String, fileName: String, mimeType: String) {
        val metaDir = File(context.filesDir, "attachment_meta")
        if (!metaDir.exists()) metaDir.mkdirs()
        val obj = JSONObject()
            .put("fileName", fileName)
            .put("mimeType", mimeType)
        File(metaDir, "$messageId.json").writeText(obj.toString())
    }

    private fun readMeta(messageId: String): JSONObject? {
        val metaFile = File(context.filesDir, "attachment_meta/$messageId.json")
        if (!metaFile.exists()) return null
        return try {
            JSONObject(metaFile.readText())
        } catch (_: Exception) {
            null
        }
    }

    private fun sanitizePathSegment(raw: String): String {
        return raw.replace(Regex("[^a-zA-Z0-9_-]"), "").take(100)
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]+"), "_").trim().take(255)
        return if (cleaned.isEmpty()) "attachment.bin" else cleaned
    }

    private fun guessMime(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext.isEmpty()) return "application/octet-stream"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }
}
