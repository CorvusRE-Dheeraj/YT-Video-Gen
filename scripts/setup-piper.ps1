<#
.SYNOPSIS
  Installs Piper TTS (free, local text-to-speech) for AI Workflow Studio.

.DESCRIPTION
  Idempotent. Re-running skips everything that is already in place.
    1. Detects Python 3.11-3.14 (py launcher or python on PATH). Nothing is installed system-wide.
    2. Creates a virtual environment in .local\piper\venv.
    3. Installs the pinned piper-tts version from PyPI into that venv.
    4. Downloads the requested voices from the official catalogue
       (https://huggingface.co/rhasspy/piper-voices) and verifies size + MD5 from voices.json.
    5. Runs a local test synthesis and validates the WAV file (header + FFprobe when available).

.PARAMETER Voices
  Voice ids to install. Default: en_US-ljspeech-medium (public domain, commercial use allowed).

.PARAMETER Python
  Optional path to a python.exe to use instead of auto-detection.

.EXAMPLE
  npm run setup:piper
  npm run setup:piper -- -Voices en_US-ljspeech-medium,en_US-joe-medium
#>
[CmdletBinding()]
param(
  [string[]]$Voices = @('en_US-ljspeech-medium'),
  [string]$Python = '',
  [switch]$SkipTest
)

# Native tools (python, pip) write progress to stderr; failures are detected with $LASTEXITCODE instead.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest

# Pinned. 1.8.0 (2026-09-04) rather than 1.9.0: Windows Smart App Control blocks 1.9.0's unsigned
# espeakbridge.pyd (no reputation yet) but allows 1.8.0's. Verified 2026-12-08.
$PiperVersion = '1.8.0'
$CatalogUrl = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/voices.json'
$BaseUrl = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/'
$VoicePattern = '^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]{1,40}-(x_low|low|medium|high)$'
$PathPattern = '^[a-z]{2,3}/[a-z]{2,3}_[A-Z]{2}/[a-z0-9_]{1,40}/(x_low|low|medium|high)/[A-Za-z0-9_.-]{1,80}$'

$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
$PiperHome = Join-Path $Root '.local\piper'
$Venv = Join-Path $PiperHome 'venv'
$VenvPython = Join-Path $Venv 'Scripts\python.exe'
$Models = Join-Path $PiperHome 'models'
$Temp = Join-Path $PiperHome 'temp'

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg) { Write-Host "    [ok] $msg" -ForegroundColor Green }
function Skip($msg) { Write-Host "    [skip] $msg" -ForegroundColor DarkGray }
function Fail($msg) { Write-Host "    [error] $msg" -ForegroundColor Red; exit 1 }

# Voices may arrive as one comma-separated string through npm.
$Voices = @($Voices | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($v in $Voices) { if ($v -notmatch $VoicePattern) { Fail "Invalid voice id '$v' (expected e.g. en_US-ljspeech-medium)" } }

New-Item -ItemType Directory -Force $PiperHome, $Models, $Temp | Out-Null

# ---------------------------------------------------------------- 1. Python
Step 'Python'
function Get-PyVersion([string]$exe, [string[]]$pre) {
  try {
    $out = & $exe @pre -c 'import sys; print(sys.version.split()[0])' 2>$null
    if ($LASTEXITCODE -eq 0 -and $out) { return [version]($out | Select-Object -First 1) }
  } catch { }
  return $null
}
$pyExe = $null; $pyPre = @()
if (Test-Path $VenvPython) {
  Skip 'virtual environment already exists; using its interpreter'
} elseif ($Python) {
  if (-not (Test-Path $Python)) { Fail "Python not found at $Python" }
  $pyExe = $Python
} else {
  foreach ($minor in '3.14', '3.13', '3.12', '3.11') {
    if ((Get-Command py -ErrorAction SilentlyContinue) -and (Get-PyVersion 'py' @("-$minor"))) { $pyExe = 'py'; $pyPre = @("-$minor"); break }
  }
  if (-not $pyExe -and (Get-Command python -ErrorAction SilentlyContinue)) { $pyExe = 'python' }
}
if (-not (Test-Path $VenvPython)) {
  if (-not $pyExe) {
    Fail ('Python 3.11-3.14 was not found. Install it from https://www.python.org/downloads/windows/ ' +
      '(or: winget install Python.Python.3.13), tick "Add python.exe to PATH", then run npm run setup:piper again.')
  }
  $ver = Get-PyVersion $pyExe $pyPre
  if (-not $ver -or $ver -lt [version]'3.11' -or $ver -ge [version]'3.15') {
    Fail "Python $ver is not supported. Piper's dependency onnxruntime ships Windows wheels for Python 3.11-3.14."
  }
  Ok "Python $ver"

  # ---------------------------------------------------------------- 2. venv
  Step 'Virtual environment (.local\piper\venv)'
  & $pyExe @pyPre -m venv $Venv
  if ($LASTEXITCODE -ne 0) { Fail 'Could not create the virtual environment' }
  Ok 'created'
} else {
  Ok ("venv Python " + (Get-PyVersion $VenvPython @()))
}

# ---------------------------------------------------------------- 3. piper-tts
Step "piper-tts $PiperVersion"
$installed = ''
$show = & $VenvPython -m pip show piper-tts 2>$null | Select-String '^Version:\s*(.+)$' | Select-Object -First 1
if ($show) { $installed = $show.Matches[0].Groups[1].Value.Trim() }
if ($installed -eq $PiperVersion) {
  Skip "piper-tts $installed already installed"
} else {
  & $VenvPython -m pip install --disable-pip-version-check --no-input --quiet "piper-tts==$PiperVersion"
  if ($LASTEXITCODE -ne 0) { Fail 'pip install failed (check your internet connection)' }
  Ok "installed piper-tts $PiperVersion"
}
$reported = & $VenvPython -I -c 'import importlib.metadata as m, piper; print(''piper'', m.version(''piper-tts''))' 2>&1
if ($LASTEXITCODE -ne 0) { Fail "piper did not start: $reported" }
Ok "$reported"

# ---------------------------------------------------------------- 4. voices
Step 'Voice models (official catalogue, verified by size + MD5)'
function Test-FileMatch([string]$file, [long]$size, [string]$md5) {
  if (-not (Test-Path $file)) { return $false }
  if ((Get-Item $file).Length -ne $size) { return $false }
  return ((Get-FileHash -Algorithm MD5 $file).Hash.ToLower() -eq $md5)
}
$catalog = $null
foreach ($voice in $Voices) {
  $targets = @(
    @{ Suffix = '.onnx'; Name = "$voice.onnx" },
    @{ Suffix = '.onnx.json'; Name = "$voice.onnx.json" },
    @{ Suffix = 'MODEL_CARD'; Name = "$voice.MODEL_CARD" }
  )
  if (-not $catalog) {
    try { $catalog = Invoke-RestMethod -Uri $CatalogUrl -TimeoutSec 60 -ErrorAction Stop } catch { Fail "Could not download the voice catalogue: $($_.Exception.Message)" }
  }
  $entry = $catalog.$voice
  if (-not $entry) { Fail "Voice '$voice' is not in the official Piper catalogue" }
  foreach ($t in $targets) {
    $prop = $entry.files.PSObject.Properties | Where-Object { $_.Name.EndsWith("$($voice)$($t.Suffix)") -or ($t.Suffix -eq 'MODEL_CARD' -and $_.Name.EndsWith('/MODEL_CARD')) } | Select-Object -First 1
    if (-not $prop) { if ($t.Suffix -eq 'MODEL_CARD') { continue } else { Fail "Catalogue entry for $voice has no $($t.Suffix) file" } }
    if ($prop.Name -notmatch $PathPattern) { Fail "Unexpected catalogue path: $($prop.Name)" }
    $size = [long]$prop.Value.size_bytes; $md5 = [string]$prop.Value.md5_digest
    if ($md5 -notmatch '^[a-f0-9]{32}$') { Fail "Catalogue entry for $($prop.Name) has no MD5" }
    $dest = Join-Path $Models $t.Name
    if (Test-FileMatch $dest $size $md5) { Skip "$($t.Name) (verified)"; continue }
    $part = "$dest.part"
    $mb = [math]::Round($size / 1MB, 1)
    Write-Host "    downloading $($t.Name) ($mb MB)..."
    try {
      Invoke-WebRequest -Uri ($BaseUrl + $prop.Name) -OutFile $part -UseBasicParsing -TimeoutSec 1800 -ErrorAction Stop
    } catch { Remove-Item -Force $part -ErrorAction SilentlyContinue; Fail "Download failed: $($_.Exception.Message)" }
    if (-not (Test-FileMatch $part $size $md5)) { Remove-Item -Force $part; Fail "$($t.Name) failed size/MD5 verification" }
    Move-Item -Force $part $dest
    Ok "$($t.Name) ($mb MB, MD5 verified)"
  }
  # Validated with Python: Windows PowerShell's ConvertFrom-Json rejects keys that differ only by case (phoneme maps).
  $cfgInfo = & $VenvPython -c 'import json,sys; c=json.load(open(sys.argv[1],encoding=''utf-8'')); a=c[''audio'']; l=c.get(''language'',{}); assert int(a[''sample_rate''])>0; print(a[''sample_rate''], ''Hz,'', l.get(''name_english'',''?''), ''/'', l.get(''country_english'',''?''))' (Join-Path $Models "$voice.onnx.json") 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $cfgInfo) { Fail "$voice.onnx.json is invalid (not a Piper voice configuration)" }
  Ok "$voice config OK ($cfgInfo)"
  $card = Join-Path $Models "$voice.MODEL_CARD"
  if (Test-Path $card) {
    $lic = (Select-String -Path $card -Pattern '^\*\s*License:\s*(.+)$' | Select-Object -First 1)
    if ($lic) { Write-Host "    licence: $($lic.Matches.Groups[1].Value)" -ForegroundColor Yellow }
  }
}

# ---------------------------------------------------------------- 5. test synthesis
if (-not $SkipTest) {
  Step 'Test synthesis'
  $voice = $Voices[0]
  $wav = Join-Path $Temp 'setup-test.wav'
  Remove-Item -Force $wav -ErrorAction SilentlyContinue
  $env:PYTHONUTF8 = '1'
  $sw = [Diagnostics.Stopwatch]::StartNew()
  'Piper is installed and working. This voice is generated locally on your computer.' |
    & $VenvPython -m piper --model (Join-Path $Models "$voice.onnx") --config (Join-Path $Models "$voice.onnx.json") --output-file $wav 2>&1 |
    Tee-Object -Variable piperOutput | Out-Null
  $sw.Stop()
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $wav) -or (Get-Item $wav).Length -le 44) {
    $text = ($piperOutput | Out-String)
    if ($text -match 'Application Control policy') {
      Write-Host ('    Windows Smart App Control / App Control blocked an unsigned Piper component (espeakbridge.pyd).' +
        ' This script does not change Windows security settings. See "Smart App Control" in docs/piper-tts-setup.md.') -ForegroundColor Yellow
    } else {
      Write-Host (($text -split "`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) -join "`n") -ForegroundColor DarkGray
    }
    Fail 'Test synthesis failed'
  }
  $bytes = [IO.File]::ReadAllBytes($wav)
  if ($bytes.Length -lt 1000 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne 'RIFF' -or [Text.Encoding]::ASCII.GetString($bytes, 8, 4) -ne 'WAVE') {
    Fail 'Test output is not a valid WAV file'
  }
  $rate = [BitConverter]::ToUInt32($bytes, 24); $ch = [BitConverter]::ToUInt16($bytes, 22); $bits = [BitConverter]::ToUInt16($bytes, 34)
  $seconds = [math]::Round(($bytes.Length - 44) / ($rate * $ch * $bits / 8), 2)
  Ok "WAV: $seconds s, $rate Hz, $ch channel(s), $bits-bit PCM, synthesised in $([math]::Round($sw.Elapsed.TotalSeconds, 1)) s"
  $ffprobe = Join-Path $Root 'node_modules\ffprobe-static\bin\win32\x64\ffprobe.exe'
  if (Test-Path $ffprobe) {
    $probe = & $ffprobe -v error -show_entries 'stream=codec_name,sample_rate,channels:format=duration' -of compact=p=0:nk=1 $wav
    if ($LASTEXITCODE -ne 0) { Fail 'FFprobe could not read the test WAV' }
    Ok "FFprobe: $($probe -join ' / ')"
  }
  Remove-Item -Force $wav
}

Step 'Done'
Write-Host "    Piper $PiperVersion is ready with: $($Voices -join ', ')"
Write-Host '    Restart the API (npm run dev:api), then choose "Piper TTS - Free / Local" in a Voiceover node.'
