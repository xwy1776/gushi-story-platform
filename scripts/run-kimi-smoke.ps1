$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $repoRoot '.env.kimi.local'

if (-not (Test-Path -LiteralPath $envFile)) {
  throw "Missing env file: $envFile"
}

foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8) {
  if ($line -match '^\s*#' -or $line -notmatch '^([^=]+)=(.*)$') {
    continue
  }
  $name = $matches[1].Trim()
  $value = $matches[2].Trim()
  if ($value) {
    Set-Item -Path "Env:$name" -Value $value
  }
}

foreach ($name in @('THIRD_MODEL_API_KEY', 'THIRD_MODEL_BASE_URL', 'THIRD_MODEL_NAME')) {
  if (-not [Environment]::GetEnvironmentVariable($name)) {
    throw "Missing $name in .env.kimi.local"
  }
}

Set-Location -LiteralPath $repoRoot

& npx tsx tests/ab_branch_isolation.ts `
  --stories=1 `
  --segments=1 `
  --rounds=1 `
  --arms=isolated,shared,rag `
  --generator-model=tertiary `
  --tag=kimi_probe `
  --out=branch_kimi_probe_report.md

exit $LASTEXITCODE
