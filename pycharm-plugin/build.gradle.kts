plugins {
    kotlin("jvm") version "2.4.10"
    id("org.jetbrains.intellij.platform") version "2.18.1"
}

group = "com.pi.jetbrains"
version = providers.gradleProperty("pluginVersion").getOrElse("1.0.0")

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

dependencies {
    intellijPlatform {
        val localPycharm = providers.gradleProperty("pycharmLocal").orNull?.takeIf { it.isNotBlank() }
        if (localPycharm != null) local(localPycharm) else pycharm(providers.gradleProperty("pycharmVersion").get())
        // 2026.2 起 JCEF 挪进了独立的捆绑插件，对话区要用它
        bundledPlugin("com.intellij.modules.jcef")
    }
    implementation("com.google.code.gson:gson:2.11.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation(kotlin("test"))
}

kotlin {
    // 平台 2026.2 跑在 Java 25 上，编译目标要跟上，否则平台 API 可能解析不到。
    // 本机没有 25 时由 settings.gradle.kts 里的 foojay resolver 自动下载。
    jvmToolchain(25)
}

intellijPlatform {
    instrumentCode = false
    // 这个任务要无头启动一次 IDE，构建慢一个数量级，我们的设置项少，不值当
    buildSearchableOptions = false
    pluginConfiguration {
        ideaVersion {
            sinceBuild = "262"
            untilBuild = provider { null }
        }
    }
}

tasks.test {
    useJUnitPlatform()
}
