# senza-controllo-pc.md — Fare youtube-ai SOLO da Chrome + ffmpeg (senza prendere il controllo del PC)

Metodo **validato con Andrea** (lug 2026) — è l'**unico approccio** di youtube-ai: **tutto da Chrome + ffmpeg,
senza mai prendere possesso del computer** (niente Video AI). Copre i 3 punti che altrimenti lo
richiederebbero: **(A) blur**, **(B) copertina in ChatGPT**, **(C) upload del video**. In sintesi: il **blur si
fa con ffmpeg**, la **copertina si fa in ChatGPT via Chrome incollando la foto dagli appunti**, e **l'unico
gesto che resta all'utente** è selezionare il file video nell'upload di YouTube.

---

## Regola d'oro sui BROWSER e il computer-use
- Il computer-use di Anthropic concede i **browser SOLO in tier "lettura"**: puoi **vedere** Chrome ma **non**
  cliccare/digitare, **nemmeno nelle finestre di selezione file** (i picker "Apri" appartengono a Chrome).
- Per **interagire** con una pagina web usa **SEMPRE l'estensione Chrome** (`mcp__claude-in-chrome__*`), mai il
  computer-use a pixel.
- Conseguenza pratica: **i due "Seleziona file" (foto per ChatGPT, video per YouTube) NON sono pilotabili** dal
  computer-use dentro Chrome. Le soluzioni sotto aggirano il problema (clipboard per la foto; l'utente per il video).

---

## (A) BLUR del consulto Zoom — con ffmpeg (niente Video AI, niente controllo PC)

### A.0 — CHIEDI la registrazione in **VISTA GALLERIA / GRIGLIA**
Le registrazioni Zoom hanno due layout, e cambiano TUTTO per il blur:
- **Vista galleria / griglia** (riquadri **fissi**, affiancati): la persona da oscurare è in un **riquadro fisso**
  → basta **un solo blur su quel riquadro** per tutto il video. **Semplice e pulito. PREFERISCILA SEMPRE.**
- **Relatore attivo** (chi parla va **a tutto schermo**): la persona occupa **tutto il fotogramma** quando parla
  → serve un blur **a tempo** (a intervalli), molto più complicato. Se hai solo questa, **chiedi all'utente se ha
  la versione in vista galleria** (Zoom la salva spesso come file separato con suffisso **`_gvo_`** = *gallery
  view only*). Vale la pena riscaricarla.

### A.1 — Vista galleria (caso preferito): blur di un riquadro FISSO
1. **Individua il riquadro** della persona da oscurare: estrai qualche fotogramma
   (`ffmpeg -ss <s> -i in.mp4 -frames:v 1 f.jpg`) a inizio/metà/fine e **verifica che il layout sia costante**
   (in galleria Zoom i riquadri NON si spostano). Misura il rettangolo del riquadro (con margine; puoi sconfinare
   nelle bande nere, è invisibile).
2. **Blur in una passata** (crop → sfoca → sovrapponi nello stesso punto). Esempio (riquadro destro, 1280×720):
   ```
   ffmpeg -y -i in.mp4 -filter_complex \
     "[0:v]crop=290:440:810:150,gblur=sigma=40[fg];[0:v][fg]overlay=810:150[v]" \
     -map "[v]" -map 0:a -c:v libx264 -crf 20 -preset veryfast -pix_fmt yuv420p -c:a copy out.mp4
   ```
   `crop=W:H:X:Y` = il riquadro; `overlay=X:Y` = stesso punto; `sigma=40` = volto irriconoscibile; **`-c:a copy`**
   (audio invariato) = veloce. **Verifica** il risultato estraendo 1-2 frame.

### A.2 — Relatore attivo (ripiego, se manca la galleria): blur a TEMPO su tutto lo schermo
La persona è a schermo solo quando parla. Rileva **quando** è inquadrata e sfoca l'intero frame in quegli intervalli.
1. **Rileva chi è a schermo otticamente.** Se i due hanno inquadrature distinte (es. l'ospite è un **verticale con
   bande nere ai lati**), misura la **luminanza del bordo** secondo per secondo:
   ```
   ffmpeg -i in.mp4 -vf "fps=5,crop=in_w*0.12:in_h:0:0,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=luma.txt" -an -f null -
   ```
   Bordo **nero** (YAVG basso) = ospite in verticale; **luminoso** = l'altra persona. Ne esce una serie bimodale
   pulita → costruisci le **finestre** in cui l'ospite è a schermo (unisci gap ≤1s, +0.2s di margine).
2. **Applica il blur solo in quelle finestre.** ⚠️ **Limite ffmpeg**: un'unica espressione `enable` con **~200+
   `between()` va in "Cannot allocate memory"**. Soluzione: **elabora a BLOCCHI da ~10 min** (ognuno con poche
   finestre, tempi **ri-basati** a 0 con `-ss <start> -t <dur>`), poi **concatena** i blocchi (`-f concat -c copy`)
   → **un unico file**. Filtro per blocco:
   `[0:v]split=2[a][b];[b]gblur=sigma=40[bl];[a][bl]overlay=enable='between(t,..)+between(t,..)'[v]`.
   ⚠️ **Locale IT**: forza il **punto** decimale (in bash `LC_ALL=C printf '%.2f'`), o con le impostazioni italiane esce `8,6` e rompe il filtro.

### A.3 — Note
- **Video integrale** (nessun taglio) + blur è il caso tipico dei consulti: nessun `add_segment`, solo il blur.
- Il file 16:9 di Zoom **è già orizzontale**: non serve reframe.
- **Nessun taglio**: qui si oscura e basta, il video resta **integrale** (caso tipico dei consulti).
- Il file **da caricare** su YouTube è l'**output del blur**, mai l'originale.

---

## (B) COPERTINA in ChatGPT — da Chrome, allegando la foto via CLIPBOARD
`file_upload` dell'estensione **rifiuta** i file non condivisi con la sessione (Desktop/Download/scratchpad) e il
picker nativo non è pilotabile (browser in lettura). **Soluzione (dal /carosello): incolla la foto dagli appunti.**
1. **Metti la foto negli appunti come immagine** (Mac; se è enorme riducila prima: `sips -Z 1600 foto.jpg --out /tmp/foto-gpt.jpg`):
   ```bash
   osascript -e 'set the clipboard to (read (POSIX file "/percorso/foto.jpg") as JPEG picture)'
   ```
   Per un `.png` usa `as «class PNGf»`. Verifica con `osascript -e 'clipboard info'`: deve comparire `JPEG picture`.
   ⚠️ Gli appunti sono di Andrea: prima salva il suo testo (`pbpaste > /tmp/appunti-andrea.txt`), alla fine
   rimettilo (`pbcopy < /tmp/appunti-andrea.txt`).
2. Su `chatgpt.com` (estensione Chrome, utente **loggato** — Plus, «Maverick Consulting»): **scrivi il prompt** nel
   box (`type`), **poi RI-metti la foto negli appunti** (⚠️ **il `type` sovrascrive gli appunti!**), quindi
   **click nel box** e **`key cmd+v`** → l'immagine si **incolla come allegato** (compare la miniatura). Poi
   **click sulla freccia di invio**. Ordine giusto: **prompt → (ri)clipboard → paste → invio**.
3. Generazione **~1–1.5 min**. ⚠️ Se il client resta **"impuntato"** sull'animazione a puntini a lungo,
   **RICARICA la pagina della chat** (naviga sulla stessa URL): spesso l'immagine è **già pronta lato server**.
   Se GPT esce quadrato/verticale, chiedi 16:9 o ritaglia a 1280×720. Testo storto → **1 retry**.
4. **Scarica** l'immagine (dal menu ⋯/scarica dell'immagine) e usala come copertina.
- La foto di Elisa: dal DB `cover-images.md` (le vere sono sul **VPS** `/srv/carosello-media/elisa-immagini/`; in
  locale spesso c'è solo il catalogo → `scp` del singolo file). Consulti = espressione **seria**.

---

## (C) UPLOAD del video su YouTube — l'unico gesto dell'utente
Il video finale (spesso **>300 MB**) **non** è caricabile dall'estensione (`file_upload` = solo file condivisi e
<10 MB) e il picker di Chrome non è pilotabile → **la selezione del file la fa l'utente** (un click). Tu fai
**tutto il resto** via estensione: apri l'upload, e quando l'utente ha selezionato il file compili titolo,
descrizione (con capitoli), tag, categoria, «non per bambini», **monetizzazione + annunci**, e salvi in **bozza
privata** (vedi `youtube-studio.md`). Le **didascalie**: se la trascrizione sorgente è sgrammaticata (auto-Zoom),
**meglio le auto-caption IT di YouTube** che caricare un SRT sbagliato (o ri-trascrivi con Whisper).

> In breve: **galleria+ffmpeg per il blur**, **clipboard per la copertina**, **un click dell'utente per il video**.
