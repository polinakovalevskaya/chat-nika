param([string]$Out)
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 512,512
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::FromArgb(79,140,255))
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,255,255))
# Пузырь чата: скруглённый прямоугольник + хвостик, рисуем через GraphicsPath
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 70
$path.AddArc(90, 130, $r, $r, 180, 90)
$path.AddArc(422-140, 130, $r, $r, 270, 90)
$path.AddArc(422-140, 470-140, $r, $r, 0, 90)
$path.AddArc(90, 470-140, $r, $r, 90, 90)
$path.CloseFigure()
$g.FillPath($brush, $path)
$tail = New-Object System.Drawing.Drawing2D.GraphicsPath
$tail.AddPolygon(@(
  (New-Object System.Drawing.Point(150, 440)),
  (New-Object System.Drawing.Point(150, 512)),
  (New-Object System.Drawing.Point(230, 440))
))
$g.FillPath($brush, $tail)
$dots = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(79,140,255))
foreach ($x in 170, 256, 342) { $g.FillEllipse($dots, $x, 270, 40, 40) }
$bmp.Save((Join-Path $Out 'icon-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$small = New-Object System.Drawing.Bitmap 192,192
$g2 = [System.Drawing.Graphics]::FromImage($small)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($bmp, 0, 0, 192, 192)
$small.Save((Join-Path $Out 'icon-192.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$mask = New-Object System.Drawing.Bitmap 512,512
$gm = [System.Drawing.Graphics]::FromImage($mask)
$gm.Clear([System.Drawing.Color]::FromArgb(0,0,0,0))
$gm.DrawImage($bmp, 0, 0)
$mask.Save((Join-Path $Out 'icon-maskable.png'), [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output 'icons done'
