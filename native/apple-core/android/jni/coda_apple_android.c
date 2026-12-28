// JNI glue for the shared coda-apple-core C ABI (v3).
// The Rust cdylib owns all FairPlay SPC/CKC, HTTPS, cbc2/cbcs decryption and M4A
// remux work; this file only marshals JNI arrays/strings and frees CodaBuffers.

#include <jni.h>
#include <stddef.h>
#include <stdint.h>

typedef struct CodaBuffer {
    uint8_t *data;
    size_t len;
    size_t capacity;
} CodaBuffer;

extern uint32_t coda_apple_core_version(void);
extern int32_t coda_apple_decrypt_to_m4a(
    const uint8_t *input, size_t input_len,
    const uint8_t *key, size_t key_len,
    uint32_t profile, int32_t repair_alac, CodaBuffer *output);
extern int32_t coda_apple_decrypt_fmp4(
    const uint8_t *input, size_t input_len,
    const uint8_t *key, size_t key_len,
    uint32_t profile, CodaBuffer *output);
extern int32_t coda_apple_decrypt_cbc2_to_m4a(
    const uint8_t *input, size_t input_len,
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    CodaBuffer *output);
extern int32_t coda_apple_resolve_web_aac_to_file(
    const char *track_id,
    const char *media_user_token,
    const char *language,
    const char *output_path,
    size_t max_bytes,
    CodaBuffer *result_json_out);
extern void coda_apple_buffer_free(CodaBuffer *buffer);

static void throw_by_name(JNIEnv *env, const char *class_name, const char *message) {
    jclass exception_class = (*env)->FindClass(env, class_name);
    if (exception_class == NULL) {
        return;  // FindClass left NoClassDefFoundError pending.
    }
    (*env)->ThrowNew(env, exception_class, message);
    (*env)->DeleteLocalRef(env, exception_class);
}

static void throw_coda_error(JNIEnv *env, int32_t code) {
    const char *message;
    const char *class_name;
    switch (code) {
        case 1:
            message = "coda_apple: invalid argument or unsupported profile";
            class_name = "java/lang/IllegalArgumentException";
            break;
        case 2:
            message = "coda_apple: malformed encrypted media";
            class_name = "java/lang/IllegalStateException";
            break;
        case 3:
            message = "coda_apple: unsupported media format";
            class_name = "java/lang/IllegalStateException";
            break;
        case 4:
            message = "coda_apple: media decryption failure";
            class_name = "java/lang/IllegalStateException";
            break;
        case 5:
            message = "coda_apple: media I/O failure";
            class_name = "java/lang/IllegalStateException";
            break;
        default:
            message = "coda_apple: unknown error code";
            class_name = "java/lang/IllegalStateException";
            break;
    }
    throw_by_name(env, class_name, message);
}

static jstring new_utf8_string(JNIEnv *env, const uint8_t *data, size_t len) {
    if (len > (size_t)INT32_MAX || (len > 0 && data == NULL)) {
        throw_by_name(env, "java/lang/IllegalStateException", "coda_apple: invalid UTF-8 output buffer");
        return NULL;
    }
    jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
    if (bytes == NULL) {
        return NULL;
    }
    if (len > 0) {
        (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)(const void *)data);
    }
    jclass string_cls = (*env)->FindClass(env, "java/lang/String");
    if (string_cls == NULL) {
        (*env)->DeleteLocalRef(env, bytes);
        return NULL;
    }
    jmethodID ctor = (*env)->GetMethodID(env, string_cls, "<init>", "([BLjava/lang/String;)V");
    jstring charset = (*env)->NewStringUTF(env, "UTF-8");
    jstring result = NULL;
    if (ctor != NULL && charset != NULL) {
        result = (jstring)(*env)->NewObject(env, string_cls, ctor, bytes, charset);
    }
    if (charset != NULL) (*env)->DeleteLocalRef(env, charset);
    (*env)->DeleteLocalRef(env, string_cls);
    (*env)->DeleteLocalRef(env, bytes);
    return result;
}

static jbyteArray decrypt_common(
    JNIEnv *env, jbyteArray input, jbyteArray key, jint profile, jboolean repair_alac,
    int to_m4a) {
    if (input == NULL || key == NULL) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: input and key must not be null");
        return NULL;
    }
    const jsize input_len = (*env)->GetArrayLength(env, input);
    const jsize key_len = (*env)->GetArrayLength(env, key);
    if (input_len <= 0) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: encrypted input is empty");
        return NULL;
    }
    if (key_len != 16) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: key must be exactly 16 bytes");
        return NULL;
    }
    if (profile < 0 || profile > 2) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: profile must be 0, 1 or 2");
        return NULL;
    }

    jbyte *input_bytes = (*env)->GetByteArrayElements(env, input, NULL);
    if (input_bytes == NULL) {
        if (!(*env)->ExceptionCheck(env)) {
            throw_by_name(env, "java/lang/OutOfMemoryError", "coda_apple: cannot access input array");
        }
        return NULL;
    }
    jbyte *key_bytes = (*env)->GetByteArrayElements(env, key, NULL);
    if (key_bytes == NULL) {
        (*env)->ReleaseByteArrayElements(env, input, input_bytes, JNI_ABORT);
        if (!(*env)->ExceptionCheck(env)) {
            throw_by_name(env, "java/lang/OutOfMemoryError", "coda_apple: cannot access key array");
        }
        return NULL;
    }

    CodaBuffer out = { NULL, 0, 0 };
    const int32_t status = to_m4a
        ? coda_apple_decrypt_to_m4a(
              (const uint8_t *)input_bytes, (size_t)input_len,
              (const uint8_t *)key_bytes, (size_t)key_len,
              (uint32_t)profile, repair_alac ? 1 : 0, &out)
        : coda_apple_decrypt_fmp4(
              (const uint8_t *)input_bytes, (size_t)input_len,
              (const uint8_t *)key_bytes, (size_t)key_len,
              (uint32_t)profile, &out);
    (*env)->ReleaseByteArrayElements(env, key, key_bytes, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, input, input_bytes, JNI_ABORT);

    if (status != 0) {
        coda_apple_buffer_free(&out);
        throw_coda_error(env, status);
        return NULL;
    }
    if (out.len > (size_t)INT32_MAX || (out.len > 0 && out.data == NULL)) {
        coda_apple_buffer_free(&out);
        throw_by_name(env, "java/lang/IllegalStateException", "coda_apple: invalid native output buffer");
        return NULL;
    }

    jbyteArray result = (*env)->NewByteArray(env, (jsize)out.len);
    if (result != NULL && out.len > 0) {
        (*env)->SetByteArrayRegion(
            env, result, 0, (jsize)out.len, (const jbyte *)(const void *)out.data);
    }
    coda_apple_buffer_free(&out);
    return result;
}

JNIEXPORT jint JNICALL Java_dev_codaomni_shared_CodaAppleNative_nativeVersion(
    JNIEnv *env, jobject self) {
    (void)env;
    (void)self;
    return (jint)coda_apple_core_version();
}

JNIEXPORT jbyteArray JNICALL Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptToM4a(
    JNIEnv *env, jobject self, jbyteArray input, jbyteArray key, jint profile, jboolean repair_alac) {
    (void)self;
    return decrypt_common(env, input, key, profile, repair_alac, 1);
}

JNIEXPORT jbyteArray JNICALL Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptFmp4(
    JNIEnv *env, jobject self, jbyteArray input, jbyteArray key, jint profile) {
    (void)self;
    return decrypt_common(env, input, key, profile, JNI_FALSE, 0);
}

JNIEXPORT jbyteArray JNICALL Java_dev_codaomni_shared_CodaAppleNative_nativeDecryptCbc2ToM4a(
    JNIEnv *env, jobject self, jbyteArray input, jbyteArray key, jbyteArray iv) {
    (void)self;
    if (input == NULL || key == NULL || iv == NULL) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: input, key and iv must not be null");
        return NULL;
    }
    const jsize input_len = (*env)->GetArrayLength(env, input);
    const jsize key_len = (*env)->GetArrayLength(env, key);
    const jsize iv_len = (*env)->GetArrayLength(env, iv);
    if (input_len <= 0 || key_len != 16 || iv_len != 16) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: invalid cbc2 input, key(16) or iv(16)");
        return NULL;
    }

    jbyte *input_bytes = (*env)->GetByteArrayElements(env, input, NULL);
    if (input_bytes == NULL) return NULL;
    jbyte *key_bytes = (*env)->GetByteArrayElements(env, key, NULL);
    if (key_bytes == NULL) {
        (*env)->ReleaseByteArrayElements(env, input, input_bytes, JNI_ABORT);
        return NULL;
    }
    jbyte *iv_bytes = (*env)->GetByteArrayElements(env, iv, NULL);
    if (iv_bytes == NULL) {
        (*env)->ReleaseByteArrayElements(env, key, key_bytes, JNI_ABORT);
        (*env)->ReleaseByteArrayElements(env, input, input_bytes, JNI_ABORT);
        return NULL;
    }

    CodaBuffer out = { NULL, 0, 0 };
    const int32_t status = coda_apple_decrypt_cbc2_to_m4a(
        (const uint8_t *)input_bytes, (size_t)input_len,
        (const uint8_t *)key_bytes, (size_t)key_len,
        (const uint8_t *)iv_bytes, (size_t)iv_len,
        &out);

    (*env)->ReleaseByteArrayElements(env, iv, iv_bytes, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, key, key_bytes, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, input, input_bytes, JNI_ABORT);

    if (status != 0) {
        coda_apple_buffer_free(&out);
        throw_coda_error(env, status);
        return NULL;
    }
    if (out.len > (size_t)INT32_MAX || (out.len > 0 && out.data == NULL)) {
        coda_apple_buffer_free(&out);
        throw_by_name(env, "java/lang/IllegalStateException", "coda_apple: invalid native output buffer");
        return NULL;
    }

    jbyteArray result = (*env)->NewByteArray(env, (jsize)out.len);
    if (result != NULL && out.len > 0) {
        (*env)->SetByteArrayRegion(
            env, result, 0, (jsize)out.len, (const jbyte *)(const void *)out.data);
    }
    coda_apple_buffer_free(&out);
    return result;
}

JNIEXPORT jstring JNICALL Java_dev_codaomni_shared_CodaAppleNative_nativeResolveAacToFile(
    JNIEnv *env,
    jobject self,
    jstring track_id,
    jstring media_user_token,
    jstring language,
    jstring output_path,
    jlong max_bytes) {
    (void)self;
    if (track_id == NULL || media_user_token == NULL || output_path == NULL) {
        throw_by_name(env, "java/lang/IllegalArgumentException", "coda_apple: trackId, mediaUserToken and outputPath are required");
        return NULL;
    }
    const char *track_c = (*env)->GetStringUTFChars(env, track_id, NULL);
    if (track_c == NULL) return NULL;
    const char *token_c = (*env)->GetStringUTFChars(env, media_user_token, NULL);
    if (token_c == NULL) {
        (*env)->ReleaseStringUTFChars(env, track_id, track_c);
        return NULL;
    }
    const char *lang_c = language != NULL ? (*env)->GetStringUTFChars(env, language, NULL) : NULL;
    const char *out_c = (*env)->GetStringUTFChars(env, output_path, NULL);
    if (out_c == NULL) {
        if (lang_c != NULL) (*env)->ReleaseStringUTFChars(env, language, lang_c);
        (*env)->ReleaseStringUTFChars(env, media_user_token, token_c);
        (*env)->ReleaseStringUTFChars(env, track_id, track_c);
        return NULL;
    }

    CodaBuffer json_out = { NULL, 0, 0 };
    const size_t limit = max_bytes > 0 ? (size_t)max_bytes : 0;
    (void)coda_apple_resolve_web_aac_to_file(
        track_c,
        token_c,
        lang_c,
        out_c,
        limit,
        &json_out);

    (*env)->ReleaseStringUTFChars(env, output_path, out_c);
    if (lang_c != NULL) (*env)->ReleaseStringUTFChars(env, language, lang_c);
    (*env)->ReleaseStringUTFChars(env, media_user_token, token_c);
    (*env)->ReleaseStringUTFChars(env, track_id, track_c);

    jstring result = new_utf8_string(env, json_out.data, json_out.len);
    coda_apple_buffer_free(&json_out);
    return result;
}
