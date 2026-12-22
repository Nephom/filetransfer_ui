param(
    [ValidateSet("build", "upgrade", "self-upgrade", "help")]
    [string]$Command = "help",
    [ValidateSet("pre", "ga")]
    [string]$VersionChannel,
    [switch]$Interactive,
    [string]$Proxy,
    [switch]$Help
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$DesktopRoot = Join-Path $Root "fileapi_ui"
$WebView2PageUrl = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/"
$WebView2FixedRuntimeAssetRoot = Join-Path $Root "build-assets\webview2"
$WebView2FixedRuntimeDownloadRoot = Join-Path $WebView2FixedRuntimeAssetRoot "downloads"
$WebView2FixedRuntimeExtractRoot = Join-Path $WebView2FixedRuntimeAssetRoot "fixed\x64"
$WebView2FixedRuntimeStagingRoot = Join-Path $DesktopRoot "src-tauri\webview2-fixed-runtime"

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$File,
        [string[]]$Arguments = @()
    )

    & $File @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code $LASTEXITCODE`: $File $($Arguments -join ' ')"
    }
}

function Require-Command {
    param([Parameter(Mandatory = $true)][string]$Name)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found. Install it or ask your administrator to provide it."
    }
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Update-EnvironmentPath {
    # Freshly installed tools (git/node/rustup/...) update the Machine and/or
    # User registry PATH, but the *current* PowerShell process keeps its
    # original $env:Path until something refreshes it. Rebuild it from every
    # scope so newly installed commands are immediately discoverable in this
    # same script run, without dropping whatever the process already had.
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @($machinePath, $userPath, $env:Path) |
        Where-Object { $_ } |
        ForEach-Object { $_ -split ";" } |
        Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $env:Path = ($entries | Select-Object -Unique) -join ";"
}

function Test-NodeVersion {
    if (-not (Get-Command "node" -ErrorAction SilentlyContinue)) { return $false }
    $versionText = (& node --version 2>$null).Trim().TrimStart('v')
    try {
        $nodeVersion = [version]$versionText
        return (($nodeVersion.Major -eq 20 -and $nodeVersion.Minor -ge 19) -or ($nodeVersion.Major -eq 22 -and $nodeVersion.Minor -ge 12) -or $nodeVersion.Major -ge 23)
    }
    catch {
        return $false
    }
}

function Ensure-Node {
    Update-EnvironmentPath
    if (Test-NodeVersion -and (Get-Command "npm.cmd" -ErrorAction SilentlyContinue)) {
        Write-Host "Node.js $(node --version) meets the minimum version (20.19.0, or 22.12.0 and newer)."
        return
    }

    Write-Host "Node.js 20.19.0 or newer (or 22.12.0 or newer) is required; installing Node.js 22 LTS..."
    Install-WingetPackage -Id "OpenJS.NodeJS.LTS"
    Update-EnvironmentPath
    if (-not (Test-NodeVersion) -or -not (Get-Command "npm.cmd" -ErrorAction SilentlyContinue)) {
        throw "Node.js 20.19.0 or newer (or 22.12.0 or newer) with npm is required. Re-run this script after installing Node.js 22 LTS."
    }
    Write-Host "Node.js $(node --version) is ready."
}

function Add-UserPathEntry {
    # Persist a directory onto the *User* PATH environment variable and make
    # it immediately visible to this process. Writing to the Machine scope
    # requires Administrator and is not reliably readable back in the same
    # session either way, so User scope is what actually works here: some
    # winget packages (NASM in particular) install the binary without
    # registering *any* PATH entry, Machine or User, so relying on
    # Update-EnvironmentPath picking up something the installer never wrote
    # does not help -- the directory has to be added explicitly.
    param([Parameter(Mandatory = $true)][string]$Directory)

    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @($userPath -split ";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    if (($entries | Where-Object { $_.TrimEnd('\') -eq $Directory.TrimEnd('\') }).Count -eq 0) {
        $newUserPath = (@($entries) + $Directory) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
        Write-Host "Added '$Directory' to the User PATH environment variable."
    }
    Update-EnvironmentPath
}

function Install-WingetPackage {
    param(
        [Parameter(Mandatory = $true)][string]$Id,
        [string]$Override
    )

    Require-Command "winget"
    Write-Host "Installing Windows build prerequisite: $Id"
    $wingetArgs = @(
        "install", "--id", $Id, "--exact",
        "--accept-source-agreements", "--accept-package-agreements"
    )
    if (-not [string]::IsNullOrWhiteSpace($Proxy)) { $wingetArgs += @("--proxy", $Proxy) }
    if (-not [string]::IsNullOrWhiteSpace($Override)) { $wingetArgs += @("--override", $Override) }
    Invoke-Native "winget" $wingetArgs
    Update-EnvironmentPath
}

function Test-MsvcBuildTools {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path -LiteralPath $vswhere)) { return $false }
    $installationPath = & $vswhere -latest -products * `
        -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
        -property installationPath 2>$null
    return -not [string]::IsNullOrWhiteSpace($installationPath)
}

function Ensure-MsvcBuildTools {
    # Rust cannot link native binaries on Windows without the MSVC linker
    # (link.exe) and Windows SDK, which only ship with Visual Studio /
    # Build Tools. This is the most common "it built on my machine but not
    # on a fresh Windows box" failure for cargo/Tauri builds.
    if (Test-MsvcBuildTools) {
        Write-Host "MSVC C++ Build Tools found."
        return
    }

    Write-Host "MSVC C++ Build Tools not found. Rust/Tauri cannot link native binaries without them."
    Write-Host "Installing Visual Studio Build Tools (C++ workload) via winget. This can take 10-20 minutes..."
    Install-WingetPackage -Id "Microsoft.VisualStudio.2022.BuildTools" `
        -Override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"

    if (-not (Test-MsvcBuildTools)) {
        throw "MSVC C++ Build Tools installation did not complete. Open 'Visual Studio Installer' and add the 'Desktop development with C++' workload manually, then re-run '.\build.ps1 build pre' (or 'ga')."
    }
    Write-Host "MSVC C++ Build Tools are ready."
}

function Get-LatestWebView2FixedRuntime {
    $requestArgs = @{
        Uri = $WebView2PageUrl
        UseBasicParsing = $true
    }
    if (-not [string]::IsNullOrWhiteSpace($Proxy)) { $requestArgs.Proxy = $Proxy }
    $page = Invoke-WebRequest @requestArgs

    $cabPattern = 'https?:[^\s"''<>]+FixedVersionRuntime[^\s"''<>]+x64\.cab'
    $versionPattern = '(?i)FixedVersionRuntime\.(?<version>\d+(?:\.\d+){3})\.x64\.cab'
    $runtimes = @(
        foreach ($match in [regex]::Matches($page.Content, $cabPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
            $url = [System.Net.WebUtility]::HtmlDecode($match.Value)
            $url = [regex]::Replace($url, '\\u002f', '/', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
            if ($url -notmatch $versionPattern) { continue }

            try { $uri = [uri]$url }
            catch { continue }
            if (-not $uri.IsAbsoluteUri) { continue }
            if ($uri.Scheme -ne "https" -or $uri.Host -ne "msedge.sf.dl.delivery.mp.microsoft.com") { continue }

            [pscustomobject]@{
                Version = [version]::Parse($Matches["version"])
                Url = $uri.AbsoluteUri
            }
        }
    )

    if ($runtimes.Count -eq 0) {
        throw "Microsoft's WebView2 page did not expose an x64 Fixed Version CAB URL."
    }

    return $runtimes | Sort-Object -Property Version -Descending | Select-Object -First 1
}

function Ensure-WebView2FixedRuntime {
    New-Item -ItemType Directory -Path $WebView2FixedRuntimeDownloadRoot -Force | Out-Null
    $archives = @(Get-ChildItem -LiteralPath $WebView2FixedRuntimeDownloadRoot -Filter "*FixedVersionRuntime*x64*.cab" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending)

    $latestRuntime = $null
    try {
        $latestRuntime = Get-LatestWebView2FixedRuntime
    }
    catch {
        if ($archives.Count -eq 0) { throw }
        Write-Warning "Could not resolve the current WebView2 runtime from Microsoft's official page. Falling back to a cached archive: $($_.Exception.Message)"
    }

    if ($latestRuntime) {
        $archiveName = [System.IO.Path]::GetFileName(([uri]$latestRuntime.Url).AbsolutePath)
        $archive = Join-Path $WebView2FixedRuntimeDownloadRoot $archiveName
        if (-not (Test-Path -LiteralPath $archive)) {
            Write-Host "No cached WebView2 Fixed Version CAB for $($latestRuntime.Version). Downloading it from Microsoft..."
            $downloadArgs = @{
                Uri = $latestRuntime.Url
                OutFile = $archive
                UseBasicParsing = $true
            }
            if (-not [string]::IsNullOrWhiteSpace($Proxy)) { $downloadArgs.Proxy = $Proxy }
            Invoke-WebRequest @downloadArgs
        }
        else {
            Write-Host "Using cached WebView2 Fixed Version $($latestRuntime.Version) archive: $archive"
        }
    }
    elseif ($archives.Count -gt 0) {
        $archive = $archives[0].FullName
        Write-Warning "Using cached WebView2 Fixed Version archive without confirming its version: $archive"
    }
    else {
        throw "No WebView2 Fixed Version CAB is cached, and the current version could not be resolved from Microsoft's official page."
    }

    if (Test-Path -LiteralPath $WebView2FixedRuntimeExtractRoot) {
        Remove-Item -LiteralPath $WebView2FixedRuntimeExtractRoot -Recurse -Force
    }
    New-Item -ItemType Directory -Path $WebView2FixedRuntimeExtractRoot -Force | Out-Null
    Write-Host "Extracting WebView2 Fixed Version runtime..."
    Invoke-Native "expand.exe" @("-F:*", $archive, $WebView2FixedRuntimeExtractRoot) | Out-Null

    $runtime = Get-ChildItem -LiteralPath $WebView2FixedRuntimeExtractRoot -Filter "msedgewebview2.exe" -File -Recurse -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $runtime) {
        throw "WebView2 Fixed Version archive '$archive' did not contain msedgewebview2.exe."
    }
    Write-Host "WebView2 Fixed Version runtime ready: $($runtime.Directory.FullName)"

    if (Test-Path -LiteralPath $WebView2FixedRuntimeStagingRoot) {
        Remove-Item -LiteralPath $WebView2FixedRuntimeStagingRoot -Recurse -Force
    }
    New-Item -ItemType Directory -Path $WebView2FixedRuntimeStagingRoot -Force | Out-Null
    Copy-Item -Path (Join-Path $runtime.Directory.FullName "*") -Destination $WebView2FixedRuntimeStagingRoot -Recurse -Force | Out-Null
    # Tauri resolves fixedRuntime relative to src-tauri. Keep the source cache
    # outside the installer and never expose the build machine's absolute path.
    return "./webview2-fixed-runtime"
}

function Ensure-RustToolchain {
    if (-not (Get-Command "rustup" -ErrorAction SilentlyContinue)) {
        Write-Host "rustup not found on PATH; assuming an existing Rust toolchain is already configured."
        # We cannot install the target ourselves without rustup, but the
        # build must still fail loudly (rather than silently producing a
        # 32-bit EXE) if the x86_64 target genuinely isn't available.
        Assert-WindowsX64TargetInstalled
        return
    }
    Invoke-Native "rustup" @("default", "stable-x86_64-pc-windows-msvc")
    Invoke-Native "rustup" @("target", "add", "x86_64-pc-windows-msvc")
    Assert-WindowsX64TargetInstalled
}

# Explicit target triple every Windows build must produce. Passed to both
# `cargo check` and `tauri build` below -- relying on the rustup *default*
# toolchain alone (as this script used to) is not enough: if the default
# ever drifts to a 32-bit toolchain (stale machine state, prior manual
# `rustup default stable-i686-...`, a stripped-down CI image, etc.) the
# build silently produces a 32-bit EXE with no error, which is exactly what
# was observed as "nFterm (32bit)" in Task Manager on a real target machine.
$WindowsTarget = "x86_64-pc-windows-msvc"

function Assert-WindowsX64TargetInstalled {
    # `rustc --print target-list` always succeeds; check the *installed*
    # target list instead so a missing target fails the build immediately
    # with a clear message rather than surfacing as an obscure linker error
    # deep inside `cargo build`.
    if (Get-Command "rustup" -ErrorAction SilentlyContinue) {
        $installed = @(rustup target list --installed)
        if ($installed -notcontains $WindowsTarget) {
            throw "Rust target '$WindowsTarget' is not installed. Run 'rustup target add $WindowsTarget' and re-run '.\build.ps1 build pre' (or 'ga')."
        }
        Write-Host "Rust target '$WindowsTarget' is installed."
        return
    }
    # No rustup: best-effort check via `cargo -V`/`rustc --print cfg` isn't
    # reliable for target *installation* state, so just confirm the active
    # toolchain's host is the one we need.
    $hostLine = (rustc -vV) -split "`n" | Where-Object { $_ -match "^host:\s*(.+)$" }
    if ($hostLine -and $hostLine -notmatch [regex]::Escape($WindowsTarget)) {
        throw "Active Rust toolchain host does not match '$WindowsTarget' ($hostLine). Install a Rust toolchain targeting $WindowsTarget before running '.\build.ps1 build pre' (or 'ga')."
    }
}

function Find-NasmExecutable {
    # winget's NASM.NASM package has been observed to install the binary
    # without registering *any* PATH entry (Machine or User), so
    # Get-Command/Update-EnvironmentPath alone cannot find it afterward.
    # Search the locations the official NASM installer and winget's
    # per-user package store actually use.
    $candidates = @(
        (Join-Path $env:ProgramFiles "NASM\nasm.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "NASM\nasm.exe")
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }

    $wingetPackages = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path -LiteralPath $wingetPackages) {
        $found = Get-ChildItem -LiteralPath $wingetPackages -Filter "nasm.exe" -Recurse -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($found) { return $found.FullName }
    }

    return $null
}

function Ensure-Nasm {
    # `russh` (the SSH backend) defaults to the `aws-lc-rs` crypto backend,
    # whose `aws-lc-sys` build script compiles hand-written x86_64 assembly
    # for its optimized primitives on Windows using NASM specifically (not
    # the MSVC assembler `ml64.exe` that ships with the C++ Build Tools).
    # Without it, `cargo check`/`cargo build` fails with "NASM command not
    # found" the moment `aws-lc-sys` builds, even though every other native
    # dependency links fine.
    if (Get-Command "nasm" -ErrorAction SilentlyContinue) {
        Write-Host "NASM found."
        return
    }

    Write-Host "NASM not found. The aws-lc-sys crate (a russh SSH dependency) requires it to build its assembly-optimized crypto routines on Windows."
    Install-WingetPackage -Id "NASM.NASM"

    if (-not (Get-Command "nasm" -ErrorAction SilentlyContinue)) {
        # The winget install may have succeeded without adding NASM to
        # PATH at all. Locate the installed binary ourselves and add its
        # folder to the *User* PATH environment variable (this is the
        # scope that actually persists and takes effect here -- see
        # Add-UserPathEntry).
        $nasmExe = Find-NasmExecutable
        if ($nasmExe) {
            Write-Host "Found NASM at '$nasmExe' but it was not registered on PATH by its installer; adding it now."
            Add-UserPathEntry -Directory (Split-Path -Parent $nasmExe)
        }
    }

    if (-not (Get-Command "nasm" -ErrorAction SilentlyContinue)) {
        throw "NASM installation did not complete. Install it manually from https://www.nasm.us/, add its install folder to your User PATH environment variable (System Properties > Environment Variables > User variables > Path), open a new PowerShell window, then re-run '.\build.ps1 build pre' (or 'ga')."
    }
    Write-Host "NASM is ready."
}

function Ensure-WindowsBuildTools {
    Update-EnvironmentPath

    if (-not (Test-IsAdministrator)) {
        Write-Warning "Not running as Administrator. If Visual Studio Build Tools or WebView2 Runtime need to be installed, re-run this script from an elevated PowerShell session (Run as Administrator) if winget reports permission errors."
    }

    if (-not (Get-Command "git" -ErrorAction SilentlyContinue)) {
        Install-WingetPackage -Id "Git.Git"
    }
    Ensure-Node
    if (-not (Get-Command "cargo" -ErrorAction SilentlyContinue) -or -not (Get-Command "rustc" -ErrorAction SilentlyContinue)) {
        Install-WingetPackage -Id "Rustlang.Rustup"
    }
    Ensure-Nasm

    Ensure-RustToolchain
    Ensure-MsvcBuildTools
    Update-EnvironmentPath
    Write-Host "Windows build prerequisites are ready. WebView2 is provided by the local fixed runtime during packaging."
}

function Set-ProxyEnvironment {
    if ([string]::IsNullOrWhiteSpace($Proxy)) { return }
    if ($Proxy -notmatch '^https?://[^/:]+(:[0-9]+)?/?$') {
        throw "Proxy must use http://host:port or https://host:port."
    }

    $env:http_proxy = $Proxy
    $env:https_proxy = $Proxy
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
    $env:npm_config_proxy = $Proxy
    $env:npm_config_https_proxy = $Proxy
    $env:CARGO_HTTP_PROXY = $Proxy
}

function Install-DesktopDependencies {
    Ensure-WindowsBuildTools
    Require-Command "node"
    Require-Command "npm.cmd"
    Require-Command "cargo"
    Require-Command "rustc"

    Write-Host "Using Node: $(node --version)"
    Write-Host "Using Rust: $(rustc --version)"
    Write-Host "Installing desktop dependencies..."
    Invoke-Native "npm.cmd" @("ci", "--ignore-scripts", "--include=optional", "--prefix", $DesktopRoot)
    Invoke-Native "npm.cmd" @("rebuild", "--foreground-scripts", "--prefix", $DesktopRoot)

    # Fail fast with a clear message here if `npm ci` did not actually
    # leave every declared dependency resolvable (stale/corrupted npm
    # cache, network drop mid-install, package.json/package-lock.json
    # drift, etc.) instead of surfacing as a confusing "Cannot find
    # module" deep inside `tsc`/`vite build` later on. Mirrors build.sh's
    # install_desktop_node_dependencies() safety net.
    #
    # This is written to a temp .js file (like the Tauri config override
    # in Build-Desktop below) instead of passed inline via `node -e`:
    # PowerShell's native-command argument marshalling has been observed
    # to strip the embedded double quotes out of an `-e` string entirely
    # (`require("./package.json")` arrives at node as `require(./package.json)`,
    # a syntax error) -- the same class of quoting problem already
    # documented for npm.cmd/cmd.exe elsewhere in this file, just hitting
    # node.exe directly here. The directory is passed as a plain argv
    # entry and resolved with `paths` so it works regardless of the
    # process's current directory.
    $resolveCheckPath = Join-Path ([IO.Path]::GetTempPath()) ("filetransfer-desktop-deps-check-{0}.js" -f [Guid]::NewGuid())
    Set-Content -LiteralPath $resolveCheckPath -Encoding ascii -Value @'
const path = require("path");
const dir = process.argv[2];
const pkg = require(path.join(dir, "package.json"));
for (const name of Object.keys(pkg.dependencies)) require.resolve(name, { paths: [dir] });
'@
    try {
        Invoke-Native "node" @($resolveCheckPath, $DesktopRoot)
    }
    finally {
        Remove-Item -LiteralPath $resolveCheckPath -Force -ErrorAction SilentlyContinue
    }
}

function Install-ServerDependencies {
    Write-Host "Installing and verifying server/browser dependencies..."
    Invoke-Native "npm.cmd" @("ci", "--ignore-scripts", "--include=optional", "--include=dev", "--prefix", $Root)
    Invoke-Native "node" @((Join-Path $Root "scripts\prepare-sqlite3.js"))
    Invoke-Native "npm.cmd" @("rebuild", "--foreground-scripts", "--prefix", $Root)
    Invoke-Native "npm.cmd" @("run", "check:native", "--prefix", $Root)

    $resolveCheckPath = Join-Path ([IO.Path]::GetTempPath()) ("filetransfer-server-deps-check-{0}.js" -f [Guid]::NewGuid())
    Set-Content -LiteralPath $resolveCheckPath -Encoding ascii -Value @'
const path = require("path");
const root = process.argv[2];
for (const name of ["bcrypt", "sqlite3", "ssh2", "ws", "esbuild"]) {
    require.resolve(name, { paths: [root] });
}
'@
    try {
        Invoke-Native "node" @($resolveCheckPath, $Root)
    }
    finally {
        Remove-Item -LiteralPath $resolveCheckPath -Force -ErrorAction SilentlyContinue
    }

    Invoke-Native "npm.cmd" @("run", "build:browser", "--prefix", $Root)
    Invoke-Native "npm.cmd" @("run", "check:browser", "--prefix", $Root)
}

function Test-DesktopChecks {
    $checksRoot = Join-Path $DesktopRoot "checks"
    $testFiles = @(Get-ChildItem -LiteralPath $checksRoot -Filter "*.test.js" -File |
        Select-Object -ExpandProperty FullName)
    if ($testFiles.Count -eq 0) {
        throw "No desktop test files were found under '$checksRoot'."
    }

    # Desktop checks load the TypeScript toolchain and native UI dependencies
    # installed by Install-DesktopDependencies. Keep them separate from the
    # server test gate used by build.sh.
    Invoke-Native "node" (@("--test", "--test-concurrency=1") + $testFiles)
}

function Get-AppVersion {
    return (Get-Content -LiteralPath (Join-Path $Root "VERSION") -Raw).Trim()
}

function Get-JsonVersion {
    param([Parameter(Mandatory = $true)][string]$Path)

    # Use Node's JSON parser instead of Windows PowerShell's ConvertFrom-Json.
    # The latter can reject valid npm lockfiles on older Windows PowerShell
    # releases with a misleading error about an invalid property name.
    $value = & node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version" $Path
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($value)) {
        throw "Unable to read version from JSON file '$Path'."
    }
    return ($value | Out-String).Trim()
}

function Assert-ProjectVersionConsistency {
    $expected = Get-AppVersion
    $versionFiles = @(
        (Join-Path $Root "package.json"),
        (Join-Path $Root "package-lock.json"),
        (Join-Path $DesktopRoot "package.json"),
        (Join-Path $DesktopRoot "package-lock.json")
    )
    $mismatches = @()

    foreach ($path in $versionFiles) {
        $actual = Get-JsonVersion -Path $path
        if ($actual -ne $expected) {
            $mismatches += "$path = $actual"
        }
    }

    $cargoPath = Join-Path $DesktopRoot "src-tauri\Cargo.toml"
    $cargoVersion = Select-String -LiteralPath $cargoPath -Pattern '^version\s*=\s*"([^"]+)"' |
        Select-Object -First 1
    if (-not $cargoVersion -or $cargoVersion.Matches[0].Groups[1].Value -ne $expected) {
        $actual = if ($cargoVersion) { $cargoVersion.Matches[0].Groups[1].Value } else { "missing" }
        $mismatches += "$cargoPath = $actual"
    }

    $cargoLockPath = Join-Path $DesktopRoot "src-tauri\Cargo.lock"
    $cargoLockText = Get-Content -LiteralPath $cargoLockPath -Raw
    $cargoLockVersion = [regex]::Match($cargoLockText, '(?ms)name\s*=\s*"nFterm"\s*\r?\nversion\s*=\s*"([^"]+)"')
    if (-not $cargoLockVersion.Success -or $cargoLockVersion.Groups[1].Value -ne $expected) {
        $actual = if ($cargoLockVersion.Success) { $cargoLockVersion.Groups[1].Value } else { "missing" }
        $mismatches += "$cargoLockPath (nFterm) = $actual"
    }

    $tauriConfigPath = Join-Path $DesktopRoot "src-tauri\tauri.conf.json"
    $tauriVersion = Get-JsonVersion -Path $tauriConfigPath
    if ($tauriVersion -ne $expected) {
        $mismatches += "$tauriConfigPath = $tauriVersion"
    }

    if ($mismatches.Count -gt 0) {
        throw "Version metadata does not match VERSION ($expected):`n - $($mismatches -join "`n - ")"
    }
    Write-Host "Version metadata is synchronized at $expected."
}

function Get-AppVersionInfo {
    param([Parameter(Mandatory = $true)][ValidateSet("pre", "ga")][string]$Channel)

    $env:APP_VERSION_CHANNEL = $Channel
    # Mirrors build.sh's application_version()/application_version_display():
    # derive the release-metadata version (VERSION + RELEASE_DATE + current
    # commit) once via scripts/version.js, so the Windows desktop build gets
    # the selected "VERSION-precommit" or "VERSION" identity with RELEASE_DATE as the WebUI
    # and the Linux/Mac Tauri build instead of drifting from whatever was
    # last hand-typed into fileapi_ui's own package.json/Cargo.toml/tauri.conf.json.
    $versionScript = Join-Path $Root "scripts\version.js"
    return [pscustomobject]@{
        baseVersion = (& node -p "require(process.argv[1]).getVersion().baseVersion" $versionScript | Out-String).Trim()
        commit = (& node -p "require(process.argv[1]).getVersion().commit" $versionScript | Out-String).Trim()
        releaseDate = (& node -p "require(process.argv[1]).getVersion().releaseDate" $versionScript | Out-String).Trim()
        version = (& node -p "require(process.argv[1]).getVersion().version" $versionScript | Out-String).Trim()
        display = (& node -p "require(process.argv[1]).getVersion().display" $versionScript | Out-String).Trim()
    }
}

function Get-PEMachineType {
    # Reads the PE header "machine type" field directly from the EXE bytes
    # (offset to the PE header is at 0x3C, then the machine type is the
    # first 2 bytes right after the "PE\0\0" signature) so the build can
    # verify the actual architecture of what it just produced instead of
    # trusting the target triple alone -- this is the same check Task
    # Manager's "(32bit)" suffix is ultimately derived from.
    param([Parameter(Mandatory = $true)][string]$Path)

    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $reader = New-Object System.IO.BinaryReader($stream)
        $stream.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
        $peOffset = $reader.ReadInt32()
        $stream.Seek($peOffset + 4, [System.IO.SeekOrigin]::Begin) | Out-Null
        $machine = $reader.ReadUInt16()
        switch ($machine) {
            0x8664 { return "x64" }
            0x14c { return "x86" }
            0xAA64 { return "arm64" }
            default { return "0x{0:X}" -f $machine }
        }
    }
    finally {
        $stream.Dispose()
    }
}

function Build-Desktop {
    param([Parameter(Mandatory = $true)][ValidateSet("pre", "ga")][string]$Channel)

    $env:APP_VERSION_CHANNEL = $Channel
    Write-Host "Building nFterm v$(Get-AppVersion) for Windows ($Channel)..."
    Assert-ProjectVersionConsistency
    Install-DesktopDependencies
    Install-ServerDependencies
    $versionInfo = Get-AppVersionInfo -Channel $Channel
    Write-Host "Desktop build identity: $($versionInfo.display)"
    Write-Host "Target triple: $WindowsTarget"
    $env:VITE_APP_VERSION = $versionInfo.version
    $env:VITE_APP_VERSION_DISPLAY = $versionInfo.display
    Write-Host "Resolving locked Windows Rust dependencies..."
    Push-Location (Join-Path $DesktopRoot "src-tauri")
    try { Invoke-Native "cargo" @("fetch", "--locked", "--target", $WindowsTarget) }
    finally { Pop-Location }
    Invoke-Native "npm.cmd" @("run", "build", "--prefix", $DesktopRoot)
    $webview2RuntimePath = Ensure-WebView2FixedRuntime
    try {
        Push-Location (Join-Path $DesktopRoot "src-tauri")
        try { Invoke-Native "cargo" @("check", "--locked", "--target", $WindowsTarget) }
        finally { Pop-Location }

    # With an explicit `--target`, Cargo/Tauri place output under
    # target\<triple>\release instead of target\release. Report against
    # that path so this build never accidentally picks up a stale artifact
    # left behind by an older, non-targeted (potentially 32-bit) build.
    $releaseDir = Join-Path $DesktopRoot "src-tauri\target\$WindowsTarget\release"
    $nsisDir = Join-Path $releaseDir "bundle\nsis"
    if (Test-Path -LiteralPath $nsisDir) {
        Remove-Item -LiteralPath $nsisDir -Recurse -Force
    }

    # Older builds of this script (before target was pinned) produced
    # output straight under target\release, which may still hold a 32-bit
    # EXE/installer. Purge it so it can never be mistaken for this build's
    # result if someone looks in the "wrong" (legacy) folder afterward.
    $legacyReleaseDir = Join-Path $DesktopRoot "src-tauri\target\release"
    $legacyNsisDir = Join-Path $legacyReleaseDir "bundle\nsis"
    if (Test-Path -LiteralPath $legacyNsisDir) {
        Write-Host "Removing stale non-targeted build output at $legacyNsisDir"
        Remove-Item -LiteralPath $legacyNsisDir -Recurse -Force
    }
    $legacyExe = Join-Path $legacyReleaseDir "nFterm.exe"
    if (Test-Path -LiteralPath $legacyExe) {
        Write-Host "Removing stale non-targeted build output at $legacyExe"
        Remove-Item -LiteralPath $legacyExe -Force
    }

    # Passing the version override as an inline JSON string (e.g.
    # --config "{`"version`":`"...`"}") reliably fails on Windows with
    # "failed to parse config as JSON": npm.cmd is a batch file, so
    # PowerShell's `&` call operator has to re-marshal every argument through
    # cmd.exe before node/the Tauri CLI ever see it, and cmd.exe's own
    # quoting rules mangle the embedded double quotes along the way (this is
    # a long-standing PowerShell/cmd.exe interop issue, not something Tauri
    # itself does wrong). `tauri build --config` also accepts a *path* to a
    # JSON file, which never has to survive that extra quoting layer, so
    # write the override to a temp file instead of trying to out-escape it.
    $tauriConfigOverride = [ordered]@{
        version = $versionInfo.version
        bundle = [ordered]@{
            windows = [ordered]@{
                webviewInstallMode = [ordered]@{
                    type = "fixedRuntime"
                    path = $webview2RuntimePath
                }
            }
        }
    } | ConvertTo-Json -Compress -Depth 6
    $tauriConfigPath = Join-Path (Join-Path $DesktopRoot "src-tauri") "nfterm-tauri-config-$([guid]::NewGuid().ToString('N')).json"
    Set-Content -LiteralPath $tauriConfigPath -Value $tauriConfigOverride -Encoding ascii -NoNewline
    try {
        Invoke-Native "npm.cmd" @("run", "tauri", "build", "--prefix", $DesktopRoot, "--", "--target", $WindowsTarget, "--bundles", "nsis", "--config", $tauriConfigPath)
    }
    finally {
        Remove-Item -LiteralPath $tauriConfigPath -ErrorAction SilentlyContinue
    }

    # Report whatever Tauri actually produced instead of guessing the
    # installer filename, but require it to actually contain the version we
    # just told Tauri to build (rather than trusting file ordering/mtime):
    # that is the only way to guarantee this message never reports a
    # different build's installer as this build's result.
    $exePath = Join-Path $releaseDir "nFterm.exe"
    if (Test-Path -LiteralPath $exePath) {
        $machineType = Get-PEMachineType -Path $exePath
        if ($machineType -ne "x64") {
            throw "Built EXE at $exePath is '$machineType', not x64. This must never ship -- check for a stale/incorrect Rust target or toolchain."
        }
        Write-Host "Portable EXE: $exePath (PE machine type: $machineType)"
    }
    else {
        Write-Warning "Expected EXE not found at $exePath"
    }

    $installer = Get-ChildItem -LiteralPath $nsisDir -Filter "*_$($versionInfo.version)_*-setup.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if ($installer) {
        Write-Host "NSIS package: $($installer.FullName)"
    }
    else {
        $anyInstaller = Get-ChildItem -LiteralPath $nsisDir -Filter "*-setup.exe" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1
        if ($anyInstaller) {
            Write-Warning "NSIS installer under $nsisDir does not match the built version ($($versionInfo.version)); found '$($anyInstaller.Name)' instead. Not reporting it as the build result."
        }
        else {
            Write-Warning "NSIS installer not found under $nsisDir"
        }
    }
    }
    finally {
        Remove-Item -LiteralPath $WebView2FixedRuntimeStagingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Upgrade-Checkout {
    Require-Command "git"
    $status = @(git -C $Root status --porcelain --untracked-files=all)
    if ($status.Count -gt 0) {
        throw "Refusing to upgrade a working tree with uncommitted changes. Keep .env and src/config.ini ignored, but commit or stash tracked changes first."
    }

    Invoke-Native "git" @("-C", $Root, "fetch", "origin")
    $upstream = (git -C $Root rev-parse --abbrev-ref '@{u}').Trim()
    if ([string]::IsNullOrWhiteSpace($upstream)) { throw "Unable to determine the upstream branch." }
    $versionRef = $upstream + ":VERSION"
    $targetVersion = (git -C $Root show $versionRef 2>$null).Trim()
    Write-Host "Upstream application version: $targetVersion"
    Invoke-Native "git" @("-C", $Root, "merge", "--ff-only", $upstream)

    $upgradeTool = Join-Path $Root "upgrade_tools\config-upgrade.js"
    if (Test-Path -LiteralPath (Join-Path $Root "src\config.ini")) {
        $upgradeArgs = @($upgradeTool, "--target-version", $targetVersion)
        if (-not $Interactive) { $upgradeArgs += "--non-interactive" }
        Invoke-Native "node" $upgradeArgs
    }
    Install-DesktopDependencies
    Test-DesktopChecks
    Write-Host "Upgrade complete. The server install/setup lifecycle remains available through build.sh."
}

function Test-PowerShellSyntax {
    param([Parameter(Mandatory = $true)][string]$Path)

    $tokens = $null
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors.Count -gt 0) {
        throw "PowerShell syntax validation failed for $Path`: $($errors -join '; ')"
    }
}

function Self-UpgradeScript {
    Require-Command "git"
    $upstream = (git -C $Root rev-parse --abbrev-ref '@{u}').Trim()
    if ([string]::IsNullOrWhiteSpace($upstream)) { throw "Unable to determine the upstream branch." }
    Invoke-Native "git" @("-C", $Root, "fetch", "origin")

    $temporary = Join-Path ([IO.Path]::GetTempPath()) ("filetransfer-build-{0}.ps1" -f [Guid]::NewGuid())
    try {
        $scriptRef = $upstream + ":build.ps1"
        git -C $Root show $scriptRef | Set-Content -LiteralPath $temporary -Encoding UTF8
        if ($LASTEXITCODE -ne 0) { throw "Unable to read build.ps1 from $upstream." }
        Test-PowerShellSyntax $temporary
        Copy-Item -LiteralPath $temporary -Destination (Join-Path $Root "build.ps1") -Force
        Write-Host "build.ps1 updated from $upstream."
    }
    finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
}

function Show-Help {
    @"
Usage: .\build.ps1 build <pre|ga> [-Proxy URL]
       .\build.ps1 <upgrade|self-upgrade|help> [-Interactive] [-Proxy URL]

Options:
  -Help       Show this help and exit.
  -Proxy URL  Use a temporary HTTP/HTTPS proxy for prerequisite and runtime downloads.
  -Interactive
              Allow interactive server configuration during 'upgrade'.

build pre Build the Windows package as a prerelease with commit hash.
build ga  Build the Windows package as a release without commit hash.
         Check/install Windows build tools (Git, Node.js, Rust, and MSVC C++
         Build Tools), validate the WebView2 Fixed Version runtime, and build
         the desktop Tauri package.
upgrade  Fast-forward the checkout and update desktop dependencies.
self-upgrade Update this PowerShell build script from the tracked upstream branch.

This script is for the build machine. It may use winget to install missing
build tools (some, like Visual Studio Build Tools, may require an elevated
/ Administrator PowerShell session). End users only receive the generated
portable EXE / NSIS installer.
"@
}

Set-ProxyEnvironment
if ($Help) { Show-Help; exit 0 }
if ($Command -eq "build" -and [string]::IsNullOrWhiteSpace($VersionChannel)) {
    throw "The build command requires a version channel: pre or ga."
}
if ($Command -ne "build" -and -not [string]::IsNullOrWhiteSpace($VersionChannel)) {
    throw "A version channel is only valid with the build command."
}
switch ($Command) {
    "build" { Build-Desktop -Channel $VersionChannel }
    "upgrade" { Upgrade-Checkout }
    "self-upgrade" { Self-UpgradeScript }
    default { Show-Help }
}
