<#
.SYNOPSIS
    构建适用于 Windows (x86_64) 的便携式嵌入式 Python 3.12 运行时及后端依赖目录
.DESCRIPTION
    兼容 Windows PowerShell 5.1：
    1. 下载并缓存官方 Python 3.12 Windows embeddable (amd64) 压缩包
    2. 解压至 OutputDir，并修改 python312._pth 启用 import site、Lib\site-packages 与 ..\server
    3. 使用 uv (或回退至 py -3.12 -m pip) 将 server/requirements.txt 安装至 Lib\site-packages
    4. 默认复制纯净 server/ 源码至 src-tauri/resources/server（排除 data/、__pycache__/、*.secret、.credentials.json、.auth_secret、test_*.py）
    5. 执行导入冒烟测试验证所有核心依赖可用
#>
[CmdletBinding()]
param(
    [string]$OutputDir = "",
    [string]$PythonVersion = "3.12.8",
    [string]$ServerOutputDir = "",
    [string]$ExpectedSha256 = "",
    [switch]$SkipServerCopy,
    [switch]$SkipSmokeTest
)

# 官方 python.org embed zip SHA-256 白名单（如无对应版本哈希则跳过，或通过 -ExpectedSha256 指定）
$KnownSha256Map = @{
    "3.12.8" = "8D3F33BE9EB810F23C102F08475AF2854E50484B8E4E06275E937BE61CE3D2FB"
}

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir

function Resolve-TargetPath {
    param(
        [string]$RawPath,
        [string]$DefaultRelativeToRepo
    )
    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        return [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $DefaultRelativeToRepo))
    }
    if ([System.IO.Path]::IsPathRooted($RawPath)) {
        return [System.IO.Path]::GetFullPath($RawPath)
    }
    return [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $RawPath))
}

$ResolvedOutputDir = Resolve-TargetPath -RawPath $OutputDir -DefaultRelativeToRepo "src-tauri\resources\python-runtime"
$ResolvedServerDir = Resolve-TargetPath -RawPath $ServerOutputDir -DefaultRelativeToRepo "src-tauri\resources\server"
$ServerSourceDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot "server"))
$RequirementsPath = Join-Path $ServerSourceDir "requirements.txt"

if (-not (Test-Path -LiteralPath $RequirementsPath)) {
    throw "未找到依赖清单: $RequirementsPath"
}

$VersionParts = $PythonVersion.Split(".")
if ($VersionParts.Count -lt 2) {
    throw "无效的 PythonVersion 格式: $PythonVersion（示例: 3.12.8）"
}
$PyMajorMinorDot = "$($VersionParts[0]).$($VersionParts[1])"
$PyMajorMinorNoDot = "$($VersionParts[0])$($VersionParts[1])"

$ZipFileName = "python-$PythonVersion-embed-amd64.zip"
$DownloadUrl = "https://www.python.org/ftp/python/$PythonVersion/$ZipFileName"
$CacheDir = Join-Path ([System.IO.Path]::GetTempPath()) "scu-urp-python-cache"
$CachedZipPath = Join-Path $CacheDir $ZipFileName

if (-not (Test-Path -LiteralPath $CacheDir)) {
    New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null
}

$ResolvedExpectedHash = $ExpectedSha256.Trim().ToUpperInvariant()
if ([string]::IsNullOrWhiteSpace($ResolvedExpectedHash) -and $KnownSha256Map.ContainsKey($PythonVersion)) {
    $ResolvedExpectedHash = $KnownSha256Map[$PythonVersion]
}

$NeedDownload = $true
if (Test-Path -LiteralPath $CachedZipPath) {
    $CachedItem = Get-Item -LiteralPath $CachedZipPath
    $HashOk = $true
    if (-not [string]::IsNullOrWhiteSpace($ResolvedExpectedHash)) {
        $ActualHash = (Get-FileHash -LiteralPath $CachedZipPath -Algorithm SHA256).Hash.ToUpperInvariant()
        if ($ActualHash -ne $ResolvedExpectedHash) {
            Write-Host "[package-python] 缓存安装包 SHA-256 不匹配 (actual=$ActualHash)，将重新下载..."
            $HashOk = $false
        }
    }
    if ($CachedItem.Length -gt 1048576 -and $HashOk) {
        $NeedDownload = $false
        Write-Host "[package-python] 使用缓存的嵌入式 Python 安装包: $CachedZipPath"
    }
    else {
        Remove-Item -LiteralPath $CachedZipPath -Force
    }
}

if ($NeedDownload) {
    Write-Host "[package-python] 正在下载 $DownloadUrl ..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $TempZipPath = "$CachedZipPath.tmp"
    if (Test-Path -LiteralPath $TempZipPath) {
        Remove-Item -LiteralPath $TempZipPath -Force
    }
    $PrevProgress = $ProgressPreference
    try {
        $ProgressPreference = "SilentlyContinue"
        Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempZipPath -UseBasicParsing
    }
    finally {
        $ProgressPreference = $PrevProgress
    }
    if (-not (Test-Path -LiteralPath $TempZipPath)) {
        throw "下载失败，未生成文件: $TempZipPath"
    }
    Move-Item -LiteralPath $TempZipPath -Destination $CachedZipPath -Force
    if (-not [string]::IsNullOrWhiteSpace($ResolvedExpectedHash)) {
        $ActualHash = (Get-FileHash -LiteralPath $CachedZipPath -Algorithm SHA256).Hash.ToUpperInvariant()
        if ($ActualHash -ne $ResolvedExpectedHash) {
            Remove-Item -LiteralPath $CachedZipPath -Force -ErrorAction SilentlyContinue
            throw "下载的嵌入式 Python SHA-256 校验失败: expected=$ResolvedExpectedHash actual=$ActualHash"
        }
    }
    Write-Host "[package-python] 下载完成并已缓存至: $CachedZipPath"
}

Write-Host "[package-python] 正在解压至: $ResolvedOutputDir"
if (Test-Path -LiteralPath $ResolvedOutputDir) {
    $RunningProcs = @(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($ResolvedOutputDir, [System.StringComparison]::OrdinalIgnoreCase) })
    if ($RunningProcs.Count -gt 0) {
        $Pids = ($RunningProcs | ForEach-Object { $_.ProcessId }) -join ", "
        throw "检测到目标运行时目录正被存活进程占用 (PID: $Pids)，请先退出相关进程后再重新打包。"
    }
    Remove-Item -LiteralPath $ResolvedOutputDir -Recurse -Force
}
New-Item -ItemType Directory -Path $ResolvedOutputDir -Force | Out-Null

$PrevProgress = $ProgressPreference
try {
    $ProgressPreference = "SilentlyContinue"
    try {
        Expand-Archive -LiteralPath $CachedZipPath -DestinationPath $ResolvedOutputDir -Force
    }
    catch {
        Write-Host "[package-python] 解压缓存包失败，清理损坏缓存后重试下载..."
        Remove-Item -LiteralPath $CachedZipPath -Force -ErrorAction SilentlyContinue
        throw
    }
}
finally {
    $ProgressPreference = $PrevProgress
}

# 修改 python312._pth：取消注释 import site 并添加 Lib\site-packages 与 ..\server
$ExpectedPth = Join-Path $ResolvedOutputDir "python$PyMajorMinorNoDot._pth"
if (-not (Test-Path -LiteralPath $ExpectedPth)) {
    $PthMatches = @(Get-ChildItem -LiteralPath $ResolvedOutputDir -Filter "python*._pth")
    if ($PthMatches.Count -eq 0) {
        throw "在 $ResolvedOutputDir 中未找到 python*._pth 文件"
    }
    $ExpectedPth = $PthMatches[0].FullName
}

$ExistingLines = [System.IO.File]::ReadAllLines($ExpectedPth)
$PathEntries = New-Object System.Collections.Generic.List[string]
foreach ($Line in $ExistingLines) {
    $Trimmed = $Line.Trim()
    if ($Trimmed -match '^#\s*import\s+site\s*$') {
        continue
    }
    if ($Trimmed -eq 'import site') {
        continue
    }
    if ($Trimmed -eq 'Lib\site-packages' -or $Trimmed -eq '..\server') {
        continue
    }
    $PathEntries.Add($Line)
}
$PathEntries.Add("Lib\site-packages")
$PathEntries.Add("..\server")
$PathEntries.Add("import site")

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($ExpectedPth, $PathEntries.ToArray(), $Utf8NoBom)
Write-Host "[package-python] 已更新路径配置: $ExpectedPth"

# 安装依赖至 Lib\site-packages
$SitePackagesDir = Join-Path $ResolvedOutputDir "Lib\site-packages"
New-Item -ItemType Directory -Path $SitePackagesDir -Force | Out-Null

# 注入 sitecustomize.py 显式禁用 USER_SITE，彻底隔离宿主机 %APPDATA%\Python 脏包
$SiteCustomizePath = Join-Path $SitePackagesDir "sitecustomize.py"
$SiteCustomizeContent = "import site`nsite.ENABLE_USER_SITE = False`n"
[System.IO.File]::WriteAllText($SiteCustomizePath, $SiteCustomizeContent, $Utf8NoBom)
Write-Host "[package-python] 已写入隔离补丁: $SiteCustomizePath"

$UvCmd = Get-Command uv -ErrorAction SilentlyContinue
if ($null -ne $UvCmd) {
    Write-Host "[package-python] 使用 uv 安装依赖到 $SitePackagesDir ..."
    & $UvCmd.Source pip install `
        --target $SitePackagesDir `
        --python-version $PyMajorMinorDot `
        --python-platform x86_64-pc-windows-msvc `
        -r $RequirementsPath
    if ($LASTEXITCODE -ne 0) {
        throw "uv pip install 失败，退出码: $LASTEXITCODE"
    }
}
else {
    $PyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($null -eq $PyLauncher) {
        throw "未找到 uv 或 py 启动器，无法安装后端 Python 依赖"
    }
    Write-Host "[package-python] 未检测到 uv，回退使用 py -$PyMajorMinorDot -m pip 安装依赖 ..."
    & $PyLauncher.Source "-$PyMajorMinorDot" -m pip install `
        --target $SitePackagesDir `
        --platform win_amd64 `
        --python-version $PyMajorMinorDot `
        --only-binary=:all: `
        -r $RequirementsPath
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[package-python] 二进制 wheel 安装未完全命中，尝试标准 pip install --target ..."
        & $PyLauncher.Source "-$PyMajorMinorDot" -m pip install `
            --target $SitePackagesDir `
            -r $RequirementsPath
        if ($LASTEXITCODE -ne 0) {
            throw "pip install 失败，退出码: $LASTEXITCODE"
        }
    }
}

# 复制纯净 server/ 目录（除非指定 -SkipServerCopy）
function Copy-CleanServerTree {
    param(
        [string]$SourceDir,
        [string]$DestDir
    )
    $ExcludedDirs = @("data", "__pycache__", ".pytest_cache", ".venv", "venv")
    $ExcludedFileNames = @(".credentials.json", ".auth_secret", "ele_session.json")
    $ExcludedWildcards = @("*.secret", "test_*.py", "*.pyc", "*.pyo", "*.session.json")

    if (Test-Path -LiteralPath $DestDir) {
        Remove-Item -LiteralPath $DestDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null

    $Items = Get-ChildItem -LiteralPath $SourceDir -Force
    foreach ($Item in $Items) {
        if ($Item.PSIsContainer) {
            if ($ExcludedDirs -contains $Item.Name.ToLowerInvariant()) {
                continue
            }
            $SubDest = Join-Path $DestDir $Item.Name
            Copy-CleanServerTree -SourceDir $Item.FullName -DestDir $SubDest
        }
        else {
            if ($ExcludedFileNames -contains $Item.Name.ToLowerInvariant()) {
                continue
            }
            $SkipFile = $false
            foreach ($Pattern in $ExcludedWildcards) {
                if ($Item.Name -like $Pattern) {
                    $SkipFile = $true
                    break
                }
            }
            if ($SkipFile) {
                continue
            }
            Copy-Item -LiteralPath $Item.FullName -Destination (Join-Path $DestDir $Item.Name) -Force
        }
    }
}

if (-not $SkipServerCopy) {
    Write-Host "[package-python] 正在复制纯净 server/ 源码至: $ResolvedServerDir"
    Copy-CleanServerTree -SourceDir $ServerSourceDir -DestDir $ResolvedServerDir
}
else {
    Write-Host "[package-python] 已跳过复制 server/ (-SkipServerCopy)"
}

# 冒烟测试
if (-not $SkipSmokeTest) {
    $PythonExe = Join-Path $ResolvedOutputDir "python.exe"
    if (-not (Test-Path -LiteralPath $PythonExe)) {
        throw "未找到嵌入式 python.exe: $PythonExe"
    }
    Write-Host "[package-python] 正在执行依赖导入冒烟测试 ..."
    & $PythonExe -c "import fastapi, uvicorn, requests, ddddocr, cryptography, pydantic, gmssl; print('PORTABLE_PYTHON_OK')"
    if ($LASTEXITCODE -ne 0) {
        throw "嵌入式 Python 依赖导入冒烟测试失败，退出码: $LASTEXITCODE"
    }
}
else {
    Write-Host "[package-python] 已跳过冒烟测试 (-SkipSmokeTest)"
}

Write-Host "[package-python] 打包完成: $ResolvedOutputDir"
