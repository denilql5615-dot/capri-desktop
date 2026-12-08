# one sample via WMI perf classes (language-independent): CPU, memory, disk, top processes by CPU and private RAM
$o = [ordered]@{ t = (Get-Date -Format 'HH:mm:ss') }
$cpu = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'"
$o.cpuUtil = $cpu.PercentProcessorUtility; $o.cpuPerf = $cpu.PercentProcessorPerformance; $o.dpc = $cpu.PercentDPCTime
$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$o.availGB = [math]::Round($m.AvailableMBytes / 1024, 2); $o.pagesSec = $m.PagesPerSec; $o.commitGB = [math]::Round($m.CommittedBytes / 1GB, 2)
$sys = Get-CimInstance Win32_PerfFormattedData_PerfOS_System; $o.queue = $sys.ProcessorQueueLength
$d = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"; $o.diskPct = $d.PercentDiskTime; $o.diskReadMBs = [math]::Round($d.DiskReadBytesPersec / 1MB, 1)
$p = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ? { $_.Name -notin '_Total', 'Idle' }
$o.top = (($p | sort PercentProcessorTime -Desc | select -First 8) | % { "$($_.Name)=$([math]::Round($_.PercentProcessorTime / 100, 2))" }) -join ' '
$o.ram = (($p | ? { $_.Name -match '^(strata-poly|llama-server|python|electron|FreeTube|camoufox|dwm|kensaku)' } | sort WorkingSetPrivate -Desc | select -First 6) | % { "$($_.Name)=$([math]::Round($_.WorkingSetPrivate / 1GB, 2))" }) -join ' '
$o | ConvertTo-Json -Compress
