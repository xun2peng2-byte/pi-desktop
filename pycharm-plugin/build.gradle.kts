plugins {
    kotlin("jvm") version "2.1.10"
    id("org.jetbrains.intellij.platform") version "2.10.0"
}

group = "com.pi.jetbrains"
version = "0.1.0"
val pycharmVersion = providers.gradleProperty("pycharmVersion").orElse("2025.3.2").get()

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

dependencies {
    intellijPlatform {
        pycharm(pycharmVersion)
    }
    implementation("com.google.code.gson:gson:2.11.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation(kotlin("test"))
}

kotlin {
    jvmToolchain(21)
}

intellijPlatform {
    instrumentCode = false
    pluginConfiguration {
        ideaVersion {
            sinceBuild = "253"
        }
    }
}

tasks.test {
    useJUnitPlatform()
}
