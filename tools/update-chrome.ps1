param([switch]$Install, [switch]$AllowPermissionChange)
$ErrorActionPreference='Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$profileDir = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'AppData\Local\Google\Chrome\User Data\Default'
$prefs=Get-Content -LiteralPath (Join-Path $profileDir 'Secure Preferences') -Raw | ConvertFrom-Json -AsHashtable
$ids=@($prefs.extensions.settings.Keys | Where-Object {
  $entry=$prefs.extensions.settings[$_]
  $entry.location -eq 4 -and $entry.path -and
    (Split-Path $entry.path -Parent) -eq (Join-Path $profileDir 'UnpackedExtensions') -and
    (Split-Path $entry.path -Leaf) -like 'zhi-da-*'
})
if ($ids.Count -ne 1) {throw 'Expected exactly one unpacked zhi-da installation in the Default profile'}
$id=$ids[0]
$target=$prefs.extensions.settings[$id].path
if (!$target -or !(Split-Path $target -Parent).Equals((Join-Path $profileDir 'UnpackedExtensions'),[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $target -Leaf) -notlike 'zhi-da-*') {throw 'Chrome install path changed'}
$manifest=Get-Content -LiteralPath (Join-Path $target 'manifest.json') -Raw | ConvertFrom-Json
if ($manifest.name -ne '智答') {throw 'Wrong extension'}
$folder=Join-Path (Get-Location) ('backups/'+$manifest.version+'-'+(Get-Date -Format yyyyMMdd-HHmmss-fff))
New-Item -ItemType Directory -Path $folder | Out-Null
[IO.Compression.ZipFile]::CreateFromDirectory($target,(Join-Path $folder 'extension.zip'))
$storage=Join-Path $profileDir "Local Extension Settings\$id"
$ms=[IO.MemoryStream]::new()
$zip=[IO.Compression.ZipArchive]::new($ms,'Create',$true)
foreach ($file in Get-ChildItem -LiteralPath $storage -File) {
  if ($file.Name -notmatch '^(CURRENT|MANIFEST-\d+|\d+\.(ldb|log|sst))$'){continue}
  $stream=[IO.File]::Open($file.FullName,'Open','Read','ReadWrite,Delete')
  $out=$zip.CreateEntry($file.Name).Open()
  try {$stream.CopyTo($out)} finally {$out.Dispose();$stream.Dispose()}
}
$zip.Dispose()
$bytes=[Security.Cryptography.ProtectedData]::Protect($ms.ToArray(),$null,'CurrentUser')
$backup=Join-Path $folder 'settings.zip.dpapi'
[IO.File]::WriteAllBytes($backup,$bytes)
$plain=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($backup),$null,'CurrentUser')
$check=[IO.Compression.ZipArchive]::new([IO.MemoryStream]::new($plain),'Read')
if (!$check.GetEntry('CURRENT') -or !($check.Entries | Where-Object { $_.Name -match '\.(log|ldb|sst)$' -and $_.Length -gt 0 })) {throw 'Backup missing files'}
$check.Dispose()
Write-Output "Backup verified: $folder"
if (!$Install) {return}
$src=(Resolve-Path '.output/chrome-mv3').Path
$new=Get-Content -LiteralPath "$src/manifest.json" -Raw | ConvertFrom-Json
if ($new.name -ne $manifest.name -or [version]$new.version -le [version]$manifest.version -or $new.key -ne $manifest.key) {throw 'Invalid version or ID'}
if (!$AllowPermissionChange) {
 foreach ($prop in 'permissions','host_permissions','optional_host_permissions'){
  if (($new.$prop -join ',') -ne ($manifest.$prop -join ',')){throw 'Permission change requires review'}
 }
}
$files=Get-ChildItem -LiteralPath $src -Recurse -File | Sort-Object { if ($_.Name -eq 'manifest.json'){2}elseif ($_.Name -eq 'background.js'){1}else{0} }
foreach ($file in $files){
 $rel=[IO.Path]::GetRelativePath($src,$file.FullName)
 $dest=Join-Path $target $rel
 [IO.Directory]::CreateDirectory((Split-Path $dest -Parent)) | Out-Null
 [IO.File]::Copy($file.FullName,$dest+'.new',$true)
 if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath ($dest+'.new')).Hash){throw 'Copy failed'}
 [IO.File]::Move($dest+'.new',$dest,$true)
}
& (Join-Path $PSScriptRoot 'verify-chrome-install.ps1')
Write-Output "Installed files: $($new.version)"
