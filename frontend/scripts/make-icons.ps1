# Regenerates the site icon set from public/favicon.jpg:
#   public/favicon.ico        256 + 48 + 32 (PNG-embedded ICO), the default browser path
#   public/icons/icon-192.png  home-screen / notification tile
#   public/icons/icon-512.png  PWA large tile
# Sizes here must stay in step with app/manifest.ts. Run: powershell -File frontend/scripts/make-icons.ps1
Add-Type -AssemblyName System.Drawing

$src = Join-Path $PSScriptRoot '..\public\favicon.jpg'
$out = Join-Path $PSScriptRoot '..\public\favicon.ico'
$img = [System.Drawing.Image]::FromFile($src)
"s_source: $($img.Width)x$($img.Height)"

$sizes = @(256, 48, 32)
$pngs = @()
foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  [void]$g.DrawImage($img, 0, 0, $s, $s)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $pngs += ,@($s, $ms.ToArray())
  $ms.Dispose()
}
$img.Dispose()

$hdrSize = 6
$entSize = 16
$dataStart = $hdrSize + $entSize * $pngs.Count
$msOut = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($msOut)
$bw.Write([UInt16]0)      # reserved
$bw.Write([UInt16]1)      # type: icon
$bw.Write([UInt16]$pngs.Count)
$offset = $dataStart
foreach ($p in $pngs) {
  $s = $p[0]; $bytes = $p[1]
  $dim = if ($s -ge 256) { 0 } else { [Byte]$s }
  $bw.Write([Byte]$dim)   # width  (0 = 256)
  $bw.Write([Byte]$dim)   # height (0 = 256)
  $bw.Write([Byte]0)      # palette colors
  $bw.Write([Byte]0)      # reserved
  $bw.Write([UInt16]1)    # color planes
  $bw.Write([UInt16]32)   # bits per pixel
  $bw.Write([UInt32]$bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $bytes.Length
}
foreach ($p in $pngs) { $bw.Write($p[1]) }
$bw.Flush()
[System.IO.File]::WriteAllBytes($out, $msOut.ToArray())
$bw.Dispose(); $msOut.Dispose()

"written: $out  $((Get-Item $out).Length) bytes"
$head = [System.IO.File]::ReadAllBytes($out)[0..5]
"header: $($head -join ',')"

# PWA / push-notification icons. The manifest used to advertise favicon.jpg as
# "512x512" while the file is 1024x1024, and there was no 192px icon, which is the
# size Android keeps for a home-screen tile. Real PNGs at the advertised sizes.
$img2 = [System.Drawing.Image]::FromFile($src)
$iconDir = Join-Path $PSScriptRoot '..\public\icons'
if (-not (Test-Path $iconDir)) { [void](New-Item -ItemType Directory -Path $iconDir) }
foreach ($s in @(192, 512)) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  [void]$g.DrawImage($img2, 0, 0, $s, $s)
  $g.Dispose()
  $dest = Join-Path $iconDir "icon-$s.png"
  $bmp.Save($dest, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  "written: $dest  $((Get-Item $dest).Length) bytes"
}
$img2.Dispose()
