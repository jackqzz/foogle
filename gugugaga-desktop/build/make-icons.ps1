# make-icons.ps1
# Generates build/icon.png (512x512 RGBA), build/icon.ico (multi-size, PNG-packed),
# build/icon-16.png (tray preview) with System.Drawing (GDI+) only.
# No network, no ImageMagick, no npx. Idempotent: overwrites the same paths.
#
# Usage:
#   pwsh -NoProfile -File .\build\make-icons.ps1
#   pwsh -NoProfile -ExecutionPolicy Bypass -File .\build\make-icons.ps1

[CmdletBinding()]
param(
    [string]$OutDir = $PSScriptRoot,
    # $true  : 16/24/32 are redrawn from scratch (flat bg, no glow, fat S)
    # $false : every size is a plain downscale of the 512 master (old behaviour)
    [bool]$SmallRedraw = $true,
    # also write icon-NN@8x.png nearest-neighbour inspection previews
    [bool]$WritePreviews = $true
)

$ErrorActionPreference = 'Stop'

try {
    Add-Type -AssemblyName System.Drawing -ErrorAction Stop
} catch {
    Add-Type -AssemblyName System.Drawing.Common -ErrorAction Stop
}

if ([string]::IsNullOrWhiteSpace($OutDir)) { $OutDir = (Get-Location).Path }
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

$PNG_PATH  = Join-Path $OutDir 'icon.png'
$ICO_PATH  = Join-Path $OutDir 'icon.ico'
$P16_PATH  = Join-Path $OutDir 'icon-16.png'
$P24_PATH  = Join-Path $OutDir 'icon-24.png'
$ICO_SIZES = @(16, 24, 32, 48, 64, 128, 256)
$SMALL_SIZES = @(16, 24, 32)
$BASE      = 512

# ---------- helpers ----------

function New-Fmt32Bitmap([int]$w, [int]$h) {
    return [System.Drawing.Bitmap]::new($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
}

function Add-RoundRect {
    param(
        [System.Drawing.Drawing2D.GraphicsPath]$Path,
        [single]$X, [single]$Y, [single]$W, [single]$H, [single]$R
    )
    $d = $R * 2
    if ($d -le 0) { $Path.AddRectangle([System.Drawing.RectangleF]::new($X, $Y, $W, $H)); return }
    $Path.AddArc($X,          $Y,          $d, $d, 180, 90)
    $Path.AddArc($X + $W - $d, $Y,          $d, $d, 270, 90)
    $Path.AddArc($X + $W - $d, $Y + $H - $d, $d, $d,   0, 90)
    $Path.AddArc($X,          $Y + $H - $d, $d, $d,  90, 90)
    $Path.CloseFigure()
}

function New-ScaledBitmap {
    param([System.Drawing.Bitmap]$Source, [int]$Size)
    $bmp = New-Fmt32Bitmap $Size $Size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode     = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode   = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $g.CompositingMode   = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
        $g.Clear([System.Drawing.Color]::Transparent)
        $attr = [System.Drawing.Imaging.ImageAttributes]::new()
        try {
            # draw full 512 square onto the target, keeping alpha intact
            $attr.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)
            $dest = [System.Drawing.Rectangle]::new(0, 0, $Size, $Size)
            $g.DrawImage($Source, $dest, 0, 0, $Source.Width, $Source.Height,
                [System.Drawing.GraphicsUnit]::Pixel, $attr)
        } finally { $attr.Dispose() }
    } finally { $g.Dispose() }
    return $bmp
}

function Resample-Icon {
    param([System.Drawing.Bitmap]$Source, [int]$Size)
    # two-step downsample for small sizes -> less mush at 16/24/32
    if ($Size -le 48 -and $Source.Width -ge $Size * 4) {
        $midSize = [math]::Min($Size * 4, $Source.Width)
        $mid = New-ScaledBitmap -Source $Source -Size $midSize
        try {
            return (New-ScaledBitmap -Source $mid -Size $Size)
        } finally { $mid.Dispose() }
    }
    return (New-ScaledBitmap -Source $Source -Size $Size)
}

function Convert-BitmapToPngBytes {
    param([System.Drawing.Bitmap]$Bitmap)
    $ms = [System.IO.MemoryStream]::new()
    try {
        $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return ,$ms.ToArray()
    } finally { $ms.Dispose() }
}

$script:GlyphFace = $null
function Get-GlyphFace {
    if ($script:GlyphFace) { return $script:GlyphFace }
    $candidates = @(
        @{ Name = 'Arial Black';     Style = [System.Drawing.FontStyle]::Regular },
        @{ Name = 'Segoe UI Black';  Style = [System.Drawing.FontStyle]::Regular },
        @{ Name = 'Impact';          Style = [System.Drawing.FontStyle]::Regular },
        @{ Name = 'Arial';           Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Segoe UI';        Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Tahoma';          Style = [System.Drawing.FontStyle]::Bold }
    )
    foreach ($c in $candidates) {
        try {
            $fam = [System.Drawing.FontFamily]::new($c.Name)
            if ($fam -and $fam.IsStyleAvailable($c.Style)) {
                $script:GlyphFace = @{ Family = $fam; Style = $c.Style }
                return $script:GlyphFace
            }
        } catch { }
    }
    $script:GlyphFace = @{
        Family = [System.Drawing.FontFamily]::GenericSansSerif
        Style  = [System.Drawing.FontStyle]::Bold
    }
    return $script:GlyphFace
}

$script:SmallGlyphFace = $null
function Get-SmallGlyphFace {
    # small sizes want a slightly narrower stroke => bigger counters.
    # preference order is tuned for counter legibility at 16 px.
    if ($script:SmallGlyphFace) { return $script:SmallGlyphFace }
    $candidates = @(
        @{ Name = 'Arial';       Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Segoe UI';    Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Verdana';     Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Tahoma';      Style = [System.Drawing.FontStyle]::Bold },
        @{ Name = 'Arial Black'; Style = [System.Drawing.FontStyle]::Regular }
    )
    foreach ($c in $candidates) {
        try {
            $fam = [System.Drawing.FontFamily]::new($c.Name)
            if ($fam -and $fam.IsStyleAvailable($c.Style)) {
                $script:SmallGlyphFace = @{ Family = $fam; Style = $c.Style }
                return $script:SmallGlyphFace
            }
        } catch { }
    }
    $script:SmallGlyphFace = @{
        Family = [System.Drawing.FontFamily]::GenericSansSerif
        Style  = [System.Drawing.FontStyle]::Bold
    }
    return $script:SmallGlyphFace
}

function New-GlyphPath {
    param(
        [string]$Text,
        [single]$TargetHeight,
        [single]$CenterX,
        [single]$CenterY,
        $Face = $null
    )
    if (-not $Face) { $Face = Get-GlyphFace }
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $fmt  = [System.Drawing.StringFormat]::GenericTypographic
    $origin = [System.Drawing.PointF]::new(0, 0)
    $path.AddString($Text, $Face.Family, [int]$Face.Style, 300.0, $origin, $fmt)

    $b = $path.GetBounds()
    if ($b.Height -le 0 -or $b.Width -le 0) { return $path }

    $scale = $TargetHeight / $b.Height
    $m = [System.Drawing.Drawing2D.Matrix]::new()
    $m.Scale($scale, $scale)
    $path.Transform($m)
    $m.Dispose()

    $b = $path.GetBounds()
    $m2 = [System.Drawing.Drawing2D.Matrix]::new()
    $m2.Translate($CenterX - ($b.X + $b.Width / 2.0), $CenterY - ($b.Y + $b.Height / 2.0))
    $path.Transform($m2)
    $m2.Dispose()
    return $path
}

# ---------- logo drawing (512x512 reference space) ----------

function Draw-Logo {
    param([System.Drawing.Graphics]$G, [int]$S)

    $k  = $S / 512.0
    $G.SmoothingMode        = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $G.InterpolationMode    = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $G.PixelOffsetMode      = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $G.CompositingQuality   = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $G.CompositingMode      = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
    $G.Clear([System.Drawing.Color]::Transparent)

    # --- 1. dark rounded square with diagonal gradient #0b0f16 -> #16203a ---
    $pad = 2.0 * $k
    $w   = $S - (2.0 * $pad)
    $r   = 116.0 * $k

    $bgPath = [System.Drawing.Drawing2D.GraphicsPath]::new()
    Add-RoundRect -Path $bgPath -X $pad -Y $pad -W $w -H $w -R $r
    $bgRect = [System.Drawing.RectangleF]::new($pad, $pad, $w, $w)
    $bgBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
        $bgRect,
        [System.Drawing.Color]::FromArgb(255, 0x0b, 0x0f, 0x16),
        [System.Drawing.Color]::FromArgb(255, 0x16, 0x20, 0x3a),
        [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
    $G.FillPath($bgBrush, $bgPath)
    $bgBrush.Dispose()

    # --- 2. faint blue rim glow (stacked soft strokes inside the edge) ---
    $glow = @(
        @{ Inset = 3.0;  Width = 3.0;  Alpha = 42 },
        @{ Inset = 7.0;  Width = 4.0;  Alpha = 26 },
        @{ Inset = 13.0; Width = 6.0;  Alpha = 14 },
        @{ Inset = 21.0; Width = 8.0;  Alpha = 7  }
    )
    foreach ($ring in $glow) {
        $inset = $ring.Inset * $k
        if ($inset * 2 -ge $w) { continue }
        $gp = [System.Drawing.Drawing2D.GraphicsPath]::new()
        Add-RoundRect -Path $gp -X ($pad + $inset) -Y ($pad + $inset) `
            -W ($w - 2 * $inset) -H ($w - 2 * $inset) -R ([math]::Max($r - $inset, 1.0))
        $pen = [System.Drawing.Pen]::new(
            [System.Drawing.Color]::FromArgb([int]$ring.Alpha, 0x6e, 0xa6, 0xff),
            [single]([math]::Max($ring.Width * $k, 0.6)))
        $pen.Alignment = [System.Drawing.Drawing2D.PenAlignment]::Inset
        $G.DrawPath($pen, $gp)
        $pen.Dispose()
        $gp.Dispose()
    }

    # --- 3. bold rounded "S" with gradient #4f8cff -> #7f5bff ---
    # glyph outline from a heavy system face, scaled to the canvas, then
    # thickened with a round-joined stroke so the S stays chunky at 16x16.
    $cx = 256.0 * $k
    $cy = 256.0 * $k
    $targetH = 384.0 * $k     # glyph height on the canvas
    $thicken = 4.5 * $k       # extra outline width (both sides) - kept small so the S counters stay open

    $sPath = New-GlyphPath -Text 'S' -TargetHeight $targetH -CenterX $cx -CenterY $cy

    $gb = $sPath.GetBounds()
    $sBounds = [System.Drawing.RectangleF]::new(
        $gb.X - $thicken * 2, $gb.Y - $thicken * 2,
        $gb.Width + $thicken * 4, $gb.Height + $thicken * 4)

    $sBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
        $sBounds,
        [System.Drawing.Color]::FromArgb(255, 0x4f, 0x8c, 0xff),
        [System.Drawing.Color]::FromArgb(255, 0x7f, 0x5b, 0xff),
        [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)

    # soft outer halo behind the S
    $haloPen = [System.Drawing.Pen]::new(
        [System.Drawing.Color]::FromArgb(34, 0x6e, 0xa6, 0xff),
        [single]([math]::Max(($thicken * 2) + 20.0 * $k, 1.0)))
    $haloPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $G.DrawPath($haloPen, $sPath)
    $haloPen.Dispose()

    # fill + thicken (fill and the same-brush stroke must be drawn together
    # so the glyph reads as one solid shape)
    $sPen = [System.Drawing.Pen]::new($sBrush, [single]([math]::Max($thicken, 0.5)))
    $sPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $G.DrawPath($sPen, $sPath)
    $G.FillPath($sBrush, $sPath)
    $sPen.Dispose()
    $sBrush.Dispose()
    $sPath.Dispose()

    # --- 4. inner highlight on the rim (subtle top-left sheen) ---
    $sheenPath = [System.Drawing.Drawing2D.GraphicsPath]::new()
    Add-RoundRect -Path $sheenPath -X ($pad + 1.0 * $k) -Y ($pad + 1.0 * $k) `
        -W ($w - 2.0 * $k) -H ($w - 2.0 * $k) -R ($r - 1.0 * $k)
    $sheenPen = [System.Drawing.Pen]::new(
        [System.Drawing.Color]::FromArgb(34, 0xc8, 0xdc, 0xff),
        [single]([math]::Max(1.2 * $k, 0.5)))
    $sheenPen.Alignment = [System.Drawing.Drawing2D.PenAlignment]::Inset
    $G.DrawPath($sheenPen, $sheenPath)
    $sheenPen.Dispose()
    $sheenPath.Dispose()
    $bgPath.Dispose()
}

# ---------- small-size redraw (16/24/32) ----------
# At 16-32 px the 512 artwork degrades: the diagonal background gradient, the
# rim glow and the rim stroke all collapse into 1 px of grey noise, and the S
# stroke/counter ratio is wrong (counters land under 1 px and the glyph reads
# as a solid block). These sizes are therefore drawn from scratch: flat fill,
# no glow, no gradient background, fatter stroke, geometric S with real
# counters. Everything is drawn at 8x and box-downsampled.

function Draw-SmallIcon {
    param(
        [System.Drawing.Graphics]$G,
        [int]$Size,
        [single]$Scale
    )

    $G.SmoothingMode      = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $G.InterpolationMode  = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $G.PixelOffsetMode    = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $G.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $G.CompositingMode    = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
    $G.Clear([System.Drawing.Color]::Transparent)

    $s   = [single]$Scale
    $sz  = [single]($Size * $Scale)
    $pad = 1.0 * $s                                   # 1 px transparent inset at target size

    $radiusBySize = @{ 16 = 3.0; 24 = 4.0; 32 = 5.0 }
    $rad = if ($radiusBySize.ContainsKey($Size)) { [single]$radiusBySize[$Size] }
           else { [single]([math]::Max(3.0, $Size * 0.16)) }
    $rad = $rad * $s

    # flat background, no gradient / no rim glow
    $bodyPath = [System.Drawing.Drawing2D.GraphicsPath]::new()
    Add-RoundRect -Path $bodyPath -X $pad -Y $pad -W ($sz - 2 * $pad) -H ($sz - 2 * $pad) -R $rad
    $bgBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 0x10, 0x18, 0x27))
    $G.FillPath($bgBrush, $bodyPath)
    $bgBrush.Dispose()

    # 32 px only: one very light hairline just inside the edge
    if ($Size -ge 32) {
        $hair = [System.Drawing.Pen]::new(
            [System.Drawing.Color]::FromArgb(255, 0x2a, 0x3a, 0x55),
            [single](1.0 * $s))
        $hair.Alignment = [System.Drawing.Drawing2D.PenAlignment]::Inset
        $G.DrawPath($hair, $bodyPath)
        $hair.Dispose()
    }
    $bodyPath.Dispose()

    # geometric S: upper arc over the top, diagonal through the middle,
    # lower arc under the bottom. stroke/counter ratio is chosen per size so
    # both counters stay open.
    $cx = $sz / 2.0
    $cy = $sz / 2.0

    # glyph S, no synthetic thickening: at 16-32 px every extra pixel of
    # stroke eats the counters, and a fat blob is not more readable than a
    # correct glyph. 0.84 of the canvas => stroke ~12% wide, counters ~12%.
    $sPath = New-GlyphPath -Text 'S' -TargetHeight ([single]($Size * 0.78) * $s) `
        -CenterX $cx -CenterY $cy -Face (Get-SmallGlyphFace)

    $gb = $sPath.GetBounds()
    if ($Size -le 16) {
        # 16 px: solid colour survives better than a gradient
        $sBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 0x7f, 0x9d, 0xff))
    } else {
        $sBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
            [System.Drawing.RectangleF]::new($gb.X, $gb.Y, $gb.Width, $gb.Height),
            [System.Drawing.Color]::FromArgb(255, 0x6f, 0x9d, 0xff),
            [System.Drawing.Color]::FromArgb(255, 0x8b, 0x6b, 0xff),
            [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
    }

    $G.FillPath($sBrush, $sPath)
    $sBrush.Dispose()
    $sPath.Dispose()
}

function New-SmallIconBitmap {
    param([int]$Size, [int]$SuperSample = 8)
    $ss = $Size * $SuperSample
    $big = New-Fmt32Bitmap $ss $ss
    $g = [System.Drawing.Graphics]::FromImage($big)
    try { Draw-SmallIcon -G $g -Size $Size -Scale ([single]$SuperSample) } finally { $g.Dispose() }

    # 8x -> 2x -> 1x keeps the downscale clean (no ringing on a 8x jump)
    $mid = New-ScaledBitmap -Source $big -Size ($Size * 2)
    $big.Dispose()
    $fin = New-ScaledBitmap -Source $mid -Size $Size
    $mid.Dispose()
    return $fin
}

function Write-NearestPreview {
    param(
        [System.Drawing.Bitmap]$Source,
        [int]$Factor,
        [string]$OutPath,
        [int]$BgR = 0xf0, [int]$BgG = 0xf2, [int]$BgB = 0xf6
    )
    $w = [int]($Source.Width * $Factor)
    $h = [int]($Source.Height * $Factor)
    $bmp = New-Fmt32Bitmap $w $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.Clear([System.Drawing.Color]::FromArgb(255, $BgR, $BgG, $BgB))
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
        $g.PixelOffsetMode   = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
        $g.CompositingMode   = [System.Drawing.Drawing2D.CompositingMode]::SourceOver
        $g.DrawImage($Source, [System.Drawing.Rectangle]::new(0, 0, $w, $h))
    } finally { $g.Dispose() }
    if (Test-Path -LiteralPath $OutPath) { Remove-Item -LiteralPath $OutPath -Force }
    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

# ---------- 1) master 512x512 icon.png ----------

$master = New-Fmt32Bitmap $BASE $BASE
$g = [System.Drawing.Graphics]::FromImage($master)
try { Draw-Logo -G $g -S $BASE } finally { $g.Dispose() }

if (Test-Path -LiteralPath $PNG_PATH) { Remove-Item -LiteralPath $PNG_PATH -Force }
$master.Save($PNG_PATH, [System.Drawing.Imaging.ImageFormat]::Png)

# ---------- 2) per-size bitmaps : 16/24/32 redrawn, rest downscaled ----------

function Get-IconBitmap {
    param([int]$Size, [System.Drawing.Bitmap]$Master)
    if ($SmallRedraw -and ($SMALL_SIZES -contains $Size)) {
        return (New-SmallIconBitmap -Size $Size)
    }
    return (Resample-Icon -Source $Master -Size $Size)
}

$rendered = @{}
foreach ($sz in @(16, 24, 32, 48, 64, 128, 256)) {
    $rendered[$sz] = Get-IconBitmap -Size $sz -Master $master
}

# tray / reference PNGs (taken from the small-redraw bitmaps when enabled)
foreach ($pair in @(@{ Size = 16; Path = $P16_PATH }, @{ Size = 24; Path = $P24_PATH })) {
    if (Test-Path -LiteralPath $pair.Path) { Remove-Item -LiteralPath $pair.Path -Force }
    $rendered[$pair.Size].Save($pair.Path, [System.Drawing.Imaging.ImageFormat]::Png)
}

# ---------- 3) icon.ico : ICO header + entries + PNG payloads ----------

$pngList = @()
foreach ($sz in $ICO_SIZES) {
    $pngList += ,(Convert-BitmapToPngBytes -Bitmap $rendered[$sz])
}

$ms = [System.IO.MemoryStream]::new()
$bw = [System.IO.BinaryWriter]::new($ms, [System.Text.Encoding]::Default, $true)
try {
    # ICONDIR
    $bw.Write([uint16]0)                 # reserved
    $bw.Write([uint16]1)                 # type = icon
    $bw.Write([uint16]$ICO_SIZES.Count)  # image count

    $offset = 6 + 16 * $ICO_SIZES.Count
    for ($i = 0; $i -lt $ICO_SIZES.Count; $i++) {
        $sz    = $ICO_SIZES[$i]
        $bytes = $pngList[$i]
        # 256 is encoded as 0 in the directory entry
        $dim = if ($sz -ge 256) { 0 } else { $sz }
        $bw.Write([byte]$dim)            # bWidth
        $bw.Write([byte]$dim)            # bHeight
        $bw.Write([byte]0)               # bColorCount
        $bw.Write([byte]0)               # bReserved
        $bw.Write([uint16]1)             # wPlanes
        $bw.Write([uint16]32)            # wBitCount
        $bw.Write([uint32]$bytes.Length) # dwBytesInRes
        $bw.Write([uint32]$offset)       # dwImageOffset
        $offset += $bytes.Length
    }
    foreach ($bytes in $pngList) { $bw.Write($bytes) }
    $bw.Flush()
    $icoBytes = $ms.ToArray()
} finally {
    $bw.Dispose()
    $ms.Dispose()
}

if (Test-Path -LiteralPath $ICO_PATH) { Remove-Item -LiteralPath $ICO_PATH -Force }
[System.IO.File]::WriteAllBytes($ICO_PATH, $icoBytes)

# ---------- 4) 8x nearest-neighbour inspection previews ----------

if ($WritePreviews) {
    foreach ($sz in $SMALL_SIZES) {
        Write-NearestPreview -Source $rendered[$sz] -Factor 8 `
            -OutPath (Join-Path $OutDir ("icon-{0}@8x.png" -f $sz))
    }
}

foreach ($sz in $ICO_SIZES) { $rendered[$sz].Dispose() }
$master.Dispose()

# ---------- report ----------

Write-Host ("icon.png   : {0} bytes" -f (Get-Item -LiteralPath $PNG_PATH).Length)
Write-Host ("icon.ico   : {0} bytes ({1} entries)" -f (Get-Item -LiteralPath $ICO_PATH).Length, $ICO_SIZES.Count)
Write-Host ("icon-16.png: {0} bytes" -f (Get-Item -LiteralPath $P16_PATH).Length)
Write-Host ("icon-24.png: {0} bytes" -f (Get-Item -LiteralPath $P24_PATH).Length)
Write-Host ("small redraw 16/24/32: {0}" -f $SmallRedraw)
