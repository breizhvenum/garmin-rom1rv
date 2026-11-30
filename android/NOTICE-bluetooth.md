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

## FileAccess (montres récentes) / recent watches

`GarminFileAccessProto.kt` et la partie « FileAccess » de `GarminBleModule.kt` utilisent le protocole de
liste et de téléchargement de fichiers des montres récentes (messages protobuf 5043/5044, canal Multi-Link
0x2018). Les faits du protocole (numéros de messages et de champs) ont été relevés dans le projet
[NOOP](https://github.com/vuongvm812/noop) (licence PolyForm Noncommercial). Aucun de ses codes n'est
copié : le code est une écriture indépendante. Si tu veux être strict sur la provenance, relis ce point avant
de publier.

The FileAccess protocol facts (message ids, field numbers) were read from the NOOP project
(PolyForm Noncommercial); no code was copied, the implementation here is independent.
