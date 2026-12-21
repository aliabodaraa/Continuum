# Runs part C (PREREGISTRATION_R3.md, accuracy only) in $Parts containers until every part is complete.
# No time is measured, so the charger does not matter for the result. The owner's rule for a power cut is kept all the same
# (18 Dec 2026): stop the run, after 30 s on battery stop Docker Desktop, and once nobody has touched the keyboard or mouse
# for 3 minutes hibernate the PC. When mains power is back for two minutes the unfinished parts are started again.
param([int]$Parts = 4, [int]$Gen = 1)
$dir = 'C:\Ali\Master Thesis\project\continuum\artifacts\review_r1'
$log = Join-Path $dir 'resume_on_power_sb.log'
Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Idle {
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  public static double Seconds() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return ((uint)Environment.TickCount - i.dwTime) / 1000.0; }
}
'@
function Write-Line($t) { $l = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $t"; $l; Add-Content -LiteralPath $log -Value $l -Encoding utf8 }
function Test-Mains { (Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1).PowerOnline -eq $true }
function Test-Docker { docker info --format '{{.ServerVersion}}' 2>$null | Out-Null; $LASTEXITCODE -eq 0 }
function Test-Part($k, $pattern) { $f = Join-Path $dir "sb_part_$k.log"; (Test-Path -LiteralPath $f) -and [bool](Select-String -LiteralPath $f -Pattern $pattern -Quiet) }
function Get-Open { @(0..($Parts - 1) | Where-Object { -not (Test-Part $_ '^ALL DONE') }) }

$steady = 0; $battery = $null; $dockerStopped = $false
Write-Line "part C: $Parts parts, waiting for mains power"
while ((Get-Open).Count -gt 0) {
  if (-not (Test-Mains)) {
    $steady = 0
    if (-not $battery) { $battery = Get-Date }
    $onBattery = ((Get-Date) - $battery).TotalSeconds
    if ($onBattery -gt 3600 * 3) { $battery = Get-Date; $dockerStopped = $false }
    if ($onBattery -ge 30 -and -not $dockerStopped) { Write-Line 'on battery for 30 s, stopping Docker Desktop'; docker desktop stop 2>$null | Out-Null; $dockerStopped = $true }
    if ($dockerStopped -and [Idle]::Seconds() -ge 180) { Write-Line 'no input for 3 minutes, hibernating'; shutdown.exe /h; Start-Sleep -Seconds 120; $battery = Get-Date }
    Start-Sleep -Seconds 10; continue
  }
  $battery = $null; $dockerStopped = $false
  $steady++
  if ($steady -lt 12) { Start-Sleep -Seconds 10; continue }
  if (-not (Test-Docker)) {
    Write-Line 'mains power is back, starting Docker Desktop'
    docker desktop start 2>$null | Out-Null
    $t = 0; while (-not (Test-Docker) -and $t -lt 60 -and (Test-Mains)) { Start-Sleep -Seconds 10; $t++ }
    if (-not (Test-Docker)) { Write-Line 'Docker is not ready yet'; $steady = 0; continue }
    Start-Sleep -Seconds 90                                                                  # the cluster's own start-up
  }
  $names = @()
  foreach ($k in Get-Open) {
    if (Test-Part $k '^STOPPED') { continue }
    $name = "r3-sb$Gen-$k"
    docker run -d --name $name --user 0:0 --entrypoint sh -v 'C:/Ali/Master Thesis/project/continuum:/app' -w /app --cpus 5 --memory 3g continuum/model-api:local artifacts/review_r1/run_sb_batches.sh $k $Parts | Out-Null
    if ($LASTEXITCODE -eq 0) { $names += $name }
  }
  if ($names.Count -eq 0) { Write-Line 'no part could be started (a part stopped by itself?), see sb_part_*.log'; break }
  Write-Line "started $($names -join ', ')"; $Gen++
  while (@($names | Where-Object { (docker inspect -f '{{.State.Running}}' $_ 2>$null) -eq 'true' }).Count -gt 0) {
    [void][W.P]::SetThreadExecutionState([uint32]2147483649)
    if (-not (Test-Mains)) {
      foreach ($nm in $names) { docker stop -t 0 $nm 2>$null | Out-Null }
      Write-Line 'power lost, stopped the parts'
      $battery = Get-Date
    }
    Start-Sleep -Seconds 5
  }
  [void][W.P]::SetThreadExecutionState([uint32]2147483648)
  $steady = 0
}
if ((Get-Open).Count -eq 0) { Write-Line 'ALL DONE' }
