# Pi for PyCharm

This plugin launches the local Pi CLI directly in RPC mode. PI Desktop is not
required at runtime or at build time.

Build and package it from the repository root:

```text
pnpm run pycharm:package
```

Import the newest package into detected PyCharm installations with one command:

```text
pnpm run pycharm:import
```

Use `pnpm run pycharm:import -- --pycharm <path>` to target one installation,
or add `--no-build` to reuse an existing package. The import command replaces
only this plugin's directory and does not require PI Desktop. Restart PyCharm
after importing.

The build requires JDK 21. The desktop tool detects JDK 21 installations and
Gradle from `PI_GRADLE`, `gradlew`, `PATH`, `GRADLE_HOME`, and the local Gradle
cache. If none is available, install Gradle or set `PI_GRADLE` to its executable.
Configure the Pi executable in the plugin settings, or make `pi`/`pi.cmd`
available on `PATH`.
