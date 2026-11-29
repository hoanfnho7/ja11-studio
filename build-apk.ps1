Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$jbrHome = "C:\Program Files\Android\Android Studio\jbr"
$jbrBin  = "$jbrHome\bin"
$sdkRoot = "$env:LOCALAPPDATA\Android\Sdk"
$androidJar = "$sdkRoot\platforms\android-37.0\android.jar"
$buildTools = "$sdkRoot\build-tools\36.0.0"

$env:JAVA_HOME = $jbrHome
$env:PATH = "$jbrBin;$env:PATH"

# Load optional local gitignored signing config (android\keystore.local.ps1)
$localSigningCfg = Join-Path $root "android\keystore.local.ps1"
if (Test-Path $localSigningCfg) {
    . $localSigningCfg
}

# Read versionName directly from AndroidManifest.xml so filenames never go out of sync
[xml]$manifestXml = Get-Content (Join-Path $root "android\app\src\main\AndroidManifest.xml")
$versionName = $manifestXml.manifest.GetAttribute("versionName", "http://schemas.android.com/apk/res/android")
if (-not $versionName) { $versionName = "3.2.6" }

# Remove obsolete WebView bridge if still present
$legacyBridge = Join-Path $root "android\app\src\main\java\com\ja11studio\app\Ja11UsbBridge.java"
if (Test-Path $legacyBridge) {
    Remove-Item -Force $legacyBridge
}

$buildDir = Join-Path $root "android\build"
if (Test-Path $buildDir) {
    Remove-Item -Recurse -Force $buildDir
}
New-Item -ItemType Directory -Force -Path "$buildDir\gen" | Out-Null
New-Item -ItemType Directory -Force -Path "$buildDir\classes" | Out-Null
New-Item -ItemType Directory -Force -Path "$buildDir\dex" | Out-Null

$releaseDir = Join-Path $root "release"
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null

Write-Host "[1/6] Compiling & linking Pure Native Android resources (aapt2)..."
& "$buildTools\aapt2.exe" compile --dir "$root\android\app\src\main\res" -o "$buildDir\res.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

& "$buildTools\aapt2.exe" link `
    -o "$buildDir\unaligned.apk" `
    -I "$androidJar" `
    --manifest "$root\android\app\src\main\AndroidManifest.xml" `
    --java "$buildDir\gen" `
    -R "$buildDir\res.zip" `
    --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[2/6] Compiling 100% Pure Native Android UI, DSP & USB-C HID Engine (javac --release 17)..."
$javaFiles = Get-ChildItem -Recurse "$buildDir\gen", "$root\android\app\src\main\java" -Filter *.java | ForEach-Object { $_.FullName }
& "$jbrBin\javac.exe" --release 17 -encoding UTF-8 -Xlint:unchecked -cp "$androidJar" -d "$buildDir\classes" $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "[3/6] Converting bytecode to Dalvik Executable DEX (d8 --min-api 26)..."
$classFiles = Get-ChildItem -Recurse "$buildDir\classes" -Filter *.class | ForEach-Object { $_.FullName }
& "$buildTools\d8.bat" --lib "$androidJar" --min-api 26 --output "$buildDir\dex" $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

Write-Host "[4/6] Packaging pure native classes.dex into APK..."
$apkZipPath = "$buildDir\unaligned.apk"
$zip = [System.IO.Compression.ZipFile]::Open($apkZipPath, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip,
        "$buildDir\dex\classes.dex",
        "classes.dex",
        [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
} finally {
    $zip.Dispose()
}

Write-Host "[5/6] Aligning APK on 4-byte boundary (zipalign)..."
& "$buildTools\zipalign.exe" -f -p 4 "$buildDir\unaligned.apk" "$buildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] Signing & verifying JA11-Studio-v$versionName.apk (APK Signature Scheme v2 + v3)..."

$keystore = if ($env:JA11_KEYSTORE_PATH) { $env:JA11_KEYSTORE_PATH } else { "$env:USERPROFILE\AndroidKeystores\hoanfnho7-release.jks" }
if (-not (Test-Path $keystore)) {
    throw "Keystore not found at '$keystore'. Set JA11_KEYSTORE_PATH or create android\keystore.local.ps1 (see android\keystore.local.example.ps1)."
}

$keyAlias = $env:JA11_KEY_ALIAS
$ksPass   = $env:JA11_KEYSTORE_PASS
$keyPass  = $env:JA11_KEY_PASS

if (-not $ksPass) {
    $sec = Read-Host "Enter Keystore password for $(Split-Path -Leaf $keystore)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $ksPass = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if (-not $keyPass) {
    $keyPass = $ksPass
}

$outApk    = Join-Path $releaseDir "JA11-Studio-v$versionName.apk"
$latestApk = Join-Path $releaseDir "JA11-Studio-latest.apk"

$signArgs = @(
    "sign",
    "--ks", $keystore,
    "--ks-pass", "env:JA11_KS_PASS_TMP",
    "--key-pass", "env:JA11_KEY_PASS_TMP",
    "--out", $outApk
)
if ($keyAlias) {
    $signArgs += @("--ks-key-alias", $keyAlias)
}
$signArgs += "$buildDir\aligned.apk"

$env:JA11_KS_PASS_TMP  = $ksPass
$env:JA11_KEY_PASS_TMP = $keyPass
try {
    & "$buildTools\apksigner.bat" @signArgs
    if ($LASTEXITCODE -ne 0) { throw "apksigner sign failed (check keystore password / alias)" }
} finally {
    Remove-Item Env:\JA11_KS_PASS_TMP -ErrorAction SilentlyContinue
    Remove-Item Env:\JA11_KEY_PASS_TMP -ErrorAction SilentlyContinue
}

& "$buildTools\apksigner.bat" verify --verbose $outApk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

Copy-Item -Force $outApk $latestApk
$apkInfo = Get-Item $outApk
Write-Host ("SUCCESS! Built Pure Native APK: {0} & {1} ({2:N1} KB)" -f $apkInfo.FullName, $latestApk, ($apkInfo.Length / 1KB))
