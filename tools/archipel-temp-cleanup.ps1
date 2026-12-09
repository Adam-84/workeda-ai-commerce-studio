[CmdletBinding()]
param(
    [string] $Root = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Temp'),
    [switch] $ListCandidates
)

$ErrorActionPreference = 'Stop'
$rootItem = Get-Item -LiteralPath $Root -Force
if (!$rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'La racine doit être un répertoire ordinaire.'
}
$prefixes = @('int', 'im', 'journal', 'memory', 'comm', 'secrets', 'review', 'import-journal', 'dpapi')
$rows = foreach ($directory in Get-ChildItem -LiteralPath $rootItem.FullName -Directory -Filter 'archipel-*' -Force) {
    $match = [regex]::Match($directory.Name, '^archipel-(.+)-[A-Za-z0-9]{6}$')
    if (!$match.Success -or $match.Groups[1].Value -cnotin $prefixes) { continue }
    $bytes = 0L
    $complete = $true
    $stack = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { $complete = $false }
    else { $stack.Push($directory) }
    while ($stack.Count) {
        try {
            foreach ($item in $stack.Pop().EnumerateFileSystemInfos()) {
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $complete = $false }
                elseif ($item -is [IO.DirectoryInfo]) { $stack.Push($item) }
                else { $bytes += $item.Length }
            }
        } catch { $complete = $false }
    }
    [pscustomobject] @{
        Prefix = $match.Groups[1].Value
        Path = $directory.FullName
        Bytes = $bytes
        Complete = $complete
        Eligible = $false
    }
}
if ($ListCandidates) { $rows }
else {
    $rows | Group-Object Prefix | ForEach-Object {
        [pscustomobject] @{
            Prefix = $_.Name
            Candidates = $_.Count
            Bytes = ($_.Group | Measure-Object Bytes -Sum).Sum
            Incomplete = @($_.Group | Where-Object { !$_.Complete }).Count
            Eligible = 0
        }
    }
}

