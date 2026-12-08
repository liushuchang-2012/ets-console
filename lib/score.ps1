# ETS 作业台 - 本机语音识别（Windows SAPI 5，内置，无需联网）
# 两趟识别：phrase（整句+词循环约束，适合朗读/跟读）、dictation（自由听写，适合回答/转述）
param(
  [Parameter(Mandatory=$true)][string]$WavFile,
  [string]$Text = "",
  [ValidateSet('both','phrase','dictation')][string]$Mode = "both",
  [string]$Culture = "en-US",
  [int]$MaxSeconds = 150
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

$script:dbg = New-Object System.Collections.ArrayList

function Out-Json($o) { $o | ConvertTo-Json -Compress -Depth 6 }

function New-Engine($ci) {
  try { $e = New-Object System.Speech.Recognition.SpeechRecognitionEngine($ci) }
  catch { $e = New-Object System.Speech.Recognition.SpeechRecognitionEngine }
  return $e
}

function Run-Pass($file, $ci, $kind, $plain, $max) {
  $e = New-Engine $ci
  $made = 0
  if ($kind -eq 'phrase' -and $plain.Length -gt 1) {
    try {
      $sentences = @($plain -split '(?<=[.!?;])\s+' | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 1 })
      $ch = New-Object System.Speech.Recognition.Choices
      foreach ($s in $sentences) { if ($s.Length -le 400) { [void]$ch.Add($s) } }
      if ($ch.Count -gt 0) {
        $gb = New-Object System.Speech.Recognition.GrammarBuilder
        $gb.Culture = $ci
        $gb.Append($ch)
        $e.LoadGrammar((New-Object System.Speech.Recognition.Grammar($gb)))
        $made = $made + 1
      }
    } catch { [void]$script:dbg.Add("sentence_grammar:" + $_.Exception.Message) }

    try {
      $words = @([regex]::Matches($plain.ToLower(), "[a-z0-9']+") | ForEach-Object { $_.Value } | Select-Object -Unique)
      if ($words.Count -gt 0 -and $words.Count -le 400) {
        $wc = New-Object System.Speech.Recognition.Choices
        foreach ($w in $words) { [void]$wc.Add($w) }
        $wb = New-Object System.Speech.Recognition.GrammarBuilder
        $wb.Culture = $ci
        $wb.Append($wc, 0, 60)
        $e.LoadGrammar((New-Object System.Speech.Recognition.Grammar($wb)))
        $made = $made + 1
      }
    } catch { [void]$script:dbg.Add("word_grammar:" + $_.Exception.Message) }
  }
  if ($kind -eq 'dictation' -or $made -eq 0) {
    try { $e.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar)) } catch {
      [void]$script:dbg.Add("dictation_grammar:" + $_.Exception.Message)
    }
  }
  [void]$script:dbg.Add("pass=$kind grammars=" + $e.Grammars.Count)

  # 注意：不要设置 InitialSilenceTimeout/BabbleTimeout/EndSilenceTimeout，
  # 在波形文件输入下会让 Recognize 直接返回 null（实测踩过）。
  $e.SetInputToWaveFile($file)

  $words = New-Object System.Collections.ArrayList
  $conf = New-Object System.Collections.ArrayList
  $deadline = (Get-Date).AddSeconds($max)
  while ((Get-Date) -lt $deadline) {
    $r = $null
    try { $r = $e.Recognize([TimeSpan]::FromSeconds(6)) } catch {
      [void]$script:dbg.Add("recognize:" + $_.Exception.Message); break
    }
    if ($null -eq $r) { break }
    foreach ($wd in $r.Words) { [void]$words.Add($wd.Text) }
    [void]$conf.Add([double]$r.Confidence)
  }
  $e.Dispose()

  $avg = 0.0
  if ($conf.Count -gt 0) { $avg = ($conf | Measure-Object -Average).Average }
  return [pscustomobject]@{
    text       = ($words -join " ")
    words      = @($words)
    confidence = [Math]::Round($avg, 3)
  }
}

try {
  if (-not (Test-Path -LiteralPath $WavFile)) { Out-Json @{ ok = $false; error = "wav_missing" }; exit 0 }
  $file = (Resolve-Path -LiteralPath $WavFile).Path

  $ci = New-Object System.Globalization.CultureInfo($Culture)
  $plain = (($Text -replace '<[^>]+>', ' ') -replace '&nbsp;', ' ') -replace '\s+', ' '
  $plain = $plain.Trim()

  $res = @{}
  if ($Mode -eq 'both' -or $Mode -eq 'phrase') { $res.phrase = Run-Pass $file $ci 'phrase' $plain $MaxSeconds }
  if ($Mode -eq 'both' -or $Mode -eq 'dictation') { $res.dictation = Run-Pass $file $ci 'dictation' $plain $MaxSeconds }

  Out-Json @{ ok = $true; engine = "SAPI:" + $ci.Name; results = $res; dbg = @($script:dbg) }
} catch {
  Out-Json @{ ok = $false; error = $_.Exception.Message; dbg = @($script:dbg) }
}
