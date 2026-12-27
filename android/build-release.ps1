[CmdletBinding()]
param(
    [switch]$InitializeSigningKey,
    [string]$SigningDirectory = (Join-Path $env:LOCALAPPDATA 'PI Desktop\android-signing'),
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\release\android'),
    [string]$Notes = ''
)

# Windows release signing is kept separate from Gradle. Only keytool and
# apksigner receive the password, through a process environment variable.
$ErrorActionPreference = 'Stop'
if (-not $env:ANDROID_HOME) {
    $candidates = @($env:ANDROID_SDK_ROOT, (Join-Path $env:LOCALAPPDATA 'Android\Sdk'))
    if ($env:JAVA_HOME) { $candidates += (Join-Path (Split-Path (Split-Path $env:JAVA_HOME)) 'Android\Sdk') }
    $env:ANDROID_HOME = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'platforms')) } | Select-Object -First 1
}
if (-not $env:ANDROID_HOME) { throw 'Set ANDROID_HOME to your Android SDK.' }
if ($env:JAVA_HOME) { $env:Path = "$env:JAVA_HOME\bin;$env:Path" }
$tools = Join-Path $env:ANDROID_HOME 'build-tools\36.0.0'
$apksigner = Join-Path $tools 'apksigner.bat'
$zipalign = Join-Path $tools 'zipalign.exe'
foreach ($program in @($apksigner, $zipalign)) {
    if (-not (Test-Path -LiteralPath $program)) { throw "Missing $program" }
}
$keystore = Join-Path $SigningDirectory 'pi-remote.p12'
$passwordFile = Join-Path $SigningDirectory 'password.dpapi'
if (-not $InitializeSigningKey -and -not ((Test-Path -LiteralPath $keystore) -and (Test-Path -LiteralPath $passwordFile))) {
    throw 'Signing key unavailable. Restore the original key for updates. Use -InitializeSigningKey only for a new application.'
}

& (Join-Path $PSScriptRoot 'gradlew.bat') -p $PSScriptRoot --console=plain :app:test :app:lintRelease :app:assembleRelease
if ($LASTEXITCODE -ne 0) { throw 'Android checks or compilation failed.' }
$buildDir = Join-Path $PSScriptRoot 'app\build\outputs\apk\release'
$metadata = Get-Content -LiteralPath (Join-Path $buildDir 'output-metadata.json') -Raw | ConvertFrom-Json
$artifact = $metadata.elements[0]
$unsigned = Join-Path $buildDir $artifact.outputFile
& $zipalign -c -P 16 4 $unsigned
if ($LASTEXITCODE -ne 0) { throw 'APK alignment check failed.' }
[System.IO.Directory]::CreateDirectory($OutputDirectory) | Out-Null
$filename = "pi-remote-android-$($artifact.versionName).apk"
$apk = Join-Path $OutputDirectory $filename
$old = $env:PI_ANDROID_STORE_PASS
try {
    if ($InitializeSigningKey) {
        if ((Test-Path -LiteralPath $keystore) -or (Test-Path -LiteralPath $passwordFile)) {
            throw 'Refusing to replace existing signing material.'
        }
        [System.IO.Directory]::CreateDirectory($SigningDirectory) | Out-Null
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = New-Object System.Security.AccessControl.DirectorySecurity
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
        Set-Acl -LiteralPath $SigningDirectory -AclObject $acl
        $bytes = [byte[]]::new(48)
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $random.GetBytes($bytes) } finally { $random.Dispose() }
        $env:PI_ANDROID_STORE_PASS = [Convert]::ToBase64String($bytes)
        [Array]::Clear($bytes, 0, $bytes.Length)
        $secret = ConvertTo-SecureString $env:PI_ANDROID_STORE_PASS -AsPlainText -Force
        $secret | ConvertFrom-SecureString | Set-Content -LiteralPath $passwordFile -Encoding ascii
        & keytool.exe -genkeypair -alias pi-remote -keystore $keystore -storetype PKCS12 -keyalg RSA -keysize 3072 -validity 10000 -storepass:env PI_ANDROID_STORE_PASS -keypass:env PI_ANDROID_STORE_PASS -dname 'CN=PI Remote, O=PI Desktop'
        if ($LASTEXITCODE -ne 0) { throw 'Could not generate signing key.' }
    } else {
        $secret = (Get-Content -LiteralPath $passwordFile -Raw).Trim() | ConvertTo-SecureString
        $env:PI_ANDROID_STORE_PASS = [Net.NetworkCredential]::new('', $secret).Password
    }
    & $apksigner sign --ks $keystore --ks-key-alias pi-remote --ks-pass env:PI_ANDROID_STORE_PASS --key-pass env:PI_ANDROID_STORE_PASS --v4-signing-enabled false --out $apk $unsigned
    if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
} finally {
    $env:PI_ANDROID_STORE_PASS = $old
    if ($secret) { $secret.Dispose() }
}
$verification = & $apksigner verify --verbose --print-certs $apk
if ($LASTEXITCODE -ne 0) { throw 'Release signature validation failed.' }
$verification | Write-Output
if (($verification -join "`n") -notmatch 'Signer #1 certificate SHA-256 digest: ([0-9a-fA-F]{64})') { throw 'Missing APK signer.' }
$certificate = $Matches[1].ToLowerInvariant()
$hash = (Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $filename" | Set-Content -LiteralPath "$apk.sha256" -Encoding ascii
$manifest = [ordered]@{
    packageName = $metadata.applicationId
    versionCode = $artifact.versionCode
    versionName = $artifact.versionName
    minSdk = $metadata.minSdkVersionForDexing
    size = (Get-Item -LiteralPath $apk).Length
    sha256 = $hash
    signerSha256 = $certificate
    notes = $Notes.Trim()
}
[System.IO.File]::WriteAllText((Join-Path $OutputDirectory 'latest.json'), ($manifest | ConvertTo-Json) + "`n", [Text.UTF8Encoding]::new($false))
Write-Output "$apk $hash"
