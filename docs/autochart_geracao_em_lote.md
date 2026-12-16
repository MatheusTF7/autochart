# Autochart — gerar todas as dificuldades e todas as partes (FD / FB)

**Plano de implementação | 16/12/2026 | revisado contra o código no commit `0c2af9e` | só desktop, fork pessoal**

## 1. Objetivo

Na página do projeto, hoje cada geração faz uma parte e uma dificuldade: escolhe Expert > Gerar, depois Hard > Gerar, e assim por diante, e o mesmo em cada parte. O objetivo é:

- **FD (todas as dificuldades):** escolher várias dificuldades de uma parte e gerar todas de uma vez.
- **FB (banda completa):** gerar todas as partes da música com as configurações que já estão em cada console.
- **Revisado:** marcar à mão quais músicas já foram revisadas, para acompanhar o andamento de um lote.

O lote de várias músicas já existe (a fila da Library). Este plano liga a página do projeto a essa fila, em vez de criar um segundo motor.

## 2. Decisões tomadas

| # | Decisão |
|---|---|
| 1 | O FD/FB do projeto **manda o trabalho para a fila da Library**. Não há uma segunda fila. |
| 2 | No FB, cada parte usa **a configuração do próprio console**. Antes de começar, aparece um resumo para confirmar. |
| 3 | Vocals sem letra: **avisar**. Se a pessoa continuar, gerar sem letra (o modelo adivinha). |
| 4 | **Revisado é só manual.** Nenhuma geração ou edição marca ou desmarca. |
| 5 | Revisão é feita na página do projeto. Não há página de revisão conjunta. |
| 6 | O processo de gerar cada dificuldade não muda. |
| 7 | Só desktop. O web fica de fora (o SW também não roda lá). |

## 3. O que já existe (verificado)

| Peça | O que faz | Onde |
|---|---|---|
| Fila da Library | Música × parte × dificuldade, uma por vez; separa uma vez por conjunto de stems; parar, repetir, salvar ao terminar, exportar tudo, volta depois de reiniciar | `src/services/generationQueue.js` (`plan()` L443, `startQueue()` L1410) |
| Projeto acompanha a fila | Uma execução da fila para a música aberta aparece no palco com andamento e notas ao vivo | `src/pages/generate/useGenerateProject.js` L1300 |
| Projeto recebe os takes da fila | Recarrega o registro quando a fila salva um take | `useGenerateProject.js` L1288 (`project_saved`, `subscribeQueueRecords`) |
| Clicar na música na fila abre o projeto | `onOpen(item.songId)` | `src/pages/QueuePanel.jsx` L237 |
| Exportar da fila relê o registro | As edições feitas no projeto entram | `generationQueue.js` L1391, L1530 |
| Fila interna do projeto | Um pedido por parte, só na memória | `useGenerateProject.js` L3065 |
| Escolha de separação por parte | Projeto: estado `separationPicks`; fila: `pickedSeparation` (localStorage) | `src/data/separationChoice.js` |

## 4. Fila × projeto: o que muda no job (a verificação)

O projeto monta o job em `buildRunSettings` / `handleGenerate`. A fila monta em `buildPartJobInput` / `buildPartRunSettings` (`src/services/runInput.js`).

| Aspecto | Projeto | Fila hoje | O que fazer |
|---|---|---|---|
| Controles | Todo o `generationControls`: temperatura/topP, seed, timing, knobs, NPS, flags de bateria, guidance, solos, force solo, beat finder | Só preset + estilo + dificuldade sobre `DEFAULT_GENERATION_CONTROLS` | A receita leva os controles do projeto. `buildPartRunSettings` já aceita qualquer controle. |
| Lead-in | `sourceTransformFromControls` | Sempre `NO_LEAD_IN` | A receita leva o `sourceTransform`. O parâmetro já existe em `buildPartJobInput`, e `separationForPart` já considera a variante. |
| Timing detector | O escolhido no console | Sincroniza com o chart importado se houver, senão o padrão; respeita uma escolha explícita | Fica igual se a receita levar `timingDetector`. |
| Modelo | `partGenerators` / `generatorId` do projeto | `state.generators[part]`, um modelo global por parte | A receita leva o `generatorId`; a fila procura o modelo na lista. |
| Separação | `separationPicks[part]` | `pickedSeparation(part)` | A receita leva a escolha. A disponibilidade do SW é conferida na hora de rodar. |
| Slot final da guitar | Preenche só se estiver vazio (L2661) | `replaceFinal: true` (L1327) | Receita: `false`. Música revisada: sempre `false`. |
| Slots das outras partes | Preenche só se estiver vazio | Igual (`shared/partTake.js` L86) | — |
| Onde o take é salvo | Guitar no renderer; partes no processo principal | Processo principal (`electron/generatedTake.cjs`, `shared/partTake.js`) | Nada a fazer: o projeto já recarrega. |
| Letra | `parts.lyrics.forModel` | Busca automática + letra escolhida no registro | A receita pode dizer "sem letra" para pular a busca e a espera. |
| Hardware | `hardwareMode` de cada execução | `item.hardwareMode` | Herdar do projeto. |

**Conclusão:** nenhuma diferença impede a opção B. Quase tudo se resolve fazendo a receita chegar a `buildPartJobInput`. Fica a regra de slot da guitar (§5.1).

## 5. Desenho

### 5.1. Receita do projeto no item da fila

Um item da fila passa a poder carregar uma receita própria. Quando tem, ela substitui `state.settings.parts` para aquela música:

```js
item.recipe = {
  from: "project",
  parts: {
    guitar: { generatorId, difficulties: ["hard", "expert"], controls, separation },
    drums:  { ... },
    // só as partes incluídas
  },
  lyrics: "auto" | "none",     // "none": não busca, gera sem letra
  hardwareMode: "auto" | "cpu",
}
```

> **Implementado (E1).** Diferenças em relação ao rascunho:
> - **Lead-in:** sai dos próprios controles (`leadInSilenceSeconds`, via `leadInTransform` em `runInput.js`), sem campo `sourceTransform` separado.
> - **Dificuldades:** ficam guardadas na ordem padrão (Easy → Expert).
> - **Salvamento:** a chave continua `autochart.generationQueue.v2`. O campo novo é opcional e uma fila antiga lê normalmente.
> - **`lyrics: "none"`:** pula a busca, mas uma letra escolhida no projeto depois disso ainda é usada.
> - **Ordem das execuções:** segue o `plan()` de sempre. Depois de cada execução, as partes que ainda precisam separar vão primeiro.
> - **Partida pelo projeto (`startQueue({ projectSongsOnly: true })`):** quando é o projeto que liga a fila, ela roda só as músicas mandadas por projetos e para. As músicas que a Library já tinha na fila continuam esperando o Start dela.
> - **Separação:** um pedido "" segue o padrão da parte, como no console.

- **`plan(item)`:** usa `item.recipe.parts` quando existe (partes, dificuldades, modelo, separação). Os botões globais de parte não valem para esse item.
- **`buildJobForRun`:** usa `recipe.parts[part].controls`, `sourceTransform`, `separation`, o modelo pelo `generatorId`, e `replaceFinal: false`.
- **Lista de modelos:** um `generatorId` que não está mais instalado faz a execução falhar com a mensagem de modelo ausente, como já acontece.
- **Separação:** se a receita pede SW e a ferramenta não estiver pronta, roda com Melsplit e registra o aviso, como `runSeparation` já faz.
- **Salvar:** a receita entra no `persist()`, na mesma chave v2.
- **`startQueue`:** um item com receita conta como parte ligada, mesmo que nenhuma parte global esteja ligada.
- **Entrada pelo projeto (`queueProjectRecipe(songId, recipe)`):**
  - A música entra **logo depois da que está rodando**, na frente das outras que esperam.
  - A fila começa sozinha se estiver parada.
  - Se a música já estiver na fila e parada, a receita substitui a configuração dela.
  - Se a música estiver rodando, a ação fica bloqueada com uma mensagem.
- **Painel da fila:** a linha da música mostra "Configuração do projeto" e o resumo da receita.

### 5.2. Console do projeto: configuração por parte

Hoje todas as partes usam o mesmo `generationControls` (L730). Ele passa a ser **por parte**:

- **Estado:** `controlsByPart[part]`. O console lê e escreve a parte aberta.
- **Salvamento:** cada parte salva no registro (`settings.partGeneration[part] = { generatorId, controls, difficulties }`) e é lida ao abrir o projeto.
- **Parte sem configuração salva:** usa o padrão do modelo dela. **Muda o comportamento atual:** hoje trocar de parte leva junto a configuração da guitar.
- **"Use settings":** carrega a receita do take na parte dele.
- O NPS continua só na guitar. As outras partes seguem enviando `nps: "auto"`.

Esta é a etapa mais arriscada: `useGenerateProject.js` tem mais de 4000 linhas, e `generationControls` aparece em muitos lugares.

> **Implementado (E3).** Como ficou:
> - **Estado:** `controlsState = { guitar, drums?, bass?, vocals? }` no hook. `generationControls` passou a ser a visão da parte aberta, e `setGenerationControls` escreve nela. As funções puras ficam em `src/services/projectRecipe.js`: `controlsOfPart`, `withPartControls`, `partGenerationToSave`, `partGenerationFromSaved` e `validDifficultyPicks`.
> - **Controles da música:** beat finder, suavização e lead-in (`SONG_CONTROL_KEYS`) continuam **compartilhados**. Mudar em qualquer console muda para todas as partes, para que os takes fiquem sobre o mesmo áudio e o mesmo beat map. Ficam guardados junto com os da guitar.
> - **Controles de cada parte:** dificuldade, sampling, seed, knobs, flags de bateria, solos, guidance e NPS.
> - **Salvamento:** `settings.partGeneration[part] = { controls, difficulties }`, gravado 1,2 s depois da última mudança e na troca de música ou ao sair (`registerPendingSave`). A guitar também é salva; os controles das outras partes não levam os da música. O modelo de cada parte continua sendo a escolha global (`partPicks`), como antes.
> - **Ao abrir o projeto:** o console salvo vale. Sem ele (projeto antigo, ou gerado só pelo painel da Library), a guitar vem da última execução, como antes, e as outras partes começam no padrão. Recarregar a mesma música (um save, a fila) mantém o que está na tela.
> - **Dificuldades escolhidas:** salvas por parte, e voltam ao reabrir.
> - **"Use settings":** só existe para takes de guitar (`localVersions`), então carrega na guitar.
> - **Mudança de comportamento:** trocar de parte não leva mais a configuração da guitar. Uma parte sem configuração salva começa no padrão do modelo dela.

### 5.3. Várias dificuldades (FD)

- **Escolha:** no console, a dificuldade passa a aceitar várias escolhas, com os mesmos botões da fila (`QueuePanel.jsx` L392). Isso vale para modelos com mais de uma dificuldade; os de uma só (vocals) continuam fixos.
- **Uma dificuldade:** o caminho de hoje (`handleGenerate`) continua igual. Não há risco para o uso atual.
- **Duas ou mais:** o botão vira "Gerar N dificuldades" e manda a receita só daquela parte para a fila (§5.1).
- **Andamento:** o console mostra, a partir das execuções da música na fila (`partRunState`), algo como Expert ✓ · Hard ▶ · Medium · Easy.

> **Implementado (E2).** Como ficou:
> - **Escolha:** os botões de dificuldade ligam e desligam (`aria-pressed`), sempre com pelo menos uma escolhida. A dificuldade do console acompanha: fica a que já estava, se continuar escolhida, senão a mais difícil. Assim, uma escolha só roda direto, como antes. Se a dificuldade do console mudar por outro caminho (abrir o projeto, "Use settings"), as escolhas voltam a ser só ela. Na E3 isso passa a ser salvo por parte.
> - **Quando aparece:** só no desktop, com a música salva (`queueAvailable`).
> - **O que é enviado:** "Gerar N dificuldades" manda `recipePart` com o modelo, os controles, as dificuldades e a escolha de separação do console (`queueDifficulties` no hook).
> - **Quando o projeto mostra a fila:** a linha "Fila da Biblioteca: Medium ✓ · Hard ▶ · Expert ·" e o botão "Tirar da fila" aparecem só para músicas que o projeto mandou. Uma música colocada pelo painel continua como antes.
> - **Stop:** numa execução acompanhada de uma música mandada pelo projeto, o Stop para só aquela parte (`stopQueuedSong`). O job atual é cancelado, as dificuldades que esperam saem, o que ficou pronto fica, e a fila segue. Para as outras músicas, o Stop continua parando a fila. O job parado aparece como cancelado, não como erro. Uma parte parada não volta no `plan()`. Ela volta se for mandada de novo, ou se uma execução dela que falhou for repetida.
> - **Paridade:** o projeto e a fila montam as configurações pela mesma função (`src/services/projectRecipe.js`). `npm run test:project-recipe` compara os dois caminhos em 520 combinações: todos os modelos do manifest, com e sem chart importado, cinco conjuntos de controles, com e sem SW.
>   - O teste achou uma diferença real: a fila trocava o beat finder padrão pela sincronia com o chart importado. Agora uma receita mantém o beat finder do console (`timingFromControls` em `runInput.js`).

### 5.4. Todas as partes (FB)

- **Botão "Gerar todas as partes":** fica na barra do projeto (`ProjectBar.jsx`) e abre um resumo antes de confirmar. Cada parte com modelo instalado aparece numa linha:
  `☑ Guitar — Fretformer 3 Guitar · Expert, Hard, Medium, Easy · Melsplit · Standard`
  Dá para tirar partes do lote.
- **Confirmar:** monta a receita com a configuração de cada parte (§5.2) e manda para a fila.
- **Ordem:** a fila separa uma vez por conjunto de stems, como já faz.

> **Implementado (E4).** Como ficou:
> - **Botão:** "Todas as partes" (`.bar-all-parts`) na barra do projeto, ao lado de Save. Aparece só no desktop, com a música salva. Fica desligado sem mídia e enquanto a música tem execuções na fila mandadas pelo projeto.
> - **Resumo** (`GenerateAllSheet.jsx`): uma linha por parte, por exemplo "Fretformer 2 · Medium, Hard, Expert · Standard". A separação aparece quando o SW está disponível, e em vocals aparece "Letra: {nome}" ou "Sem letra". Uma parte sem modelo instalado aparece desligada, com o motivo. As outras começam marcadas e dá para desmarcar. O botão diz quantos charts vão sair ("Gerar 5 charts").
> - **Envio:** `queueAllParts` no hook monta a receita com `recipePart` de cada parte marcada (os controles, dificuldades e separação do console dela) e chama `queueProjectRecipe`. Antes, grava as partes e os consoles pendentes.

### 5.5. Letra ausente

**Quando avisa:** vocals está no lote (ou é a geração individual de vocals), o modelo lê letra e o projeto não tem letra escolhida.

**O aviso oferece três saídas:**

- **Buscar letra:** abre a busca que já existe na aba Vocals/Lyrics.
- **Colar letra.**
- **Gerar sem letra:** a receita vai com `lyrics: "none"`. A fila não busca, não espera, e o job vai com a letra vazia, como já acontece quando a busca não acha nada.

Antes de implementar, conferir o que a geração individual de vocals faz hoje sem letra, para não avisar duas vezes.

> **Implementado (E4).** O que a verificação mostrou: a geração individual de vocals não avisava nada. Ela gerava com a letra vazia, e o console só dizia "Opcional. Sem ela o modelo escreve o que ouve". Como ficou:
> - **No resumo de "Todas as partes":** com vocals marcado, um modelo que lê letra e nenhuma letra escolhida, aparece um aviso em âmbar com "Buscar na internet" e "Adicionar letra". Cada um fecha o resumo e abre a folha certa no console de Vocals, a partir de qualquer parte ou aba (`parts.openLyrics`, `lyrics.openOnVocals`). Confirmar ("Gerar N charts sem letra") manda `lyrics: "none"`. Com letra escolhida, vai `"auto"`, e a fila usa a letra escolhida no projeto. Assim um "Nenhuma" escolhido no projeto nunca vira busca no LRCLIB.
> - **No Generate individual de vocals** (e no "Adicionar à fila" de vocals): quando a música não tem nenhuma versão de letra, abre um diálogo com Cancelar / Buscar na internet / Adicionar letra / Gerar sem letra (`askChoice`, uma variante do `ConfirmDialog`). Depois de "Gerar sem letra", a mesma música não pergunta de novo até o app recarregar. Se a música já tem versões de letra e "Nenhuma" está escolhida, foi escolha do usuário, e o diálogo não aparece.

### 5.6. Andamento e parada no projeto

- **Barra do projeto:** enquanto a música tem execuções na fila, mostra "Gerando na fila: 5/13" e um botão Parar. Parar interrompe o job dessa música (se for o atual) e tira as execuções dela que ainda esperam.
- **Sair do projeto:** não interrompe nada. A fila continua e o andamento fica salvo.
- **Botões Generate:** ficam travados nas partes que têm execução pendente na fila. As outras partes continuam livres; a regra atual de dar prioridade às execuções do próprio projeto (`waitForProjects`) continua valendo.

### 5.7. Revisado

- **Onde fica:** `record.reviewedAt` (data ou `null`), na própria música.
- **Como muda:** só pela ação de marcar ou desmarcar. Nenhuma geração ou edição mexe nele.
- **Onde marca:** botão na barra do projeto.
- **Onde aparece:**
  - selo no card da Library (`shared/librarySummary.js`)
  - selo na linha da fila
  - contagem no topo da fila: "7/20 revisadas".
- **Proteção:** uma música revisada nunca tem o slot final da guitar trocado pela fila (`replaceFinal: false`). Ela pode ser gerada de novo, mas os takes novos só entram como takes; os slots ficam como estão.

> **Implementado (E5).** Como ficou:
> - **Onde fica:** `meta.reviewedAt` (data ou `null`), ao lado de `meta.favorite`, gravado por `setSongReviewed` / `updateSongRecord`. O `migrateRecord` (`songSchema.js`) monta o `meta` com uma lista fixa de campos e passou a incluir este; sem isso, a marca sumia dos cards e do projeto reaberto.
> - **Botão "Revisada"** (`.bar-reviewed`) na barra do projeto, só para música salva. Fica verde quando marcado, e a dica explica a proteção. Só ele marca e desmarca.
> - **Onde aparece:** um selo verde no card da Library (grade e lista) e no painel de detalhes; um ✓ ao lado do título na linha da fila; e "N/M revisadas" no topo da fila, contando as músicas da fila.
> - **Proteção:** todo job da fila vai com `keepReviewedSlots: true`. Na hora de gravar (`electron/generatedTake.cjs` para guitar, `shared/partTake.js` para drums, bass e vocals), se a música estiver revisada **naquele momento**, o take entra e nenhum slot muda. Marcar uma música enquanto ela espera na fila já vale. A vocals por letra com tempos da fila segue a mesma regra. Gerar pela página do projeto, um job por vez, continua preenchendo slot vazio como antes, porque ali a pessoa está no projeto e decide.

### 5.8. Separação visível na fila

- **Onde:** no popover de configuração da parte (`src/pages/queue/PartSettingsPopover.jsx`), a escolha Melsplit / BS-RoFormer SW.
- **Quando aparece:** quando o modelo aceita (`takesSeparationChoice`) e a ferramenta está pronta.
- **O que grava:** a mesma escolha do console (`rememberSeparation`).

> **Implementado (E6).** Como ficou:
> - **No popover da parte** (`PartSettingsPopover.jsx`): uma seção "Separação" com Melsplit / BS-RoFormer SW, acima do sampling, com a mesma frase do console. Aparece quando o modelo lê mel stems e a ferramenta está pronta (`queuePartSeparationOffered`). Fica desligada enquanto a fila roda, como o resto do popover.
> - **Vocals:** antes não tinha engrenagem, porque o modelo não tem sampling nem estilo. Agora ganha uma quando a separação pode ser escolhida (menos no modo letra com tempos, que não usa modelo).
> - **Visível sem abrir:** a dica da engrenagem diz a escolha ("Drums settings · BS-RoFormer SW").
> - **Uma escolha por parte:** a fila e os consoles do projeto usam a mesma, e `rememberSeparation` agora avisa quem mostra (`subscribeSeparation`). Escolher no popover muda o console do projeto aberto, e o inverso também. Uma música mandada pelo projeto continua com a separação da receita dela.

## 6. Etapas

| Etapa | Conteúdo | Tamanho | Depende de |
|---|---|---|---|
| E1 | Receita no item da fila (§5.1): `plan`, `buildJobForRun`, salvamento v3, entrada na frente, `queueProjectRecipe` — **feito** | M | — |
| E2 | Várias dificuldades no console + enviar para a fila + andamento por dificuldade (§5.3, §5.6) — **feito** | M | E1 |
| E3 | Configuração por parte no projeto (§5.2) — **feito** | L | — |
| E4 | Gerar todas as partes + aviso de letra (§5.4, §5.5) — **feito** | M | E1, E3 |
| E5 | Revisado (§5.7) — **feito** | S–M | — |
| E6 | Separação no popover da fila (§5.8) — **feito** | S | — |

**Ordem sugerida:** E1 → E2 → E3 → E4 → E5 → E6. E5 e E6 não dependem das outras e podem ir antes, se ajudar no uso.

E2 entrega o FD logo, ainda com a configuração compartilhada, porque a escolha de dificuldades já é por parte. E3 vem antes do FB porque o FB depende dela.

## 7. Testes

- **`scripts/test-generation-queue.cjs` (ampliar):**
  - um item com receita gera as execuções por parte × dificuldade
  - controles, lead-in, separação e modelo da receita chegam ao job
  - guitar com receita e música revisada saem com `replaceFinal: false`
  - entrada na frente da fila
  - `lyrics: "none"` não busca nem espera
  - a receita sobrevive a reiniciar o app
- **Teste novo de paridade (Node, sem Electron):** para um conjunto de controles, as configurações que o projeto monta e as que `buildPartRunSettings` monta com a receita devem resolver o mesmo `generation.resolved`. Isso garante que "gerar pela fila" e "gerar pelo projeto" dão o mesmo job.
- **`npm run test:generation-navigation`:** sair do projeto e recarregar com a fila rodando a música aberta.
- **`npm run test:i18n`:** todo texto novo com entradas em `es.js` e `pt-BR.js`.
- **`npm run test:v010:frontend`.**
- **Manual no app:**
  - uma música, FB com quatro dificuldades
  - sair e voltar no meio
  - reiniciar o app no meio
  - revisar, marcar como revisada e exportar.

Lembrete do AGENTS.md: os testes Electron podem sair com código 0 mesmo quando falham. Conferir a linha final "passed".

### 7.1. Estado dos testes (E1 a E6, 16/12/2026)

- **`test:generation-queue`:** passa, incluindo os cenários novos:
  - passo 10: receita mandada direto pelo serviço
  - passo 11: pela interface do projeto. Três dificuldades, linha de andamento, Stop da parte.
  - passo 12: console por parte. Preset e dificuldade de drums não mexem na guitar, o lead-in é da música, o job de drums leva os controles de drums, e tudo volta depois de recarregar o app.
  - passo 15: separação na fila. Com o SW pronto, Vocals ganha engrenagem, a dica de cada engrenagem diz a escolha, a escolha no popover vale no console de Drums do projeto, e a do console volta para a fila. Sem a ferramenta, a engrenagem de Vocals some.
  - passo 14: revisada. O botão marca a música; três dificuldades mandadas pela fila entram como takes sem mudar o chart final; os selos na Library e na fila e a contagem aparecem; o botão desmarca.
  - passo 13: aviso de letra no Generate de vocals (Cancelar não roda nada, "Gerar sem letra" roda sem letra e não pergunta de novo). "Todas as partes": as linhas do resumo, a Bass sem modelo desligada, o aviso, "Buscar na internet" abrindo a busca no console de Vocals, uma parte desmarcada ficando de fora, uma receita só com `lyrics: "none"` e nenhuma busca de letra.
- **`test:imported-final-chart`:** passa, com o caso novo da música revisada (guitar e drums sem mudar slot pela fila, a página do projeto ainda preenchendo, a fila voltando a preencher depois de desmarcar). Como outros testes em Node, ele lê o idioma do sistema e falha num Windows em português, também no código original. Rodado com `navigator.languages = ["en-US"]` (`node -r <shim>`); `test:v010:backend` tem o mesmo problema e passa do mesmo jeito.
- **`test:project-recipe`:** passa (paridade entre o projeto e a fila, mais as funções do console por parte).
  - O harness agora força a interface em inglês (`--lang=en-US`); antes falhava num Windows em português.
  - Erro intermitente: `ENOENT` em `projects/<id>/notes.chart` dentro de `copyProjectContents` (save da biblioteca), visto em 2 de 6 execuções, sempre nas execuções da música nova. Leituras e escritas do projeto são serializadas, e nada no save apaga o arquivo. A suspeita é o Windows (antivírus/indexador) mexendo na pasta temporária, mas não está provado. Investigar à parte.
- **`test:i18n`:** passa.
- **`test:v010:frontend`:** falha também no código original ("chart-writing headline does not name chart writing").
- **`test:generation-navigation`:** falha também no código original, porque a interface abre em português. Pode receber o mesmo `--lang=en-US`.

## 8. Escolhas padrão adotadas (mudar se discordar)

- A música mandada pelo projeto entra **na frente** da fila, logo depois da que está rodando.
- **Uma dificuldade** continua pelo caminho direto de hoje; só duas ou mais vão para a fila.
- Parte sem configuração salva começa com o **padrão do modelo**, não com a configuração da guitar.
- "Exportar tudo" continua exportando tudo, revisado ou não.

## 9. Fora deste plano

- Web (fila, salvamento, SW).
- Página de revisão conjunta.
- Exportar só as músicas revisadas, ou filtrar a Library por revisado (pode vir depois).
- Mudar como cada dificuldade é gerada.
- Preparar para PR no repositório principal.
