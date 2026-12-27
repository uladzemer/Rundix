param([ValidateSet('host.cjs','mcp-host.cjs','service-mode-host.cjs','new-session-host.cjs','titles-host.cjs','local-auth-host.cjs','reconnect-host.cjs','cli-install-host.cjs','cli-updates-host.cjs','pasted-image-host.cjs','mode-queue-host.cjs','follow-ups-host.cjs','fast-host.cjs','startup-host.cjs','control-motion-host.cjs','activity-host.cjs','context-display-host.cjs','notifications-host.cjs','toggle-response-host.cjs','browser-host.cjs')][string]$TestFile='host.cjs',[switch]$ForceReducedMotion)
# Snapshot real roots in the parent before Code can activate the extension.
if($env:RUNDIX_TEST_ISOLATED -ne '1'){
  $isolationArgs=@((Join-Path $PSScriptRoot 'run-isolated.cjs'),'--host',$TestFile)
  if($ForceReducedMotion){$isolationArgs+='-ForceReducedMotion'}
  & node @isolationArgs
  exit $LASTEXITCODE
}
foreach($isolationKey in @('RUNDIX_SERVICE_ROOT','RUNDIX_PROVIDER_CONFIG_DIR','RUNDIX_SERVICE_ENDPOINT_NAMESPACE')){
  if(-not [Environment]::GetEnvironmentVariable($isolationKey)){throw 'Missing test isolation override.'}
}
$ErrorActionPreference='Stop'
$workbenchRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$workbenchCode=Join-Path $env:LOCALAPPDATA 'Programs/Microsoft VS Code/Code.exe'
$workbenchProfile=Join-Path $workbenchRoot ('.verification/host-'+[guid]::NewGuid().ToString('N'))
$workbenchExtensions=Join-Path $workbenchRoot '.verification/isolated-extensions'
New-Item -ItemType Directory -Path $workbenchExtensions -Force | Out-Null
$workbenchProject=Join-Path $workbenchProfile 'fixture-project'
New-Item -ItemType Directory -Path $workbenchProject -Force | Out-Null
if($TestFile -eq 'service-mode-host.cjs'){
  $serviceTestUser=Join-Path $workbenchProfile 'User'
  New-Item -ItemType Directory -Path $serviceTestUser -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $serviceTestUser 'settings.json') -Value '{"rundix.mcpService":"service","rundix.cliAutoUpdate":false}' -Encoding utf8
}
if($TestFile -eq 'reconnect-host.cjs'){
  # A background CLI update replaces the connection that this test kills.
  $reconnectTestUser=Join-Path $workbenchProfile 'User'
  New-Item -ItemType Directory -Path $reconnectTestUser -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $reconnectTestUser 'settings.json') -Value '{"rundix.cliAutoUpdate":false}' -Encoding utf8
}
$workbenchDevelopment=Join-Path $workbenchProfile 'development-extension'
& node (Join-Path $PSScriptRoot 'prepare-host.cjs') $workbenchDevelopment (Join-Path $PSScriptRoot $TestFile)
if($LASTEXITCODE -ne 0){throw 'Failed to prepare isolated source extension.'}
$workbenchArgs=@(('--user-data-dir="{0}"' -f $workbenchProfile),('--extensions-dir="{0}"' -f $workbenchExtensions),('--extensionDevelopmentPath="{0}"' -f $workbenchDevelopment),('--extensionTestsPath="{0}"' -f (Join-Path $PSScriptRoot $TestFile)),'--skip-welcome','--skip-release-notes','--disable-workspace-trust','--new-window',('"{0}"' -f $workbenchProject))
if($ForceReducedMotion){$workbenchArgs+='--force-prefers-reduced-motion'}
$workbenchReport=Join-Path $workbenchRoot ('.verification/' + [IO.Path]::GetFileNameWithoutExtension($TestFile) + '.json')
Remove-Item -LiteralPath $workbenchReport -Force -ErrorAction SilentlyContinue
$workbenchNodeMode=$env:ELECTRON_RUN_AS_NODE
try{Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue;$workbenchProcess=Start-Process -FilePath $workbenchCode -ArgumentList $workbenchArgs -WindowStyle Hidden -PassThru -Wait}finally{$env:ELECTRON_RUN_AS_NODE=$workbenchNodeMode}
$workbenchResult=Get-Content -LiteralPath (Join-Path $workbenchRoot ('.verification/' + [IO.Path]::GetFileNameWithoutExtension($TestFile) + '.json')) -Raw | ConvertFrom-Json
$workbenchResult | ConvertTo-Json
if(-not $workbenchResult.passed -or $workbenchProcess.ExitCode -ne 0){throw 'Workbench extension host validation failed.'}
