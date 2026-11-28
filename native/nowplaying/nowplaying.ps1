# Persistent Windows SMTC (GlobalSystemMediaTransportControls) helper for Shiori.
# Reads one command per line on stdin and writes one UTF-8 JSON line on stdout.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime]

# Generic helper to await WinRT IAsyncOperation<T> cleanly in Windows PowerShell 5.1.
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($op, [Type]$resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait() | Out-Null
  return $task.Result
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ShioriWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@

function Friendly-AppName([string]$appId) {
  if (-not $appId) { return '' }
  $low = $appId.ToLowerInvariant()
  if ($low -like '*cloudmusic*' -or $low -like '*netease*') { return '网易云音乐' }
  if ($low -like '*qqmusic*') { return 'QQ 音乐' }
  if ($low -like '*spotify*') { return 'Spotify' }
  if ($low -like '*applemusic*') { return 'Apple Music' }
  if ($low -like '*kugou*') { return '酷狗音乐' }
  if ($low -like '*kuwo*') { return '酷我音乐' }
  if ($low -like '*foobar*') { return 'foobar2000' }
  if ($low -like '*msedge*') { return 'Microsoft Edge' }
  if ($low -like '*chrome*') { return 'Google Chrome' }
  if ($low -like '*firefox*') { return 'Firefox' }
  $base = [System.IO.Path]::GetFileNameWithoutExtension($appId)
  if ($base -like '*!*') { $base = $base.Split('!')[0] }
  if ($base -like '*_*') { $base = $base.Split('_')[0] }
  return $base
}

function Find-ProcessForApp([string]$appId) {
  if (-not $appId) { return $null }
  $name = [System.IO.Path]::GetFileNameWithoutExtension($appId)
  if ($name -and ($name -notlike '*!*')) {
    $p = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($p) { return $p }
    $p = Get-Process -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) { return $p }
  }
  $low = $appId.ToLowerInvariant()
  foreach ($hint in @('Spotify', 'cloudmusic', 'QQMusic', 'AppleMusic', 'foobar2000', 'msedge', 'chrome')) {
    if ($low -like "*$($hint.ToLowerInvariant())*") {
      $p = Get-Process -Name $hint -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
      if ($p) { return $p }
    }
  }
  return $null
}

$mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$lastSong = ''

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $line = $line.Trim()
  if (-not $line) { continue }
  $parts = $line -split ' ', 2
  $cmd = $parts[0]
  $arg = if ($parts.Length -gt 1) { $parts[1] } else { '' }
  try {
    if ($cmd -eq 'get') {
      $wantCover = ($arg -eq '1')
      $session = $mgr.GetCurrentSession()
      if ($null -eq $session) {
        [Console]::Out.WriteLine('{}')
        continue
      }
      $props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $info = $session.GetPlaybackInfo()
      $tl = $session.GetTimelineProperties()
      $appId = [string]$session.SourceAppUserModelId
      $title = [string]$props.Title
      if (-not $title) {
        [Console]::Out.WriteLine('{}')
        continue
      }
      $artist = [string]$props.Artist
      $album = [string]$props.AlbumTitle
      $playing = ($info.PlaybackStatus -eq [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackStatus]::Playing)
      $duration = $null
      $elapsed = $null
      if ($null -ne $tl) {
        $dur = ($tl.EndTime - $tl.StartTime).TotalSeconds
        if ($dur -gt 0) {
          $duration = [math]::Round($dur, 3)
          $pos = ($tl.Position - $tl.StartTime).TotalSeconds
          if ($playing -and $tl.LastUpdatedTime.Year -gt 2000) {
            $delta = ([DateTimeOffset]::UtcNow - $tl.LastUpdatedTime).TotalSeconds
            if ($delta -gt 0 -and $delta -lt 3600) { $pos += $delta }
          }
          $pos = [math]::Max(0, [math]::Min($dur, $pos))
          $elapsed = [math]::Round($pos, 3)
        }
      }
      $songKey = "$appId|$title|$artist"
      $artwork = $null
      $artworkType = $null
      if (($wantCover -or ($songKey -ne $lastSong)) -and $null -ne $props.Thumbnail) {
        try {
          $stream = Await-WinRT ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
          $size = [uint32]$stream.Size
          if ($size -gt 0 -and $size -lt 4194304) {
            $reader = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0))
            $null = Await-WinRT ($reader.LoadAsync($size)) ([uint32])
            $bytes = New-Object byte[] $size
            $reader.ReadBytes($bytes)
            $artwork = [Convert]::ToBase64String($bytes)
            $artworkType = if ($stream.ContentType) { [string]$stream.ContentType } else { 'image/jpeg' }
            $reader.Dispose()
          }
          $stream.Dispose()
        } catch {
          # Thumbnail unavailable
        }
      }
      $lastSong = $songKey
      $out = [ordered]@{
        app = $appId
        appName = (Friendly-AppName $appId)
        playing = $playing
        title = $title
        artist = if ($artist) { $artist } else { $null }
        album = if ($album) { $album } else { $null }
        duration = $duration
        elapsed = $elapsed
      }
      if ($artwork) {
        $out.artwork = $artwork
        $out.artworkType = $artworkType
      }
      [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress))
    } elseif ($cmd -eq 'send') {
      $session = $mgr.GetCurrentSession()
      if ($null -ne $session) {
        $op = switch ($arg) {
          'play'     { $session.TryPlayAsync() }
          'pause'    { $session.TryPauseAsync() }
          'toggle'   { $session.TryTogglePlayPauseAsync() }
          'next'     { $session.TrySkipNextAsync() }
          'previous' { $session.TrySkipPreviousAsync() }
          default    { $null }
        }
        if ($null -ne $op) { $null = Await-WinRT $op ([bool]) }
      }
      [Console]::Out.WriteLine('{"ok":true}')
    } elseif ($cmd -eq 'show') {
      $p = Find-ProcessForApp $arg
      if ($p -and $p.MainWindowHandle -ne 0) {
        if ([ShioriWin32]::IsIconic($p.MainWindowHandle)) {
          $null = [ShioriWin32]::ShowWindow($p.MainWindowHandle, 9)
        }
        $null = [ShioriWin32]::SetForegroundWindow($p.MainWindowHandle)
      } elseif ($arg -like '*!*') {
        Start-Process "shell:AppsFolder\$arg" -ErrorAction SilentlyContinue
      }
      [Console]::Out.WriteLine('{"ok":true}')
    } elseif ($cmd -eq 'exe') {
      $p = Find-ProcessForApp $arg
      $exePath = $null
      if ($p) {
        try { $exePath = $p.MainModule.FileName } catch {}
      }
      [Console]::Out.WriteLine((@{ path = $exePath } | ConvertTo-Json -Compress))
    } else {
      [Console]::Out.WriteLine('{}')
    }
  } catch {
    [Console]::Out.WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
