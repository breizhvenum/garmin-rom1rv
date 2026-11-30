# Bluetooth (branche « Bluetooth »)

`android/app/src/main/java/com/ambitsyncmodern/garmin/GarminBleModule.kt` lit les activités d'une montre
Garmin en Bluetooth LE (lecture seule). Le format des messages (service « Multi-Link », trames GFDI,
codage COBS, CRC-16, répertoire et téléchargement de fichiers) est celui que le projet
[Gadgetbridge](https://codeberg.org/Freeyourgadget/Gadgetbridge) a mis au jour pour les montres Garmin.
Le fichier est une réécriture en Kotlin de la petite partie nécessaire, d'après le code de Gadgetbridge
(licence GNU AGPL v3). L'ensemble reste distribué sous licence libre ; avant de fusionner cette branche
dans la version principale, vérifier les obligations de l'AGPL v3 (code source accessible, mention de
l'origine) pour ce fichier.

This file re-implements, in Kotlin, the small part of the Garmin Bluetooth LE protocol needed to read
activity files, following the Gadgetbridge project (GNU AGPL v3).
