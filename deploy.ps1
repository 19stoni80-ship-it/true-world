# True World – auf den Server tonisteiner.com bringen
# Aufruf: Rechtsklick auf deploy.ps1 > "Mit PowerShell ausführen"
#   oder in PowerShell im Ordner dieser Datei:  powershell -ExecutionPolicy Bypass -File .\deploy.ps1
# Manueller Weg (Ersatz, falls GitHub Actions nicht verfügbar ist). Normalerweise läuft der Deploy automatisch per Git-Push.

$ErrorActionPreference = 'Stop'
$Domain  = 'trueworld.tonisteiner.com'
$HostAlias = 'tonisteiner'
$Remote  = '/opt/apps/true-world'
$Here    = Split-Path -Parent $MyInvocation.MyCommand.Path
$SshDir  = Join-Path $env:USERPROFILE '.ssh'
$Key     = Join-Path $SshDir 'id_ed25519'

function Step($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }

# ---------- Schritt 1: SSH-Schlüssel ----------
Step 'Schritt 1: SSH-Schlüssel prüfen'
if (-not (Test-Path $SshDir)) { New-Item -ItemType Directory -Path $SshDir | Out-Null }
if (-not (Test-Path "$Key.pub")) {
  Write-Host 'Kein Schlüssel gefunden – ich erstelle einen. Sie können eine Passphrase eingeben oder zweimal Enter drücken.'
  ssh-keygen -t ed25519 -C "thomas" -f $Key
}
Write-Host "`nIhr öffentlicher Schlüssel (diese Zeile an Marvin schicken – sie ist nicht geheim):" -ForegroundColor Yellow
Get-Content "$Key.pub"

$cfg = Join-Path $SshDir 'config'
if (-not (Test-Path $cfg) -or -not (Select-String -Path $cfg -Pattern "^Host $HostAlias\b" -Quiet)) {
  Add-Content -Path $cfg -Value "`nHost $HostAlias`n  HostName 194.164.203.140`n  User thomas`n  IdentityFile ~/.ssh/id_ed25519`n"
  Write-Host "Eintrag '$HostAlias' in $cfg angelegt."
}

Write-Host "`nTeste die Verbindung …"
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new $HostAlias 'whoami && docker ps --format "{{.Names}}"'
if ($LASTEXITCODE -ne 0) {
  Write-Host "`nDie Verbindung klappt noch nicht. Schicken Sie die Schlüsselzeile oben an Marvin und starten Sie dieses Skript erneut, sobald er sie eingetragen hat." -ForegroundColor Red
  Read-Host 'Enter zum Beenden'; exit 1
}

# ---------- Schritt 2: Dateien hochladen ----------
Step 'Schritt 2: Dateien auf den Server kopieren'
ssh $HostAlias "mkdir -p $Remote/site"
scp "$Here\Dockerfile" "$Here\compose.yml" "$Here\deploy\caddy-add.sh" "${HostAlias}:$Remote/"
scp "$Here\site\index.html" "$Here\site\map.json" "${HostAlias}:$Remote/site/"

# ---------- Schritt 3: Container bauen und starten ----------
Step 'Schritt 3: Container bauen und starten'
ssh $HostAlias "cd $Remote && docker compose up -d --build && docker compose ps"

# ---------- Schritt 4: Caddy einrichten (nur beim ersten Mal) ----------
Step 'Schritt 4: Caddy (HTTPS) einrichten'
ssh $HostAlias "sed -i 's/\r$//' $Remote/caddy-add.sh && bash $Remote/caddy-add.sh $Domain"

# ---------- Schritt 5: Prüfen ----------
Step 'Schritt 5: Prüfen'
ssh $HostAlias "cd $Remote && docker compose logs --tail 20"
Write-Host "`nHTTPS-Test (klappt erst, wenn der DNS-Eintrag für $Domain gesetzt ist):"
curl.exe -sI "https://$Domain" | Select-Object -First 5
Write-Host "`nFertig. True World liegt unter https://$Domain" -ForegroundColor Green
Read-Host 'Enter zum Beenden'
