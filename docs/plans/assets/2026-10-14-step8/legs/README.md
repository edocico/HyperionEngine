# Verdetti delle gambe GPU del passo 8

Il risultato di ciascuna gamba GPU del passo 8 (workflow `gpu-leg`: un agente esegue i passi nel browser, uno
indipendente verifica le evidenze contro le aspettative scritte), sul Mac (Apple M2 Pro). I percorsi locali sono
sostituiti da `<repo>`, `~` e `<tmp>`; per il resto i file sono quelli restituiti dai workflow. Quelli del Task 9
sono ricostruiti dal journal del workflow, con `pass` ricalcolato con la regola di `gpu-leg` (la gamba DONE con
almeno un passo e nessun FAIL, il verificatore PASS con ogni aspettativa vera) e uguale a quello della notifica.

Task 3 e Task 5 (Chrome 155.0.8059.85, macOS 27.0.1):

- `task-3-result.json`: il cancello GPU del Task 3, a `2e507fe` (naga; `tools/gate-step8.js` → `gate-m2.json`). Passa.
- `task-5-red-result.json`: il RED del Task 5, a `4d1940f` col WASM di base (raggio = range): fallisce il solo
  'Sprite light: no pop at the frustum edge' (K fuori lista da 15° a 75°, in lista a 0°), gli altri 15 check di
  Lighting passano. Passa: la gamba aspetta quel rosso.
- `task-5-green-result.json`: il GREEN del Task 5, a `4d1940f`: Lighting 16/16 in B e in C, 2D Twins rosso col
  preludio di `443dc7f` e verde con quello nuovo. Passa.

Task 9, a `179f8c6`, in una sola sessione (Chrome 158.0.8127.108, macOS 27.2.1; il Metal compiler arriva col
sistema, quindi il cancello al bit confronta solo catture di questa sessione):

- `task-9a-result.json`: il motore del passo 7 (`ts/src` di `443dc7f`) ricatturato: `regress` e `mix` in B e C,
  identici al bit alla corsa committata del passo 7 (Chrome 155, macOS 27.0.1); la base M4 di sessione
  (`step7-session-baseline/`) uguale a quella committata del passo 7 in ogni punto di C. Passa.
- `task-9b-result.json`: il passo 8. Il cancello GPU finale (`gate-m2-final.json`, `tools/gate-step8.js`): lo
  shader del passo 8 e i sette moduli composti delle primitive compilano senza messaggi, col giro dell'immagine in
  ognuno; un frame che disegna una sprite attraverso il tier di overflow cresciuto (16 → 32 layer) va al submit con
  0 errori, mentre il pool lasciato sulla vista vecchia (il controllo negativo) dà "Destroyed texture … used in a
  submit"; il testimone di cinque letture: il cookie al suo colore, e l'indice 0, il layer 0 del tier 1 e
  dell'overflow e un layer oltre l'array neri. Poi `regress` in B e C, identico al bit al motore del passo 7 della stessa
  sessione in tutte e quattro le gambe (2 × 2304 punti per modo, `maxAbs` 0: `regress-m2-{B,C}.stats.json`), e il
  mix identico al bit (2304 punti per modo, `mix-m2-{B,C}.stats.json`), con una sola griglia su 8 letture. Passa.
- `task-9c-result.json`: l'harness in B, C e A (`harness-m2-{B,C,A}.json`; i dettagli di B e C in
  `harness-m2-{B,C}.details.json`): B 60 pass, 4 skip e 4 in attesa, C 61, 3 e 4, A 17, 47 e 4, su 68 check e
  senza nessun `fail`; Lighting 16/16 in B e in C (i quattro check della luce sprite, con la crescita del tier del
  cookie da 32 a 64 layer mentre la luce disegna) e 4/16 in A, dove i quattro della luce sprite sono skip (Mode A
  non carica texture: la limitazione dichiarata). La scena statica del passo 7 in A e in B (`modeA-vs-B/`), con
  `LightAccumStage` che ora lega i tier delle texture come gruppo 1 anche nel render worker: A, B e i colori attesi
  uguali nei 18 punti delle tre fasi (`maxPairDiff` 0). Passa (verificatore 10/10).
- `task-9e-result.json`: l'avviso dev della sprite senza texture, dal vivo (`sprite-warning-m2.json`, coi
  passi di `tools/sprite-warning-spawn.js` e `tools/sprite-warning-gate.js`). In B e in A una sprite senza texture alza
  `untexturedSpriteLight` e avvisa una volta sola, col suo id; dopo due secondi l'avviso è ancora uno. In B entro
  600 ms non avvisa, e avvisa dopo un secondo di frame illuminati (a 1026 ms dal `setBackend`); in A l'avviso viene dal
  render worker, la cui console non passa dal contatore della pagina: lì si legge l'avviso, non i suoi tempi. Con ogni
  `fetch` trattenuto 2,5 s (B), la sprite resta senza texture e in lista per 2507 ms di frame illuminati (300 frame)
  senza nessun avviso, perché il conteggio si ferma mentre un caricamento è in corso; poi prende la sua texture e il
  flag scende. Passa (verificatore 6/6).
- `task-9d-result.json`: il cancello M4 ricatturato (`baseline/`: i dieci tab per modo, `statuses-{B,C}.json`), con
  lo stesso `capture.js` (SHA-256 `9912ecff…`, 10322 caratteri uguali) e un caricamento per modo. Contro la base
  committata del passo 7 (`compare-{B,C}.txt`) e contro quella del motore del passo 7 ricatturata in questa sessione
  (`compare-session-{B,C}.txt`, la gamba 9a) l'unico problema è lo spostamento degli id dei mover di twin-2d (183-186
  → 187-190: +4, le entità della sotto-scena della sprite); gli stati sono `OK`, Lighting 16/16 in B e in C, 2D Twins
  6/7 in B e 7/7 in C. Ogni riga dei conteggi C di `compare-{B,C}.txt` è identica a quella del passo 7 in entrambi i
  modi; `compare-session-B.txt` ne differisce solo nel conteggio C di twin-2d, 3608 invece di 3606 (l'impronta dei
  mover della base di sessione copre 154 punti invece di 156: in ogni cattura i mover percorrono 61 tick fra le due
  istantanee, e cambia dove li coglie la prima, 34 tick dopo lo spawn nella base committata, 40 in quella di sessione
  e 36 nella corsa, cioè quanti tick dura il setup del tab, come dice il README del Mac §M4; solo riportato), e
  `compare-session-C.txt` è identico a `compare-C.txt`. Passa (verificatore 6/6).

Tutte le gambe hanno `pass: true`.
