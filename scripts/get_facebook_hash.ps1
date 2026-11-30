$keystore = "$env:USERPROFILE\.android\debug.keystore"
Write-Host "Checking keystore: $keystore"
if (Test-Path $keystore) {
    # Run keytool directly and get cert bytes
    $tempCert = [System.IO.Path]::GetTempFileName()
    try {
        & keytool -exportcert -alias androiddebugkey -keystore $keystore -storepass android -file $tempCert
        $bytes = [System.IO.File]::ReadAllBytes($tempCert)
        $sha1 = [System.Security.Cryptography.SHA1]::Create()
        $hashBytes = $sha1.ComputeHash($bytes)
        $base64 = [Convert]::ToBase64String($hashBytes)
        Write-Host "=========================================="
        Write-Host "FACEBOOK DEBUG KEY HASH (28 CHARACTERS):"
        Write-Host $base64
        Write-Host "=========================================="
    } finally {
        if (Test-Path $tempCert) { Remove-Item $tempCert -Force }
    }
} else {
    Write-Host "Keystore file not found at $keystore"
}
