$ErrorActionPreference = 'Stop'
# Local desktop NSIS build using the current release version number.
$previousJobs = $env:CARGO_BUILD_JOBS
$previousCodegen = $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS
try {
    $env:CARGO_BUILD_JOBS = '1'
    $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '2'
    node scripts/verify-release.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Version verification failed' }
    npm run tauri -- build --bundles nsis -- --bin setsuna-reader
    if ($LASTEXITCODE -ne 0) { throw 'Local build failed' }
} finally {
    $env:CARGO_BUILD_JOBS = $previousJobs
    $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = $previousCodegen
}
