# One sample, as Task Manager shows it: memory in use / available / standby cache / modified / compressed / commit,
# CPU, disk, and every process grouped by name (sum of private working set = Task Manager's "Memory" column,
# plus the full working set with shared and file-mapped pages, e.g. the model file PolyStrata maps).
$o = [ordered]@{ t = (Get-Date -Format 'HH:mm:ss') }
$cpu = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'"
$o.cpuUtil = $cpu.PercentProcessorUtility; $o.cpuPerf = $cpu.PercentProcessorPerformance; $o.dpc = $cpu.PercentDPCTime
$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$os = Get-CimInstance Win32_OperatingSystem
$o.totalGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
$o.availGB = [math]::Round($m.AvailableMBytes / 1024, 2)
$o.inUseGB = [math]::Round($o.totalGB - $o.availGB, 2)
$o.standbyGB = [math]::Round(($m.StandbyCacheCoreBytes + $m.StandbyCacheNormalPriorityBytes + $m.StandbyCacheReserveBytes) / 1GB, 2)
$o.freeZeroGB = [math]::Round(($m.FreeAndZeroPageListBytes) / 1GB, 2)
$o.modifiedGB = [math]::Round($m.ModifiedPageListBytes / 1GB, 2)
$o.commitGB = [math]::Round($m.CommittedBytes / 1GB, 2); $o.commitLimitGB = [math]::Round($m.CommitLimit / 1GB, 2)
$o.pagesSec = $m.PagesPerSec; $o.pageReadsSec = $m.PageReadsPersec
# memory that no process column shows in Task Manager: kernel pools, drivers, system cache
$o.poolNonpagedGB = [math]::Round($m.PoolNonpagedBytes / 1GB, 2); $o.poolPagedGB = [math]::Round($m.PoolPagedResidentBytes / 1GB, 2)
$o.driverGB = [math]::Round($m.SystemDriverResidentBytes / 1GB, 2); $o.sysCacheGB = [math]::Round($m.SystemCacheResidentBytes / 1GB, 2)
# GPU memory held in RAM, per adapter (NVIDIA spill, Radeon 780M has no VRAM of its own)
$o.gpuShared = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | % { @{ id = ($_.Name -replace '^luid_0x00000000_(0x[0-9A-F]+)_phys_0$', '$1'); dedGB = [math]::Round($_.DedicatedUsage / 1GB, 2); sharedGB = [math]::Round($_.SharedUsage / 1GB, 2) } } | ? { $_.dedGB -gt 0.05 -or $_.sharedGB -gt 0.05 })
$sys = Get-CimInstance Win32_PerfFormattedData_PerfOS_System; $o.queue = $sys.ProcessorQueueLength
$d = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"; $o.diskPct = $d.PercentDiskTime; $o.diskReadMBs = [math]::Round($d.DiskReadBytesPersec / 1MB, 1)
$p = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ? { $_.Name -notin '_Total', 'Idle' }
$o.top = (($p | sort PercentProcessorTime -Desc | select -First 8) | % { "$($_.Name)=$([math]::Round($_.PercentProcessorTime / 100, 2))" }) -join ' '
# group "camoufox#13" -> "camoufox"
$g = $p | group { ($_.Name -replace '#\d+$', '') } | % {
  [pscustomobject]@{ n = $_.Name; c = $_.Count; priv = ($_.Group | measure WorkingSetPrivate -Sum).Sum; ws = ($_.Group | measure WorkingSet -Sum).Sum; big = ($_.Group | measure WorkingSetPrivate -Max).Maximum }
}
$o.procs = @($g | sort priv -Desc | select -First 18 | % { @{ n = $_.n; c = $_.c; privGB = [math]::Round($_.priv / 1GB, 2); wsGB = [math]::Round($_.ws / 1GB, 2); maxOneGB = [math]::Round($_.big / 1GB, 2) } })
$o.privAllGB = [math]::Round(($p | measure WorkingSetPrivate -Sum).Sum / 1GB, 2)
# shared and file-mapped pages counted once per process (a mapped model file shows up here, not in private)
$o.wsAllGB = [math]::Round(($p | measure WorkingSet -Sum).Sum / 1GB, 2)
$o.vmGB = [math]::Round((($p | ? { $_.Name -match '^(vmmem|vmmemWSL|Vmmem)' }) | measure WorkingSet -Sum).Sum / 1GB, 2)
# kept for the older reports
$o.ram = (($p | ? { $_.Name -match '^(strata-poly|llama-server|python|electron|FreeTube|camoufox|dwm|kensaku)' } | sort WorkingSetPrivate -Desc | select -First 6) | % { "$($_.Name)=$([math]::Round($_.WorkingSetPrivate / 1GB, 2))" }) -join ' '
$o | ConvertTo-Json -Compress -Depth 4
