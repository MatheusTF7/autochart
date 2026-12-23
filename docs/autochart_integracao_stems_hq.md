# Autochart — investigação de stems de alta qualidade no pipeline Fretformer 3

**Proposta técnica experimental | 15/12/2026 | revisada contra o código no commit `5d23510`**

## 1. Objetivo e motivação

Investigar se substituir a separação de instrumentos nativa do Autochart pelo BS RoFormer SW melhora (a) a precisão musical das charts de guitarra, baixo, bateria e vocal e (b) a qualidade do áudio exportado para YARG e Clone Hero.

O Autochart já gera bons resultados mesmo com stems audivelmente "sujos". Em testes informais, o MVSep com **BS Roformer Multi** e o projeto complementar AutochartStemHQ com **BS RoFormer SW** (local) produziram stems bem mais limpos. São modelos distintos: não assumir pesos ou resultados idênticos.

A pergunta experimental é: **uma separação melhor para o ouvido humano fornece também características melhores para o transcritor?** Ainda não há evidência comparativa neste projeto.

> **Conclusão da revisão do código (resumo):** as duas metades da pergunta são problemas diferentes. A exportação de áudio pode ganhar com stems HQ quase sem risco, porque hoje o áudio exportado nem é uma separação de verdade (§2.2). Já a geração de notas troca de distribuição de entrada, já que os modelos de nota e o vocal foram treinados com as saídas do Melsplit (§4). Essa parte precisa de um A/B.

## 2. Fluxo real do Fretformer 3 (verificado no código)

### 2.1. Geração

```mermaid
flowchart TD
    A[Música original<br/>22.05 kHz estéreo] --> M[Mel da mistura<br/>mel-80-1: 80 bandas, hop 512]
    A --> F[Features Melsplit<br/>STFT 4096/512, 256 bandas slaney<br/>L, R, L-R/2]
    F --> S[Melsplit ONNX<br/>logits de máscara 6x80xT]
    M --> S
    S --> T["mel-tables.bin<br/>stem dB = mix dB + 10·log10(sigmoid(logit))"]
    A --> B[MD Beat This<br/>lê só a MISTURA mono]
    T --> N[Fretformer 3 Guitar/Bass/Drums<br/>7 canais: full, drums, bass, vocals, guitar, other, piano]
    M --> N
    B --> N
    T --> V[Vocals 0.6B / 1.7B]
    A --> V
    B --> V
    N --> C[notes.chart / notes.mid]
    V --> C
```

Pontos confirmados:

| Item | O que o código faz | Onde |
|---|---|---|
| Separador | **Fretformer 3 Melsplit** (`local-models/melsplit-1`, `mel-stems-af59117d`). Não gera áudio: prevê uma **máscara por banda Mel** sobre o Mel de 80 bandas da mistura. Stem dB = mix dB + log-sigmoid, ou seja, **stem ≤ mix em toda banda/frame** | [melStems.mjs](../engine/lib/onnx/melStems.mjs) |
| Entrada do Melsplit | `features` [1,3,256,1024] (L, R, (L−R)/2; dB normalizado (dB+10)/16, clamp ±5) e `full_db` [1,80,1024] (mix relativo ao pico, piso −80). Janelas de 1024 frames com overlap de 256 | `melStemsRecipe`, manifest do melsplit-1 |
| Contrato do transcritor F3 | `channelOrder = [full, drums, bass, vocals, guitar, other, piano]`, sem `refOnlyMixes` e com **piano separado** (sem fold). Coincide 1:1 com as seis fontes do BS RoFormer SW | `local-models/f3-*/manifest.json` |
| Frontend Mel | grafo `mel-80-1` (recipe `transcriber-mel-80`), 22.05 kHz mono, hop 512, 80 bandas, dB. Referência dB compartilhada = pico do Mel da mistura | [buildBeatMel.mjs](../engine/lib/onnx/buildBeatMel.mjs) |
| Timing | MD Beat This (`md-beat-1`) recebe **a mistura mono**, não os stems. **Trocar o separador não altera o tempo/grid.** O risco "mudança indireta de tempo" da versão anterior deste documento não existe no F3 | `detectMdTiming` em [pipeline.mjs](../engine/lib/onnx/pipeline.mjs) |
| Vocal | `vocalWave16` aplica a máscara vocal (vocal Mel ÷ mix Mel) ao STFT da mistura e reamostra para 16 kHz. Segmentos de ~24 s, features Whisper de 128 bandas, LM Qwen (0.6B/1.7B) e depois o forced aligner. O comentário diz que isso é feito **"the way its training data was"**. `writeVocalTake` já aceita `y16` pronto (parâmetro `givenY16`) | [vocalLmAudio.mjs](../engine/lib/onnx/vocalLmAudio.mjs), [vocalLm.mjs](../engine/lib/onnx/vocalLm.mjs) |
| Distribuição de treino | Comentário do melStems: *"The training side's whole-song inference follows the same steps, so the note models hear what the app feeds them."* Logo, os modelos de nota foram treinados com **saídas do Melsplit**, não com stems de estúdio | melStems.mjs, cabeçalho |

### 2.2. Exportação de áudio (a origem do ruído)

Com "Mute a part on a miss" (`settings.exportStems`), a exportação:

1. decodifica o áudio da música a 44.1 kHz;
2. para cada **parte chartada**, renderiza o stem como **máscara suave do `mel-tables.bin` aplicada ao STFT da mistura** (STFT 4096/1024, ganho ≤ 1, interpolado entre centros de banda; **acima de ~11 kHz todos os bins recebem o ganho da banda mais alta**);
3. grava `song.ogg = original − Σ stems exportados` (residual linear, em float, sem clipping), de modo que a soma dos arquivos reconstitui o original;
4. codifica tudo em Vorbis a partir de float.

Arquivos: [shared/stemSplit.js](../shared/stemSplit.js), [stemRender.mjs](../engine/lib/onnx/stemRender.mjs), [electron/stemExport.cjs](../electron/stemExport.cjs). O próprio código diz: *"Not a separation: it sounds like the mix filtered toward the stem."* Com 80 bandas Mel, hop de ~23 ms e agudos sem resolução, **o vazamento é estrutural**. Não é um problema de bitrate nem de tamanho de arquivo. Os WAVs da aba Separation e do cache (`keepStems`) usam o mesmo render.

### 2.3. Cache de separação

- Pasta: `<cache>/stems_mel_stems/<sha do áudio>/mel-tables.bin` (+ `song_map.json`; WAVs só com `keepStems`).
- Formato **confirmado** ([melTables.mjs](../engine/lib/onnx/melTables.mjs)): gzip de `[u32 tamanho do header][header JSON][u16 por valor]`, cada linha em delta do frame anterior, passo de 1/256 dB, recorte em 80 dB abaixo do pico.
- Validação: `tablesMatch` exige que `recipe` e `channels` do header sejam iguais a `melTableSpec(manifest)`. Para F3 o recipe é `transcriber-mel-80+mel-stems-af59117d`.
- **Já existe** o caminho "áudio de stems → mel-tables": `makeMelTables` / `stemMelTables` (usado pelo Fretformer 2 com Demucs). O caminho passa cada stem mono 22.05 kHz pelo mesmo grafo `mel-80-1` e arredonda. O adaptador de características deste experimento, portanto, já está praticamente pronto.
- A variante de áudio com lead-in (`sourceTransform.leadInSilenceMs`) é a que gera as tabelas. Stems externos precisam estar alinhados com **essa** versão do áudio.

### 2.4. Fretformer 2 × 3

O Fretformer 2 usa Demucs `htdemucs_6s` → stems de **áudio** → mel-tables (piano dobrado em other, 6 canais). O Fretformer 3 usa Melsplit → mel-tables direto (7 canais). O contrato do F2 não vale para o F3, mas o código de conversão áudio→tabelas do F2 é reaproveitável.

## 3. Separador de alta qualidade utilizado

| Item | Configuração de referência |
|---|---|
| Projeto complementar | AutochartStemHQ v2.0.0 |
| Preset | `quality` |
| Modelo | BS RoFormer SW by jarredou |
| Checkpoint | `BS-Roformer-SW.ckpt` |
| Configuração associada | `BS-Roformer-SW.yaml` |
| Biblioteca | `audio-separator` 0.49.1 |
| PyTorch | 2.8.0 + cu126 |
| Dispositivo | CUDA — RTX 4070, 12 GB VRAM |
| Precisão | autocast |
| Batch size | 1 |
| Overlap / segment size | padrão do modelo (`null` no config) |
| Hardware restante | Ryzen 7 5700X, 32 GB DDR4 3200 |
| Python validado pelo usuário | 3.13.5; importação após instalar `audioread` |

O [catálogo do Python Audio Separator](https://github.com/nomadkaraoke/python-audio-separator/blob/main/audio_separator/models.json) associa o checkpoint ao YAML acima. O checkpoint SW produz **guitar, bass, drums, vocals, piano e other**, exatamente os seis stems que o F3 lê.

```powershell
python -m pip install "audio-separator[gpu]==0.49.1" audioread
audio-separator "musica.flac" --model_filename "BS-Roformer-SW.ckpt" --model_file_dir "./models" --output_format WAV --output_dir "./stems"
```

Preferir o bootstrap do AutochartStemHQ (variante CUDA do PyTorch). Para comparação rigorosa, registrar opções efetivas e hash de checkpoint/YAML. Verificar a licença dos pesos antes de redistribuir.

## 4. Hipóteses e riscos (reavaliados)

| Parte | Possível benefício | Possível regressão |
|---|---|---|
| Guitarra | Menos notas falsas por vazamento de baixo/piano/teclas | Guitarras secundárias ou harmônicos removidos; Mel "limpo demais" fora da distribuição |
| Baixo | Fundamentais mais claras | Graves confundidos com bumbo/synth |
| Bateria | Transientes mais distinguíveis | Ataques suavizados, pratos/ghost notes perdidos |
| Vocal | Menos interferência no pitch e no reconhecimento de palavras (o LM lê áudio de verdade, onde o ganho potencial é maior) | Consoantes/respirações alteradas; o LM foi treinado com vocal "mascarado" |
| Tempo | **Nenhum efeito**: o MD Beat lê a mistura | — |

**Distribution shift confirmado:** os modelos de nota e o vocal foram treinados com Mel/áudio derivados do Melsplit (§2.1). Dois efeitos esperados de stems SW:

1. **Stem > mix em algumas bandas.** Uma separação real pode exceder o Mel da mistura onde há cancelamento de fase, coisa que uma máscara nunca produz. Isso gera valores fora do domínio visto no treino.
2. **Leakage menor que o do Melsplit.** O modelo pode ter aprendido a "descontar" vazamento típico; sem ele, pode mudar a densidade de notas.

Por isso o adaptador deve oferecer pelo menos duas variantes de entrada (§5.2): Mel SW cru e Mel SW **limitado à mistura** (`min(stem, mix)`, equivalente a uma máscara SW no domínio Mel). Um SDR maior não garante uma chart melhor.

## 5. Estratégia para o fork

Manter Melsplit como padrão. O experimento tem **dois eixos independentes**:

```mermaid
flowchart TD
    A[Música + stems externos WAV<br/>AutochartStemHQ / MVSep / estúdio] --> X{Uso}
    X -->|Eixo 1: geração| G[stem WAV → mel-80-1 → mel-tables<br/>variante crua ou limitada à mistura]
    G --> N[Fretformer 3 / Vocals]
    X -->|Eixo 2: exportação| E[guitar/bass/drums/vocals.ogg = stems HQ<br/>song.ogg = original − Σ stems]
    M[Melsplit nativo] --> N
    M --> E2[exportação atual por máscara]
```

### 5.1. Pontos de integração (localizados)

| Necessidade | Ponto no código |
|---|---|
| Decidir o backend de separação | `melStemsSeparate` em [engine/bin/autochart-engine.cjs](../engine/bin/autochart-engine.cjs). Ao lado de `separateWithMelStems`, criar um ramo "stems externos" |
| Stems WAV → tabelas | `makeMelTables` / `stemMelTables` ([pipeline.mjs](../engine/lib/onnx/pipeline.mjs), [buildBeatMel.mjs](../engine/lib/onnx/buildBeatMel.mjs)), já existentes |
| Identidade da tabela | `melTableSpec(manifest).recipe`: anexar uma tag do backend (ex.: `+ext-bsrsw-<hash>[-clamp]`) para que tabelas SW nunca sejam lidas como Melsplit e vice-versa |
| Pasta de cache | `stemCacheSubdir` / `stemSetFor`: subdir próprio (ex.: `stems_ext_<id>`, que passa na regex `^stems_[a-z0-9_]{1,48}$`) |
| Vocal com áudio HQ | passar `y16` (vocal SW reamostrado a 16 kHz) a `writeVocalTake`, em vez de `vocalWave16`; manter `vocalDb` das tabelas SW para a energia |
| Exportação HQ | `writeStemAudio` em [electron/stemExport.cjs](../electron/stemExport.cjs): se houver stems externos alinhados, usá-los no lugar do `splitInWorker` e manter `song.ogg` como residual |
| Configuração | `electron/settingsStore.cjs` (persistência), job JSON via `electron/engineManager.cjs` |
| Desktop apenas | o motor web (`engine/web/`) fica fora do primeiro corte |

### 5.2. Contrato de áudio e características

- Stems externos devem cobrir a **mesma variante de áudio** que o job usa (mesmo lead-in, mesma duração ±0,1 s, como `LENGTH_SLACK` em stemSplit.js). Se o AutochartStemHQ separou o arquivo original sem lead-in, aplicar o mesmo padding nos stems antes de importar. O lead-in não deve ser aplicado duas vezes.
- Converter cada stem para 22.05 kHz mono com o mesmo resampler do engine (`decodeStemMono` / `resample.mjs`). Nunca alimentar o modelo com OGG de distribuição.
- O canal `full` continua sendo o Mel da **mistura original**, não a soma dos stems: a referência dB do transcritor é o pico desse Mel.
- Variantes de adaptador:
  - `raw`: Mel de cada stem SW pelo `mel-80-1`;
  - `clamp`: `min(stemDb, mixDb)` por banda/frame (respeita o invariante do Melsplit).
- O modo experimental falha com diagnóstico explícito (stem ausente, duração divergente, NaN). Sem fallback silencioso para Melsplit em A/B.
- Primeiro teste de identidade: renderizar os stems WAV do próprio Melsplit (`keepStems`), importá-los pelo caminho novo e comparar as tabelas com as originais. Não vão ser idênticas, porque re-passar o render pelo Mel não é inverso exato; o teste serve para medir o "ruído do caminho" e ter um piso de comparação.

### 5.3. Cache

O formato e a validação de `mel-tables.bin` estão confirmados (§2.3). Não sobrescrever tabelas Melsplit: usar subdir e recipe distintos. A chave deve distinguir sha do áudio (já é o nome da pasta), backend, hash do checkpoint/YAML, variante (`raw`/`clamp`) e versão do adaptador.

### 5.4. Configuração proposta (não existe no upstream)

```json
{
  "separationBackend": "melsplit",
  "externalStemsDir": null,
  "externalStemsLabel": "bs-roformer-sw",
  "externalStemsAdapter": "clamp",
  "externalStemsForVocals": true,
  "externalStemsForExport": false
}
```

`separationBackend`: `melsplit` | `external` (e, numa fase posterior, `bs_roformer_sw` via subprocesso Python). Nomes em camelCase, como o restante do `settingsStore`. Parâmetros de inferência do SW ficam no AutochartStemHQ enquanto a importação for o mecanismo.

## 6. Exportação para YARG e Clone Hero

O comportamento atual já é bom estruturalmente: só as partes chartadas viram arquivo próprio e `song.ogg` é o residual. A soma reconstitui o original, que é o que os jogos precisam para "mutar no erro". Com stems HQ:

| Arquivo | Origem |
|---|---|
| guitar.ogg / bass.ogg / drums.ogg / vocals.ogg | stem SW correspondente (só partes chartadas) |
| keys/piano | SW `piano`, se houver chart de keys; senão vai para o residual |
| song.ogg | `original − Σ stems exportados`, em float |

Manter o residual (e não `piano + other`) como padrão: garante a reconstrução exata e absorve o que a separação não atribuiu a nenhum stem. O vazamento que sobra fica no `song.ogg`, que nunca é mutado. Testar `piano + other` só como alternativa de audição. Com os stems HQ, essa melhora é independente do eixo de geração e pode ser entregue mesmo que o A/B de notas dê negativo.

## 7. Experimento A/B controlado

| Grupo | Entrada para geração | Áudio de avaliação |
|---|---|---|
| A — baseline | Melsplit | mesmo áudio HQ |
| B1 — SW raw | stems SW → Mel cru | mesmo áudio HQ |
| B2 — SW clamp | stems SW → Mel limitado à mistura | mesmo áudio HQ |
| C — opcional | MVSep Multi / stems de estúdio | mesmo áudio HQ |

O timing é idêntico entre grupos por construção (MD Beat lê a mistura). Ainda assim, congelar o cache de timing do baseline e reutilizá-lo garante isso.

Procedimento:

1. 10–20 músicas variadas (rock simples, metal denso, baixo destacado, bateria rápida, vocal limpo, harmonias), de preferência com charts humanas da mesma gravação.
2. Fixar commit, modelos, áudio, dificuldade, knobs e seed. Rodar o baseline duas vezes: o F3 amostra e redesenha compassos, então é estocástico e a variabilidade A−A define o ruído mínimo.
3. Teste de identidade do caminho de importação (§5.2).
4. Conferir tabelas antes do transcritor: valores finitos, distribuição por canal, fração de células com stem > mix (só em B1), alinhamento de frames.
5. Gerar A/B1/B2 com o mesmo condicionamento; avaliar às cegas quando possível.
6. Registrar tudo, inclusive resultados desfavoráveis.

Métricas:

- Precisão/recall/F1 de onsets com pareamento 1:1 (±50 ms; sensibilidade em ±25/100 ms); onset MAE; notas extras/omitidas; sustains. Separar métricas temporais de lane/acorde.
- Bateria: por peça/lane, confusões, rolls.
- Vocal: erro de pitch (cents), acurácia de notas, WER/CER com letras de referência, erro de alinhamento. Fornecer as mesmas letras a todos os grupos ou a nenhum.
- Jogabilidade e revisão humana.
- Operação: tempo de separação SW, tempo de geração, VRAM/RAM, espaço em cache.

```csv
song_id,commit,backend,adapter,model_hash,instrument,difficulty,seed,onset_tolerance_ms,precision,recall,f1,onset_mae_ms,review_score,separation_s,generation_s,peak_vram_mb,notes
```

Critério de adoção (definir limiares antes): ganho de B sobre A **maior que a variabilidade A−A**, sem regressão relevante. Se o som melhorar mas a chart piorar, usar SW só na exportação. Se o ganho for por instrumento, permitir seleção por parte. Fine-tuning só com dados e licenças adequados, e nunca como primeiro passo.

## 8. Ordem de implementação recomendada

- [x] Mapear separação, frontend, cache, timing e contratos (este documento).
- [x] Ferramenta de separação adaptada: [tools/autochart-stemhq](../tools/autochart-stemhq/README.md) (`setup` / `check` / `separate`; 6 FLAC 24-bit alinhados + `stemhq.json`, eventos JSON no stdout, modo fake para testes).
- [x] Rodar `python main.py setup` e validar uma separação real na GPU (30 s de áudio em ~5,5 s na RTX 4070, mais ~5,6 s carregando o modelo).
- [x] **Fase 2 (geração):** `AUTOCHART_SEPARATION=stemhq` (ver §8.1). Smoke tests de guitarra, baixo e bateria passam; o vocal ouve o áudio SW; cache, variantes `clamp`/`raw` e cancelamento verificados.
- [ ] **Fase 1 (exportação HQ):** importar uma pasta de stems externos por projeto, validar duração/alinhamento e usá-la no `writeStemAudio`. Ganho audível imediato e baixo risco.
- [x] Ferramenta de A/B: `npm run ab:stemhq` ([scripts/stemhq-ab.cjs](../scripts/stemhq-ab.cjs)), ver §8.2.
- [ ] Vocal: A/B separado (`AUTOCHART_STEMHQ_VOCALS=audio` × `mask`).
- [ ] Rodar o A/B em Expert, depois nas demais dificuldades.
- [ ] Se justificar: separação SW automática via subprocesso Python, liberando VRAM antes da inferência ONNX, com cancelamento e cache isolado.
- [ ] Documentar resultados positivos e negativos.

### 8.1. Como rodar (Fase 2)

Pré-requisito: `python main.py setup` em `tools/autochart-stemhq` (uma vez). Depois, no PowerShell:

```powershell
$env:AUTOCHART_SEPARATION = "stemhq"      # melsplit (padrão) | stemhq
$env:AUTOCHART_STEMHQ_ADAPTER = "clamp"   # clamp (padrão) | raw
$env:AUTOCHART_STEMHQ_VOCALS = "audio"    # audio (padrão) | mask
npm run electron:dev
```

Para voltar ao Melsplit, feche o app, rode `Remove-Item Env:AUTOCHART_SEPARATION` (ou abra outro terminal) e inicie de novo. Os dois caches convivem: o do Melsplit em `stems_mel_stems/`, o do SW em `<cache>/stemhq/<música>/` (FLACs + `tables_<adapter>/`). Trocar de backend não apaga nada. O timing é o mesmo nos dois.

No log do job (console do Generate), as linhas `stemhq:` mostram backend, adaptador, tempos, pico de VRAM e se a separação veio do cache. Sem interface, também é possível rodar pelo smoke test:

```bash
AUTOCHART_SEPARATION=stemhq node engine/test/generate-onnx-smoke.cjs --generator autochart.fretformer.v3-guitar-onnx --models-folder "$PWD/local-models" --audio <música> --seed 7 --keep-output
```

Limitações atuais: a exportação e a aba Separation continuam usando as tabelas do Melsplit (Fase 1), e as seções da música (`sections.json`) ficam no cache de timing, compartilhado entre os backends.

### 8.2. Rodando o A/B

```powershell
npm run ab:stemhq -- --songs "D:\Charts\Musica A" --songs "D:\Charts\Musica B" --parts guitar,bass,drums --seeds 7,8 --review
```

- `--songs`: arquivo de áudio, pasta de música (Clone Hero/YARG) ou lista `.txt` (um caminho por linha). Numa pasta com várias faixas (`song.ogg`, `guitar.ogg`...) a mistura é a soma delas. Se a pasta tiver `notes.chart` ou `notes.mid`, ele vira a **referência**.
- `--variants`: `melsplit,clamp,raw` (padrão); para o vocal há também `clamp-mask` e `raw-mask`; `roundtrip` e `roundtrip-clamp` passam os stems do próprio Melsplit pelo conversor do Fretformer 2, sem SW (isolam o conversor). `--parts guitar,bass,drums,vocals` (padrão: só guitarra). `--difficulty expert`. `--models-folder` (padrão: `local-models/`).
- Cada execução usa as configurações padrão do app para a parte, com seed fixa. O cache é por música, então cada separação e o grid de batidas são feitos uma vez só e compartilhados por todas as variantes.
- `--lyrics <pasta>` e `--language pt|en|es|ja`: letra dada ao vocal, igual em todas as variantes. Um arquivo por música, com o nome do áudio: `Decida.txt` ou `Decida.lrc` (no LRC os tempos são ignorados). Sem arquivo, o modelo escreve as próprias palavras. Use `--dry-run` para conferir quais letras foram encontradas.
- `--cache <pasta>`: reaproveita as separações e grids de uma rodada anterior (`ab-results/<data>/cache`).
- Saída em `ab-results/<data>/` (fora do git): `results.csv` (uma linha por execução), `summary.md`, as charts e logs de cada execução em `runs/` e, com `--review`, pastas de música com letras às cegas (`review/`, gabarito em `key.json`) para jogar no Clone Hero/YARG. O vocal vai como `notes.mid` (PART VOCALS), as outras partes como `notes.chart`. Quando há separação SW da música no cache, todas as letras recebem os mesmos stems SW (`guitar/bass/drums/vocals.ogg` e o restante em `song.ogg`), para ouvir cada instrumento e mutar no erro.

Métricas (tolerância `--tolerance-ms`, padrão 50):

| Métrica | O que mede |
|---|---|
| concordância com melsplit (onset / estrito) | F1 entre a variante e o Melsplit na mesma música e seed; "estrito" exige as mesmas casas (guitarra/baixo) |
| melsplit A-A | o próprio Melsplit entre seeds: o ruído de amostragem. Diferença menor que isso não é efeito do separador |
| ref F1 / precisão / recall / MAE | contra a chart de referência: onsets (guitarra/baixo), peça por peça com pratos separados (bateria), notas e altura (vocal) |
| Δ ref F1 vs melsplit | diferença pareada (mesma música e seed) |

Charts humanas são interpretações: o F1 contra elas é um indício, não um veredito. A revisão às cegas no jogo completa a avaliação.

### 8.3. Resultados até aqui (guitarra Expert, 3 músicas, sem chart de referência)

Músicas: Decida (brega, teclado dominante), Diga sim pra mim (forró), Eu Vi Tudo (rock). Avaliação às cegas no YARG por um jogador, mais as métricas do script.

| Música | Escolhida às cegas | SW (`clamp`) vs Melsplit | `roundtrip` vs Melsplit |
|---|---|---|---|
| Decida | Melsplit (nas duas rodadas) | +19% notas, overcharted; stem de guitarra difere 7 dB | ≈ Melsplit (−2% notas, concordância no nível do ruído entre seeds), julgada "equivalente" |
| Diga sim pra mim | Melsplit | +13% notas, overcharted | +21% notas, concordância abaixo do ruído (não jogado) |
| Eu Vi Tudo | SW (`clamp`) | sem diferença além do ruído | sem diferença |

Leitura:
- **Na guitarra, o Melsplit continua sendo a melhor escolha.** Fora do rock, o SW faz o modelo ver mais "guitarra" (parte do teclado vai para o stem) e gera notas demais.
- **O conversor do Fretformer 2 não explica o overcharting em Decida**: o `roundtrip` saiu equivalente ao Melsplit. Em Diga a conversão (somada à renderização das máscaras) também mexe na densidade: o modelo, fora do rock, é sensível a pequenas mudanças no Mel.
- No rock (Eu Vi Tudo) nenhuma variante muda o resultado de forma mensurável.
- Indício, não conclusão: 3 músicas, uma parte, um avaliador.

#### Vocal, baixo e bateria (seed 7 jogada às cegas; vocal com letra, `--language pt`, modelo pequeno)

| Parte | Decida | Diga sim pra mim | Eu Vi Tudo | Leitura |
|---|---|---|---|---|
| Vocal | Melsplit errou mais palavras; SW encaixou melhor a letra, mas marcou um trecho cantado inteiro (53–70 s) como falado | SW escolhido (clamp-mask ≈ clamp); Melsplit o pior | as três boas | **SW igual ou melhor** |
| Baixo | iguais | iguais | SW +6% notas, sem overcharting | indiferente |
| Bateria | iguais | iguais | SW com batidas fantasmas (concordância 0,935) | **Melsplit** |

- Notas faladas (talky) só aparecem com o SW: 0 no Melsplit nas três músicas. Acertou o narrador de Diga, errou um segmento de ~24 s de Decida.
- `clamp` e `clamp-mask` concordam entre si 0,89–0,98 e com o Melsplit 0,81–0,89: o ganho vem do SW localizar a voz (a máscara), não de o modelo ouvir o áudio SW.
- Palavras em espanhol apareceram com os dois separadores: limitação do modelo pequeno, não do separador.
- Áudio: os stems SW (OGG, até ~10 MB) soaram muito mais limpos que os da exportação atual.

#### Baixo em Otherside (rock, baixo protagonista)

O SW foi escolhido às cegas nas duas seeds (7 e 8). Não pela quantidade de notas abertas (seed 7: Melsplit 1 × SW 33; seed 8: Melsplit 30 × SW 13), mas pelo encaixe geral. Concordância SW × Melsplit 0,971 / 0,947, contra 0,956 do Melsplit entre seeds. Ressalva: o SW caiu na letra B nas duas rodadas.

**Desenho resultante:** geração com Melsplit na guitarra e na bateria e SW no vocal e no baixo (o SW não piorou o baixo em nenhuma música e melhorou onde ele é protagonista); exportação com os stems SW em todas as partes. A separação deve ser escolhida por parte.

#### Vocal com o modelo grande (Vocals Large, seed 7 jogada às cegas, com letra; `pt` nas três brasileiras, `en` em Otherside)

| Música | Melsplit | SW `clamp-mask` | SW `clamp` | Escolha |
|---|---|---|---|---|
| Decida | o melhor: só uma sílaba final esquecida antes da pausa do teclado | erro grosseiro depois da primeira seção (palavras e sustentação) | vários erros de transcrição e de tempo | **Melsplit** |
| Diga sim pra mim | erros de transcrição; "amor" longo sem letra | parecido; "amor" longo errado | menos erros; "amor" certo | **SW `clamp`** |
| Eu Vi Tudo | bom, erros na mesma seção | igual | igual | empate |
| Otherside | bom; uma palavra faltando e uma nota longa sem palavra | sem erro de transcrição achado; segura melhor as notas longas | igual ao `clamp-mask` | **SW** (B ou C) |

- **Separador:** SW melhor em duas músicas, Melsplit em uma, empate em uma. Decida, a música com mais ruído e de teclado dominante, é de novo onde o SW atrapalha (como na guitarra). O SW continua um bom padrão para o vocal, mas não serve para todas as músicas: a escolha por parte no app cobre isso.
- **Modelo grande × pequeno:** sem diferença relevante percebida. As contagens de notas ficaram quase iguais (Decida 625 × 630 no Melsplit, Diga 456 × 453, Eu Vi Tudo 382 × 379) e, na RTX 4070, o tempo também (45–73 s por música nos dois). O pequeno basta como padrão; o grande fica como opção.
- **Erros que não dependem do separador nem do modelo:** palavras longas sustentadas ("amooor", "take it ooon") às vezes ficam com a nota segurada e sem a palavra, e trechos cantados em tom falado (brega/seresta) viram notas faladas. São limites do modelo vocal, corrigíveis no editor.

## 9. Plano de implementação no app (desktop, uso local)

Decisões tiradas do A/B (§8.3):

- A separação passa a ser **escolhida a cada geração, por parte**, ao lado do modelo. Ela deixa de ser fixada pelo modelo. Assim dá para gerar a mesma parte e dificuldade com separações (e modelos) diferentes e comparar os takes.
- Padrão sugerido: Melsplit na guitarra e na bateria, SW no baixo e no vocal. É só o padrão; a escolha final é feita ao gerar.
- **A exportação usa os stems SW**, seja qual for a separação com que cada take foi gerado.
- Só no desktop. O navegador não tem Python e não mostra a opção.

### 9.1. O que já existe e é reaproveitado

| Peça | Onde | Situação |
|---|---|---|
| Seletor de modelo por parte | `Console.jsx` (`model-plate`), `partPicks` em `useGenerateProject.js` | Já existe: cada parte tem o seu modelo, lembrado por pessoa. Só aparece quando há mais de um modelo instalado para a parte |
| Vários takes por parte e comparação | `TakesDeck.jsx`, `partTakes.js` | Já existe. Cada take guarda `meta.generatorId` e `settings.generation` |
| Separação com vários conjuntos de stems | o artefato de separação guarda `stemSets[<id>] = { stems, melTables }` (`engineManager.cjs` `separationStemSets`, `projectRun.js` `separationStemSet`) | Já existe: o SW entra como mais um conjunto, `stemhq_sw` |
| Separação no engine | `stemhqSeparate` / `roundtripSeparate` em `autochart-engine.cjs`, `engine/lib/stemhq.cjs` | Pronto, mas ligado pela variável de ambiente |
| Exportação "mutar no erro" | `electron/stemExport.cjs` `writeStemAudio`, chamada em `libraryStore.cjs` | Renderiza os stems a partir das tabelas Mel (a origem do ruído) |

### 9.2. Etapas

**Etapa 1: engine lê a escolha do job** (sem UI) — **feita**
- `job.generation.separation = { backend: "melsplit" | "stemhq" }`. `stemhqConfig` passa a ler o job. A variável `AUTOCHART_SEPARATION` continua valendo como sobreposição, para o script de A/B.
- Adaptador fixo em `clamp`. O vocal ouve o áudio SW (`audio`). `clamp-mask` e `raw` ficam só pela variável de ambiente.
- Os FLACs e as tabelas do SW passam a ficar **dentro do workspace da separação** (`<workspace>/stemhq_sw/`), não mais em `<cacheDir>/stemhq/`. Assim o `separationStemSets` do Electron encontra o conjunto como encontra os outros: os 6 FLACs servem de `stems` e o `mel-tables.bin` de `melTables`.
- `prepare-demucs` também aceita `backend: "stemhq"`, para separar sem gerar. É usado pela exportação e pela aba Separation.

**Etapa 2: Electron conhece a ferramenta** — **feita**
- Configuração `settings.stemhqFolder`: vazia é `tools/autochart-stemhq` dentro do repositório (ou `AUTOCHART_STEMHQ_DIR`); o Python é sempre o `.venv` dela. O job recebe `separation: { backend: "stemhq", toolDir }` (`electron/stemhqTool.cjs`).
- O estado da ferramenta vem de `main.py check` (instalada, pronta, GPU, problema). Ele é guardado até ser pedido de novo (`refresh`) e chega ao renderer por `getStemhqStatus` (`src/services/generation.js`), via `engine:stemhqStatus`.
- O SW é listado pelo app como o conjunto `stemhq_sw` (`engineManager.cjs`), e a pasta dele é ignorada pela busca do conjunto padrão.
- Teste: `npm run test:stemhq`. Sem SW, a chart é idêntica byte a byte à do commit `5d23510`.

**Etapa 3: escolha ao gerar** — **feita**
- Em Settings, um cartão "Stem separation" com o estado da ferramenta (pronta, a GPU, o problema), a pasta e o botão "Check again". Ele aparece só com a ferramenta instalada. Instalar pela UI fica fora (ver §10).
- No console de cada parte, o campo "Separation: Melsplit / BS-RoFormer SW" (`Console.jsx`). Ele aparece só para modelos que leem os stems Mel (`generator.separation.model === "mel-stems"`: Fretformer 3 e Vocals) e só com a ferramenta pronta. Enquanto o `check` não respondeu, "Generate" espera ("Checking the stem separation tool…").
- A escolha é lembrada por parte (`src/data/separationChoice.js`, `localStorage autochart.separation.<parte>`). O padrão é Melsplit na guitarra e na bateria e SW no baixo e no vocal.
- O pedido vai em `generation.separation = "stemhq"` (ausente para a separação do próprio modelo). O engine devolve no resultado a separação que de fato rodou, e o take a guarda em `settings.generation.separation`. O nome ganha "SW" ("Fretformer 3 Bass Expert SW #2").
- "Use settings" restaura também a separação. No app ele só existe para os takes de guitarra; nas outras partes já era desligado.
- A fila da Library segue a mesma escolha por parte e procura a separação no conjunto certo (`runStemSetId`).
- Inpaint: não se aplica. Ele existe só nas famílias Fretformer 2 e Lite, que separam com Demucs, e não com stems Mel.
- Verificado no app (Electron, demo de 30 s, ferramenta real na RTX 4070): o cartão de Settings, os padrões por parte, a troca lembrada, um take de baixo e um de guitarra com SW, a segunda geração reaproveitando a separação (3–4 s) e "Use settings" voltando para SW.

**Etapa 4: exportação com os stems SW** — **feita**
- Vale quando "Mute a part on a miss" (`settings.exportStems`) e "Use SW stems in exports" (`settings.stemhqExport`, etapa 5) estão ligados. É ele que faz a exportação escrever um arquivo por parte; desligado (o padrão), a exportação continua com um `song.ogg` só.
- Se a separação da música (no lead-in da exportação) tem o conjunto `stemhq_sw` com os FLACs, cada parte exportada é **o arquivo SW** (com o ganho de `stemhq.json` desfeito). O `song.ogg` é a mistura menos os stems exportados, e o que não foi exportado (piano, other, e as partes sem chart) fica nele. A soma dos arquivos continua sendo a música, e reabrir a exportação (`mixStemFiles`) funciona como antes.
- Tudo passa em blocos (`writeStemFileAudio` em `electron/stemExport.cjs`), sem a música inteira na memória: 3,6 s para os quatro stems de Otherside (4 min). A perda é só a do Vorbis q5: o stem exportado fica a 18 dB do FLAC na bateria, igual a codificar o FLAC direto com o FFmpeg.
- Se a música ainda não tem separação SW e a ferramenta está pronta, a exportação roda o SW antes (`prepare-demucs` com `stemhq`, pelo main: `exportSeparatedStems` em `electron/main.cjs`). No demo de 30 s, a exportação levou 19,5 s com a separação; numa música de 5 min, espere cerca de 1 min. A separação fica no cache para as próximas vezes.
- Se a ferramenta não está pronta, a separação falha ou os arquivos não têm o comprimento da música (mais de 0,1 s de diferença), a exportação usa as máscaras, como antes, e registra o motivo no log.
- Vale para "Save to Clone Hero / YARG", "Export" e "Export all" da Library.
- Testes: `npm run test:stemhq` (sinais sintéticos: ganho, lead-in, resto, stems curtos recusados) e, no app, a exportação do demo com e sem a separação SW no cache.

**Etapa 5: aba Separation** — **feita**
- Nas partes com modelos que leem os stems Mel (Fretformer 3 e Vocals), a aba ganha um seletor "Stems from: Melsplit / BS-RoFormer SW". Ele aparece só com a ferramenta pronta ou com alguma separação SW já guardada; sem a ferramenta, nada muda.
- Com SW, os cartões e o palco mostram o conjunto `stemhq_sw` (as mesmas seis linhas do Melsplit, `stemSets.js`). O palco toca **os FLACs**: os stems ouvidos são decodificados e somados, sem máscara (`fileStemStream` em `stemStream.js`, `stemAudio` no `StemLivePlayer`). O Mix continua sendo a música.
- Nada é separado sozinho. Uma música sem SW mostra "Not separated with BS-RoFormer SW" e o botão "Separate with SW", que separa só quando clicado (`prepareDemucsSeparation` com `separation: STEMHQ`). No demo, 16 s.
- Settings ganhou, no cartão "Stem separation", a opção "Use SW stems in exports" (`settings.stemhqExport`, ligada por padrão). Desligada, a exportação usa as máscaras e não separa nada.

**Etapa 6: testes e documentação**
- Um harness `scripts/test-stemhq.cjs` com `AUTOCHART_STEMHQ_FAKE=1` (sem GPU). Ele cobre: a escolha do job até as tabelas certas, o cache por conjunto, a exportação a partir dos arquivos (o resto mais os stems reconstroem a mistura), a falta da ferramenta caindo nas máscaras e o take guardando a separação.
- `npm run test:i18n` para os textos novos (es e pt-BR); `test:clone-hero-export` e `test:generation-navigation` seguem passando.
- `tools/autochart-stemhq` fica fora do pacote: confirmado com `artifact:check` num pacote Windows sem diretório (`electron-builder --dir`) feito sem os passos de FFmpeg e Node (o `dist:win` completo precisa de MSYS2 para compilar o FFmpeg). Passaram a lista de arquivos do app (nada inesperado, `tools/` fora) e a de arquivos que o app carrega (`engine/lib/stemhq.cjs`, `electron/stemhqTool.cjs`); a verificação parou, como esperado, no FFmpeg que faltava. Falta rodar o `dist:win` completo numa máquina com MSYS2.

### 9.3. Ordem e tamanho

| Etapa | Depende de | Tamanho |
|---|---|---|
| 1 Engine lê o job | — | pequeno |
| 2 Electron e Settings | 1 | pequeno |
| 3 Escolha ao gerar | 1, 2 | médio (UI, i18n, projeto) |
| 4 Exportação SW | 1, 2 | médio |
| 5 Aba Separation | 1 | pequeno |
| 6 Testes | todas | médio |

As etapas 3 e 4 são independentes. A 4 dá o ganho de áudio mesmo sem a 3.

### 9.4. Fora deste plano

- A distribuição do SW pelo app (download gerenciado/Python portátil ou ONNX): ver §10. O atalho local de setup na UI está feito (§10.3.1), mas não encerra essa pendência.
- A versão web.
- Opções avançadas (`raw`, `clamp-mask`) na UI.
- Corrigir no modelo vocal os trechos inteiros marcados como falados (Decida, 53–70 s).

## 10. Plano futuro: o SW como download do app, sem Python

Hoje o SW depende da ferramenta Python em `tools/autochart-stemhq`. Ela pode ser preparada pelo botão local de Settings (§10.3.1) ou pelo comando `python main.py setup`. A distribuição do SW está adiada para versões futuras: o atalho facilita a configuração do código-fonte, mas não torna o SW um download gerenciado pelo app como os outros modelos.

### 10.1. Dois problemas que não se confundem

- **O `dist:win` que parou no FFmpeg** é da máquina de build: o empacotamento compila o FFmpeg com MSYS2 (UCRT64 com gcc, make, pkgconf, meson, ninja e nasm). Resolve-se instalando o MSYS2 onde se gera o instalador, ou gerando-o num CI. O usuário final nunca precisa dele.
- **A preparação do SW** é o problema real deste plano.

### 10.2. Por que não colocar o SW dentro do instalador

- **Tamanho:** o ambiente Python da ferramenta (`.venv`, PyTorch com CUDA e audio-separator) ocupa 7,2 GB; o checkpoint, 668 MB. Todo instalador cresceria isso, mesmo para quem nunca usa o SW.
- **Hardware:** o ambiente atual só roda em GPU NVIDIA.
- **Convenção do projeto:** nenhum modelo vem no instalador; todos são downloads opcionais em Settings, e o engine é ONNX, sem Python (AGENTS.md).

O caminho coerente é o SW virar **mais um download opcional em Settings**, como o modelo de vocal grande.

### 10.3. Opção A: o app prepara o ambiente Python

Settings baixa um Python portátil, instala PyTorch com CUDA e o audio-separator e baixa o checkpoint, na pasta de modelos do usuário: o `setup` de hoje, automatizado.

- **Prós:** reaproveita a ferramenta como está; a separação não muda.
- **Contras:** cerca de 8 GB por usuário, só NVIDIA, dependência do PyPI na hora da instalação, e o único componente do app com Python para manter e diagnosticar.

### 10.3.1. Decisão temporária: preparação local por um clique

**Decisão (2026-12-17):** adiar o deploy/distribuição do SW para versões futuras e implementar agora apenas o atalho de preparação da ferramenta existente. É uma medida temporária para quem baixa e configura o código-fonte; **não resolve o problema de distribuição descrito nesta seção** e não significa que a Opção A completa (Python portátil e download gerenciado) foi entregue.

- Em **Settings → Models → Stem separation → Prepare Python environment**, um clique roda `main.py setup` na pasta resolvida por `settings.stemhqFolder`, `AUTOCHART_STEMHQ_DIR` ou `tools/autochart-stemhq` do repositório. O SW aparece junto dos outros modelos no desktop, inclusive quando faltam requisitos; `tools/` continua fora do instalador.
- O estado do checkpoint é independente da prontidão do ambiente: a lista mostra download ausente/parcial/completo e o tamanho real dos dois arquivos SW, mesmo que Python ou CUDA estejam ausentes. **Repair environment** revalida/repara as dependências e baixa o modelo caso falte. A reparação também funciona quando o Python selecionado já é o do `.venv`.
- **Remove SW model** pede confirmação e apaga apenas `models/BS-Roformer-SW.ckpt` e `models/BS-Roformer-SW.yaml`, sem seguir links/junctions. Preserva o ambiente Python, modelos não relacionados, charts e stems das músicas; não recupera os vários GB do `.venv`. A remoção é recusada durante preparação ou geração e atualiza a disponibilidade compartilhada.
- **Requirements and diagnostics**, junto ao modelo e no painel geral **Diagnostics**, mostra Python compatível, ambiente/pacotes, NVIDIA, CUDA, FFmpeg quando ausente, pasta gravável, espaço livre e checkpoint. Falta de Python, GPU, ferramenta, permissão ou espaço impede oferecer uma preparação inviável; **Check again** detecta requisitos instalados fora do app. A disponibilidade CUDA só é confirmada pelo PyTorch do ambiente preparado. Os requisitos são verificados localmente, sem instalar ou baixar nada.
- O main procura Python 3.11–3.13 de 64 bits já instalado, incluindo o launcher `py` do Windows. O setup continua criando apenas `.venv/` e `models/` nessa pasta, sem instalar pacotes globalmente. Os pré-requisitos continuam sendo Python, NVIDIA/CUDA 12.6, internet para os downloads e cerca de 15 GB livres.
- A UI informa execução em andamento e exibe um registro limitado aos últimos 32 mil caracteres de stdout/stderr. Uma única preparação roda por vez, sem shell; os caminhos e argumentos vêm do main, não do renderer. A preparação é recusada enquanto há geração ativa. Durante ela, novas separações SW são bloqueadas e as consultas de disponibilidade não importam DLLs que o pip possa estar substituindo; a verificação final é a exceção.
- O processo pertence ao main: navegar ou recarregar o renderer recupera o estado e o registro sem iniciar outra instalação. É preciso manter o app aberto até terminar; sair do app encerra a árvore de processos do setup e não há retomada automática depois de fechar. Em caso de falha, o usuário corrige o problema e clica novamente; o setup existente reutiliza os arquivos já presentes.
- Saída 0 sozinha não basta: o app limpa o status guardado e roda `check` novamente (pacotes, modelo e CUDA). Só então informa sucesso e atualiza a disponibilidade compartilhada por Generate, Library e Settings. Falhas mostram a causa e permitem tentar de novo.
- Verificação sem downloads/GPU: `npm run test:stemhq-setup` (subprocessos reais e cartão React/Electron com preload; falhas, clique duplicado, log limitado, nova tentativa, navegação, reload e atualização de disponibilidade). O download completo e a inferência real do SW exigem validação manual; `npm run test:stemhq` verifica a integração do engine com split fake quando o ambiente e o Fretformer 3 Guitar estão instalados.

**Retomar obrigatoriamente em versão futura (pendência aberta):**

- [x] Fazer a prova de viabilidade ONNX da §10.5: paridade, operadores e desempenho CPU/WebGPU. Passou (§10.5.1).
- [ ] Decidir ONNX ou Opção A completa e entregar download opcional gerenciado, com integridade, progresso e remoção; eliminar a necessidade de uma pasta Python preparada pelo usuário.
- [ ] Validar as licenças de redistribuição e builds nativas da §10.6 antes de publicar o SW.
- [ ] Substituir este atalho temporário pelo fluxo definitivo e atualizar a documentação. Este botão **não encerra** o plano de distribuição.

### 10.4. Opção B (recomendada): o BS-RoFormer SW em ONNX

O SW passa a rodar no onnxruntime-node, como o Melsplit, o Demucs e os Fretformers.

- **Prós:** download só do modelo (668 MB em fp32, cerca de 350 MB em fp16); sem Python; qualquer GPU que o WebGPU do app já usa (NVIDIA, AMD, Apple), com a CPU como último recurso; entra no catálogo como os outros modelos (hash, download, remoção em Settings); talvez sirva à versão web.
- **Contras, onde está o trabalho:** o RoFormer tem STFT/iSTFT, divisão em bandas e rotary embeddings. A STFT fica fora do grafo, como o Demucs já faz (`stftTasks.mjs` e os workers). É preciso exportar, conferir paridade com o PyTorch e medir a velocidade. Na CPU deve levar vários minutos por música; no WebGPU há risco de operadores sem suporte.

### 10.5. Passos

1. **Teste de viabilidade, fora do app:**
   - exportar o SW para ONNX, com a STFT fora do grafo;
   - comparar os stems com os do PyTorch (os FLACs do cache do A/B) numa das músicas de teste: diferença praticamente nula, medida em dB como na exportação;
   - medir o tempo no WebGPU (RTX 4070) e na CPU, numa música de 5 min.
2. **Se passar:**
   - o modelo entra no catálogo (`engine/catalog.json`) como download opcional, com hash;
   - `stemhqSeparate` passa a rodar o grafo ONNX no lugar do subprocesso Python. O resto não muda: as FLACs, o `stemhq.json`, o conjunto `stemhq_sw`, as tabelas, o seletor por parte, a aba Separation e a exportação;
   - o cartão "Stem separation" de Settings vira o do download (tamanho, progresso, remover), e a ferramenta Python sai do caminho do app.
3. **Se falhar** (paridade ruim, operador sem suporte, lentidão inviável): a Opção A, com o resto da integração igual.

### 10.5.1. Resultado do teste de viabilidade (2026-12-22): passou

Scripts em [tools/autochart-stemhq/onnx/](../tools/autochart-stemhq/onnx/), rodados com o `.venv` da ferramenta (exportação) e o onnxruntime-node 1.27 do app (medições). Os grafos vão para `tools/autochart-stemhq/models/onnx/` (fora do git).

| Script | O que faz |
|---|---|
| `export_onnx.py` | Exporta o núcleo do BS-RoFormer (entre a STFT e a iSTFT), opset 17, chunk fixo de 801 frames. Entrada `spec [1, 2050, 801, 2]` (frequência × canal, re/im), saída `stems [1, 6, 2050, 801, 2]` (espectros já mascarados). `--plain` exporta a versão por banda (não compila no WebGPU) |
| `to_fp16_weights.py` | Pesos guardados em fp16, conta em fp32 (um `Cast` que o ORT dobra ao criar a sessão) |
| `to_fp16.py` | Grafo todo em fp16 (testado e descartado, ver abaixo) |
| `parity_chunk.py` | Um chunk: onnxruntime Python contra o PyTorch fp32; `--dump` grava a entrada e a referência para o `bench_node.mjs` |
| `bench_node.mjs` | Um chunk no onnxruntime-node: CPU, CPU com `fusedAttention.mjs`, WebGPU |
| `separate_node.mjs` | A música inteira em Node: STFT/iSTFT de `engine/lib/onnx/stft.mjs`, chunks e overlap-add de Hamming iguais aos do audio-separator 0.49.1, ganho de entrada igual ao da ferramenta; `--ref` compara com o cache da ferramenta |

**Arquitetura e exportação:**
- O checkpoint tem 174,7 M de parâmetros. Pelo YAML: 12 blocos de atenção axial (tempo e frequência), dim 256, 8 cabeças de 64, rotary, 62 bandas, 6 estimadores de máscara. Inferência: `dim_t` 801 com hop 512 dá chunks de 409600 amostras (9,3 s), sobreposição 2.
- Núcleo mais iSTFT de fora contra `model(raw)`: diferença máxima 0 (5e-8 na versão em lote).
- **Único bloqueio no WebGPU:** a divisão em bandas exporta um `Split` de 62 saídas e os estimadores, `Concat`s de 62 entradas. O shader passa do limite de 16 storage buffers (`maxStorageBuffersPerShaderStage`). A correção (`BatchedCore`) junta as bandas de mesma largura, que são contíguas (7 grupos: 2, 4, 12, 24, 48, 128 e 129 bins), num MatMul em lote por grupo, com os 6 stems juntos. A matemática é a mesma.

**Paridade (um chunk de "Eu Vi Tudo", erro em dB da energia da diferença sobre a da referência PyTorch fp32):**

| Caminho | Erro | Tempo por chunk |
|---|---|---|
| PyTorch CUDA autocast (o que a ferramenta roda) | −55,1 dB | 0,45 s |
| ORT CPU fp32 | −113,7 dB | 19,6 s |
| ORT CPU com `fusedAttention.mjs` | −111,5 dB | 18,8 s |
| ORT WebGPU fp32 (672 MiB) | −111,1 dB | 1,66 s |
| **ORT WebGPU, pesos fp16 (339 MiB)** | **−99,6 dB** | **1,53 s** |
| ORT WebGPU, grafo todo em fp16 (337 MiB) | −34,8 dB | 1,2 s |

- Grafo todo em fp16: primeiro deu NaN (o `eps` 1e-12 das RMSNorms vira 0 e uma banda silenciosa dá 0/0). Com normalizações, softmax e Sin/Cos do rotary em fp32, fica a −35 dB, 20 dB pior que o autocast, para ganhar 28% de velocidade. Descartado: o A/B mostrou que os modelos de nota são sensíveis a pequenas mudanças no Mel.
- **Pesos fp16 com conta em fp32 é o formato a distribuir:** metade do download, sem perda mensurável.
- O provider CUDA do onnxruntime Python não roda neste `.venv` (build para CUDA 13, torch em 12.6). Isso não afeta o app, que usa WebGPU.
- Na CPU o modelo é pesado mesmo: cerca de 1,9 TMAC por chunk, a maior parte nos transformers. A atenção fundida quase não ajuda.

**Música inteira no WebGPU (RTX 4070), contra os FLACs do cache do A/B:**

| Música | Duração | ONNX WebGPU | Ferramenta (PyTorch CUDA) | Erro por stem | Residual (soma − mistura) |
|---|---|---|---|---|---|
| Eu Vi Tudo (fp32) | 207 s | 88 s (2,35× tempo real) | 20 s | −54 a −64 dB | 0,005766 (ferramenta 0,005767) |
| Decida (pesos fp16) | 308 s | 130 s (2,37× tempo real) | 30 s | −44 a −61 dB depois do ajuste de nível (ver abaixo) | 0,0066 (ferramenta 0,0283) |

- Do tempo do ONNX, 86% é o grafo; a STFT/iSTFT e o overlap-add em JS somam ~12% e podem ir para os workers do Demucs.
- CPU, estimado pelo tempo por chunk: cerca de 22 min para uma música de 5 min. Serve só como último recurso (fila em tempo ocioso).

**Achado: a ferramenta Python grava alguns stems com o nível errado em masters altos.** Em Decida o erro de vocal (−15,8 dB), piano (−22,6) e bateria (−35,4) era constante na música toda, um fator de escala exato: 1,162, 1,074 e 1,017. O audio-separator reduz sozinho **cada stem** cujo pico passa de `normalization_threshold` = 1,0 (`mdxc_separator.py`, `spec_utils.normalize`). A ferramenta só compensa o ganho de entrada (mistura levada a pico 0,98), mas um stem separado pode passar do pico da mistura. Ela apenas registra o aviso "reached the library's normalization limit". Resultado: o stem fica mais baixo, a soma deixa de bater com a mistura (residual 4× maior) e isso afeta a exportação "mutar no erro" e o nível das tabelas Mel SW. O caminho ONNX não normaliza e não tem o problema.

**Corrigido na ferramenta 3.1.0.** A biblioteca não deixa desligar a normalização (`normalization_threshold` precisa estar em (0, 1]). Por isso a mistura entra com folga, a pico 0,25, e os stems voltam ao nível depois. O modelo normaliza a entrada por banda (RMSNorm), então a saída escala com a entrada e a folga só muda arredondamento. Se um stem ainda chegar ao limite, a separação roda de novo com a entrada 4× mais baixa (até 3 tentativas). Em Decida, sem repetição e no mesmo tempo (30 s): residual 0,006596 (ONNX 0,006595), pico do vocal 1,43 (antes cortado em 1,23) e erro contra o ONNX de −48 a −68 dB por stem (vocal −67,6 dB, antes −15,8). As separações antigas afetadas (ferramenta < 3.1.0 com `peak × inputGain` no limite) são recusadas por `readSeparation` (`engine/lib/stemhq.cjs`) e refeitas; as demais continuam no cache. `npm run test:stemhq` cobre isso ("level fix").

**Próximos passos se a decisão for ONNX:** STFT, iSTFT e overlap-add nos workers (`stftTasks.mjs`); `stemhqSeparate` rodando o grafo em vez do subprocesso; componente no catálogo com o grafo de pesos fp16 (hash, download, remoção); CPU como último recurso com aviso de tempo; e, antes de distribuir, a licença dos pesos (§10.6).

### 10.6. Antes de distribuir

- **Licença dos pesos do SW:** o app passaria a redistribuí-los (hospedar o arquivo para download), o que é diferente de cada usuário baixá-los por conta própria. Confirmar os termos antes de oferecer o download a outras pessoas. Vale para as duas opções.
  - **Verificado em 2026-12-22: não há licença.** O repositório original (`jarredou/BS-ROFO-SW-Fixed`) saiu do ar junto com a conta do autor no Hugging Face. Os espelhos com o mesmo checkpoint (sha256 `24e7d35e…`), como `enerjazzer/BS-ROFO-SW-Fixed` e `Acapellas/BS-RoFormer-SW-6stem-ckpt`, declaram `license: unknown`. O próprio card de um deles diz que o espelho não concede direitos. O card original só diz que é uma versão editada de um checkpoint anterior, sem dizer qual, então a origem do treino também não está documentada. Há exportações ONNX públicas de terceiros (uma marcada MIT), mas uma licença no repositório de quem converteu não cobre os pesos.
  - **Consequência:** o código (ferramenta, scripts de exportação em `tools/autochart-stemhq/onnx/`, integração no engine) pode ser publicado com o resto do app. **Não** podem ser publicados nem hospedados o checkpoint ou o grafo ONNX derivado dele: nada de componente no `engine/catalog.json` nem de download gerenciado pelo app. O caminho compatível é cada pessoa obter o checkpoint por conta própria e o app converter ou carregar localmente, que é o que o `setup` da ferramenta já faz hoje.
  - **Decisão (2026-12-22):** a nossa cópia fica só local e nunca é redistribuída. O `setup` continua baixando das fontes do audio-separator, e o app ganhou proteções para quando o modelo faltar (ferramenta 3.1.0): download indisponível com mensagem própria; **Usar um arquivo do modelo…** (`main.py import`, que confere o sha256); o YAML vai com a ferramenta (`config/`); `check` confere o sha256; uma geração que escolheu SW sem o modelo roda com Melsplit e o take fica marcado; uma separação SW que falha num job invalida o estado guardado. Detalhes no [README da ferramenta](../tools/autochart-stemhq/README.md#sem-o-download-do-modelo).
- **O `dist:win` completo** numa máquina com MSYS2, com o `artifact:check` no fim (ver §9.2, etapa 6).

## 11. Referências e limites

- [Autochart — repositório](https://github.com/dvar0/autochart) · [modelos](https://autochart.org/docs/models/) · [geração](https://autochart.org/docs/generate/) · [changelog](https://autochart.org/docs/changelog/)
- [Model card histórico Fretformer 1/2](https://huggingface.co/Dvaro/autochart-models)
- [Python Audio Separator](https://github.com/nomadkaraoke/python-audio-separator) · [catálogo](https://github.com/nomadkaraoke/python-audio-separator/blob/main/audio_separator/models.json) · [checksums](https://github.com/nomadkaraoke/python-audio-separator/blob/main/audio_separator/model-checksums.json)
- [MSST](https://github.com/ZFTurbo/Music-Source-Separation-Training) · [BS-RoFormer](https://github.com/lucidrains/BS-RoFormer) · [MVSep](https://mvsep.com/)

Licenças: a aplicação é AGPL-3.0-or-later. O Melsplit e os modelos F3 declaram **"Fretformer 3 Model License 1.0", uso comercial não permitido**, com atribuição "Built with Autochart" (ver `LICENSE-MODELS.md` nos modelos). O uso experimental local é compatível. A redistribuição de modelos derivados exige seguir esses termos. Confirmar separadamente a licença do checkpoint SW.

Este documento foi revisado contra o checkout local (commit `5d23510`) e os manifests em `local-models/`. Os resultados comparativos estão na §8.3; o plano de implementação, na §9.
