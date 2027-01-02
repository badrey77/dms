# devMS : un petit DMS en une commande

devMS installe sur **un seul serveur** une version réduite mais complète et sécurisée du DMS, pour des essais ou une petite
entreprise : une société, HTTPS, sauvegardes, redémarrage automatique. C'est le « DevStack » de ce DMS.

* **Linux** (Ubuntu 24.04 ou Debian 12, en root) : `deploy/devms/devms.sh`
* **Windows** (10 21H2+, 11, Server 2022/2025) : `deploy/devms/devms.ps1` (utilise WSL2)

## Démarrage rapide

```bash
cp devms.conf.example devms.conf
nano devms.conf            # 4 clés obligatoires :
                           #   DEVMS_DOMAIN (votre domaine, ou "test"), DEVMS_ADMIN_EMAIL, DEVMS_COMPANY, DEVMS_COMPANY_SLUG
sudo ./devms.sh install    # --dry-run pour voir le plan sans rien modifier ; --yes pour un mode non interactif
```

À la fin, le script affiche l'adresse de la société et le **mot de passe à usage unique** de l'administrateur (affiché une
seule fois, non conservé). Il faudra le changer à la première connexion. Tous les autres secrets sont générés au hasard dans
`/opt/devms/secrets.env` (lisible par root seulement) ; il n'existe aucun mot de passe par défaut.

Windows (PowerShell **en administrateur**) : `.\devms.ps1 install -DryRun` puis `.\devms.ps1 install`. WSL est installé s'il
manque ; un redémarrage peut être demandé une fois, puis l'installation reprend toute seule. Le script crée sa propre distribution WSL2 « devms »,
n'arrête jamais vos autres distributions ni Docker Desktop (jamais de `wsl --shutdown`) et ne modifie `.wslconfig` que si vous
ajoutez `-ConfigureWslNetworking`.

## Windows : installation de WSL, diagnostic, reprise après redémarrage

**Installation de WSL.** Si `wsl --version` fonctionne, WSL n'est pas touché. Sinon (pas de `wsl.exe`, ou seulement celui
intégré à Windows), le script active les deux fonctionnalités Windows puis installe WSL : en ligne par
`wsl --install --no-distribution` (à défaut `wsl --update --web-download`) ; hors ligne avec le fichier
`wsl.<version>.msi` du bundle, vérifié par SHA256. L'installation de WSL redémarre WSL : les distributions en cours et Docker
Desktop sont alors arrêtés par Windows.

**Diagnostic.** `.\devms.ps1 doctor` ne modifie rien (administrateur non obligatoire, mais le rapport est plus complet) :
virtualisation dans le BIOS/UEFI, hyperviseur actif, réglage de démarrage `hypervisorlaunchtype`, service `vmcompute`,
fonctionnalités Windows, machine virtuelle (virtualisation imbriquée à activer sur Hyper-V, VMware, VirtualBox, Proxmox).
Verdicts : `ok`, `needs-reboot` (redémarrer), `fixable` (réparable), `blocking` (à corriger à la main, en général dans le
BIOS). Les réparations ne sont faites qu'avec votre accord : `.\devms.ps1 install -FixVirtualization`, généralement suivi
d'un redémarrage. Si `wsl --import` échoue, le message de WSL est affiché avec la marche à suivre.

**Reprise après redémarrage.** Le script crée une tâche à usage unique « devMS (devms) resume » et demande
`Reboot now? [y/N]` (`-Reboot` : oui sans demander). À la prochaine ouverture de session **avec le même compte**, une fenêtre
relance la même commande ; la tâche se supprime d'abord. Laissez le dossier (ou la clé USB) du script et du bundle en place.
`-NoResume` : comportement d'avant (arrêt, code 3, relancer à la main).

## Accès et utilisateurs

À la fin de l'installation, et avec `devms info` (`.\devms.ps1 info`), le script donne les adresses (application, connexion,
console d'administration, plateforme, `s3`), l'e-mail de l'administrateur, ce qu'il faut faire sur les autres postes et les
commandes utiles. Ce résumé est dans `/opt/devms/ACCESS.txt` ; sous Windows aussi sur le Bureau (`devMS access.txt`). Il ne
contient **aucun mot de passe**.

On invite les personnes dans l'application (Administration, Utilisateurs). Sans e-mail (`DEVMS_SMTP_URL` vide, le cas hors
ligne par défaut), elles ne reçoivent aucun message :

```bash
devms user list                            # actif, a un mot de passe, actions en attente
devms user set-password jeanne@acme.fr     # mot de passe temporaire affiché une fois, à changer à la première connexion
devms user reset-admin                     # nouveau mot de passe à usage unique pour DEVMS_ADMIN_EMAIL
```

Sous Windows : `.\devms.ps1 user ...`. Options : `--permanent` (pas de changement imposé), `--password-stdin` (choisir le mot
de passe). Chaque changement est noté, sans le mot de passe, dans `/opt/devms/logs/user.log`. Sur une installation antérieure
à la version 1.2.0, relancez `install` pour obtenir ces commandes.

## Qualité de l'OCR

`DEVMS_OCR_MODELS=fast` (défaut) utilise les modèles Tesseract de l'image (tessdata_fast). `best` utilise les modèles
`tessdata_best` (`eng ara fas urd fra osd`) : reconnaissance plus précise, surtout pour l'arabe et les scans difficiles, mais
OCR environ 2 à 3 fois plus lent et environ 55 Mo de disque en plus. Pour changer à tout moment :

```bash
devms ocr-models best        # Windows : .\devms.ps1 ocr-models best
devms ocr-models fast
```

Seul le conteneur d'imagerie est recréé ; la commande vérifie ensuite que les six langues se chargent et indique le jeu actif
(`devms status` et `devms info` l'affichent aussi). En cas d'échec, l'ancien jeu est rétabli. Reportez la valeur dans votre
`devms.conf`, relu à la prochaine installation. Les documents déjà traités gardent leur texte : Admin > Pipeline > **Extraire de nouveau tout le texte** (ou
« Extraire de nouveau le texte » dans le menu Autres actions d'un document) refait l'OCR avec les nouveaux modèles. Hors ligne, les fichiers viennent du bundle (`devms ocr-models best --offline <bundle>`, sous Windows
`-Offline <dossier du bundle ou .tar>`, `--offline` fonctionne aussi).

**Après une mise à jour vers la version 2.2.0** : connectez-vous en administrateur de l'espace et cliquez une fois sur
Admin > Pipeline > **Extraire de nouveau tout le texte**. Le texte des documents déjà stockés est relu (l'ordre de lecture de l'arabe
extrait par les anciennes versions est corrigé) et la recherche est reconstruite. Les documents caviardés ne sont pas touchés
et le classement n'est pas relancé.

## Noms d'hôtes (DNS)

Pour `DEVMS_DOMAIN=dms.exemple.fr` et le slug `acme` : `acme.dms.exemple.fr` (la société), `auth.dms.exemple.fr`
(authentification), `s3.dms.exemple.fr` (stockage des documents, utilisé par le navigateur), `platform.dms.exemple.fr`
(console d'exploitation, désactivée par défaut : `devms platform on`). Créez les enregistrements A (ou un joker
`*.dms.exemple.fr`) vers l'adresse publique du serveur et ouvrez les ports 80 et 443 : les certificats Let's Encrypt sont
obtenus automatiquement.

**Mode test** : `DEVMS_DOMAIN=test` utilise des noms `acme.192-168-1-20.nip.io` sans DNS, avec une autorité de certification
locale générée par le script (à faire approuver par les navigateurs : le script affiche les commandes).

## Installation entièrement hors ligne et mode LAN

Pour un serveur **sans Internet** (ni Docker, ni apt, ni Let's Encrypt, ni DNS public) : sur une machine connectée,
`node tools/devms/save-images.mjs --offline --version 1.0.0 [--with-clamav-db]` produit **un seul fichier**
`devms-offline-1.0.0.tar` (images, scripts, paquets `.deb` de Docker Engine pour Ubuntu 24.04 et Debian 12, système de base
Ubuntu et installateur `.msi` de WSL, `MANIFEST.txt` avec les SHA256 ; `--with-clamav-db` ajoute une copie de la base de signatures ClamAV).

* Linux : `tar xf devms-offline-1.0.0.tar && cd devms-offline-1.0.0/devms`, copier `devms.conf.example` en `devms.conf`, puis
  `sudo bash devms.sh install --offline ..` (le dossier du bundle est aussi détecté tout seul ; `--dry-run` montre le plan :
  aucune action réseau). Mise à jour : `devms upgrade --offline <nouveau bundle>`.
* Windows : `.\devms.ps1 install -Offline <dossier du bundle>` (aucun téléchargement, pas de `wsl --update` ; le système de base
  est vérifié par SHA256). Les lignes `hosts` ne sont ajoutées à cette machine qu'avec `-AddHostsEntries`, et l'autorité de
  certification n'est importée qu'avec `-TrustCA`.

Le mode hors ligne impose le **mode LAN** (`DEVMS_NETWORK=lan`) : `DEVMS_DOMAIN` est un nom privé comme `dms.internal`
(jamais `.local`, réservé à mDNS), les certificats viennent de l'autorité propre au script. Résolution des noms
(`DEVMS_LAN_DNS`) : `hosts` (défaut ; le script affiche et écrit dans `/opt/devms/client/hosts.txt` la ligne à ajouter au
fichier `hosts` de chaque poste : `IP acme.dms.internal auth.dms.internal platform.dms.internal s3.dms.internal`) ou `dnsmasq`
(petit conteneur DNS sur le port 53 de l'adresse LAN, Linux seulement ; pointez les postes ou le routeur vers lui).
`DEVMS_LAN_IP` force l'adresse du serveur. Le dossier `/opt/devms/client/` contient `ca.crt`, `trust-ca-windows.ps1`
(administrateur ; `-AddHosts` ajoute aussi la ligne hosts), `trust-ca-linux.sh` et `README-clients.txt` : à copier sur chaque
poste. Avec `DEVMS_CLAMAV=on`, la base ClamAV du bundle est utilisée sans mise à jour réseau ; sans elle, l'installation est
refusée (utiliser `--with-clamav-db` ou `DEVMS_CLAMAV=off`).

Les paquets Docker du bundle forment un dépôt apt local complet (toutes les dépendances) : un serveur installé depuis une
version plus ancienne d'Ubuntu 24.04 ou de Debian 12 reçoit les bibliothèques plus récentes nécessaires, sans réseau.
`uninstall` retire aussi l'autorité de certification importée par `-TrustCA`. Sous Windows, `curl.exe` demande
`--ssl-revoke-best-effort` avec cette autorité privée (les navigateurs l'acceptent tels quels). Testé hors ligne le 2026-12-24
(Ubuntu 24.04, Debian 12, Windows 11) : voir « Tested on » dans `README.md`.

## Commandes

`install`, `status`, `logs [service]`, `start`, `stop`, `upgrade [version]`, `backup`, `restore <fichier>`,
`platform on|off`, `ocr-models fast|best`, `info`, `user list|set-password|reset-admin`, `document purge|empty-trash`, `doctor` (Windows), `uninstall [--purge]`, `version`, `help`. Sous Windows, `uninstall -Purge` (ou `--purge` depuis la 2.2.1) supprime la distribution et toutes les données, même après un `uninstall` simple ; sous Linux, après un `uninstall` simple, lancez `sudo ./devms.sh uninstall --purge` depuis le dossier du bundle. Options : `--yes`, `--dry-run`, `--config`, `--images`.

* **Sauvegarde** : `devms backup` (bases de données, documents, configuration **et secrets**) dans `<données>/backups`,
  automatique chaque nuit vers 02h30, les 7 dernières sont conservées. Gardez-en une copie hors du serveur.
* **Restauration** : installer devMS (même `devms.conf`), puis `devms restore <fichier>`.
* **Suppression définitive** : mettre le document à la corbeille, puis page Corbeille (« Supprimer définitivement », « Vider la corbeille »,
  administrateurs) ou `sudo devms document purge <id-du-document> [--confirm-name "<nom exact>"] [--gc-now]` /
  `sudo devms document empty-trash [--older-than-days 30] [--gc-now]`. Irréversible ; les documents archivés (records) et sous
  gel juridique sont refusés. `--gc-now` libère le disque tout de suite. Les sauvegardes antérieures contiennent encore le document.
* **Mise à jour** : `devms upgrade` (sauvegarde, nouvelles images, migrations, redémarrage).
* **Hors ligne** : `node tools/devms/save-images.mjs` produit `devms-images.tar` ; `devms.sh install --images devms-images.tar`.

## Dimensionnement

Minimum 4 CPU, 8 Go de RAM, 50 Go de disque. 16 Go recommandés (active l'antivirus ClamAV ; sans lui, les fichiers déposés
ne sont **pas** analysés : `DEVMS_CLAMAV=on` pour l'imposer). Voir le fichier `README.md`
(en anglais) pour la configuration complète, le dépannage et les notes de sécurité.
