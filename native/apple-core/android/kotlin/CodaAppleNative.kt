// Stage into the sibling Android repo at:
// shared/src/main/kotlin/dev/codaomni/shared/CodaAppleNative.kt
package dev.codaomni.shared

/**
 * JNI entry points for the standalone Android build of coda-apple-core (v3).
 *
 * Both shared libraries must be packaged in the same ABI directory (for
 * example lib/arm64-v8a/): libcoda_apple_core.so and libcoda_apple_android.so.
 * Calls block while native HTTPS / FairPlay SPC-CKC / decryption runs, so always
 * invoke on Dispatchers.IO.
 */
object CodaAppleNative {
    init {
        System.loadLibrary("coda_apple_core")
        System.loadLibrary("coda_apple_android")
    }

    /** Returns the C ABI version exported by coda-apple-core (currently 3). */
    external fun nativeVersion(): Int

    /**
     * Resolves an Apple Music catalog track to a local plaintext AAC 256K M4A file
     * completely on-device (no PC Hub, Python, FFmpeg, or wrapper server required).
     *
     * Returns a UTF-8 JSON object:
     * - Success: {"ok":true,"outputPath":"...","bytes":...,"codec":"aac","title":"...","artist":"...","album":"...","flavor":"30:cbcp256","storefront":"...","decryption":"fairplay-local-rust"}
     * - Failure: {"ok":false,"code":"login_required|vip_required|track_unavailable|drm_protected|network_error|decrypt_failed","message":"...","widevineOnly":false}
     *
     * Never logs or echoes mediaUserToken.
     */
    external fun nativeResolveAacToFile(
        trackId: String,
        mediaUserToken: String,
        language: String = "zh-Hans-CN",
        outputPath: String,
        maxBytes: Long = 80L * 1024L * 1024L,
    ): String

    /**
     * Decrypts a legacy FairPlay cbc2 AAC fMP4 buffer to standalone seekable M4A bytes.
     * Throws IllegalArgumentException for invalid arguments and
     * IllegalStateException for malformed/unsupported media or crypto errors.
     */
    external fun nativeDecryptCbc2ToM4a(
        input: ByteArray,
        key: ByteArray,
        iv: ByteArray,
    ): ByteArray

    /**
     * Decrypts CBCS/CENC fMP4 bytes to playable M4A bytes.
     * profile: 0 = enhanced HLS, 1 = asset HLS, 2 = music-video HLS.
     * Throws IllegalArgumentException for invalid arguments and
     * IllegalStateException for malformed/unsupported media or crypto errors.
     */
    external fun nativeDecryptToM4a(
        input: ByteArray,
        key: ByteArray,
        profile: Int,
        repairAlac: Boolean,
    ): ByteArray

    /** Decrypts fMP4 bytes in place and returns the decrypted fMP4 bytes. */
    external fun nativeDecryptFmp4(input: ByteArray, key: ByteArray, profile: Int): ByteArray
}
