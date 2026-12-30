$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = 'C:\Program Files\nodejs\node.exe'
$index = Join-Path $repo 'index.js'
$log = Join-Path $repo 'bot.log'
$errorLog = Join-Path $repo 'bot-error.log'

Set-Location -LiteralPath $repo
$restartDelay = 10

while ($true) {
  foreach ($path in @($log, $errorLog)) {
    if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 10MB) {
      Move-Item -LiteralPath $path -Destination "$path.1" -Force
    }
  }
  $started = Get-Date -Format o
  Add-Content -LiteralPath $log -Value "[$started] [WATCHDOG] Starting bot."
  $runStarted = Get-Date
  # Use cmd for byte-preserving append redirection, but explicitly hide its
  # window so the watchdog never leaves a console on the desktop.
  $command = "`"$node`" `"$index`" 1>>`"$log`" 2>>`"$errorLog`""
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = 'cmd.exe'
  $startInfo.Arguments = "/d /s /c `"$command`""
  # Scheduled tasks start under System32 unless an explicit child working
  # directory is supplied. yt-dlp needs a writable current directory for
  # temporary files, so keep the bot process inside its own repository.
  $startInfo.WorkingDirectory = $repo
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  [void]$process.Start()
  $process.WaitForExit()
  $exitCode = $process.ExitCode
  $stopped = Get-Date -Format o
  if ($exitCode -eq 0) {
    Add-Content -LiteralPath $log -Value "[$stopped] [WATCHDOG] Bot stopped cleanly; watchdog is exiting."
    break
  }
  if ($exitCode -eq 75) {
    Add-Content -LiteralPath $log -Value "[$stopped] [WATCHDOG] Planned daily restart; relaunching bot in 3 seconds."
    Start-Sleep -Seconds 3
    $restartDelay = 10
    continue
  }
  if (((Get-Date) - $runStarted).TotalMinutes -ge 10) { $restartDelay = 10 }
  Add-Content -LiteralPath $errorLog -Value "[$stopped] [WATCHDOG] Bot exited with code $exitCode; restarting in $restartDelay seconds."
  Start-Sleep -Seconds $restartDelay
  $restartDelay = [Math]::Min($restartDelay * 2, 300)
}
