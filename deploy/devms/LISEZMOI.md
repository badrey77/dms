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

Windows (PowerShell **en administrateur**) : `.\devms.ps1 install -DryRun` puis `.\devms.ps1 install`. Un redémarrage peut être
demandé une fois (activation de WSL) : relancer ensuite la même commande. Le script crée sa propre distribution WSL2 « devms »,
n'arrête jamais vos autres distributions ni Docker Desktop (jamais de `wsl --shutdown`) et ne modifie `.wslconfig` que si vous
ajoutez `-ConfigureWslNetworking`.

## Noms d'hôtes (DNS)

Pour `DEVMS_DOMAIN=dms.exemple.fr` et le slug `acme` : `acme.dms.exemple.fr` (la société), `auth.dms.exemple.fr`
(authentification), `s3.dms.exemple.fr` (stockage des documents, utilisé par le navigateur), `platform.dms.exemple.fr`
(console d'exploitation, désactivée par défaut : `devms platform on`). Créez les enregistrements A (ou un joker
`*.dms.exemple.fr`) vers l'adresse publique du serveur et ouvrez les ports 80 et 443 : les certificats Let's Encrypt sont
obtenus automatiquement.

**Mode test** : `DEVMS_DOMAIN=test` utilise des noms `acme.192-168-1-20.nip.io` sans DNS, avec une autorité de certification
locale générée par le script (à faire approuver par les navigateurs : le script affiche les commandes).

## Commandes

`install`, `status`, `logs [service]`, `start`, `stop`, `upgrade [version]`, `backup`, `restore <fichier>`,
`platform on|off`, `uninstall [--purge]`, `version`, `help`. Options : `--yes`, `--dry-run`, `--config`, `--images`.

* **Sauvegarde** : `devms backup` (bases de données, documents, configuration **et secrets**) dans `<données>/backups`,
  automatique chaque nuit vers 02h30, les 7 dernières sont conservées. Gardez-en une copie hors du serveur.
* **Restauration** : installer devMS (même `devms.conf`), puis `devms restore <fichier>`.
* **Mise à jour** : `devms upgrade` (sauvegarde, nouvelles images, migrations, redémarrage).
* **Hors ligne** : `node tools/devms/save-images.mjs` produit `devms-images.tar` ; `devms.sh install --images devms-images.tar`.

## Dimensionnement

Minimum 4 CPU, 8 Go de RAM, 50 Go de disque. 16 Go recommandés (active l'antivirus ClamAV ; sans lui, les fichiers déposés
ne sont **pas** analysés : `DEVMS_CLAMAV=on` pour l'imposer). Voir le fichier `README.md`
(en anglais) pour la configuration complète, le dépannage et les notes de sécurité.
