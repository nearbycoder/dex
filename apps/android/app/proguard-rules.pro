# kotlinx.serialization keeps its generated serializers through its own rules; keep the models' companions too.
-keepattributes *Annotation*, InnerClasses
-keepclassmembers @kotlinx.serialization.Serializable class ** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}
-dontwarn org.commonmark.**
-dontwarn okhttp3.internal.**

# ExecuTorch (Reverb-TTS & Whisper) reaches its Java/Kotlin classes from native JNI code by name.
-keep class org.pytorch.executorch.** { *; }
-keep class com.facebook.jni.** { *; }
-keep class com.facebook.soloader.** { *; }

# Strip verbose and debug logs in minified release builds.
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}
