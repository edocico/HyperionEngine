# Passo 8b: il lavoro in corso, fermato il 2026-12-05

Il 2026-12-05, alle 12:46, il proprietario ha fermato la sessione di Claude Code e ha chiesto un handoff ad Antigravity (`docs/handoff/2026-12-05-antigravity-handoff.md`). A quel punto il passo 8b, la `PhysicsAPI` collegata alla WASM, aveva le decisioni prese e il piano in stesura. Il workflow che scriveva il piano (`wf_fc19ff7d-4b3`) è stato fermato. Questa cartella conserva tutto quello che aveva prodotto. Quei file stavano nella cartella temporanea della sessione, che un riavvio cancella.

## Stato

| Cosa | Stato |
|---|---|
| Le decisioni (cinque forche) | Prese il 2026-12-05 dal controller, su delega del proprietario. Il record italiano è nel §2 del piano del giro (`docs/plans/2026-09-27-open-items-round-plan.md`). I ruling vincolanti sono in `decisions/rulings.md`. |
| Intestazione del piano | Scritta: `plan-draft/00-header.md`. Contiene goal, architettura, vincoli globali, focus della review, struttura dei file ed elenco dei Task 0-18. Il paragrafo «Prototipi» (riga 134) descrive il piano finito: oggi vale per i Task 1-3. |
| Task 1-3 (Rust): la mappa dei collider sulla handle intera, il flag `removed`, i sensori cinematici e il ritmo delle forze di contatto | Scritti per intero: `plan-draft/task-01.md` … `task-03.md`. Ogni task ha RED, GREEN e mutanti provati in un clone (`evidence/t1-*` … `t3-*`) e un commit di prototipo: `prototypes/0001` … `0003`, uguali ai tre commit del ramo locale `wip/step8b-plan-prototypes`. |
| Task 4 (`PhysicsConfig` e il default y-up a `unitsPerMeter` 1) | A metà. Il diff del prototipo era verde nel clone alle 12:45-12:47: matrice `--all-features` verde, vitest 116 file con 2257 test più 7 skip, clippy e check wasm32 puliti. Il RED è registrato (`evidence/t4-red-*`), i mutanti no. Il testo `task-04.md` non esiste. Il diff è `prototypes/task-04-wip.diff`, da applicare sopra la `0003`. Mancano anche le note P1 che il brief vuole nello stesso commit: `hyperion-masterplan.md` (§16.6, riga 825, e la riga di rischio 1007) e la riscrittura di `CLAUDE.md:542`. Il diff tocca solo codice e test. |
| Task 5-13 (codice) | Non scritti. Il brief di ognuno è in `plan-draft/skeleton.json`, sotto `tasks[n]`: scopo, file, test da scrivere prima, clausole del criterio d'uscita, dipendenze, note per l'autore. |
| Task 0 e 14-18 (processo: base verde, documenti, preflight, review, gambe GPU, chiusura) | Non scritti: il file `90-process.md` non è mai nato. L'autore dei task di processo era al lavoro quando la sessione si è fermata, e ha lasciato solo i prototipi degli strumenti GPU del Task 17 (`gpu-tools-proto/`). Ci sono i brief nello scheletro, insieme a `gpuLegs`, `exitCriterionMap`, `risks` e `openQuestions`. |
| La critica del piano (cinque lenti, uno scettico per finding) | Mai partita. |

Su master non c'è nessun commit di codice del passo 8b, e il ramo `feat/step8b-physics-wiring` non esiste.

## Come riprendere

1. **Le decisioni.** Leggi il record del §2 e `decisions/rulings.md`. Dove un ruling e un verdetto di `decisions/decisions.md` divergono, vince il ruling. Lo step è fatto quando sai dire, per ognuna delle cinque forche, cosa si è scelto e perché.
2. **Il formato.** Leggi `plan-draft/00-header.md` e `plan-draft/task-01.md`: sono il modello. Ogni step ha la sua checkbox. Il codice è completo. Il RED viene prima, con l'output atteso, poi il GREEN. Ogni test ha un argomento di mutazione e ogni comando è esatto. Lo step è fatto quando hai l'elenco dei Task 0 e 4-18 con le loro dipendenze (`skeleton.json`, campo `dependsOn`).
3. **La base dei prototipi.** Fai un clone di prova a `b60ba08` (il commit di handoff non tocca codice) e applicaci i prototipi.
   - Mettilo fuori dal repository, e fuori da `/tmp`, che un riavvio svuota. Il nome qui sotto è un esempio.
   - In Antigravity la cartella del clone deve essere fra quelle del progetto, perché di default gli strumenti dei file lavorano liberi solo lì e nelle cartelle temporanee. Il proprietario la crea vuota e la aggiunge (handoff §1.7); se non c'è, chiediglielo prima di clonare.
   - Il link a `node_modules` evita un secondo `npm install`. Va escluso da git, perché `.gitignore` copre la cartella `ts/node_modules/` ma non un link.
   - Le due cartelle WASM sono ignorate da git, quindi vanno costruite.

   Dalla radice del repository:

   ```sh
   R=$PWD
   M=$HOME/Desktop/Code/HyperionEngine-8b-mirror
   P=$R/docs/plans/assets/2026-12-05-step8b/wip/prototypes
   git clone --shared -q --no-checkout "$R" "$M"
   git -C "$M" checkout -q --detach b60ba08
   ln -s "$R/ts/node_modules" "$M/ts/node_modules"
   echo ts/node_modules >> "$M/.git/info/exclude"
   git -C "$M" am -q "$P"/000[123]-*.patch
   git -C "$M" apply "$P/task-04-wip.diff"
   cd "$M" && npm --prefix ts run build:wasm && npm --prefix ts run build:wasm:physics
   ```

   Nel clone lancia vitest sempre con `--no-cache` (`npx --prefix ts vitest run --root ts --no-cache`), perché `node_modules` è quello del repository. Lo step è fatto quando, nel clone:
   - `cargo test -p hyperion-core` dà, in test di libreria e test su tutti i binari, 223/268 senza feature, 304/416 con `--features physics-2d`, 254/304 con `--features dev-tools` e 350/475 con `--all-features`;
   - vitest dà 116 file, 2257 test e 7 skip.

   Sono i numeri di `evidence/t4-m-*.txt` e `evidence/t4-vitest.txt`. Il 2026-12-05 la ricetta, eseguita così in una cartella temporanea, li ha dati tutti, con le due build WASM uscite 0.
4. **I task mancanti.** Comincia dal Task 4. Il suo codice è il diff applicato al passo 3, e il suo RED è in `evidence/t4-red-*`. Mancano tre cose:
   - il testo `plan-draft/task-04.md`;
   - i mutanti del brief (`skeleton.json`, `tasks[4].notesForAuthor`, dopo «Mutants:»);
   - le note P1, che il brief vuole nello stesso commit: `hyperion-masterplan.md` §16.6 (riga 825) e la riga di rischio 1007, la riscrittura di `CLAUDE.md:542` e la frase sulla compatibilità.

   Committa il Task 4 nel clone come prototipo 0004. Poi scrivi i Task 5-13, uno alla volta, nell'ordine dei numeri dello scheletro, rispettando `dependsOn`: U1 (in `rulings.md`) suggeriva un ordine, e lo scheletro l'ha fissato. Per ogni task:
   - prova nel clone il RED, il GREEN e i mutanti;
   - fai un commit di prototipo;
   - scrivi il testo in `plan-draft/task-NN.md`;
   - salva le misure in `evidence/t<n>-*`, con lo script accanto.

   Infine scrivi in `plan-draft/90-process.md` i Task 0 e 14-18 e, dopo il Task 18, le due sezioni finali del piano:
   - «## Rischi e punti aperti», da `skeleton.json` (campi `risks` e `openQuestions`) e da quello che hanno trovato i task;
   - «## Sotto-decisioni, decise dal controller il 2026-12-05 (delega del proprietario)»: le cinque decisioni e le loro sotto-decisioni, con opzioni, pro, contro e scelta, da `decisions/rulings.md` e `decisions/decisions.md`. È la sezione a cui il record del §2 rimanda dopo il Task 0 (`rulings.md`, righe 311 e 460).

   Lo step è fatto quando ogni task di codice ha il suo file e il suo commit, ogni task di processo il suo testo, e le due sezioni finali esistono.
5. **Il piano.** Assembla il piano in quest'ordine: l'intestazione, il Task 0 subito dopo l'introduzione «## Task» dell'intestazione, i Task 1-13, i Task 14-18, poi «Rischi e punti aperti» e le sotto-decisioni.

   Fallo criticare con le cinque lenti che il workflow aveva previsto: fedeltà al codice, denti dei test, modi e protocollo, eseguibilità, criterio d'uscita con documenti e GPU. I prompt delle lenti sono in `method/plan-writing.js`, righe 156-168, con le istruzioni di assemblaggio. Dai ogni prompt come brief a un subagente, poi uno scettico per finding. Correggi quello che la critica conferma.

   Poi committa su master il piano come `docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md` (è il Task 0, Step 0) ed eseguilo.

   Il record del §2 è già nel piano del giro (riga 78), perché l'ha inserito il commit di handoff. Il Task 0, Step 0, quindi non lo reinserisce, anche se dicono di inserirlo il brief del Task 0 (`skeleton.json`), l'intestazione (righe 5 e 50) e `rulings.md` (riga 303). Nello stesso commit del piano:
   - sostituisci le due frasi che rimandano a `wip/decisions/` con quelle del record finale di `decisions/rulings.md`, righe 311 e 460. Nel piano del giro sono la riga 82, «Opzioni, pro e contro e ragioni sono…», e la coda della voce «I ruling del controller sul critico di coerenza», alla riga 231;
   - aggiorna la voce 8b del §4;
   - aggiungi il lavoro nuovo di questa cartella (`plan-draft/`, `evidence/`, `prototypes/`) e aggiorna la tabella «Stato» di questo README. Da quel commit vale il piano, le bozze restano come prove, e il ramo `feat/step8b-physics-wiring` parte da un albero pulito.

## Contenuto

- **`decisions/rulings.md`** (inglese): i ruling del controller sui 17 problemi (P1-P17) e sui 5 punti aperti (U1-U5) del critico di coerenza, più il record finale del §2. Sono vincolanti.
- **`decisions/decisions.md`** (inglese): i ruling in testa. Seguono i cinque verdetti del pannello `wf_8a4584d0-dca` (opzioni con pro e contro, sotto-decisioni, ragionamento, note per il piano, quando ripensarci) e il critico di coerenza.
- **`maps/`**: le sei mappe del codice di `wf_6a205f95-6cd` e il loro critico di completezza (`maps.json`), più un riassunto (`maps-digest.txt`). I `file:riga` sono a `179f8c6`. Per il codice coincidono con `b60ba08`, perché `git diff 179f8c6 b60ba08 -- ts crates scripts` è vuoto. Per `CLAUDE.md` e gli altri documenti non coincidono (`CLAUDE.md:478`, per esempio): vanno ricontrollati.
- **`panel/`**: le prove del pannello delle decisioni `wf_8a4584d0-dca`, solo i file di testo: sonde, patch, log e misure dei giudici e dei critici, che `decisions.md` cita. Fra queste c'è la prior art del Task 12, `pq-real-wasm.test.ts` e `d5cr-real-wasm-probe.test.ts`: la WASM vera in Node. I cloni, le cartelle di build e i binari `.wasm` del pannello non sono stati salvati.
- **`plan-draft/`**: il piano scritto fin qui, in italiano.
  - `00-header.md` e `task-01.md` … `task-03.md`.
  - `skeleton.json`, l'uscita strutturata dello scheletro: i brief dei Task 0-18, la mappa del criterio d'uscita, le gambe GPU, i rischi e le domande aperte.
  - `author-brief.txt`, il brief che riceveva ogni autore di task: metodo e contesto. Comincia con una riga dell'harness di Claude Code; i percorsi che cita sono nella tabella qui sotto.
- **`prototypes/`**: `0001` … `0003-*.patch` (`git format-patch b60ba08..f31b9ff` del clone, con l'indirizzo noreply di GitHub nel `From:`) e `task-04-wip.diff`, il Task 4 non committato.
- **`evidence/`**:
  - le misure della base a `b60ba08`: `base-*`, `core-exports.txt`, `physics-exports.txt` e `flip-measure.txt`, cioè i 13 test che il cambio del default fisico rompe;
  - per i Task 1-4: RED, GREEN, matrici, clippy, check wasm32 e mutanti (`t<n>-*`), con gli script usati (`scripts/`, più i `.py`, `.rs` e `.sh` accanto alle misure).
- **`gpu-tools-proto/`**: i prototipi degli strumenti delle gambe GPU del Task 17, destinati a `docs/plans/assets/2026-12-05-step8b/tools/`:
  - `step8b-compare.mjs` (i cancelli offline);
  - `overlay-read.js` (la gamba negativa);
  - `tab-details.js`, `prod-tab.js`, `wasm-requests.js`;
  - i file di prova del confronto: copie dei JSON dell'harness del passo 8 (`harness-m2-*.json`, a `179f8c6`) e fixture.

  Nessun task li usa ancora.
- **`method/`**: gli script dei workflow di Claude Code che hanno prodotto tutto questo (`decision-panel.js`, `plan-writing.js`, `extract-maps.mjs`, `build-decisions.mjs`, `apply-pairs.mjs`). Girano solo col tool Workflow di Claude Code; qui descrivono il metodo, cioè prompt, lenti e schemi.

### I percorsi citati nei testi del workflow

| Nei testi | Qui |
|---|---|
| `…/scratchpad/step8b/decisions.md`, `rulings.md` | `decisions/` |
| `…/scratchpad/step8b/maps.json`, `maps-digest.txt` | `maps/` |
| `…/scratchpad/step8b/plan-8b/*.md`, `.skeleton.json` | `plan-draft/` |
| `…/scratchpad/step8b/plan-8b/t<n>-*`, `base-*` | `evidence/` |
| `…/scratchpad/step8b/plan-8b/mirror` | il clone di prova del passo 3 di «Come riprendere» |
| `…/scratchpad/step8b/plan-8b-scripts/*.py` | `evidence/scripts/` |
| `…/scratchpad/step8b-panel/*` | `panel/`, solo i file di testo |
| `…/scratchpad/step8b-maps/readiness.md` | `docs/plans/2026-10-16-engine-readiness-assessment.md`, uguale a `b60ba08` |

## Avvertenze

- I tre prototipi li hanno scritti e provati i loro autori, ma nessuno li ha rivisti: la critica del piano non è partita.
- I `file:riga` del piano e delle evidenze valgono a `b60ba08`; quelli delle mappe a `179f8c6` (vedi `maps/`). Fa eccezione il piano del giro, dove il commit di handoff ha inserito 161 righe dopo la 77 di `b60ba08` e 20 dopo la 234. Una sua riga `n` di `b60ba08` è oggi la `n` fino alla 77, la `n + 161` dalla 78 alla 234 e la `n + 181` dopo. Le bozze lo citano, per esempio, nell'intestazione alla riga 41 (`:89` → `:250`, `:106` → `:267`), in `decisions/rulings.md` alla riga 298, nel brief del Task 14 in `skeleton.json` e in `author-brief.txt` alla riga 22 (`:172` → `:333`, `:233` → `:394`). I numeri del piano del giro che dà questo README (78, 82, 231) sono già quelli nuovi.
- Nei file salvati qui la cartella home è scritta `~` al posto del percorso assoluto, anche dove uno script lo usava (`panel/pq-transform.mjs`).
- In `evidence/base-cargo-matrix.txt` la riga della matrice `dev-tools` è vuota, perché lo script non l'ha stampata. CLAUDE.md dà 254 test lib e 304 in tutto. Anche l'intestazione del piano (riga 129) e il brief del Task 0 danno 254/304 come misurati alla base: quei due numeri vengono da CLAUDE.md.
- Quando assembli il piano, adatta queste righe della bozza:
  - i workflow `sdd-tasks`, `gpu-leg` e `adversarial-review` (intestazione, righe 39, 185 e 265; brief dei Task 16 e 17) girano solo col tool Workflow di Claude Code: il §2.6 dell'handoff li traduce in subagenti;
  - la regola «Lingua» dell'intestazione (riga 173) vuole `docs/` in italiano, ma un documento già in inglese resta in inglese (`AGENTS.md`, «Language»). Il Task 14 ne tocca tre: `docs/deployment-guide.md`, `docs/plans/2026-03-07-phase15c-events-queries-design.md` e `docs/plans/2026-03-20-phase15e-character-controller-design.md`;
  - i comandi di commit (intestazione, riga 173, e Task 1-3) finiscono col trailer `Co-Authored-By: Claude Opus 5.5 …` (`AGENTS.md`, «Commit trailers»);
  - la riga «Per chi esegue» dell'intestazione chiede le skill `superpowers:*`, che Antigravity non carica (handoff §2.6).
- `evidence/base-builds.txt` registra un fatto della base: `vite build` fallisce già a `b60ba08` (`base-vite-build.log`), perché il worker del motore in formato IIFE non può dividere un `import()` dinamico. Il passo 8b lo corregge (decisione 2).
