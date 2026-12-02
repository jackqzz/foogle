<#
.SYNOPSIS
    在桌面建「Sidecar 指纹浏览器」快捷方式（指向 启动.cmd）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1 -StartMenu
#>
[CmdletBinding()]
param(
    [switch]$StartMenu
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
$target = Join-Path $root '启动.cmd'
$icon = Join-Path $root 'build\icon.ico'

if (-not (Test-Path -LiteralPath $target)) {
    throw "找不到启动脚本：$target"
}
if (-not (Test-Path -LiteralPath $icon)) {
    Write-Warning "图标不存在（将用默认图标）：$icon"
}

$shell = New-Object -ComObject WScript.Shell

function New-DeskShortcut {
    param([string]$Path)

    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }

    # CreateShortcut 对已存在的 .lnk 会直接覆盖，重复执行安全
    $sc = $shell.CreateShortcut($Path)
    $sc.TargetPath = $target
    $sc.WorkingDirectory = $root
    $sc.IconLocation = "$icon,0"
    $sc.WindowStyle = 7          # 7 = 最小化启动
    $sc.Description = 'Sidecar 指纹浏览器 · 本地控制台 + 账号流水线'
    $sc.Arguments = ''
    $sc.Save()

    if (-not (Test-Path -LiteralPath $Path)) {
        throw "快捷方式创建失败：$Path"
    }
    Write-Host ("[OK] {0}  ({1} bytes)" -f $Path, (Get-Item -LiteralPath $Path).Length)
}

$desktopPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sidecar 指纹浏览器.lnk'
New-DeskShortcut -Path $desktopPath

if ($StartMenu) {
    $startDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'Sidecar'
    New-DeskShortcut -Path (Join-Path $startDir 'Sidecar 指纹浏览器.lnk')
}

Write-Host ''
Write-Host "目标   : $target"
Write-Host "工作目录: $root"
Write-Host "图标   : $icon"
Write-Host "桌面   : $desktopPath"
