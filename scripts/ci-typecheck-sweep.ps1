$ErrorActionPreference = 'Continue'
$root = 'E:\vorcas\sumanth\bharatclap'
$services = @('auth-service','catalog-service','provider-service','booking-service','payment-service','notification-service','refund-service','admin-service','masking-service','api-gateway')

foreach ($s in $services) {
  Push-Location (Join-Path $root $s)
  $out = & npx tsc --noEmit 2>&1
  $code = $LASTEXITCODE
  Write-Output "TSC $s exit=$code"
  if ($code -ne 0) { $out | Select-Object -First 25 | ForEach-Object { Write-Output "   $_" } }
  Pop-Location
}