$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$root = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'AppData\Local\Google\Chrome\User Data\Default'
$pref = Get-Content -Raw -LiteralPath (Join-Path $root 'Secure Preferences') | ConvertFrom-Json -AsHashtable
$target = @($pref.extensions.settings.Values | Where-Object {
  $_.location -eq 4 -and $_.path -and
  (Split-Path $_.path -Parent) -eq (Join-Path $root 'UnpackedExtensions') -and
  (Split-Path $_.path -Leaf) -like 'zhi-da-*'
})
if ($target.Count -ne 1) {throw 'Expected one installation'}
$path = $target[0].path
$src = (Resolve-Path '.output/chrome-mv3').Path
$files = Get-ChildItem -LiteralPath $src -File -Recurse
foreach ($item in $files) {
  $dest = Join-Path $path ([IO.Path]::GetRelativePath($src,$item.FullName))
  if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $item.FullName).Hash) {
    throw "Mismatch: $($item.Name)"
  }
}
$version = (Get-Content -Raw -LiteralPath (Join-Path $path 'manifest.json') | ConvertFrom-Json).version
Write-Output "$version verified $($files.Count) installed files"

