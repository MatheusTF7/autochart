# AutochartStemHQ (ferramenta interna do Autochart)

Separação em seis stems com **BS-RoFormer SW** (via `audio-separator` 0.49.1, PyTorch 2.8 + CUDA 12.6), adaptada do AutochartStemHQ 2.0 para ser um passo do engine do Autochart. Experimental, só no desktop. Contexto e plano: [docs/autochart_integracao_stems_hq.md](../../docs/autochart_integracao_stems_hq.md).

Não há presets nem config: modelo, parâmetros (os do antigo preset `quality`), pastas e formato são fixos. A mixagem e a codificação final (`song.ogg` etc.) ficam a cargo da exportação do Autochart.

## Preparação (uma vez)

Requer Python 3.11–3.13 de 64 bits, GPU NVIDIA com driver compatível com CUDA 12.6 e cerca de 15 GB livres.

No app iniciado do código-fonte (`npm run electron:dev`), abra **Configurações → Modelos → Separação de faixas → Preparar ambiente Python**. Um clique executa o mesmo `setup` abaixo, com registro da execução e checagem final do ambiente, modelo e CUDA. O app procura um Python compatível instalado (incluindo o launcher `py` do Windows); não baixa nem instala o Python global. Mantenha o Autochart aberto até terminar. É possível sair de Configurações e voltar, ou recarregar a interface, sem reiniciar o setup. Em caso de falha, confira o registro, corrija a causa e clique novamente; o comando reaproveita o que já estiver instalado.

O SW fica junto dos demais modelos, com tamanho e estado do checkpoint independentes da prontidão do Python/CUDA. **Reparar ambiente** reinstala dependências ausentes ou danificadas e baixa o modelo se necessário. **Remover modelo SW** apaga só o checkpoint e seu YAML, com confirmação: o `.venv`, outros modelos, charts e stems permanecem. **Requisitos e diagnósticos**, no modelo e no painel geral **Diagnósticos**, identifica Python ausente/incompatível, NVIDIA/CUDA, pacotes, FFmpeg ausente, permissões e espaço livre. Depois de corrigir um requisito fora do app, use **Verificar de novo**. O checkpoint e o YAML têm tamanho e sha256 fixados (`MODEL_FILES` em `main.py`, `MODEL_SIZES` em `electron/stemhqTool.cjs`; atualize ambos ao mudar a versão do audio-separator): um download interrompido aparece como **Download parcial**, não conta como pronto, e o próximo preparo o substitui. Ao terminar, o preparo atualiza o estado do SW em todas as páginas (Gerar, fila da Biblioteca), mesmo com Configurações fechada. Enquanto o preparo roda, Gerar fica em espera e a fila da Biblioteca mostra **Aguardando a preparação do SW** nos runs de modelos que leem stems (Parar encerra a espera), em vez de usar Melsplit sem avisar. Sem GPU NVIDIA detectada ou com pouco espaço, o app avisa mas deixa preparar; o próprio setup tem a palavra final. Numa build sem a pasta da ferramenta (e sem pasta configurada), o SW não aparece em Configurações. **Cancelar** encerra o preparo (o que já foi instalado permanece). Iniciado pelo app, o setup recebe `--parent-pid` e, se o Autochart fechar sem passar pelo encerramento normal (um travamento), termina sozinho junto com o pip.

**Solução temporária:** o botão apenas elimina o passo de abrir um terminal na pasta Python. A ferramenta continua externa ao pacote; o deploy do SW está adiado. A distribuição como download do app e a viabilidade da conversão para ONNX **devem ser retomadas em uma versão futura** ([decisão e pendências, §10.3.1](../../docs/autochart_integracao_stems_hq.md#1031-decisão-temporária-preparação-local-por-um-clique)).

Alternativa pelo terminal:

```powershell
cd tools/autochart-stemhq
python main.py setup
```

O comando cria `.venv/`, instala as versões fixadas, baixa o modelo para `models/` e o carrega uma vez na GPU. Nada é instalado no Python global. Depois disso a separação funciona offline.

## Comandos

```powershell
python main.py check                                         # JSON: pronto ou não (não instala nada)
python main.py import --checkpoint C:\caminho\BS-Roformer-SW.ckpt   # usa uma cópia do checkpoint que você já tem
.venv\Scripts\python.exe main.py separate --input musica.ogg --output-dir saida [--ffmpeg C:\caminho\ffmpeg.exe]
```

### Sem o download do modelo

O modelo não vem com o Autochart: o `setup` o baixa das fontes do audio-separator (a release `model-configs` do projeto, com o repositório do UVR como alternativa). Se esse download não estiver disponível, o `setup` termina com "Could not download …" e indica o caminho abaixo, em vez de acusar um sha256 errado.

- **Usar uma cópia própria:** **Configurações → Modelos → Usar um arquivo do modelo…**, ou `python main.py import --checkpoint <arquivo>`. O comando só usa a biblioteca padrão do Python (não precisa do `.venv`), confere tamanho e sha256 enquanto copia, recusa links e só coloca o arquivo em `models/` se ele for o checkpoint fixado. Um arquivo diferente termina com `model_invalid` e não deixa nada para trás.
- **O YAML é da ferramenta:** `config/BS-Roformer-SW.yaml` (configuração, não pesos; vem do audio-separator, MIT) vai junto com a ferramenta. `setup`, `import` e `separate` o gravam em `models/` quando falta ou difere, então um YAML de outro espelho (por exemplo, com `dim_t: 1101`) é substituído e os resultados continuam iguais aos do A/B.
- **`check` confere o sha256**, não só o tamanho (com cache de hash, só custa da primeira vez): um checkpoint do tamanho certo mas diferente aparece como `model_invalid` em Configurações (**Não é o checkpoint do SW**), em vez de falhar no meio de uma geração.
- **SW escolhido sem modelo:** uma geração que escolheu SW explicitamente para uma parte, com o modelo ausente, roda com Melsplit. O console da parte avisa antes de gerar, e o take mostra **Áudio: Melsplit, não SW** em âmbar. Nas partes em que o SW é só o padrão (baixo, vocal), a troca para Melsplit é silenciosa, como antes. Se uma separação SW falhar no meio de um job (o modelo apagado ou trocado depois da checagem), o app esquece o estado "pronto" guardado e volta a perguntar.

O engine chama `separate` com o Python do `.venv`, para que cancelar o job encerre a separação. Chamado de outro Python, o comando se reexecuta no `.venv`.

## Saída de `separate`

```
saida/
  drums.flac  bass.flac  vocals.flac  guitar.flac  other.flac  piano.flac
  stemhq.json
```

- FLAC estéreo, 44,1 kHz, 24 bits, alinhado amostra a amostra com a entrada (mesmo início e mesmo número de amostras). A entrada é separada como veio, com o lead-in que tiver.
- `gain`: ganho comum (≤ 1) aplicado a todos os stems só para nenhum estourar em 24 bits. Divida por ele para recuperar os níveis da separação.
- `inputGain`: a mistura entra no audio-separator a pico 0,25 (ou menos), porque a biblioteca reduz sozinha qualquer stem que passe de 1,0, e um stem pode passar do pico da mistura (vocal ou piano de master alto). Os stems voltam ao nível depois; o modelo normaliza a entrada por banda, então isso só muda arredondamento. Se um stem ainda chegar ao limite, a separação roda de novo com a entrada 4× mais baixa. Até a versão 3.0.0 esses stems saíam mais baixos; o engine refaz as separações antigas afetadas.
- O `stemhq.json` é gravado por último e registra origem (sha256), hashes do checkpoint/YAML, parâmetros de inferência, GPU, tempos, pico de VRAM e `residualRms` (diferença entre a soma dos stems e a mistura). Uma pasta sem ele é uma separação inacabada.
- stdout traz somente eventos JSON, um por linha: `stage` (`decode`, `load_model`, `separate`, `write`...), `progress` (`fraction`, quando a biblioteca informar), `done` e `error` (`code`, `message`). Logs e tracebacks vão para stderr.
- Códigos de saída: `0` ok, `1` falha, `2` uso incorreto, `3` ambiente não preparado.

`AUTOCHART_STEMHQ_FAKE=1` troca a rede por uma divisão fixa da mistura. Serve para testes sem GPU, torch ou modelo (só exige `numpy` e `soundfile`).

## Voz principal e backing (`split-vocals`, experimental)

Primeiro passo das Harmonies automáticas (ver `TODO.md`, "Harmonies automáticas"). Um modelo "karaoke", o **BS-RoFormer Karaoke de frazer e becruily** (`bs_roformer_karaoke_frazer_becruily.ckpt`, 204 MB), roda sobre o stem vocal de uma separação SW pronta e o divide em:

- `lead.flac`: a voz principal;
- `backing.flac`: o resto do vocal (harmonias, coros, respostas).

```powershell
.venv\Scripts\python.exe main.py fetch-vocal-split                       # baixa o modelo (uma vez, opcional)
python main.py import --checkpoint C:\caminho\bs_roformer_karaoke_frazer_becruily.ckpt   # ou usa uma cópia sua
.venv\Scripts\python.exe main.py split-vocals --separation-dir saida [--output-dir saida\vocal_split]
```

- Mesmo contrato de FLAC do `separate` (24 bits, 44,1 kHz, alinhado amostra a amostra, `gain` comum, `inputGain`, manifesto gravado por último). `lead + backing` reconstitui o stem vocal nos níveis da separação.
- `vocalsplit.json` (formato `autochart-vocalsplit` versão 1) registra a separação de origem (sha256 da música, checkpoint do SW, tamanho do `vocals.flac`) e o checkpoint karaoke. O engine só reaproveita o split da mesma separação.
- `backing` no manifesto diz quanto da música tem backing: a fração de janelas de 0,5 s em que ele fica a menos de 30 dB do nível alto da voz principal, ao todo, junto com a voz principal (`withLead`) e sozinho (`alone`).
- O `check` informa o estado do modelo em `vocalSplit.state` (`missing`, `partial`, `invalid` ou `ok`), sem afetar o `ready` do SW. O `import` reconhece qual dos dois checkpoints recebeu pelo tamanho e confere o sha256.
- No engine, um job com SW pede a parte do vocal em `job.separation.vocalSource` (`lead` ou `backing`; ou `AUTOCHART_STEMHQ_VOCAL_SOURCE` no A/B). O split é feito uma vez e guardado em `<separação>/vocal_split/`. Sem o modelo karaoke, `lead` usa o vocal inteiro (o take registra `vocalSourceAsked`) e `backing` falha.
- Escolha do modelo (23/12/2026, RTX 4070): sobre o vocal SW de "Otherside", o frazer-becruily e o MelBand Karaoke do becruily (1,7 GB, 3,4 GB de VRAM) marcaram os mesmos trechos de backing; o frazer-becruily leva 44 s e 1,7 GB de VRAM para 4:15 de música. O BS Karaoke do anvuew mandou mais da voz principal (dobras) para o backing.
- O YAML do modelo (`config/config_bs_roformer_karaoke_frazer_becruily.yaml`) é configuração das fontes do audio-separator e vai junto com a ferramenta, como o do SW.

## Licenças

O código do `audio-separator` é MIT. Os pesos do BS-RoFormer SW **não têm licença declarada** (verificado em 2026-12-22). Para os do BS-RoFormer Karaoke (frazer/becruily) não encontrei licença declarada (2026-12-23): valem as mesmas regras, só cópia local. O repositório original, `jarredou/BS-ROFO-SW-Fixed`, saiu do ar junto com a conta do autor no Hugging Face. Os espelhos (por exemplo [enerjazzer/BS-ROFO-SW-Fixed](https://huggingface.co/enerjazzer/BS-ROFO-SW-Fixed), com o mesmo sha256 fixado em `main.py`) declaram `license: unknown`, e o card só diz que é uma versão editada de um checkpoint anterior, sem dizer qual. Sem licença, não redistribua os pesos nem grafos derivados deles (os ONNX de `onnx/`): cada pessoa baixa o checkpoint por conta própria, como faz o `setup`. `models/` e `.venv/` não vão para o git.
