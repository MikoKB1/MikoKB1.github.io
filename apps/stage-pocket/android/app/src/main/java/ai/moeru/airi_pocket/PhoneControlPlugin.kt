package ai.moeru.airi_pocket

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContentUris
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.provider.ContactsContract
import android.provider.MediaStore
import android.telephony.SmsManager
import android.view.KeyEvent
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

private data class LocalSong(val id: Long, val title: String, val artist: String, val score: Int)

/**
 * Lets the web app use contacts, calls, text messages, and music on the phone.
 *
 * The web app confirms with the user before it calls `placeCall` or `sendSms`.
 * This class only does the action. Each method asks for its Android permission the first time.
 */
@CapacitorPlugin(
    name = "PhoneControl",
    permissions = [
        Permission(strings = [Manifest.permission.READ_CONTACTS], alias = "contacts"),
        Permission(strings = [Manifest.permission.CALL_PHONE], alias = "call"),
        Permission(strings = [Manifest.permission.SEND_SMS], alias = "sms"),
        Permission(strings = [Manifest.permission.READ_MEDIA_AUDIO], alias = "audio"),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "storage"),
    ],
)
class PhoneControlPlugin : Plugin() {
    companion object {
        private const val MAX_CONTACTS = 5
        // The Xiaomi Music app. The plugin falls back to any app that plays from a search.
        private const val XIAOMI_MUSIC_PACKAGE = "com.miui.player"
    }

    /** Runs `next` when the permission is granted. Asks for it first when it is not. */
    private fun withPermission(call: PluginCall, alias: String, callback: String, next: () -> Unit) {
        if (getPermissionState(alias) == PermissionState.GRANTED) {
            next()
            return
        }
        requestPermissionForAlias(alias, call, callback)
    }

    @PermissionCallback
    private fun contactsPermissionResult(call: PluginCall) {
        if (getPermissionState("contacts") == PermissionState.GRANTED) findContacts(call) else call.reject("The contacts permission was denied.")
    }

    @PermissionCallback
    private fun callPermissionResult(call: PluginCall) {
        if (getPermissionState("call") == PermissionState.GRANTED) placeCall(call) else call.reject("The call permission was denied.")
    }

    @PermissionCallback
    private fun smsPermissionResult(call: PluginCall) {
        if (getPermissionState("sms") == PermissionState.GRANTED) sendSms(call) else call.reject("The text message permission was denied.")
    }

    /** Finds contacts by part of the name. Returns at most five contacts with their numbers. */
    @PluginMethod
    fun findContacts(call: PluginCall) {
        val query = call.getString("query")?.trim().orEmpty()
        if (query.isEmpty()) {
            call.reject("The query is empty.")
            return
        }
        withPermission(call, "contacts", "contactsPermissionResult") {
            val numbersByName = linkedMapOf<String, MutableList<String>>()
            val cursor = context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                ),
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} LIKE ?",
                arrayOf("%$query%"),
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            )
            cursor?.use {
                while (it.moveToNext()) {
                    val name = it.getString(0) ?: continue
                    val number = it.getString(1) ?: continue
                    if (!numbersByName.containsKey(name) && numbersByName.size >= MAX_CONTACTS) continue
                    val numbers = numbersByName.getOrPut(name) { mutableListOf() }
                    if (!numbers.contains(number)) numbers.add(number)
                }
            }

            val contacts = JSArray()
            for ((name, numbers) in numbersByName) {
                contacts.put(JSObject().apply {
                    put("name", name)
                    put("numbers", JSArray(numbers))
                })
            }
            call.resolve(JSObject().apply { put("contacts", contacts) })
        }
    }

    /** Starts a phone call at once. */
    @PluginMethod
    fun placeCall(call: PluginCall) {
        val number = call.getString("number")?.trim().orEmpty()
        if (number.isEmpty()) {
            call.reject("The number is empty.")
            return
        }
        withPermission(call, "call", "callPermissionResult") {
            try {
                val intent = Intent(Intent.ACTION_CALL, Uri.fromParts("tel", number, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
                call.resolve()
            } catch (error: Exception) {
                call.reject("The call did not start: ${error.message}")
            }
        }
    }

    /** Sends a text message at once. A long text goes out in parts. */
    @PluginMethod
    fun sendSms(call: PluginCall) {
        val number = call.getString("number")?.trim().orEmpty()
        val text = call.getString("text").orEmpty()
        if (number.isEmpty() || text.isEmpty()) {
            call.reject("The number or the text is empty.")
            return
        }
        withPermission(call, "sms", "smsPermissionResult") {
            try {
                val manager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    context.getSystemService(SmsManager::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    SmsManager.getDefault()
                }
                val parts = manager.divideMessage(text)
                if (parts.size > 1) {
                    manager.sendMultipartTextMessage(number, null, parts, null, null)
                } else {
                    manager.sendTextMessage(number, null, text, null, null)
                }
                call.resolve()
            } catch (error: Exception) {
                call.reject("The message was not sent: ${error.message}")
            }
        }
    }

    /** Asks the music app to search and play. Tries the Xiaomi Music app first. */
    @PluginMethod
    fun playMusic(call: PluginCall) {
        val query = call.getString("query")?.trim().orEmpty()
        if (query.isEmpty()) {
            call.reject("The query is empty.")
            return
        }

        fun searchIntent(packageName: String?) = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).apply {
            putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
            putExtra(android.app.SearchManager.QUERY, query)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageName != null) setPackage(packageName)
        }

        try {
            try {
                context.startActivity(searchIntent(XIAOMI_MUSIC_PACKAGE))
            } catch (error: ActivityNotFoundException) {
                context.startActivity(searchIntent(null))
            }
            call.resolve()
        } catch (error: Exception) {
            call.reject("No music app could play this: ${error.message}")
        }
    }

    @PermissionCallback
    private fun audioPermissionResult(call: PluginCall) {
        if (getPermissionState(audioAlias()) == PermissionState.GRANTED) playLocalMusic(call) else call.reject("The audio permission was denied.")
    }

    // Android 13 and later use the audio permission. Older versions use the storage permission.
    private fun audioAlias() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) "audio" else "storage"

    /** Finds a song on the phone by title, artist, or album, and opens it in the Xiaomi Music app. */
    @PluginMethod
    fun playLocalMusic(call: PluginCall) {
        val words = call.getString("query").orEmpty().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
        withPermission(call, audioAlias(), "audioPermissionResult") {
            val songs = mutableListOf<LocalSong>()
            val cursor = context.contentResolver.query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                arrayOf(
                    MediaStore.Audio.Media._ID,
                    MediaStore.Audio.Media.TITLE,
                    MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM,
                ),
                "${MediaStore.Audio.Media.IS_MUSIC} != 0",
                null,
                null,
            )
            cursor?.use {
                while (it.moveToNext()) {
                    val title = it.getString(1) ?: ""
                    val artist = it.getString(2) ?: ""
                    val album = it.getString(3) ?: ""
                    val inTitle = title.lowercase()
                    val inOthers = "${artist.lowercase()} ${album.lowercase()}"
                    // A word in the title counts double. Every word must appear somewhere.
                    if (words.any { word -> !inTitle.contains(word) && !inOthers.contains(word) }) continue
                    var score = 0
                    for (word in words) score += if (inTitle.contains(word)) 2 else 1
                    songs.add(LocalSong(it.getLong(0), title, artist, score))
                }
            }

            if (songs.isEmpty()) {
                call.reject("No song on the phone matches this.")
                return@withPermission
            }
            val topScore = songs.maxOf { song -> song.score }
            val best = songs.filter { song -> song.score == topScore }.random()
            val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, best.id)

            fun viewIntent(packageName: String?) = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "audio/*")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                if (packageName != null) setPackage(packageName)
            }

            try {
                try {
                    context.startActivity(viewIntent(XIAOMI_MUSIC_PACKAGE))
                } catch (error: ActivityNotFoundException) {
                    context.startActivity(viewIntent(null))
                }
                call.resolve(JSObject().apply {
                    put("title", best.title)
                    put("artist", best.artist)
                })
            } catch (error: Exception) {
                call.reject("The song did not open: ${error.message}")
            }
        }
    }

    /** Turns the flashlight on or off. It needs no permission. */
    @PluginMethod
    fun setFlashlight(call: PluginCall) {
        val on = call.getBoolean("on")
        if (on == null) {
            call.reject("The on value is missing.")
            return
        }
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val cameraId = manager.cameraIdList.firstOrNull { id ->
                val info = manager.getCameraCharacteristics(id)
                info.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true &&
                    info.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            }
            if (cameraId == null) {
                call.reject("This phone has no flashlight.")
                return
            }
            manager.setTorchMode(cameraId, on)
            call.resolve()
        } catch (error: Exception) {
            call.reject("The flashlight did not change: ${error.message}")
        }
    }

    /** Sends a media key to the app that plays now. It works with any music app. */
    @PluginMethod
    fun controlMusic(call: PluginCall) {
        val keyCode = when (call.getString("action")) {
            "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE
            "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
            "previous" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
            else -> {
                call.reject("The action is not known.")
                return
            }
        }
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, keyCode))
        audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, keyCode))
        call.resolve()
    }
}
