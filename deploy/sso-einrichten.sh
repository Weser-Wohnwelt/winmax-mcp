#!/bin/bash
# Trägt die Angaben der Entra-App für die Microsoft-Anmeldung in /opt/winmax-mcp/.env ein und startet den Connector neu.
# Das Geheimnis der App wird verdeckt abgefragt. Vorher wird die .env gesichert.
# Aufruf (auf dem Server, als root):  bash /opt/winmax-mcp/deploy/sso-einrichten.sh <Mandanten-ID>
# Abschalten (zurück zum Passwort-Formular):  ... sso-einrichten.sh aus
# Notzugang ein/aus (Passwort-Formular zusätzlich zu Microsoft):  ... sso-einrichten.sh notzugang-ein | notzugang-aus
set -euo pipefail
ENV=/opt/winmax-mcp/.env
GUID='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
MODUS=${1:-}
[ -n "$MODUS" ] || { echo "Aufruf: $0 <Mandanten-ID> | aus | notzugang-ein | notzugang-aus" >&2; exit 1; }
cp -a "$ENV" "$ENV.bak-$(date +%Y%m%d-%H%M%S)"
setze() { # Schlüssel Wert (leerer Wert = Zeile entfernen); Wert kommt über die Umgebung, nicht über die Befehlszeile
  K="$1" V="$2" node -e '
    const fs = require("fs"); const f = "/opt/winmax-mcp/.env";
    let z = fs.readFileSync(f, "utf8").split("\n").filter((l) => !l.startsWith(process.env.K + "="));
    while (z.length && z[z.length - 1] === "") z.pop();
    if (process.env.V !== "") z.push(process.env.K + "=" + process.env.V);
    fs.writeFileSync(f, z.join("\n") + "\n");'
}
case "$MODUS" in
  aus) setze SSO_TENANT_ID ""; setze SSO_CLIENT_ID ""; setze SSO_CLIENT_SECRET ""; setze NOTZUGANG ""; echo "Microsoft-Anmeldung abgeschaltet – es gilt wieder das Passwort-Formular." ;;
  notzugang-ein) setze NOTZUGANG 1; echo "Notzugang EIN: Das Passwort-Formular ist zusätzlich erreichbar." ;;
  notzugang-aus) setze NOTZUGANG ""; echo "Notzugang AUS." ;;
  *)
    [[ "$MODUS" =~ $GUID ]] || { echo "Die Mandanten-ID ist keine GUID." >&2; exit 1; }
    read -rp  "Anwendungs-ID (Client) der Entra-App: " CID
    [[ "$CID" =~ $GUID ]] || { echo "Die Anwendungs-ID ist keine GUID." >&2; exit 1; }
    read -rsp "Geheimer Clientschlüssel (Wert, nicht die ID): " SEC; echo
    [ ${#SEC} -ge 20 ] || { echo "Abbruch: Der Schlüssel ist zu kurz – wurde die Geheimnis-ID statt des Werts kopiert?" >&2; exit 1; }
    [[ "$SEC" =~ $GUID ]] && { echo "Abbruch: Das sieht nach der Geheimnis-ID aus, gebraucht wird der WERT." >&2; exit 1; }
    setze SSO_TENANT_ID "$MODUS"; setze SSO_CLIENT_ID "$CID"; setze SSO_CLIENT_SECRET "$SEC"
    echo "Eingetragen: Mandant $MODUS, Anwendung $CID, Geheimnis (${#SEC} Zeichen)." ;;
esac
chown root:winmax-mcp "$ENV"; chmod 640 "$ENV"
chmod 600 "$ENV".bak-* 2>/dev/null || true
systemctl restart winmax-mcp; sleep 3
echo "Dienst: $(systemctl is-active winmax-mcp)"
journalctl -u winmax-mcp -n 3 --no-pager | cut -c17-160
