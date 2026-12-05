# Passaggio ad Antigravity: handoff del 2026-12-05

**Stato alla partenza.**

- `master` è a `b60ba08`, il merge del passo 8 del giro (la luce sprite), pushato dal proprietario il 2026-12-05. Sopra c'è il commit di questo handoff, che non tocca codice. Contiene:
  - questo documento;
  - `AGENTS.md` e la cartella `.agents/`;
  - il record delle decisioni del passo 8b nel §2 del piano del giro e una sua voce nel §4;
  - il lavoro in corso dell'8b, con le prove del pannello delle decisioni, in `docs/plans/assets/2026-12-05-step8b/wip/`;
  - la copia aggiornata della memoria di Claude in `docs/handoff/claude-memory/`;
  - due rimandi in `CLAUDE.md`.
- **Perché si passa.** Il 2026-12-05, alle 12:46, il proprietario ha fermato la sessione di Claude Code («fermiamoci») e ha chiesto un handoff completo del progetto per Antigravity. La sessione stava scrivendo il piano del passo 8b, la `PhysicsAPI` collegata alla WASM. Il workflow di stesura è stato fermato a metà. Tutto quello che aveva scritto su disco è salvato; si è perso solo il lavoro che i due autori ancora attivi non avevano scritto: quello del Task 4 e quello dei task di processo.
- **Il giro degli open-items.** I passi 1-5, 5b, 6, 7 e 8 sono fatti e su master. Il passo 8b è deciso e il suo piano è scritto per circa un quarto. Poi vengono 8c, 10 e 9, in quest'ordine.

**Chi legge cosa:**

- la **sezione 1** è per il proprietario, da leggere prima di aprire Antigravity;
- dalla **sezione 2** in poi il testo è per l'agente di Antigravity. `AGENTS.md`, che Antigravity carica da solo, gli dice di leggerlo per primo.

---

## 1. Per il proprietario, prima di aprire Antigravity

### 1.1 Il workspace

Apri come workspace la radice del repository: `~/Desktop/Code/HyperionEngine`. Antigravity legge `AGENTS.md` e la cartella `.agents/` nel workspace e in ogni cartella sopra, fino alla radice del repository, ma non nelle sottocartelle del workspace (documentazione ufficiale, `antigravity.google/docs/customization-discovery`). La radice è il caso che la documentazione descrive ed è quello per cui ho preparato i file.

### 1.2 Cosa Antigravity carica da solo

| File | Cosa dà |
|---|---|
| `AGENTS.md` | Le regole di lavoro del progetto e i rimandi: questo documento, `CLAUDE.md`, il piano del giro. |
| `.agents/skills.json` | Le nove skill di `.claude/skills/`, senza copiarle: build-wasm, check-size, close-phase, gpu-check, new-command, new-primitive, start-phase, validate, validate-physics. |
| `.agents/mcp_config.json` | I server MCP, descritti sotto. |

I server MCP sono quattro:
- `context7`;
- `playwright`;
- `chrome-devtools`, cioè Chrome senza flag, con i timestamp GPU arrotondati a 65 536 ns;
- `chrome-devtools-gpu`, cioè Chrome con `--enable-webgpu-developer-features` e i timestamp a piena risoluzione. Usa lo stesso profilo di Chrome di Claude Code, `~/.cache/chrome-devtools-mcp/chrome-profile-webgpu`: non tenere aperti i due strumenti insieme su quel profilo.

**Non ho potuto provare questi file dentro Antigravity:** li ho scritti seguendo la documentazione ufficiale (pagine rules, skills, customization-discovery, mcp). Al primo avvio controlla nel pannello delle personalizzazioni che ci siano la regola, le nove skill e i quattro server. Se manca qualcosa, la correzione è in uno di quei tre file.

### 1.3 L'autonomia che `AGENTS.md` dà all'agente

`AGENTS.md` estende all'agente di Antigravity l'autonomia che avevi dato a Claude:
- per ogni passo del giro: un ramo, il merge `--no-ff` su master e il push, senza chiedere;
- dal 2026-10-14, le sotto-decisioni di design dei passi, con le opzioni, i pro, i contro e la ragione scritti nel §2 del piano del giro.

Se non vuoi dargliela, cambia la regola «Round autonomy» in `AGENTS.md`. Le cose che restano tue sono nel §2.8.

### 1.4 Le tue regole fuori da questo progetto

`AGENTS.md` porta le regole di questo progetto: la lingua, il masterplan come autorità, la verifica prima di affermare, il test che fallisce prima del codice, l'autonomia del giro. Se vuoi che la lingua e la verifica valgano in ogni progetto, copiale in `~/.gemini/AGENTS.md`, il file delle regole personali di Antigravity.

### 1.5 La toolchain

È già installata e verificata su questo Mac: il blocco «macOS setup» di `CLAUDE.md`, sezione Dependencies. Non c'è nulla da reinstallare.

### 1.6 Cosa resta in Claude Code

- **Gli hook di `.claude/hooks/`** girano solo dentro Claude Code. Il §2.6 dice quali controlli fare a mano.
- **I tre workflow di `.claude/workflows/`** (`adversarial-review`, `sdd-tasks`, `gpu-leg`) girano solo col tool Workflow di Claude Code. Il §2.6 dice come rifarli coi subagenti di Antigravity.
- **La memoria automatica di Claude** sta in `~/.claude/projects/…/memory/`. Una copia aggiornata è in `docs/handoff/claude-memory/`; l'agente può leggerla, ma la fonte dei fatti è il repository. L'agente aggiorna la copia (§2.6, riga «Memoria automatica»), non la cartella di Claude. Se il lavoro torna a Claude Code, prima di aprire la sessione ricopia `docs/handoff/claude-memory/` nella cartella `memory/` di questo checkout, o Claude ripartirà dallo stato del 2026-12-05.
- **I registri locali**, che git ignora:
  - `.superpowers/sdd/<piano>/progress.md`: un registro per ognuno dei passi 6, 7 e 8, con ogni ruling e ogni misura;
  - `.remember/`: le note di sessione di un plugin di Claude Code.
- **Due strumenti globali tuoi di Claude Code:** il server MCP tokensave (il grafo del codice) e la skill graphify.
- **Il ramo locale `wip/step8b-plan-prototypes`**, non pubblicato: i tre commit di prototipo dell'8b. Le stesse modifiche sono anche come patch nella cartella del lavoro in corso, quindi è solo una comodità.

### 1.7 I permessi dell'agente

Le impostazioni di Antigravity decidono cosa può toccare l'agente, e tre di loro urtano il lavoro di questo progetto. Sistemale al primo avvio, prima di lasciarlo lavorare da solo. Non le ho potute provare: le ho lette il 2026-12-05 nella documentazione ufficiale (le pagine `settings`, `agent-settings` e `sandbox` di `antigravity.google/docs`) e in due segnalazioni del forum di Google (`discuss.ai.google.dev`). I default cambiano fra l'app, l'IDE e la CLI di Antigravity.

- **Il sandbox del terminale.** Nell'app è acceso di default: col preset Default i comandi girano lì dentro senza chiedere, e fuori solo con la tua approvazione. Nell'IDE è spento di default. Nel sandbox i comandi scrivono solo nelle cartelle del progetto, in quelle temporanee e nelle cache di build, e di default non hanno rete. In questo progetto ne vengono tre problemi:
  - `git push` nel sandbox non ha rete, e fuori aspetta la tua approvazione, mentre l'autonomia del §1.3 presuppone che passi;
  - una segnalazione su macOS (forum, `t/125981`, 2026-02-23, nessuna correzione annunciata) dice che il sandbox nega tutto quello che elenca il `.gitignore` di primo livello, con `Operation not permitted`. Qui sono `target/`, `ts/node_modules/`, `ts/wasm/` e `ts/wasm-physics/`, senza i quali non girano né `scripts/preflight.sh` né le build. Se il primo preflight dell'agente fallisce così, è questo. I rimedi proposti sul forum, commentare o svuotare il `.gitignore` di primo livello, qui porterebbero le uscite di build alla portata di `git add` in un repository pubblico;
  - un'altra segnalazione su macOS (forum, `t/204252`, 2026-11-23, aperta) dice che il sandbox monta una sola delle cartelle di un progetto, e non sempre la stessa: con il clone di prova come seconda cartella (sotto), il terminale potrebbe perdere il repository.

  Ti consiglio di spegnere il sandbox per questo progetto. Il prezzo è che i comandi dell'agente girano senza il suo isolamento. L'alternativa è approvare ogni comando che deve girare fuori dal sandbox, ma allora l'agente non lavora da solo.
- **Il clone di prova dell'8b.** Il README del lavoro in corso (passo 3) lo mette in `~/Desktop/Code/HyperionEngine-8b-mirror`, fuori dal workspace, e di default gli strumenti dei file dell'agente lavorano liberi solo nelle cartelle del progetto e in quelle temporanee: altrove chiedono la tua approvazione, o non arrivano. Crea la cartella vuota e aggiungila alle cartelle del progetto (impostazioni del progetto, «Folders»): `git clone` accetta una cartella vuota.
- **La Strict mode**, se usi l'IDE. Tienila spenta per questo progetto: chiede il permesso prima di ogni comando del terminale, accende il sandbox senza rete e nega all'agente i file che git ignora, `ts/wasm/` compreso.

---

## 2. Per l'agente di Antigravity

### 2.1 Il primo turno

1. **Leggi questo documento fino in fondo.** Fatto quando sai dire tre cose: il passo in corso (8b), il suo stato (decisioni prese; del piano sono scritti l'intestazione e i Task 1-3 dei Task 0-18, il Task 4 è a metà) e la prossima azione (§2.4).
2. **Leggi `CLAUDE.md` una volta per intero.** È la base di conoscenza, in inglese: architettura, comandi, gotcha. Le sezioni sugli automatismi di Claude Code (Hooks, Skills, Agents, MCP, Workflows, plugins) descrivono strumenti che qui funzionano come dice il §2.6. Fatto quando trovi da solo i comandi di test e la sezione Gotchas.
3. **Prova la base.** Controlla che `git status` sia pulito su `master`, al commit di handoff, sopra `b60ba08`. Poi lancia `scripts/preflight.sh`. Fatto quando preflight è verde e i conteggi sono quelli di `CLAUDE.md`:
   - Rust: 223, 301, 254 e 347 test di libreria (senza feature, `physics-2d`, `dev-tools`, tutte le feature), con le integrazioni 268, 392, 304 e 447;
   - vitest: 116 file, 2249 test più 7 skip.

   Come leggerli nell'uscita di preflight. In ogni blocco `cargo test` il numero di libreria è la prima riga `test result: ok. N passed`, e il totale è la somma su tutti i binari: il comando `awk` è nel gotcha «Per-module test counts need `--lib`» di `CLAUDE.md`. vitest dà i totali nelle righe `Test Files` e `Tests` del suo riassunto, subito prima di `Start at` e `Duration`: a `b60ba08` sono `Test Files  116 passed (116)` e `Tests  2249 passed | 7 skipped (2256)`.

   Il workflow fermato ha misurato gli stessi numeri a `b60ba08`, tranne la riga `dev-tools`, che non ha stampato: `docs/plans/assets/2026-12-05-step8b/wip/evidence/base-*`.
4. **Leggi le voci 8b del piano del giro e il README del lavoro in corso.** Sono le voci «Passo 8b» del §2 e del §4 di `docs/plans/2026-09-27-open-items-round-plan.md`, e `docs/plans/assets/2026-12-05-step8b/wip/README.md`. Fatto quando sai da quale task riprendere e con quale metodo.
5. **Prima di qualsiasi lavoro sulla GPU, leggi il §2.7.**

### 2.2 Il progetto in breve

Hyperion è un motore web. La simulazione è in Rust/WASM: ECS hecs, timestep fisso, Rapier2D dietro la feature `physics-2d`. L'integrazione col browser e il rendering WebGPU sono in TypeScript, con culling GPU, draw indirette, sort GPU dei trasparenti e la lighting 2D della Phase 17. Il motore gira in tre modi:
- **Mode A:** un worker per l'ECS e uno per il render;
- **Mode B:** un worker per l'ECS e il render sul main thread;
- **Mode C:** tutto sul main thread.

I comandi passano da TS a Rust in un ring buffer su SharedArrayBuffer. Il proprietario vuole servire allo stesso modo tre mercati: game engine, app su canvas, desktop embedding.

Dove sta la conoscenza:

| Documento | Cos'è |
|---|---|
| `CLAUDE.md` | La base di conoscenza, canonica e mantenuta aggiornata a ogni passo, in inglese. |
| `hyperion-masterplan.md` | L'autorità di alto livello: le fasi vengono da lì. Ogni deviazione si dichiara. |
| `PROJECT_ARCHITECTURE.md` | L'architettura in profondità, in italiano. È aggiornata solo a pezzi: l'intestazione (2026-02-22, Phase 0-8, 99 test Rust) è vecchia. Dove diverge da `CLAUDE.md`, vale `CLAUDE.md`. |
| `docs/plans/` | I design e i piani di ogni fase e di ogni passo del giro. I più recenti sono in italiano, i più vecchi in inglese. |
| `docs/plans/assets/` | Le evidenze delle verifiche GPU: JSON, basi dei pixel, bench. |
| `docs/plans/2026-10-16-engine-readiness-assessment.md` | La valutazione di prontezza: il motore non basta ancora per un gioco completo. Il §6 pone al proprietario la scelta strategica (§2.8). |

La macchina è un MacBook con M2 Pro: Apple GPU, Metal, macOS 27.2.1 e Chrome 158 alle verifiche del passo 8. Nella cronologia ci sono anche una macchina Fedora (AMD e NVIDIA) e molti gotcha che la riguardano; `CLAUDE.md` dice quali.

### 2.3 Il giro degli open-items: dove siamo

Il piano del giro è `docs/plans/2026-09-27-open-items-round-plan.md`:
- §2: le decisioni, con opzioni, pro e contro;
- §3: l'ordine e i criteri di uscita approvati;
- §4: quello che si è trovato lungo la strada, comprese le liste «Registrati per il passo 9»;
- §5: i documenti obsoleti.

| Passo | Stato |
|---|---|
| 1-5, 5b | Fatti. La 5b, sort GPU dei trasparenti e pipeline uber, è il merge `b2ccd0c`. |
| 6, ombre directional | Fatto, merge `1d19575` (2026-10-07). |
| 7, una lista di luci e il blend mix | Fatto, merge `443dc7f` (2026-10-10). |
| 8, la luce sprite | Fatto, merge `b60ba08` (2026-12-05). |
| **8b, la `PhysicsAPI` collegata alla WASM** | **Deciso il 2026-12-05. Del piano sono scritti l'intestazione e i Task 1-3 (di 0-18); il Task 4 è a metà. §2.4.** |
| 8c, il padding dell'SDF | Da decidere dalla misura del passo 6; vedi la riga 8c del §3. |
| 10, Mode A | Il mondo vuoto e l'inoltro del device lost; si fa prima del 9. |
| 9, chiusura | Documenti, `claude-md-auditor` su tutto il giro, review avversariale dei passi 6-10, gambe Safari, Fedora non bloccante. |

### 2.4 Il passo 8b

**Il problema** (riga 8b del §3). `PhysicsAPI._init(wasm)` non ha chiamanti. Nel facade vero, quindi, gli eventi di collisione, `raycast`, `queryAABB`/`queryCircle` e `isGrounded` non fanno nulla. Il criterio d'uscita, approvato dal proprietario, è «Test sul collegamento in ogni modo; un check nell'harness con la build fisica».

**Le decisioni.** Il record completo è nel §2 del piano del giro. I ruling vincolanti, scritti dal controller sui 17 problemi e 5 punti aperti del critico di coerenza, sono in `docs/plans/assets/2026-12-05-step8b/wip/decisions/rulings.md`. In breve:
1. **Le query in Mode A e B: H1-Q, ibrida, uguale nei tre modi.**
   - Ogni update produce un frame fisico: gli eventi e la tabella dei character controller.
   - Il frame viaggia su `tick-done`.
   - `raycast`, `queryAABB` e `queryCircle` restituiscono una Promise e accettano filtri.
   - `isGrounded` resta sincrono.
   - Le callback sono isolate.
2. **La build fisica: `Hyperion.create({ physics: '2d' })`.**
   - `wasm-loader.ts` sceglie la build a runtime.
   - `ready` riporta le `features` della build.
   - Una build che manca o è vecchia fa rifiutare `create()` con un `WasmBuildError`.
   - Vite passa a `worker.format 'es'`.
3. **Il primo commit Rust corregge `collider_handle_to_entity`.** La mappa passa sulla handle intera, con una lista dei collider rimossi; il record di collisione porta il flag `removed`.
4. **O3, «corretta di default».**
   - I sensori prendono anche le coppie cinematiche.
   - La soglia delle forze di contatto resta 0 ed è documentata.
   - Arrivano `physicsConfig { unitsPerMeter, gravity }` e `setGravity`, che è il comando 57: `MAX_COMMAND_TYPE` passa a 58.
   - Gli input si validano, e `state_hash` copre i parametri del mondo.
5. **La verifica.**
   - La pagina `?physics` aggiunge un tab 'Physics' di 10 check, che non compare mai su `?bench`.
   - I test sono su tre livelli: L1 coi finti, L2 sulla WASM vera, L3 in Rust.
   - Ci sono gambe GPU in B, C e A, una sul bundle di produzione e una negativa.

**Due deviazioni dal masterplan. Il rapporto dell'8b le nomina per prime:**
- **Le unità di default della fisica.** Diventano `unitsPerMeter` 1 e gravità (0, −9,81), contro il `length_unit = 100` del §16.6 e della riga 1007. La ragione è che la camera di default è alta 20 unità; un mondo in pixel resta disponibile con `physicsConfig: { unitsPerMeter: 100 }`.
- **Lo schizzo di API del §16.7.** Va segnato come superato per intero, con un rimando al §2 del piano del giro, nel commit dei documenti dell'8b (ruling P15). Oggi il masterplan non è toccato.

**Lo stato del piano:**

| Task | Stato |
|---|---|
| Intestazione: goal, architettura, vincoli, review focus, struttura dei file | Scritta |
| 1-3 (Rust): mappa dei collider, `removed`, sensori cinematici | Scritti, ciascuno col suo prototipo provato da chi l'ha scritto. Nessuno li ha rivisti. |
| 4 (`PhysicsConfig`) | A metà: il diff è verde nel clone. Mancano il testo, i mutanti e le note P1 che il brief vuole nello stesso commit: `hyperion-masterplan.md` (§16.6 e la riga di rischio 1007) e la riscrittura di `CLAUDE.md:542`. |
| 5-13 (codice) | Ognuno ha solo il brief nello scheletro. |
| 0 e 14-18 (processo) | Ognuno ha solo il brief nello scheletro. Del Task 17 restano anche i prototipi degli strumenti delle gambe GPU (`wip/gpu-tools-proto/`). |
| La critica del piano | Mai partita. |

**Come riprendere: finisci il piano, poi eseguilo.** Il README del lavoro in corso ha i passi con il loro criterio di completamento. Il metodo è quello dei passi 6-8:
- **Scrivere ogni task** dal suo brief (`plan-draft/skeleton.json`), nel formato di `task-01.md`.
- **Provarlo in un clone di prova:** il RED con il suo output, il GREEN, i mutanti.
- **Far criticare il piano assemblato.**
- **Committarlo su master** come `docs/plans/2026-12-05-step8b-physics-api-wiring-plan.md`: è il Task 0, Step 0. Il record del §2 è già nel piano del giro, perché l'ha inserito il commit di handoff. Il Task 0, Step 0, quindi non lo reinserisce, anche se il brief del Task 0, l'intestazione della bozza e `rulings.md` dicono di inserirlo. Nello stesso commit del piano:
  - sostituisce le due frasi del record che rimandano a `wip/decisions/` con quelle del record finale in `rulings.md`, righe 311 e 460. Le due frasi sono il paragrafo «Opzioni, pro e contro e ragioni sono…» e la coda della voce «I ruling del controller sul critico di coerenza»;
  - aggiorna la voce 8b del §4.
- **Eseguirlo** sul ramo `feat/step8b-physics-wiring`.

L'esecuzione diretta dai brief, senza piano, costa meno. Però il piano è il punto in cui si scopre se un test morde davvero, e nei passi 6-8 l'esecuzione è filata senza sorprese proprio per questo.

**Trappole specifiche dell'8b:**
- **`ts/wasm-physics` è gitignorata.** Va costruita in ogni clone (`npm --prefix ts run build:wasm:physics`) dopo i task Rust che cambiano gli export, e prima dei test L2.
- **`vite build` fallisce già alla base**, per il formato IIFE del worker. La correzione è nella decisione 2; fino ad allora un `npm run build` rosso non è colpa del task.
- **`MAX_COMMAND_TYPE` passa da 57 a 58.** Le tabelle Rust e TS vanno cambiate in un solo commit. Prima di quel commit lancia a mano l'hook `guard-protocol-drift` (§2.6), che confronta ogni coppia nome = valore dei due enum. `scripts/preflight.sh` confronta solo i due `MAX_COMMAND_TYPE`: un `SetGravity` con un altro valore su un lato, e 58 su entrambi, lo passa.
- **Il cambio del default fisico rompe 13 test Rust.** L'elenco è in `rulings.md`, P2, e in `evidence/flip-measure.txt`. La regola del ruling: ognuno passa a un mondo in pixel esplicito oppure si adatta.
- **La pagina di default dell'harness resta a 10 tab e 68 check.** Così resta valida la base dei pixel del passo 8, `docs/plans/assets/2026-10-14-step8/baseline/`, confrontata con `capture.js` e `compare.mjs` di `docs/plans/assets/2026-09-27-transparent-sort-baseline/`. Il passo 8 ha fissato lo SHA-256 di `capture.js` (`9912ecff…`); il piano dell'8b fissa quelli di entrambi (oggi `compare.mjs` è `60bcb237…`).

### 2.5 Il metodo di lavoro

Ogni passo dei 6-8 è andato così, e il proprietario si aspetta lo stesso:
1. **Le decisioni.** Ogni forca riceve opzioni, pro, contro e una ragione, scritti nel §2 del piano del giro.
2. **Il piano.** È in italiano, in `docs/plans/<data>-step<N>-<nome>-plan.md`, con:
   - task fatti di step con checkbox, ciascuno col codice completo;
   - il RED prima del GREEN, con l'output atteso;
   - un argomento di mutazione per ogni test e comandi esatti.

   Si prova in un clone di prova e si fa criticare prima di committarlo.
3. **L'esecuzione.** Sul ramo `feat/step<N>-<nome>`, un task alla volta. Lavorano tre subagenti: un implementatore, poi una review della spec, poi una review della qualità, con giri di correzione finché le review sono pulite.
4. **`scripts/preflight.sh --full`.**
5. **La review del ramo.**
   - Una review avversariale con quattro lenti: webgpu, protocol, physics, docs. Per ogni finding uno scettico che parte dall'idea che sia falso.
   - I checker di `.claude/agents/` che toccano il passo. Per l'8b sono `physics-integration-checker`, `protocol-sync-checker` e `harness-check-auditor`.
6. **Le gambe GPU** sul Mac, in Chrome, nei modi B, C e A, con le evidenze in `docs/plans/assets/<data>-step<N>/`.
7. **La chiusura.**
   - I numeri di `CLAUDE.md` ricontati.
   - `claude-md-auditor`.
   - La review finale.
   - Il merge `--no-ff` e il push.
8. **Il rapporto al proprietario,** in italiano. L'ordine: le deviazioni dal masterplan, poi le decisioni prese, la verifica, le review, e quello che passa al passo 9.

Tieni un registro del passo, con lo stato, i ruling e le misure con il loro comando, per riprendere dopo un'interruzione. Con Claude Code era `.superpowers/sdd/<piano>/progress.md`, locale e ignorato da git. Le cose da ricordare oltre il passo vanno nel repository.

### 2.6 Gli strumenti: da Claude Code ad Antigravity

| In Claude Code | Cosa fa | Qui |
|---|---|---|
| `CLAUDE.md` | Base di conoscenza | Leggila e aggiornala quando un fatto cambia, in inglese. `AGENTS.md` vi rimanda. |
| `.claude/skills/` (9) | Procedure | Caricate come skill da `.agents/skills.json`. Quando una skill nomina uno strumento di Claude Code, usa l'equivalente: il tool `Workflow` o `Agent` diventa un subagente; un tool `mcp__chrome-devtools-gpu__…` diventa lo strumento omonimo del server `chrome-devtools-gpu`. |
| `.claude/agents/` (6) | Checklist di review, read-only | Dai il file come brief a un subagente: protocol sync, WGSL, render pass, integrazione fisica, check dell'harness, deriva di `CLAUDE.md`. |
| `.claude/workflows/adversarial-review.js` | Un finder per lente su un intervallo git, poi uno scettico per finding | Un subagente per lente, poi uno scettico per finding. Gradua tu i finding confermati e correggi i critici e gli importanti con un test che fallisce. |
| `.claude/workflows/sdd-tasks.js` | Per ogni task, un implementatore, la review della spec e quella della qualità, fino a 5 giri di correzione | Lo stesso ciclo, coi subagenti. |
| `.claude/workflows/gpu-leg.js` | Un agente esegue in Chrome una lista di step e scrive le evidenze; un verificatore indipendente le confronta con le attese scritte | Lo stesso schema. Steps ed expectations sono file Markdown, e la gamba passa solo se esecutore e verificatore concordano. |
| Le skill `superpowers:*` (le intestazioni dei piani dicono «REQUIRED SUB-SKILL») | L'esecuzione di un piano un task alla volta, con l'implementatore e le due review | `.agents/skills.json` non le carica: segui il ciclo del §2.5, punto 3. Quando assembli il piano dell'8b, sostituisci la riga «Per chi esegue» dell'intestazione con un rimando al §2.5 di questo documento. |
| `.claude/hooks/` (9) | Guardie automatiche | Vanno fatte a mano: vedi la lista sotto. |
| `.mcp.json` più il `chrome-devtools-gpu` locale | Server MCP | `.agents/mcp_config.json`. Cambia i due file insieme, come dice `CLAUDE.md`. |
| Memoria automatica | Fatti tra le sessioni | Una copia in `docs/handoff/claude-memory/`. Le cose nuove vanno nel repository. Il passo «memoria» dei piani (per l'8b il Task 18) aggiorna il §4 del piano del giro e la copia: `open-items-round-2026-09-27.md` e `round-pending-decisions.md`. Così la memoria torna a Claude Code, se il lavoro ci torna. |

Gli hook, uno per uno (dettagli in `.claude/hooks/README.md`):
- **`guard-generated`.** Le cartelle `ts/wasm/`, `ts/wasm-physics/` e le uscite degli spike si rigenerano, non si modificano.
- **`guard-protocol-drift`.** Prima di ogni commit che tocca `crates/hyperion-core/src/ring_buffer.rs`, `ts/src/ring-buffer.ts` o `ts/src/backpressure.ts`, lancia l'hook a mano dalla radice:
  `printf '%s' '{"tool_input":{"command":"git commit"}}' | CLAUDE_PROJECT_DIR="$PWD" bash .claude/hooks/guard-protocol-drift.sh; echo $?`.
  - 0 vuol dire tabelle coerenti, 2 disallineate, con il dettaglio su stderr. A `b60ba08` esce 0.
  - L'hook confronta ogni coppia nome = valore degli enum `CommandType` di Rust e di TS, e controlla che `MAX_COMMAND_TYPE` sia l'ultimo valore più uno. `scripts/preflight.sh` confronta solo i due `MAX_COMMAND_TYPE`.
  - Per un controllo più ampio (header, payload, export WASM) c'è il brief `.claude/agents/protocol-sync-checker.md`.
- **`guard-stale-wasm`.** Prima di una verifica GPU, se il Rust è cambiato, ricostruisci con `npm --prefix ts run build:wasm`. L'harness carica `ts/wasm`, senza fisica.
- **`post-edit-rust`.** Dopo una modifica Rust, lancia `cargo clippy -p hyperion-core --all-features --all-targets -- -D warnings`.
- **`post-edit-ts`.** Dopo una modifica a `ts/src/x.ts`, lancia `npx --prefix ts vitest run --root ts src/x.test.ts`.
- **`post-edit-notices`.** Contiene i promemoria per gli shader WGSL (preludio, librerie delle primitive, shader di primo livello), per il protocollo, la fisica e i file strutturali. Leggi lo script quando tocchi quelle aree.
- **`guard-doc-shrink`.** Dopo una modifica scriptata a un documento lungo, controlla `git diff --numstat`: una cancellazione inattesa è il segnale.
- **`guard-stale-devserver`.** Prima di una sessione GPU o di probe, se hai modificato TS o WGSL, riavvia il dev server di Vite. Le ragioni sono nel gotcha «Restart the dev server» di `CLAUDE.md`.
- **`keep-awake`.** Il Mac va a dormire dopo un minuto di inattività: `pmset -g custom` dà `sleep 1` a batteria e, il 2026-12-05, anche a corrente. Il sonno interrompe i lavori lunghi. Per un lavoro lungo hai due modi:
  - lancialo come `caffeinate -dimsu <comando>`;
  - oppure tieni sveglio il Mac per quattro ore con `nohup caffeinate -dimsu -t 14400 </dev/null >/dev/null 2>&1 &`, la forma di `gpu-infra.sh`. Coi tre rinvii il terminale non aspetta che finisca, e con `nohup` sopravvive alla shell. `pgrep -fl caffeinate` dice se gira.

  `gpu-infra.sh up` lo avvia già per le sessioni GPU.

### 2.7 La verifica GPU su questo Mac

WebGPU non gira headless: serve Chrome vero. La procedura completa è la skill `gpu-check` (`.claude/skills/gpu-check/SKILL.md`), e va seguita. I punti che contano:
- **L'infrastruttura.** `.claude/skills/gpu-check/scripts/gpu-infra.sh up` avvia un dev server Vite fresco, l'asset server su 127.0.0.1:8765 e `caffeinate`. A fine sessione `gpu-infra.sh down`.
- **L'harness.** Si apre su `"http://localhost:5173/?mode=B"`; in zsh gli URL con `?` vanno tra apici. La facade viva è `window.__hyperion`. I tab sono gli elementi `.tab`, e ogni tab riporta `N/M passed`.
- **I totali attesi al passo 8, su 68 check:**
  - B: 60 pass, 4 skip, 4 pending;
  - C: 61, 3, 4;
  - A: 17, 47, 4.

  Input resta a 2/6 in B e in C, a 1/6 con uno skip in A, perché quattro check aspettano tastiera e mouse veri. In console ci sono la riga dell'adapter (`apple / metal-3`), la riga del modo e il 404 di `favicon.ico`.
- **I pixel.** Si campionano con `/opt/homebrew/bin/python3.14 .claude/skills/gpu-check/scripts/pixels.py`: il `python3` senza versione è quello di Apple e non ha Pillow.
- **I tempi GPU.** Si misurano solo con `chrome-devtools-gpu`, che ha i timestamp a piena risoluzione. Una voce del profiler è un intervallo, non un costo: vedi i due gotcha sui timestamp in `CLAUDE.md`.
- **Il browser integrato di Antigravity.** Non l'ho provato con WebGPU. I server `chrome-devtools*` sono la strada già verificata.

### 2.8 Cosa aspetta il proprietario

Sono scelte non delegate. Chiedile al momento giusto, senza fermare il lavoro.

1. **La scelta strategica.** `docs/plans/2026-10-16-engine-readiness-assessment.md` §6 pone due strade:
   - (a) Hyperion resta un nucleo di rendering e simulazione, e lo strato di gioco vive in una libreria o in plugin a parte;
   - (b) Hyperion diventa un motore di gioco completo, e il masterplan va riscritto.
2. **Tre domande di design, da porre in una pausa** (memoria `round-pending-decisions.md`, §B):
   - lo stop1 di `gradient()`, che non può avere verde e blu;
   - le domande aperte della Phase 17, design §17;
   - la colonna `gpu_depths`, che nessuno legge.
3. **I quad specchiati** (§4 del piano del giro, punto (1b)). Un quad con una scala negativa sparisce, per via di `cullMode: 'back'`. Va deciso dove mettere la correzione.
4. **Il ramo remoto `origin/feat/step8-sprite-light`** (`709a5cb`). È tutto contenuto in master, ma cancellarlo è una scelta del proprietario.

L'autonomia del giro (§1.3) non è fra queste scelte: vale come la scrive `AGENTS.md` finché il proprietario non cambia quella regola. Nel primo rapporto ricordagli soltanto che può restringerla.

Le decisioni già prese non si richiedono. L'elenco è nella memoria, §E di `round-pending-decisions.md`, e nel §2 del piano del giro.

### 2.9 Dove sta cosa

| Cosa | Dove |
|---|---|
| Le regole sempre attive | `AGENTS.md` |
| La base di conoscenza | `CLAUDE.md` |
| Il giro: decisioni, criteri, trovati, documenti obsoleti | `docs/plans/2026-09-27-open-items-round-plan.md` |
| Il lavoro in corso dell'8b | `docs/plans/assets/2026-12-05-step8b/wip/` (inizia dal README) |
| I piani dei passi 6, 7 e 8 (esempi del formato) | `docs/plans/2026-09-30-step6-directional-shadows-plan.md`, `2026-10-08-step7-light-order-mix-plan.md`, `2026-10-14-step8-sprite-light-plan.md` |
| Le basi e le evidenze GPU del passo 8 | `docs/plans/assets/2026-10-14-step8/` |
| L'handoff precedente (il passaggio al Mac) | `docs/handoff/2026-09-29-mac-m2-handoff.md` |
| La memoria di Claude | `docs/handoff/claude-memory/` (indice in `MEMORY.md`) |
| La validazione | `scripts/preflight.sh` (con `--full` anche le build WASM release e i gate di dimensione) |

## 3. Cosa è verificato e cosa no

**Verificato il 2026-12-05:**
- lo stato di git prima del commit di handoff: master a `b60ba08`, uguale a `origin/master`;
- `origin/feat/step8-sprite-light` è contenuto in master;
- i conteggi della base a `b60ba08`, misurati dal workflow fermato, tranne la riga `dev-tools` della matrice (`wip/evidence/base-*`);
- il fallimento di `vite build` a `b60ba08`;
- la ricetta del clone di prova (README del lavoro in corso, passo 3), eseguita da capo in una cartella temporanea:
  - le due build WASM escono 0;
  - la matrice Rust dà 223/268, 304/416, 254/304 e 350/475;
  - vitest dà 116 file, 2257 test più 7 skip;
  - sono i numeri delle evidenze del Task 4;
- i 13 test rotti dal cambio del default fisico;
- la definizione di `chrome-devtools-gpu` (`claude mcp get`);
- le convenzioni di Antigravity, sulla documentazione ufficiale: `AGENTS.md`, `.agents/skills.json`, `.agents/mcp_config.json`;
- il frontmatter `name`/`description` delle nove skill;
- che `scripts/preflight.sh` confronta solo i due `MAX_COMMAND_TYPE`, mentre l'hook `guard-protocol-drift`, lanciato a mano, confronta le tabelle intere ed esce 0 a `b60ba08`;
- l'aggancio di `create()` in Mode B quando la WASM non si carica nel worker. L'ho letto nel codice a `b60ba08`, senza provarlo dal vivo:
  - la Promise di `ready` ha solo il resolve (`worker-bridge.ts:117-120`);
  - un messaggio `error` finisce solo nel log (`:131-132`);
  - `create()` aspetta `ready` senza timeout (`hyperion.ts:193`).

  È il ricontrollo che chiede il ruling P3.

**Non verificato:**
- che Antigravity carichi davvero i tre file (qui non c'era Antigravity);
- i permessi del §1.7 dentro Antigravity: vengono dalla documentazione e da due segnalazioni del forum. Non so nemmeno se `caffeinate` funzioni nel sandbox;
- i tre prototipi dell'8b, che nessuno ha rivisto;
- il diff del Task 4 oltre i conteggi: nessuno ne ha provato i mutanti né l'ha rivisto;
- il browser integrato di Antigravity con WebGPU.
