<#
.SYNOPSIS
  Real local Piper smoke test: synthesises speech with an installed voice and checks the WAV with FFprobe.

.EXAMPLE
  npm run test:piper
  npm run test:piper -- -Voice en_US-joe-medium -Text "Hello from Piper."
#>
[CmdletBinding()]
param(
  [string]$Voice = 'en_US-ljspeech-medium',
  [string]$Text = 'Welcome to AI Workflow Studio. This voiceover is generated locally using Piper text-to-speech, without any paid cloud API.',
  [switch]$Keep
)
$ErrorActionPreference = 'Continue'
Set-StrictMode -Version Latest

if ($Voice -notmatch '^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]{1,40}-(x_low|low|medium|high)$') { Write-Host "Invalid voice id '$Voice'" -ForegroundColor Red; exit 1 }
$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
$Py = Join-Path $Root '.local\piper\venv\Scripts\python.exe'
$Models = Join-Path $Root '.local\piper\models'
$Out = Join-Path $Root '.local\piper\temp\piper-smoke-test.wav'
$Ffprobe = Join-Path $Root 'node_modules\ffprobe-static\bin\win32\x64\ffprobe.exe'

if (-not (Test-Path $Py)) { Write-Host 'Piper is not installed. Run: npm run setup:piper' -ForegroundColor Red; exit 1 }
if (-not (Test-Path (Join-Path $Models "$Voice.onnx"))) { Write-Host "Voice $Voice is not installed. Run: npm run setup:piper -- -Voices $Voice" -ForegroundColor Red; exit 1 }
New-Item -ItemType Directory -Force (Split-Path $Out) | Out-Null
Remove-Item -Force $Out -ErrorAction SilentlyContinue

# Text goes through a UTF-8 temp file (-i) so non-ASCII narration survives Windows PowerShell's pipe encoding.
$in = Join-Path (Split-Path $Out) 'piper-smoke-test.txt'
[IO.File]::WriteAllText($in, $Text, (New-Object Text.UTF8Encoding($false)))
$env:PYTHONUTF8 = '1'
$sw = [Diagnostics.Stopwatch]::StartNew()
$log = & $Py -m piper --model (Join-Path $Models "$Voice.onnx") --config (Join-Path $Models "$Voice.onnx.json") --input-file $in --output-file $Out 2>&1
$sw.Stop()
Remove-Item -Force $in -ErrorAction SilentlyContinue
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $Out)) {
  Write-Host 'Synthesis FAILED' -ForegroundColor Red
  Write-Host (($log | Out-String).Trim() -split "`n" | Select-Object -Last 4 | Out-String)
  exit 1
}
Write-Host "Synthesised in $([math]::Round($sw.Elapsed.TotalSeconds, 2)) s -> $Out"
if (Test-Path $Ffprobe) {
  $info = & $Ffprobe -v error -show_entries 'stream=codec_name,sample_rate,channels,bits_per_sample:format=duration,size' -of default=nw=1 $Out
  if ($LASTEXITCODE -ne 0) { Write-Host 'FFprobe could not read the WAV' -ForegroundColor Red; exit 1 }
  $info | ForEach-Object { Write-Host "  $_" }
  $dur = [double](($info | Where-Object { $_ -like 'duration=*' }) -replace 'duration=', '')
  if ($dur -le 0.1) { Write-Host 'Audio is empty' -ForegroundColor Red; exit 1 }
}
Write-Host 'Piper smoke test PASSED' -ForegroundColor Green
if (-not $Keep) { Remove-Item -Force $Out }
