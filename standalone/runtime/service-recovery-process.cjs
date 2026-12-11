'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {registration} = require('./service-launcher.cjs');
const {ownerState, processIdentityAsync} = require('./service-process.cjs');
const {failure} = require('./service-ipc.cjs');
const run = promisify(execFile);
const limits = {encoding:'utf8', windowsHide:true, timeout:10000, maxBuffer:16384};

// Bind to actual process handles before verifying start times or adding members to
// the job. The job also contains children created after their parent was added.
const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:RUNDIX_RECOVERY_TARGET | ConvertFrom-Json
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RundixJob {
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
    [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr p, out long start, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", EntryPoint="CreateJobObjectW", ExactSpelling=true)] public static extern IntPtr CreateJobObject(IntPtr attrs, IntPtr name);
    [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr p, IntPtr job, out bool member);
    [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr p);
    [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@
$handles = [Collections.Generic.List[IntPtr]]::new()
$jobs = [Collections.Generic.List[IntPtr]]::new()
function Open-Identity($id, $expected) {
    # Query, set-quota and terminate. Keep the handle alive until shutdown finishes.
    $handle = [RundixJob]::OpenProcess(0x1101, $false, $id)
    if ($handle -eq [IntPtr]::Zero) { throw 'open_failed' }
    $handles.Add($handle)
    [long]$start = 0; [long]$exit = 0; [long]$kernel = 0; [long]$user = 0
    if (![RundixJob]::GetProcessTimes($handle, [ref]$start, [ref]$exit, [ref]$kernel, [ref]$user) -or
        $exit -ne 0 -or [Math]::Abs([DateTime]::FromFileTimeUtc($start).Ticks - $expected) -gt 100000) {
        throw 'start_mismatch'
    }
    @{Handle=$handle; Start=$start}
}
function Attach-Job($handle, $parentJob) {
    if ($parentJob -ne [IntPtr]::Zero) {
        [bool]$inherited = $false
        if (![RundixJob]::IsProcessInJob($handle, $parentJob, [ref]$inherited)) { throw 'job_query_failed' }
        if ($inherited) { return $parentJob }
    }
    # A pre-existing child may already belong to a different Windows job hierarchy.
    $job = [RundixJob]::CreateJobObject([IntPtr]::Zero, [IntPtr]::Zero)
    if ($job -eq [IntPtr]::Zero) { throw 'job_create_failed' }
    $jobs.Add($job)
    if (![RundixJob]::AssignProcessToJobObject($job, $handle)) { throw 'job_assign_failed' }
    $job
}
try {
    $owner = Open-Identity $target.pid ([long]$target.processStart)
    $row = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $target.pid) -Property CommandLine,ExecutablePath
    if (!$row -or $row.ExecutablePath -ine $target.image -or $row.CommandLine -inotmatch $target.commandPattern) {
        throw 'invocation_mismatch'
    }
    if ($target.stop) {
        $owner.Job = Attach-Job $owner.Handle ([IntPtr]::Zero)
        $members = @{}
        $members[[int]$target.pid] = $owner
        for ($pass=0; $pass -lt 8; $pass++) {
            $previous = $members.Count
            $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate |
                Sort-Object CreationDate)
            foreach ($child in $rows) {
                $parent = $members[[int]$child.ParentProcessId]
                $id = [int]$child.ProcessId
                if (!$parent -or $members.ContainsKey($id) -or !$child.CreationDate) { continue }
                $created = $child.CreationDate.ToUniversalTime()
                if ($created.ToFileTimeUtc() -lt $parent.Start - 100000) { continue }
                $member = Open-Identity $id $created.Ticks
                if ($member.Start -lt $parent.Start) { continue }
                $member.Job = Attach-Job $member.Handle $parent.Job
                $members[$id] = $member
            }
            if ($members.Count -eq $previous) { break }
        }
        if ($pass -eq 8) { throw 'recovery_required' }
        [Console]::WriteLine('prepared')
        if ([Console]::ReadLine() -cne 'stop') { throw 'recovery_cancelled' }
        for ($index=$jobs.Count-1; $index -ge 0; $index--) {
            if (![RundixJob]::TerminateJobObject($jobs[$index], 1)) { throw 'recovery_required' }
        }
    }
    'verified'
} finally {
    foreach ($job in $jobs) { [void][RundixJob]::CloseHandle($job) }
    foreach ($handle in $handles) { [void][RundixJob]::CloseHandle($handle) }
}
`;
const encodedScript = Buffer.from(windowsScript,'utf16le').toString('base64');
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quotePattern = value => /\s/.test(value) ? '"' + escapeRegex(value) + '"' :
  '(?:' + escapeRegex(value) + '|' + '"' + escapeRegex(value) + '")';

function runWindowsStop(executable, argv, options, authorize) {
  return new Promise((resolve,reject)=>{
    let output = '', authorization, refusal;
    const helper = execFile(executable,argv,{...options,timeout:20000},(error,stdout)=>{
      if (refusal || error || !authorization || stdout.trim().split(/\r?\n/).at(-1) !== 'verified')
        reject(refusal || failure('owner_unverified'));
      else resolve();
    });
    helper.stdin.on('error',()=>{});
    helper.stdout.on('data',chunk=>{
      if (authorization) return;
      output += chunk;
      if (!output.includes('\n')) return;
      authorization = (async()=>{
        try {
          if (output.trim() !== 'prepared') throw failure('owner_unverified');
          await authorize();
          helper.stdin.end('stop\n');
        } catch (error) {
          refusal = error;
          helper.stdin.end();
        }
      })();
    });
  });
}

async function verifyProcess(root, identity, authorize, signal) {
  try {
    const {pid,processStart,entryPath} = identity;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || typeof processStart !== 'string')
      throw failure('owner_unverified');
    const installed = registration(root);
    if (entryPath !== installed.entryPath) throw failure('owner_unverified');
    const authorizeInstalled = async () => {
      await authorize();
      const latest = registration(root);
      if (latest.entryPath !== entryPath || latest.nodePath !== installed.nodePath) throw failure('owner_changed');
    };
    const image = fs.realpathSync(installed.nodePath);
    const args = [entryPath, '--service-root', root];
    signal?.throwIfAborted();
    if (process.platform === 'win32') {
      if (!/^\d{15,19}$/.test(processStart)) throw failure('owner_unverified');
      const commandPattern = '\\A' + [installed.nodePath,...args].map(quotePattern).join(' ') + '\\z';
      const target = {pid,processStart,image,commandPattern,stop:!!authorize};
      const executable = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
      const argv = ['-NoProfile','-NonInteractive','-EncodedCommand',encodedScript];
      const options = {...limits, signal, env:{...process.env,RUNDIX_RECOVERY_TARGET:JSON.stringify(target)}};
      if (authorize) return await runWindowsStop(executable,argv,options,authorizeInstalled);
      const {stdout} = await run(executable,argv,options);
      if (stdout.trim() !== 'verified') throw failure('owner_unverified');
      return;
    }
    // The normal launcher creates a detached process group. Inspect only this
    // owner and require the exact installed service invocation and group leader.
    if (process.platform === 'linux') {
      const proc = '/proc/' + pid + '/';
      const stat = fs.readFileSync(proc+'stat','utf8');
      const fields = stat.slice(stat.lastIndexOf(')')+2).split(' ');
      const argv = fs.readFileSync(proc+'cmdline').toString().split('\0');
      if (Number(fields[2]) !== pid || Number(fields[3]) !== pid || fs.realpathSync(proc+'exe') !== image ||
          argv.length !== 5 || argv[0] !== installed.nodePath || args.some((arg,i)=>argv[i+1] !== arg))
        throw failure('owner_unverified');
    } else if (process.platform === 'darwin') {
      const {stdout} = await run('/bin/ps',['-ww','-p',String(pid),'-o','pgid=','-o','command='],{...limits,signal});
      if (stdout.trim() !== [pid,installed.nodePath,...args].join(' ')) throw failure('owner_unverified');
    } else throw failure('owner_unverified');
    if (authorize) await authorizeInstalled();
    const current = await processIdentityAsync(pid);
    if (ownerState(identity,()=>current) !== 'alive') throw failure('owner_unverified');
    signal?.throwIfAborted();
    if (authorize) process.kill(-pid,'SIGKILL');
  } catch (error) {
    // OS queries can report invocation strings and paths. Keep errors coded.
    if (['owner_responding','owner_changed','discovery_unavailable','ipc_security_unavailable'].includes(error.code))
      throw failure(error.code);
    throw failure('owner_unverified');
  }
}

function recoveryProcess(root) {
  return {
    async verifyEntry(identity, signal) {
      try {await verifyProcess(root,identity,false,signal); return true;} catch {return false;}
    },
    stopVerified:(identity,authorize)=>verifyProcess(root,identity,authorize)
  };
}
module.exports = {recoveryProcess};
