pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

plugins {
    // 本机没有 JDK 21 时自动下载一个，省得每台机器手动配 JAVA_HOME
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}

rootProject.name = "pi-pycharm-plugin"
