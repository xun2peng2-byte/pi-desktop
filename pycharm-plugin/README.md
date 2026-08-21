# PI Desktop PyCharm Plugin

The desktop package expects the built plugin archive at
`pycharm-plugin/build/distributions/*.zip`.

Build it before packaging:

```text
pnpm run build:pycharm-plugin
pnpm run pack:zip
```

The build requires JDK 21 and Gradle. CI and release machines must install
those tools before running the package command. `pack.js` does not invoke
Gradle implicitly; a missing archive stops packaging with an actionable error.
