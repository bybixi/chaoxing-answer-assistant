param(
  [Parameter(Mandatory = $true)]
  [string]$SourcePath
)

Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$targets = @(16, 32, 48, 96, 128, 256)
$outDir = Join-Path (Get-Location) 'public\icon'
if (-not (Test-Path $outDir)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}

function New-RoundedRectPath {
  param([float]$X, [float]$Y, [float]$Width, [float]$Height, [float]$Radius)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $Radius * 2
  $path.AddArc($X, $Y, $d, $d, 180, 90)
  $path.AddArc($X + $Width - $d, $Y, $d, $d, 270, 90)
  $path.AddArc($X + $Width - $d, $Y + $Height - $d, $d, $d, 0, 90)
  $path.AddArc($X, $Y + $Height - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

$srcImg = [System.Drawing.Image]::FromFile((Resolve-Path $SourcePath))
try {
  foreach ($size in $targets) {
    # 先在 4x 超采样画布上用 TextureBrush + FillPath 绘制抗锯齿圆角，再平滑降采样
    $ss = $size * 4
    $hiBmp = New-Object System.Drawing.Bitmap($ss, $ss, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $scaledSrc = New-Object System.Drawing.Bitmap($ss, $ss, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $gs = [System.Drawing.Graphics]::FromImage($scaledSrc)
      try {
        $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gs.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $gs.DrawImage($srcImg, 0, 0, $ss, $ss)
      } finally {
        $gs.Dispose()
      }

      $gh = [System.Drawing.Graphics]::FromImage($hiBmp)
      try {
        $gh.Clear([System.Drawing.Color]::Transparent)
        $gh.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $gh.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

        $radius = $ss * 0.225
        $path = New-RoundedRectPath -X 0 -Y 0 -Width $ss -Height $ss -Radius $radius
        $brush = New-Object System.Drawing.TextureBrush($scaledSrc)
        try {
          $gh.FillPath($brush, $path)
        } finally {
          $brush.Dispose()
          $path.Dispose()
        }
      } finally {
        $gh.Dispose()
      }

      $outBmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try {
        $go = [System.Drawing.Graphics]::FromImage($outBmp)
        try {
          $go.Clear([System.Drawing.Color]::Transparent)
          $go.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
          $go.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $go.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
          $go.DrawImage($hiBmp, 0, 0, $size, $size)
        } finally {
          $go.Dispose()
        }
        $outPath = Join-Path $outDir "$size.png"
        $outBmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
        Write-Output "Generated $outPath"
      } finally {
        $outBmp.Dispose()
      }
    } finally {
      $scaledSrc.Dispose()
      $hiBmp.Dispose()
    }
  }
} finally {
  $srcImg.Dispose()
}
