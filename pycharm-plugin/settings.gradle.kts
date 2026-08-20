pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
        intellijPlatform { defaultRepositories() }
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
        intellijPlatform { defaultRepositories() }
    }
}

rootProject.name = "pi-pycharm-plugin"
