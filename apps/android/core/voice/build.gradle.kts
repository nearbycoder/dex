plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

// Voice calls and voice cloning: turn-taking, talking over them, pure-Kotlin HuggingFace BPE tokenizer, and Reverb-TTS
// masked-diffusion sampler. Pure JVM so all logic is fast-tested; `:app` runs the models on-device with ExecuTorch.
dependencies {
    api(project(":core:client"))
    testImplementation(libs.junit)
    testImplementation(libs.truth)
    testImplementation(libs.kotlinx.coroutines.test)
}
