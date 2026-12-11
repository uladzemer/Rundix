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
    if ($handle -eq [IntPtr]::Zero) {
        $handle = [RundixJob]::OpenProcess(0x1000, $false, $id)
        if ($handle -eq [IntPtr]::Zero) { return }
        $queryOnly = $true
    }
    $handles.Add($handle)
    [long]$start = 0; [long]$exit = 0; [long]$kernel = 0; [long]$user = 0
    if (![RundixJob]::GetProcessTimes($handle, [ref]$start, [ref]$exit, [ref]$kernel, [ref]$user) -or
        $exit -ne 0 -or [Math]::Abs([DateTime]::FromFileTimeUtc($start).Ticks - $expected) -gt 100000) {
        return
    }
    if ($queryOnly) { throw 'recovery_required' }
    @{Handle=$handle; Start=$start}
}
function Test-Exited($handle) {
    [long]$start = 0; [long]$exit = 0; [long]$kernel = 0; [long]$user = 0
    [RundixJob]::GetProcessTimes($handle, [ref]$start, [ref]$exit, [ref]$kernel, [ref]$user) -and $exit -ne 0
}
function Attach-Job($handle, $parentJob) {
    if ($parentJob -ne [IntPtr]::Zero) {
        [bool]$inherited = $false
        if (![RundixJob]::IsProcessInJob($handle, $parentJob, [ref]$inherited)) {
            if (Test-Exited $handle) { return }
            throw 'recovery_required'
        }
        if ($inherited) { return $parentJob }
    }
    # A pre-existing child may already belong to a different Windows job hierarchy.
    $job = [RundixJob]::CreateJobObject([IntPtr]::Zero, [IntPtr]::Zero)
    if ($job -eq [IntPtr]::Zero) { throw 'job_create_failed' }
    $jobs.Add($job)
    if (![RundixJob]::AssignProcessToJobObject($job, $handle)) {
        if (Test-Exited $handle) { return }
        throw 'recovery_required'
    }
    $job
}
function Read-Tree {
    $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate |
        Sort-Object CreationDate)
    foreach ($child in $rows) {
        $parent = $members[[int]$child.ParentProcessId]
        $id = [int]$child.ProcessId
        if (!$parent -or $members.ContainsKey($id)) { continue }
        if (!$child.CreationDate) { throw 'recovery_required' }
        $created = $child.CreationDate.ToUniversalTime()
        if ($created.ToFileTimeUtc() -lt $parent.Start - 100000) { continue }
        $member = Open-Identity $id $created.Ticks
        if (!$member) {
            $current = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id) -Property ParentProcessId,CreationDate
            if ($current -and $current.ParentProcessId -eq $child.ParentProcessId -and
                (!$current.CreationDate -or $current.CreationDate.ToUniversalTime() -eq $created)) {
                throw 'recovery_required'
            }
            # Retain the ancestry from this snapshot to catch surviving grandchildren.
            $members[$id] = @{Start=$created.ToFileTimeUtc()}
            continue
        }
        if ($member.Start -lt $parent.Start) { continue }
        if (!$parent.Handle) { throw 'recovery_required' }
        $member.Parent = $parent
        $members[$id] = $member
        $unassigned.Add($member)
    }
}
function Attach-Children {
    foreach ($member in $unassigned) {
        if (Test-Exited $member.Handle) { continue }
        if (!$member.Parent.Job) { throw 'recovery_required' }
        $member.Job = Attach-Job $member.Handle $member.Parent.Job
    }
    $unassigned.Clear()
}
try {
    $owner = Open-Identity $target.pid ([long]$target.processStart)
    if (!$owner) { throw 'owner_unverified' }
    $row = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $target.pid) -Property CommandLine,ExecutablePath
    if (!$row -or $row.ExecutablePath -ine $target.image -or $row.CommandLine -inotmatch $target.commandPattern) {
        throw 'invocation_mismatch'
    }
    if ($target.stop) {
        $members = @{}
        $members[[int]$target.pid] = $owner
        $unassigned = [Collections.Generic.List[object]]::new()
        Read-Tree
        # Recheck IPC after collecting identities, before changing job membership.
        [Console]::WriteLine('verified_owner')
        if ([Console]::ReadLine() -cne 'inspect') { throw 'recovery_cancelled' }
        $owner.Job = Attach-Job $owner.Handle ([IntPtr]::Zero)
        if (!$owner.Job) { throw 'owner_unverified' }
        Attach-Children
        for ($pass=0; $pass -lt 8; $pass++) {
            $previous = $members.Count
            Read-Tree
            Attach-Children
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
} catch {
    if ($_.Exception.Message -ceq 'recovery_required') { [Console]::WriteLine('recovery_required') }
    throw
} finally {
    foreach ($job in $jobs) { [void][RundixJob]::CloseHandle($job) }
    foreach ($handle in $handles) { [void][RundixJob]::CloseHandle($handle) }
}
`;
const encodedScript = Buffer.from(windowsScript,'utf16le').toString('base64');
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quotePattern = value => /\s/.test(value) ? '"' + escapeRegex(value) + '"' :
  '(?:' + escapeRegex(value) + '|' + '"' + escapeRegex(value) + '")';

function verifyRegistration(root, {pid,processStart,entryPath}) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || typeof processStart !== 'string' ||
      typeof entryPath !== 'string' || !path.isAbsolute(entryPath)) throw failure('owner_unverified');
  const parts = path.relative(root,entryPath).split(path.sep);
  const [versions, version, runtime, filename] = parts;
  if (parts.length !== 4 || versions !== 'versions' || !/^[0-9][\w.-]+$/.test(version) ||
      runtime !== 'runtime' || filename !== 'service-main.cjs' || path.join(root,...parts) !== entryPath)
    throw failure('owner_unverified');
  let target = root;
  for (const [index,segment] of parts.entries()) {
    target = path.join(target,segment);
    const info = fs.lstatSync(target);
    if (info.isSymbolicLink() || (index === 3 ? !info.isFile() : !info.isDirectory()))
      throw failure('owner_unverified');
  }
  if (path.relative(path.join(fs.realpathSync(root),...parts),fs.realpathSync(entryPath)))
    throw failure('owner_unverified');
  return registration(root);
}

function runWindowsStop(executable, argv, options, authorize) {
  return new Promise((resolve,reject)=>{
    let output = '', phase = 'verified_owner', refusal;
    const helper = execFile(executable,argv,{...options,timeout:30000},(error,stdout)=>{
      const final = stdout.trim().split(/\r?\n/).at(-1);
      if (!refusal && !error && phase === 'verified' && final === 'verified') resolve();
      else reject(refusal || failure(final === 'recovery_required' ? final : 'watchdog_helper_failed'));
    });
    helper.stdin.on('error',()=>{});
    helper.stdout.on('data',async chunk=>{
      if (refusal || phase === 'verified') return;
      output += chunk;
      if (!output.includes('\n')) return;
      const message = output.trim();
      output = '';
      if (message !== phase) {helper.stdin.end();return;}
      try {
        const stop = phase === 'prepared';
        await authorize(stop);
        phase = stop ? 'verified' : 'prepared';
        if (stop) helper.stdin.end('stop\n');else helper.stdin.write('inspect\n');
      } catch (error) {
        refusal = error;
        helper.stdin.end();
      }
    });
  });
}

async function verifyProcess(root, identity, authorize, signal) {
  try {
    const {pid,processStart,entryPath} = identity;
    const installed = verifyRegistration(root,identity);
    const authorizeInstalled = async (stop = true) => {
      await authorize(stop);
      const latest = verifyRegistration(root,identity);
      if (latest.nodePath !== installed.nodePath || fs.realpathSync(latest.nodePath) !== image) throw failure('owner_changed');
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
      const {stdout} = await run(executable,argv,options).catch(()=>{throw failure('watchdog_helper_failed');});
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
    if (['owner_responding','owner_changed','discovery_unavailable','ipc_security_unavailable','watchdog_ineligible',
      'watchdog_history_unavailable','watchdog_history_corrupt',
      'watchdog_backoff','watchdog_paused','watchdog_helper_failed','recovery_required'].includes(error.code))
      throw Object.assign(failure(error.code),error.code === 'watchdog_paused' ? {resumeAt:error.resumeAt} : undefined);
    throw failure('owner_unverified');
  }
}

function recoveryProcess(root) {
  return {
    async verifyEntry(identity, signal) {
      try {await verifyProcess(root,identity,false,signal); return true;} catch {return false;}
    },
    verifyRegistration(identity) {
      try {verifyRegistration(root,identity);return true;} catch {return false;}
    },
    stopVerified:(identity,authorize)=>verifyProcess(root,identity,authorize)
  };
}
module.exports = {recoveryProcess};
