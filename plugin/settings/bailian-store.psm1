#Requires -Version 7.0
Set-StrictMode -Version Latest

$script:ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$script:systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$script:entropy = [Text.Encoding]::UTF8.GetBytes('DSH Video V2 Bailian cn-beijing credential v1')

function Assert-BailianBytes([byte[]] $Bytes) {
    if ($Bytes.Length -lt 16 -or $Bytes.Length -gt 256) { throw 'Invalid Bailian credential format.' }
    foreach ($byte in $Bytes) {
        if (($byte -ge 65 -and $byte -le 90) -or ($byte -ge 97 -and $byte -le 122) -or
            ($byte -ge 48 -and $byte -le 57) -or $byte -in 45,46,95) { continue }
        throw 'Invalid Bailian credential format.'
    }
}

function Confirm-StoreDirectory([string] $Directory, [switch] $Create) {
    $current = [IO.DirectoryInfo]::new($Directory)
    $isNew = !$current.Exists
    if ($isNew -and !$Create) { return $false }
    for ($parent = $current.Parent; $null -ne $parent; $parent = $parent.Parent) {
        if (!$parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The credential store path must be a local directory without reparse points.'
        }
    }
    if ($isNew) {
        $security = [Security.AccessControl.DirectorySecurity]::new()
        $security.SetOwner($script:ownerSid)
        $security.SetAccessRuleProtection($true, $false)
        foreach ($sid in $script:ownerSid, $script:systemSid) {
            $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl',
                'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        }
        [IO.FileSystemAclExtensions]::Create($current, $security)
        $current.Refresh()
    }
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($current)
    if (($current.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$acl.AreAccessRulesProtected -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $script:ownerSid.Value) {
        throw 'Invalid credential store owner or inherited ACL.'
    }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne 2 -or @($rules | Where-Object {
        $_.IdentityReference -notin @($script:ownerSid, $script:systemSid) -or
        $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' -or
        $_.InheritanceFlags -ne 'ContainerInherit,ObjectInherit'
    }).Count) { throw 'Unexpected credential store ACL.' }
    return $true
}

function Confirm-StoreRecord([string] $Path) {
    $record = [IO.FileInfo]::new($Path)
    if (!$record.Exists) { return $false }
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($record)
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (($record.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $script:ownerSid.Value -or
        $record.Length -lt 1 -or $record.Length -gt 4096 -or $rules.Count -ne 2 -or @($rules | Where-Object {
            $_.IdentityReference -notin @($script:ownerSid, $script:systemSid) -or
            $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl'
        }).Count) { throw 'Unexpected credential record ACL or size.' }
    return $true
}

function Get-BailianCredentialStatus([string] $Directory) {
    try {
        $configured = (Confirm-StoreDirectory $Directory) -and (Confirm-StoreRecord (Join-Path $Directory 'bailian.dpapi'))
        if ($configured) { return 'configured' }
        return 'unconfigured'
    } catch { return 'unavailable' }
}

function Set-BailianCredential([string] $Directory, [Security.SecureString] $Credential) {
    $pointer = [IntPtr]::Zero
    $plaintext = $null
    $temporary = $null
    try {
        if ($Credential.Length -lt 16 -or $Credential.Length -gt 256) { throw 'Invalid Bailian credential format.' }
        $plaintext = [byte[]]::new($Credential.Length)
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Credential)
        for ($i = 0; $i -lt $plaintext.Length; $i++) {
            $char = [Runtime.InteropServices.Marshal]::ReadInt16($pointer, ($i * 2))
            if ($char -lt 0 -or $char -gt 127) { throw 'Invalid Bailian credential format.' }
            $plaintext[$i] = $char
        }
        Assert-BailianBytes $plaintext
        $null = Confirm-StoreDirectory $Directory -Create
        $record = Join-Path $Directory 'bailian.dpapi'
        $null = Confirm-StoreRecord $record
        $cipher = [Security.Cryptography.ProtectedData]::Protect($plaintext, $script:entropy, 'CurrentUser')
        $temporary = Join-Path $Directory ([Guid]::NewGuid().ToString('N') + '.tmp')
        $writer = [IO.FileStream]::new($temporary, 'CreateNew', 'Write', 'None')
        try { $writer.Write($cipher, 0, $cipher.Length); $writer.Flush($true) }
        finally { $writer.Dispose() }
        $null = Confirm-StoreRecord $temporary
        [IO.File]::Move($temporary, $record, $true)
    } finally {
        if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
        if ($null -ne $plaintext) { [Array]::Clear($plaintext) }
        if ($null -ne $temporary) { [IO.File]::Delete($temporary) }
    }
}

function Remove-BailianCredential([string] $Directory) {
    if (!(Confirm-StoreDirectory $Directory)) { return }
    $record = Join-Path $Directory 'bailian.dpapi'
    if (Confirm-StoreRecord $record) { [IO.File]::Delete($record) }
}

function Write-BailianCredentialToPipe([string] $Directory, [IO.Stream] $Pipe) {
    if ((Get-BailianCredentialStatus $Directory) -cne 'configured' -or !$Pipe.CanWrite) {
        throw 'Protected Bailian credential is unavailable.'
    }
    $plaintext = $null
    try {
        $cipher = [IO.File]::ReadAllBytes((Join-Path $Directory 'bailian.dpapi'))
        $plaintext = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $script:entropy, 'CurrentUser')
        Assert-BailianBytes $plaintext
        $Pipe.Write($plaintext, 0, $plaintext.Length)
        $Pipe.WriteByte(10)
        $Pipe.Flush()
    } catch { throw 'Protected Bailian credential could not be supplied.' }
    finally { if ($null -ne $plaintext) { [Array]::Clear($plaintext) } }
}

Export-ModuleMember -Function Get-BailianCredentialStatus, Set-BailianCredential, Remove-BailianCredential, Write-BailianCredentialToPipe
