# Runs the timing experiment only on mains power, until it is complete.
#  - Mains power steady for two minutes: starts Docker Desktop if it is closed, waits for the services to settle, starts a container.
#  - Power lost: stops the container at once (the owner in training is repeated later). After 30 s on battery it stops Docker
#    Desktop, and once nobody has touched the keyboard or mouse for 3 minutes it hibernates the PC (owner's request, 18 Dec 2026).
#  -Dry only writes what it would do for the last two actions. Changes no Windows setting.
param([int]$First = 5, [switch]$Dry)
$dir = 'C:\Ali\Master Thesis\project\continuum\artifacts\review_r1'
$log = Join-Path $dir 'resume_on_power.log'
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
function Test-Done { [bool](Select-String -LiteralPath (Join-Path $dir 'ft_run.log') -Pattern '^ALL DONE' -Quiet) }
function Test-Docker { docker info --format '{{.ServerVersion}}' 2>$null | Out-Null; $LASTEXITCODE -eq 0 }
function Get-Load { $s = docker stats --no-stream --format '{{.CPUPerc}}' 2>$null; if ($LASTEXITCODE -ne 0) { return 999 }; ($s | ForEach-Object { [double]($_ -replace '%', '') } | Measure-Object -Sum).Sum }

$n = $First; $steady = 0; $battery = $null; $dockerStopped = $false
Write-Line "waiting for mains power$(if ($Dry) { ' (dry run)' })"
while (-not (Test-Done)) {
  if (-not (Test-Mains)) {
    $steady = 0
    if (-not $battery) { $battery = Get-Date }
    $onBattery = ((Get-Date) - $battery).TotalSeconds
    if ($onBattery -gt 3600 * 3) { $battery = Get-Date; $dockerStopped = $false }          # woken after a long sleep, start the count again
    if ($onBattery -ge 30 -and -not $dockerStopped) {
      if ($Dry) { Write-Line 'would stop Docker Desktop' } else { Write-Line 'on battery for 30 s, stopping Docker Desktop'; docker desktop stop 2>$null | Out-Null }
      $dockerStopped = $true
    }
    if ($dockerStopped -and [Idle]::Seconds() -ge 180) {
      if ($Dry) { Write-Line 'would hibernate' } else { Write-Line 'no input for 3 minutes, hibernating'; shutdown.exe /h }
      Start-Sleep -Seconds 120; $battery = Get-Date                                           # after the wake-up, leave time before the next one
    }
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
  }
  $calm = 0; $t = 0                                                                          # the cluster's own start-up must not be timed
  while ($calm -lt 3 -and $t -lt 90 -and (Test-Mains)) { if ((Get-Load) -lt 60) { $calm++ } else { $calm = 0 }; $t++; Start-Sleep -Seconds 10 }
  if (-not (Test-Mains)) { $steady = 0; continue }
  $name = "r1-ft$n"
  docker run -d --name $name --user 0:0 --entrypoint sh -v 'C:/Ali/Master Thesis/project/continuum:/app' -w /app --cpus 6 --memory 5g continuum/model-api:local artifacts/review_r1/run_ft_batches.sh | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Line "docker could not start $name, trying again in a minute"; $n++; $steady = 0; Start-Sleep -Seconds 60; continue }
  Write-Line "started $name"; $n++
  while ((docker inspect -f '{{.State.Running}}' $name 2>$null) -eq 'true') {
    [void][W.P]::SetThreadExecutionState([uint32]2147483649)
    if (-not (Test-Mains)) {
      $at = (Get-Date).AddSeconds(-12)
      docker stop -t 0 $name | Out-Null
      # a model saved in the seconds between the loss of power and this check was partly timed on battery: its owner is repeated
      foreach ($f in Get-ChildItem -LiteralPath (Join-Path $dir 'ft\parts\all') -Recurse -Filter *.json | Where-Object { $_.LastWriteTime -ge $at }) {
        $to = Join-Path $dir ('ft\set_aside_battery\all\' + $f.Directory.Name); New-Item -ItemType Directory -Force $to | Out-Null
        Move-Item -LiteralPath $f.FullName -Destination (Join-Path $to $f.Name) -Force
      }
      Write-Line "power lost, stopped $name"
      $battery = Get-Date
    }
    Start-Sleep -Seconds 5
  }
  [void][W.P]::SetThreadExecutionState([uint32]2147483648)
  $steady = 0
  if (Select-String -LiteralPath (Join-Path $dir 'ft_run.log') -Pattern '^STOPPED' -Quiet) { Write-Line 'the run stopped by itself, see ft_run.log'; break }
}
if (Test-Done) { Write-Line 'ALL DONE' }
