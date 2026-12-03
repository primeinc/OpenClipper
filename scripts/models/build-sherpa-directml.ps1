# Builds sherpa-onnx v1.13.4 with DirectML for linking via SHERPA_ONNX_LIB_DIR.
# Requires: Visual Studio 2022, Windows 10 SDK, CMake, Git.
$ErrorActionPreference = "Stop"

$Version = "1.13.4"
$Revision = "142807252687d81b40d6315f23470a1512a00de3"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$OutputRoot = Join-Path $RepoRoot "third_party\sherpa-onnx-directml"
$SourceDir = Join-Path $OutputRoot "sherpa-onnx"
$BuildDir = Join-Path $OutputRoot "build"
$InstallDir = Join-Path $OutputRoot "install"
$PatchFile = Join-Path $RepoRoot "scripts\models\patches\sherpa-onnx-directml-adapter.patch"

$BuildPatchFile = Join-Path $RepoRoot "scripts\models\patches\sherpa-onnx-windows-build.patch"

# Windows PowerShell 5.1 does not turn failed native processes into terminating errors.
function Invoke-Native {
    param([string]$Command, [string[]]$Arguments)
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE" }
}

function Ensure-SherpaSource {
    if (-not (Test-Path $SourceDir)) {
        # The upstream tree contains unused Go example symlinks to absolute paths.
        Invoke-Native git @("-c", "core.symlinks=false", "clone", "--depth", "1", "--branch", "v$Version", "https://github.com/k2-fsa/sherpa-onnx.git", "$SourceDir")
    }
    Push-Location $SourceDir
    try {
        Invoke-Native git @("config", "core.symlinks", "false")
        Invoke-Native git @("fetch", "--depth", "1", "origin", "refs/tags/v$Version")
        if ((git rev-parse FETCH_HEAD).Trim() -ne $Revision) { throw "Unexpected sherpa-onnx tag revision" }
        if (Select-String -Path "sherpa-onnx\csrc\session.cc" -SimpleMatch "OPEN_CLIPPER_DIRECTML_DEVICE_ID" -Quiet) {
            Invoke-Native git @("apply", "--reverse", "$PatchFile")
        }
        if (Select-String -Path "CMakeLists.txt" -SimpleMatch "SHERPA_ONNX_DIRECTML_SDK_LINKS" -Quiet) {
            Invoke-Native git @("apply", "--reverse", "$BuildPatchFile")
        }
        # Do not overwrite unrelated local edits.
        Invoke-Native git @("diff", "--quiet", "HEAD", "--")
        Invoke-Native git @("checkout", "--detach", "$Revision")
        if ((git rev-parse HEAD).Trim() -ne $Revision) { throw "Unexpected sherpa-onnx source revision" }
    } finally {
        Pop-Location
    }
}

function Apply-OpenClipperDirectMlPatch {
    Push-Location $SourceDir
    try {
        foreach ($Patch in @($PatchFile, $BuildPatchFile)) {
            if (-not (Test-Path $Patch -PathType Leaf)) { throw "Missing DirectML patch: $Patch" }
            Invoke-Native git @("apply", "--check", "$Patch")
            Invoke-Native git @("apply", "$Patch")
        }
    } finally {
        Pop-Location
    }
}

Write-Host "Building sherpa-onnx v$Version with DirectML..."
Write-Host "Output: $InstallDir"

Ensure-SherpaSource
Apply-OpenClipperDirectMlPatch
New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null

Push-Location $BuildDir
try {
    cmake -A x64 `
        -DSHERPA_ONNX_ENABLE_DIRECTML=ON `
        -DBUILD_SHARED_LIBS=ON `
        -DSHERPA_ONNX_USE_STATIC_CRT=ON `
        -DCMAKE_BUILD_TYPE=Release `
        -DSHERPA_ONNX_ENABLE_TTS=OFF `
        -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF `
        -DCMAKE_INSTALL_PREFIX="$InstallDir" `
        $SourceDir
    if ($LASTEXITCODE -ne 0) { throw "CMake configure failed with exit code $LASTEXITCODE" }

    Invoke-Native cmake @("--build", ".", "--config", "Release")
    Invoke-Native cmake @("--install", ".", "--config", "Release")
} finally {
    Pop-Location
}

$LibDir = Join-Path $InstallDir "lib"
if (-not (Test-Path (Join-Path $LibDir "sherpa-onnx-c-api.lib"))) {
    throw "Build finished but sherpa-onnx-c-api.lib not found in $LibDir"
}

$CargoConfig = Join-Path $RepoRoot "src-tauri\.cargo\config.toml"
$LibDirEntry = 'SHERPA_ONNX_LIB_DIR = { value = "../third_party/sherpa-onnx-directml/install/lib", relative = true }'
$ConfigText = Get-Content $CargoConfig -Raw
if ($ConfigText -notmatch 'SHERPA_ONNX_LIB_DIR') {
    $ConfigText = $ConfigText.TrimEnd() + "`n# Added by npm run sherpa:directml`n$LibDirEntry`n"
    Set-Content -Path $CargoConfig -Value $ConfigText -NoNewline
    Write-Host "Updated $CargoConfig with SHERPA_ONNX_LIB_DIR"
}

Write-Host ""
Write-Host "Done. DirectML libs installed to:"
Write-Host "  $LibDir"
Write-Host ""
Write-Host "Rebuild the app: cargo clean (in src-tauri) then npm run tauri:dev"
