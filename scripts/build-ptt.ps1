$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The Windows .NET Framework 4.x x64 C# compiler is required to build the Push-to-talk helper.'
}
$target = Join-Path $root 'electron\PttKey.exe'
$source = Join-Path $root 'electron\PttKey.cs'
& $compiler /nologo /target:exe /platform:x64 /optimize+ "/out:$target" $source
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
