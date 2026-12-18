# unbAIt DK

Udvidelsen **unbAIt DK** til Chrome og til browsere bygget på Firefox' motor (Gecko) omskriver clickbait-overskrifter på danske nyhedssider til neutrale, informative overskrifter med AI.

Dette repo indeholder den nyeste færdige udgave af udvidelsen (filerne i roden), `latest.json` med versionsnummeret og filerne med samme version i `releases/`: zip-filen til Chrome og `.xpi`-filen til Gecko-browsere. Ældre versioner ligger ikke her.

## Chrome: installation og opdatering med git
1. Hent repoet:
   ```bash
   git clone https://github.com/lytken-de/unbait-releases.git unbait
   ```
2. Gå til `chrome://extensions`, slå **Udviklertilstand** til, vælg **Indlæs upakket**, og vælg mappen `unbait`.
3. Opdatering: kør `git pull` i mappen, og tryk på genindlæs ved unbAIt DK på `chrome://extensions`.

Udvidelsen viser selv en besked i indstillingerne, når der er en ny version.


## Chrome: installation og opdatering med zip
1. Hent zip-filen i `releases/` (linket står også i `latest.json` under `zip`).
2. Pak den ud i en mappe, og indlæs mappen med **Indlæs upakket** på `chrome://extensions`.
3. Opdatering: pak den nye zip-fil ud over den gamle mappe, og tryk på genindlæs.

Indlæses udvidelsen fra en ny mappe, starter den med tomme indstillinger. Brug **Sikkerhedskopi** i indstillingerne til at flytte dem.

## Gecko-udgaven (fx WebLibre på Android)
`.xpi`-filen i `releases/` er en usigneret udgave til browsere bygget på Firefox' motor. Den er afprøvet i WebLibre på Android; andre browsere er ikke afprøvet.
1. Hent `.xpi`-filen i `releases/` (linket står også i `latest.json` under `xpi`).
2. I WebLibre: slå **Allow Unsigned Extensions** til under Indstillinger → Udvidelser → Sikkerhed, og installer filen under Indstillinger → Udvidelser → **Install from File**.
3. Opdatering: lav først en sikkerhedskopi under **Sikkerhedskopi** i indstillingerne, hent den nye `.xpi`, og installer den på samme måde. Luk derefter browseren helt, og åbn den igen. En udvidelse installeret fra en fil opdateres ikke automatisk.

Indstillingerne gemmes kun i browseren og synkroniseres ikke.

## Licens
Se `LICENSE.txt` (unbAIt DK-licensen).
