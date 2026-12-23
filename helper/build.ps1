# Windows'un içinde gelen .NET Framework derleyicisini kullanır; ek kurulum gerekmez.
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$out = Join-Path $PSScriptRoot '..\public\downloads\LoncaTus.exe'
& $csc /nologo /target:winexe /optimize+ /codepage:65001 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$out" (Join-Path $PSScriptRoot 'LoncaTus.cs')
exit $LASTEXITCODE
