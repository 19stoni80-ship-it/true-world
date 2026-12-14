# Einmalige Einrichtung des automatischen Deploys (GitHub Actions -> tonisteiner.com)
# Aufruf in PowerShell im Ordner dieser Datei:
#   powershell -ExecutionPolicy Bypass -File .\setup-autodeploy.ps1
#
# Was passiert:
#  1. Ein eigener Deploy-Schlüssel nur für GitHub wird erstellt (liegt in %USERPROFILE%\.ssh\true-world-deploy).
#  2. Das Empfangsskript server-deploy.sh kommt auf den Server.
#  3. NACH IHRER BESTÄTIGUNG wird der Schlüssel am Server eingetragen – stark eingeschränkt:
#     Er darf ausschließlich server-deploy.sh ausführen (kein Login, keine Shell, kein Tunnel).
#  4. Ein Test-Deploy läuft.
#  5. Die beiden Werte für GitHub (DEPLOY_KEY, KNOWN_HOSTS) werden nacheinander in die Zwischenablage gelegt.

$ErrorActionPreference = 'Stop'
$Here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Ip     = '194.164.203.140'
$App    = '/opt/apps/true-world'
$Key    = Join-Path $env:USERPROFILE '.ssh\true-world-deploy'
function Step($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }

Step 'Verbindung zum Server prüfen'
ssh -o BatchMode=yes tonisteiner 'whoami'
if ($LASTEXITCODE -ne 0) { Write-Host 'Keine Verbindung – bitte zuerst deploy.ps1 erfolgreich ausführen.' -ForegroundColor Red; Read-Host 'Enter'; exit 1 }

Step '1. Deploy-Schlüssel für GitHub'
if (-not (Test-Path $Key)) {
  # leere Passphrase – PowerShell 5 und 7 übergeben leere Argumente unterschiedlich
  if ($PSVersionTable.PSVersion.Major -ge 7) { ssh-keygen -t ed25519 -N '' -C 'true-world-deploy' -f $Key | Out-Null }
  else { ssh-keygen -t ed25519 -N '""' -C 'true-world-deploy' -f $Key | Out-Null }
  Write-Host "Erstellt: $Key"
} else { Write-Host "Vorhanden: $Key" }
$Pub = (Get-Content "$Key.pub" -Raw).Trim()

Step '2. Empfangsskript auf den Server'
ssh tonisteiner "mkdir -p $App"
scp "$Here\deploy\server-deploy.sh" "tonisteiner:$App/server-deploy.sh"
ssh tonisteiner "sed -i 's/\r$//' $App/server-deploy.sh && chmod 755 $App/server-deploy.sh"

Step '3. Deploy-Schlüssel am Server eintragen'
$Line = "command=`"$App/server-deploy.sh`",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $Pub"
Write-Host 'Folgende Zeile wird in ~/.ssh/authorized_keys des Benutzers thomas ergänzt:' -ForegroundColor Yellow
Write-Host $Line
Write-Host 'Der Schlüssel kann damit NUR das Spiel aktualisieren – sonst nichts. Ihr eigener Zugang bleibt unverändert.'
$ok = Read-Host 'Eintragen? (j/n)'
if ($ok -notmatch '^[jJyY]') { Write-Host 'Abgebrochen – am Server wurde nichts eingetragen.'; Read-Host 'Enter'; exit 0 }
$tmp = Join-Path $env:TEMP 'true-world-authkey.txt'
[IO.File]::WriteAllText($tmp, "$Line`n")
scp $tmp "tonisteiner:/tmp/true-world-authkey.txt"
Remove-Item $tmp
ssh tonisteiner "grep -q 'true-world-deploy' ~/.ssh/authorized_keys && echo 'Schlüssel war schon eingetragen.' || (cat /tmp/true-world-authkey.txt >> ~/.ssh/authorized_keys && echo 'Schlüssel eingetragen.'); rm -f /tmp/true-world-authkey.txt"

Step '4. Test-Deploy mit dem neuen Schlüssel'
Push-Location $Here
$keyQ = '"' + $Key + '"'
cmd /c "tar -czf - site Dockerfile compose.yml | ssh -i $keyQ -o IdentitiesOnly=yes -o BatchMode=yes thomas@$Ip"
$rc = $LASTEXITCODE
Pop-Location
if ($rc -ne 0) { Write-Host "Test-Deploy fehlgeschlagen (Code $rc). Bitte Bildschirmfoto an Claude schicken." -ForegroundColor Red; Read-Host 'Enter'; exit 1 }
Write-Host 'Test-Deploy erfolgreich.' -ForegroundColor Green

Step '5. Werte für GitHub (Repository > Settings > Secrets and variables > Actions > New repository secret)'
Set-Clipboard -Value (Get-Content $Key -Raw)
Write-Host 'In der Zwischenablage: DEPLOY_KEY (privater Deploy-Schlüssel).' -ForegroundColor Yellow
Write-Host 'In GitHub: Name = DEPLOY_KEY, Wert = mit Strg+V einfügen, speichern.'
Read-Host 'Danach Enter drücken'
$kh = (Select-String -Path (Join-Path $env:USERPROFILE '.ssh\known_hosts') -Pattern "^$([regex]::Escape($Ip)) ssh-ed25519").Line | Select-Object -First 1
if (-not $kh) { $kh = (cmd /c "ssh-keyscan -t ed25519 $Ip 2>nul") -join "`n" }
Set-Clipboard -Value $kh
Write-Host 'In der Zwischenablage: KNOWN_HOSTS (Fingerabdruck des Servers).' -ForegroundColor Yellow
Write-Host 'In GitHub: Name = KNOWN_HOSTS, Wert = mit Strg+V einfügen, speichern.'
Read-Host 'Danach Enter drücken'
Set-Clipboard -Value ' '
Write-Host "`nFertig. Ab jetzt aktualisiert jeder Push auf den Branch main den Server automatisch." -ForegroundColor Green
Read-Host 'Enter zum Beenden'
