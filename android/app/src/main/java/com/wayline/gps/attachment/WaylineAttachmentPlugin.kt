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
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.getcapacitor.Bridge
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
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.UUID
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
        private const val STREAM_BUFFER_BYTES = 16_384
        private const val DEFAULT_STALE_TEMP_AGE_MS = 24L * 60L * 60L * 1000L
        private const val TEMP_ROOT_DIR = "attachment_temp"
        private const val LEGACY_PICKER_DIR = "attachment_picker"
        private const val PRIVATE_ATTACHMENTS_DIR = "attachments"
        private const val PRIVATE_META_DIR = "attachment_meta"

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

        private val BLOCKED_MIME_TYPES = setOf(
            "application/vnd.android.package-archive",
            "application/x-msdownload",
            "application/x-msdos-program",
            "application/x-executable",
            "application/x-dosexec",
            "application/x-msi",
            "application/x-bat",
            "application/x-csh",
            "application/x-sh",
            "application/x-shellscript",
            "text/x-shellscript",
            "text/x-sh",
            "application/javascript",
            "application/x-javascript",
            "text/javascript",
            "text/ecmascript",
            "application/ecmascript",
            "application/java-archive",
            "application/x-java-archive",
            "application/x-apple-diskimage",
            "application/x-debian-package",
            "application/x-redhat-package-manager",
            "text/x-python",
            "application/x-httpd-php",
            "application/wasm"
        )
    }

    private val ioExecutor = Executors.newCachedThreadPool()

    @Volatile
    private var pendingCameraFile: File? = null

    override fun load() {
        super.load()
        ioExecutor.execute {
            purgeStaleTempEntries(DEFAULT_STALE_TEMP_AGE_MS)
        }
    }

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
                val itemObj = copyContentUriToTempItem(uri)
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
            val tempRoot = ensureTempRootDir()
            val photoFile = File(tempRoot, "cam_${UUID.randomUUID()}.jpg")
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
        val rawFile = pendingCameraFile
        pendingCameraFile = null
        if (call == null) {
            rawFile?.delete()
            return
        }
        if (result.resultCode != Activity.RESULT_OK || rawFile == null || !rawFile.exists() || rawFile.length() <= 0L) {
            rawFile?.delete()
            call.resolve(JSObject().put("canceled", true))
            return
        }

        ioExecutor.execute {
            var tempDir: File? = null
            try {
                val sizeBytes = rawFile.length()
                if (sizeBytes <= 0L || sizeBytes > MAX_FILE_SIZE_BYTES) {
                    rawFile.delete()
                    call.reject("Captured photo exceeds the 25 MB limit.")
                    return@execute
                }

                val tempFileId = createTempFileId()
                tempDir = File(ensureTempRootDir(), tempFileId).apply { mkdirs() }
                val fileName = sanitizeFileName("photo_${System.currentTimeMillis()}.jpg")
                val targetFile = File(tempDir, fileName)
                moveOrCopyFile(rawFile, targetFile)

                val item = buildPickedItemJsObject(
                    tempFileId = tempFileId,
                    file = targetFile,
                    fileName = fileName,
                    mimeType = "image/jpeg",
                    sizeBytes = targetFile.length()
                )
                call.resolve(JSObject().put("canceled", false).put("item", item))
            } catch (error: Exception) {
                rawFile.delete()
                tempDir?.deleteRecursively()
                call.reject("Failed to prepare captured photo.", error)
            }
        }
    }

    @PluginMethod
    fun uploadTempAttachment(call: PluginCall) {
        val uploadId = sanitizePathSegment(call.getString("uploadId") ?: "")
        val tempFileId = sanitizePathSegment(call.getString("tempFileId") ?: "")
        val supabaseUrl = (call.getString("supabaseUrl") ?: "").trim().trimEnd('/')
        val anonKey = (call.getString("anonKey") ?: "").trim()
        val accessToken = (call.getString("accessToken") ?: "").trim()
        val bucket = (call.getString("bucket") ?: "").trim()
        val mediaPath = (call.getString("mediaPath") ?: "").trim().trimStart('/')
        val contentType = (call.getString("contentType") ?: "application/octet-stream")
            .ifBlank { "application/octet-stream" }

        if (
            tempFileId.isEmpty() ||
            supabaseUrl.isEmpty() ||
            anonKey.isEmpty() ||
            accessToken.isEmpty() ||
            bucket.isEmpty() ||
            mediaPath.isEmpty() ||
            !isSafeHttpUrl(supabaseUrl) ||
            !isSafeStoragePath(mediaPath)
        ) {
            call.reject("Invalid upload parameters.")
            return
        }

        ioExecutor.execute {
            val tempFile = resolveTempFile(tempFileId)
            if (tempFile == null || !tempFile.exists() || !tempFile.isFile) {
                call.reject("Selected temporary file could not be found.")
                return@execute
            }

            val fileSize = tempFile.length()
            if (fileSize <= 0L || fileSize > MAX_FILE_SIZE_BYTES) {
                call.reject("Attachment must be between 1 byte and 25 MB.")
                return@execute
            }

            val encodedPath = mediaPath
                .split('/')
                .filter { it.isNotEmpty() }
                .joinToString("/") { Uri.encode(it) }
            val endpoint = "$supabaseUrl/storage/v1/object/${Uri.encode(bucket)}/$encodedPath"

            var connection: HttpURLConnection? = null
            try {
                val url = URL(endpoint)
                connection = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doInput = true
                    doOutput = true
                    useCaches = false
                    connectTimeout = 20_000
                    readTimeout = 60_000
                    setFixedLengthStreamingMode(fileSize)
                    setRequestProperty("Authorization", "Bearer $accessToken")
                    setRequestProperty("apikey", anonKey)
                    setRequestProperty("Content-Type", contentType)
                    setRequestProperty("x-upsert", "false")
                    setRequestProperty("cache-control", "3600")
                }

                val buffer = ByteArray(STREAM_BUFFER_BYTES)
                var totalSent = 0L
                var lastEmitAtMs = 0L
                var lastEmitPct = -1

                connection.outputStream.use { out ->
                    FileInputStream(tempFile).use { input ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            out.write(buffer, 0, read)
                            totalSent += read

                            val rawPct = ((totalSent * 100L) / fileSize).toInt().coerceIn(0, 100)
                            val now = System.currentTimeMillis()
                            if (
                                uploadId.isNotEmpty() &&
                                (rawPct == 100 || rawPct - lastEmitPct >= 4 || now - lastEmitAtMs >= 120L)
                            ) {
                                lastEmitPct = rawPct
                                lastEmitAtMs = now
                                notifyListeners(
                                    "attachmentUploadProgress",
                                    JSObject()
                                        .put("uploadId", uploadId)
                                        .put("loadedBytes", totalSent)
                                        .put("totalBytes", fileSize)
                                        .put("percent", rawPct)
                                )
                            }
                        }
                        out.flush()
                    }
                }

                val statusCode = connection.responseCode
                if (statusCode in 200..299) {
                    call.resolve(
                        JSObject()
                            .put("uploaded", true)
                            .put("duplicate", false)
                            .put("sizeBytes", fileSize)
                    )
                    return@execute
                }

                val errorBody = readBoundedText(connection.errorStream ?: connection.inputStream)
                if (
                    statusCode == HttpURLConnection.HTTP_CONFLICT ||
                    errorBody.contains("Duplicate", ignoreCase = true) ||
                    errorBody.contains("already exists", ignoreCase = true)
                ) {
                    call.resolve(
                        JSObject()
                            .put("uploaded", true)
                            .put("duplicate", true)
                            .put("sizeBytes", fileSize)
                    )
                    return@execute
                }

                val detail = errorBody.ifBlank { "HTTP $statusCode" }
                call.reject("Upload failed ($statusCode): $detail")
            } catch (error: Exception) {
                call.reject("Could not upload attachment.", error)
            } finally {
                connection?.disconnect()
            }
        }
    }

    @PluginMethod
    fun promoteTempToPrivateAttachment(call: PluginCall) {
        val tempFileId = sanitizePathSegment(call.getString("tempFileId") ?: "")
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val requestedName = call.getString("fileName")
        val mimeType = (call.getString("mimeType") ?: "application/octet-stream")
            .ifBlank { "application/octet-stream" }

        if (tempFileId.isEmpty() || messageId.isEmpty()) {
            call.reject("Missing attachment promotion identifiers.")
            return
        }

        ioExecutor.execute {
            val sourceFile = resolveTempFile(tempFileId)
            if (sourceFile == null || !sourceFile.exists() || !sourceFile.isFile) {
                call.reject("Temporary attachment file is missing.")
                return@execute
            }

            val safeName = sanitizeFileName(requestedName ?: sourceFile.name)
            try {
                val finalFile = promoteFileIntoPrivateStorage(
                    sourceFile = sourceFile,
                    messageId = messageId,
                    fileName = safeName,
                    mimeType = mimeType,
                    deleteSource = true
                )
                deleteTempDirectory(tempFileId)
                call.resolve(
                    JSObject()
                        .put("saved", true)
                        .put("messageId", messageId)
                        .put("fileName", safeName)
                        .put("mimeType", mimeType)
                        .put("sizeBytes", finalFile.length())
                        .put("localUri", buildCapacitorLocalFileUrl(finalFile))
                )
            } catch (error: Exception) {
                call.reject("Could not store private attachment.", error)
            }
        }
    }

    @PluginMethod
    fun downloadPrivateAttachment(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val signedUrl = (call.getString("signedUrl") ?: "").trim()
        val fileName = sanitizeFileName(call.getString("fileName") ?: "attachment.bin")
        val mimeType = (call.getString("mimeType") ?: guessMime(fileName))
            .ifBlank { "application/octet-stream" }
        val expectedSizeBytes = call.getDouble("expectedSizeBytes")?.toLong() ?: -1L

        if (messageId.isEmpty() || signedUrl.isEmpty() || !isSafeHttpUrl(signedUrl)) {
            call.reject("Invalid download parameters.")
            return
        }

        ioExecutor.execute {
            val tempRoot = ensureTempRootDir()
            val partFile = File(tempRoot, "dl_${UUID.randomUUID()}.part")
            var connection: HttpURLConnection? = null
            try {
                val url = URL(signedUrl)
                connection = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    doInput = true
                    useCaches = false
                    instanceFollowRedirects = true
                    connectTimeout = 20_000
                    readTimeout = 60_000
                }

                val statusCode = connection.responseCode
                if (statusCode !in 200..299) {
                    val reason = if (statusCode == 400 || statusCode == 404) {
                        "HTTP $statusCode: File is no longer available in cloud storage."
                    } else {
                        "HTTP $statusCode: Could not download attachment."
                    }
                    call.reject(reason)
                    return@execute
                }

                val headerLength = connection.contentLengthLong
                if (headerLength > MAX_FILE_SIZE_BYTES) {
                    call.reject("Attachment exceeds the 25 MB limit.")
                    return@execute
                }

                var totalDownloaded = 0L
                val buffer = ByteArray(STREAM_BUFFER_BYTES)
                connection.inputStream.use { input ->
                    FileOutputStream(partFile).use { out ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            totalDownloaded += read
                            if (totalDownloaded > MAX_FILE_SIZE_BYTES) {
                                throw IOException("Downloaded file exceeded 25 MB limit.")
                            }
                            out.write(buffer, 0, read)
                        }
                        out.fd.sync()
                    }
                }

                if (totalDownloaded <= 0L) {
                    throw IOException("Downloaded attachment was empty.")
                }
                if (headerLength > 0L && totalDownloaded != headerLength) {
                    throw IOException("Downloaded attachment size mismatch ($totalDownloaded of $headerLength bytes).")
                }
                if (expectedSizeBytes > 0L && totalDownloaded != expectedSizeBytes) {
                    throw IOException("Downloaded attachment size did not match expected size ($totalDownloaded vs $expectedSizeBytes).")
                }

                val finalFile = promoteFileIntoPrivateStorage(
                    sourceFile = partFile,
                    messageId = messageId,
                    fileName = fileName,
                    mimeType = mimeType,
                    deleteSource = true
                )

                call.resolve(
                    JSObject()
                        .put("saved", true)
                        .put("messageId", messageId)
                        .put("fileName", fileName)
                        .put("mimeType", mimeType)
                        .put("sizeBytes", finalFile.length())
                        .put("localUri", buildCapacitorLocalFileUrl(finalFile))
                )
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not download private attachment.", error)
            } finally {
                connection?.disconnect()
                if (partFile.exists()) {
                    partFile.delete()
                }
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
            if (target == null || !target.exists() || target.length() <= 0L) {
                call.resolve(JSObject().put("exists", false))
                return@execute
            }
            val meta = readMeta(messageId)
            val resolvedName = meta?.optString("fileName")?.takeIf { it.isNotBlank() } ?: target.name
            val resolvedMime = meta?.optString("mimeType")?.takeIf { it.isNotBlank() } ?: guessMime(resolvedName)
            call.resolve(
                JSObject()
                    .put("exists", true)
                    .put("fileName", resolvedName)
                    .put("mimeType", resolvedMime)
                    .put("sizeBytes", target.length())
                    .put("localUri", buildCapacitorLocalFileUrl(target))
            )
        }
    }

    @PluginMethod
    fun getPrivateAttachmentInfo(call: PluginCall) {
        val messageId = sanitizePathSegment(call.getString("messageId") ?: "")
        val requestedName = call.getString("fileName")?.let { sanitizeFileName(it) }
        if (messageId.isEmpty()) {
            call.resolve(JSObject().put("exists", false))
            return
        }

        ioExecutor.execute {
            val target = resolvePrivateFile(messageId, requestedName)
            if (target == null || !target.exists() || target.length() <= 0L) {
                call.resolve(JSObject().put("exists", false))
                return@execute
            }
            val meta = readMeta(messageId)
            val resolvedName = meta?.optString("fileName")?.takeIf { it.isNotBlank() } ?: target.name
            val resolvedMime = meta?.optString("mimeType")?.takeIf { it.isNotBlank() } ?: guessMime(resolvedName)
            call.resolve(
                JSObject()
                    .put("exists", true)
                    .put("messageId", messageId)
                    .put("fileName", resolvedName)
                    .put("mimeType", resolvedMime)
                    .put("sizeBytes", target.length())
                    .put("localUri", buildCapacitorLocalFileUrl(target))
            )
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
            val dir = File(context.filesDir, "$PRIVATE_ATTACHMENTS_DIR/$messageId")
            val meta = File(context.filesDir, "$PRIVATE_META_DIR/$messageId.json")
            val deletedDir = if (dir.exists()) dir.deleteRecursively() else false
            if (meta.exists()) meta.delete()
            call.resolve(JSObject().put("deleted", deletedDir))
        }
    }

    @PluginMethod
    fun saveToMediaStore(call: PluginCall) {
        val messageId = call.getString("messageId")?.let { sanitizePathSegment(it) } ?: ""
        val rawName = sanitizeFileName(call.getString("fileName") ?: "attachment.bin")
        val mimeType = (call.getString("mimeType") ?: guessMime(rawName))
            .ifBlank { "application/octet-stream" }
        val category = call.getString("category") ?: "document"

        if (messageId.isEmpty()) {
            call.reject("Missing attachment message identifier.")
            return
        }

        ioExecutor.execute {
            try {
                val privateFile = resolvePrivateFile(messageId, rawName)
                    ?: throw IllegalStateException("Local attachment copy missing.")
                if (!privateFile.exists() || privateFile.length() <= 0L) {
                    throw IllegalStateException("Local attachment copy missing.")
                }

                val saved = streamFileToDeviceMediaStore(privateFile, rawName, mimeType, category)
                call.resolve(saved)
            } catch (error: Exception) {
                call.reject("Could not save file to device storage.", error)
            }
        }
    }

    @PluginMethod
    fun deleteTempAttachment(call: PluginCall) {
        val tempFileId = sanitizePathSegment(call.getString("tempFileId") ?: "")
        if (tempFileId.isEmpty()) {
            call.resolve(JSObject().put("deleted", false))
            return
        }

        ioExecutor.execute {
            val deleted = deleteTempDirectory(tempFileId)
            call.resolve(JSObject().put("deleted", deleted))
        }
    }

    @PluginMethod
    fun cleanupStaleTempFiles(call: PluginCall) {
        val maxAgeMs = (call.getDouble("maxAgeMs")?.toLong() ?: DEFAULT_STALE_TEMP_AGE_MS)
            .coerceAtLeast(0L)
        ioExecutor.execute {
            val removedCount = purgeStaleTempEntries(maxAgeMs)
            call.resolve(JSObject().put("removedCount", removedCount))
        }
    }

    private fun streamFileToDeviceMediaStore(
        sourceFile: File,
        requestedName: String,
        mimeType: String,
        category: String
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
                    FileInputStream(sourceFile).use { input ->
                        copyStreamBuffered(input, out)
                    }
                    out.flush()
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
        FileInputStream(sourceFile).use { input ->
            FileOutputStream(uniqueFile).use { out ->
                copyStreamBuffered(input, out)
                out.fd.sync()
            }
        }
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

    private fun copyContentUriToTempItem(uri: Uri): JSObject? {
        var tempDir: File? = null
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

            if (reportedSize > MAX_FILE_SIZE_BYTES || reportedSize == 0L) {
                return null
            }

            val rawMime = resolver.getType(uri)?.trim()?.substringBefore(';')?.trim()?.lowercase(Locale.US)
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
            val resolvedMime = rawMime?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
                ?: guessMime(resolvedName)

            if (
                ext.isEmpty() ||
                BLOCKED_EXTENSIONS.contains(ext) ||
                BLOCKED_MIME_TYPES.contains(resolvedMime.lowercase(Locale.US))
            ) {
                return null
            }

            val tempFileId = createTempFileId()
            tempDir = File(ensureTempRootDir(), tempFileId).apply { mkdirs() }
            val stagingFile = File(tempDir, ".${UUID.randomUUID()}.part")
            val finalFile = File(tempDir, resolvedName)

            val copiedBytes = resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(stagingFile).use { output ->
                    copyStreamWithLimit(input, output, MAX_FILE_SIZE_BYTES)
                }
            } ?: run {
                tempDir?.deleteRecursively()
                return null
            }

            if (copiedBytes <= 0L || copiedBytes > MAX_FILE_SIZE_BYTES) {
                tempDir?.deleteRecursively()
                return null
            }

            if (!stagingFile.renameTo(finalFile)) {
                moveOrCopyFile(stagingFile, finalFile)
            }

            buildPickedItemJsObject(
                tempFileId = tempFileId,
                file = finalFile,
                fileName = resolvedName,
                mimeType = resolvedMime,
                sizeBytes = finalFile.length()
            )
        } catch (_: Exception) {
            tempDir?.deleteRecursively()
            null
        }
    }

    private fun buildPickedItemJsObject(
        tempFileId: String,
        file: File,
        fileName: String,
        mimeType: String,
        sizeBytes: Long
    ): JSObject {
        val obj = JSObject()
            .put("tempFileId", tempFileId)
            .put("fileName", fileName)
            .put("mimeType", mimeType)
            .put("sizeBytes", sizeBytes)

        val lowerMime = mimeType.lowercase(Locale.US)
        if (lowerMime.startsWith("image/") || lowerMime.startsWith("video/")) {
            obj.put("previewUrl", buildCapacitorLocalFileUrl(file))
        } else {
            obj.put("previewUrl", JSONObject.NULL)
        }
        return obj
    }

    private fun buildCapacitorLocalFileUrl(file: File): String? {
        val currentBridge = bridge ?: return null
        val encodedPath = Uri.fromFile(file).encodedPath ?: return null
        return "${currentBridge.localUrl}${Bridge.CAPACITOR_FILE_START}$encodedPath"
    }

    private fun copyStreamWithLimit(input: InputStream, output: OutputStream, maxBytes: Long): Long {
        val buffer = ByteArray(STREAM_BUFFER_BYTES)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            total += read
            if (total > maxBytes) return -1L
            output.write(buffer, 0, read)
        }
        output.flush()
        return total
    }

    private fun copyStreamBuffered(input: InputStream, output: OutputStream): Long {
        val buffer = ByteArray(STREAM_BUFFER_BYTES)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            output.write(buffer, 0, read)
            total += read
        }
        return total
    }

    private fun promoteFileIntoPrivateStorage(
        sourceFile: File,
        messageId: String,
        fileName: String,
        mimeType: String,
        deleteSource: Boolean
    ): File {
        val dir = File(context.filesDir, "$PRIVATE_ATTACHMENTS_DIR/$messageId")
        if (!dir.exists() && !dir.mkdirs()) {
            throw IOException("Could not create private attachment directory.")
        }

        // Remove any prior completed files or abandoned staging partials for this messageId
        dir.listFiles()?.forEach { child ->
            if (child.isFile && child.name != fileName) {
                child.delete()
            }
        }

        val staging = File(dir, ".staging_${UUID.randomUUID()}.part")
        val target = File(dir, fileName)
        if (deleteSource && sourceFile.renameTo(staging)) {
            if (target.exists()) target.delete()
            if (!staging.renameTo(target)) {
                FileInputStream(staging).use { input ->
                    FileOutputStream(target).use { out ->
                        copyStreamBuffered(input, out)
                        out.fd.sync()
                    }
                }
                staging.delete()
            }
        } else {
            try {
                FileInputStream(sourceFile).use { input ->
                    FileOutputStream(staging).use { out ->
                        copyStreamBuffered(input, out)
                        out.fd.sync()
                    }
                }
                if (target.exists()) target.delete()
                if (!staging.renameTo(target)) {
                    throw IOException("Failed to finalize private attachment.")
                }
                if (deleteSource) {
                    sourceFile.delete()
                }
            } catch (error: Exception) {
                if (staging.exists()) staging.delete()
                throw error
            }
        }

        writeMeta(messageId, fileName, mimeType)
        return target
    }

    private fun moveOrCopyFile(source: File, target: File) {
        if (target.exists()) target.delete()
        if (source.renameTo(target)) return
        FileInputStream(source).use { input ->
            FileOutputStream(target).use { out ->
                copyStreamBuffered(input, out)
                out.fd.sync()
            }
        }
        source.delete()
    }

    private fun ensureTempRootDir(): File {
        val dir = File(context.cacheDir, TEMP_ROOT_DIR)
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun createTempFileId(): String {
        return UUID.randomUUID().toString().lowercase(Locale.US)
    }

    private fun resolveTempFile(tempFileId: String): File? {
        if (tempFileId.isEmpty()) return null
        val dir = File(ensureTempRootDir(), tempFileId)
        if (!dir.exists() || !dir.isDirectory) return null
        return dir.listFiles()?.firstOrNull { file ->
            file.isFile &&
                !file.name.startsWith(".") &&
                !file.name.endsWith(".part") &&
                !file.name.endsWith(".tmp")
        }
    }

    private fun deleteTempDirectory(tempFileId: String): Boolean {
        if (tempFileId.isEmpty()) return false
        val dir = File(ensureTempRootDir(), tempFileId)
        return if (dir.exists()) dir.deleteRecursively() else false
    }

    private fun purgeStaleTempEntries(maxAgeMs: Long): Int {
        var removed = 0
        val cutoff = System.currentTimeMillis() - maxAgeMs

        val tempRoot = File(context.cacheDir, TEMP_ROOT_DIR)
        if (tempRoot.exists() && tempRoot.isDirectory) {
            tempRoot.listFiles()?.forEach { entry ->
                val isStale = maxAgeMs == 0L || entry.lastModified() < cutoff
                if (isStale) {
                    val deleted = if (entry.isDirectory) entry.deleteRecursively() else entry.delete()
                    if (deleted) removed += 1
                }
            }
        }

        // Clean up any leftover files from earlier versions' attachment_picker cache folder
        val legacyDir = File(context.cacheDir, LEGACY_PICKER_DIR)
        if (legacyDir.exists() && legacyDir.isDirectory) {
            legacyDir.listFiles()?.forEach { entry ->
                val isStale = maxAgeMs == 0L || entry.lastModified() < cutoff
                if (isStale && entry.delete()) {
                    removed += 1
                }
            }
        }

        return removed
    }

    private fun resolvePrivateFile(messageId: String, requestedName: String?): File? {
        val dir = File(context.filesDir, "$PRIVATE_ATTACHMENTS_DIR/$messageId")
        if (!dir.exists() || !dir.isDirectory) return null
        if (!requestedName.isNullOrBlank()) {
            val exact = File(dir, requestedName)
            if (isCompletedPrivateFile(exact)) return exact
        }
        return dir.listFiles()?.firstOrNull { isCompletedPrivateFile(it) }
    }

    private fun isCompletedPrivateFile(file: File): Boolean {
        return file.exists() &&
            file.isFile &&
            file.length() > 0L &&
            !file.name.startsWith(".") &&
            !file.name.endsWith(".part") &&
            !file.name.endsWith(".tmp")
    }

    private fun writeMeta(messageId: String, fileName: String, mimeType: String) {
        val metaDir = File(context.filesDir, PRIVATE_META_DIR)
        if (!metaDir.exists()) metaDir.mkdirs()
        val obj = JSONObject()
            .put("fileName", fileName)
            .put("mimeType", mimeType)
        val staging = File(metaDir, ".${messageId}_${UUID.randomUUID()}.tmp")
        val target = File(metaDir, "$messageId.json")
        staging.writeText(obj.toString())
        if (target.exists()) target.delete()
        if (!staging.renameTo(target)) {
            target.writeText(obj.toString())
            staging.delete()
        }
    }

    private fun readMeta(messageId: String): JSONObject? {
        val metaFile = File(context.filesDir, "$PRIVATE_META_DIR/$messageId.json")
        if (!metaFile.exists()) return null
        return try {
            JSONObject(metaFile.readText())
        } catch (_: Exception) {
            null
        }
    }

    private fun readBoundedText(stream: InputStream?): String {
        if (stream == null) return ""
        return try {
            val buffer = ByteArray(4096)
            val read = stream.read(buffer)
            if (read > 0) String(buffer, 0, read, Charsets.UTF_8) else ""
        } catch (_: Exception) {
            ""
        }
    }

    private fun isSafeHttpUrl(rawUrl: String): Boolean {
        val uri = try {
            Uri.parse(rawUrl)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase(Locale.US)
        return (scheme == "https" || scheme == "http") && !uri.host.isNullOrBlank()
    }

    private fun isSafeStoragePath(path: String): Boolean {
        if (path.contains("..") || path.contains("\\")) return false
        return path.split('/').all { segment ->
            segment.isNotEmpty() && Regex("^[a-zA-Z0-9._-]+$").matches(segment)
        }
    }

    private fun sanitizePathSegment(raw: String): String {
        return raw.replace(Regex("[^a-zA-Z0-9_-]"), "").take(100)
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]+"), "_").trim().take(255)
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "attachment.bin" else cleaned
    }

    private fun guessMime(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext.isEmpty()) return "application/octet-stream"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }
}
