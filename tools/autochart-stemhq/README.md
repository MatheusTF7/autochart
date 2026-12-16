# AutochartStemHQ (ferramenta interna do Autochart)

Separação em seis stems com **BS-RoFormer SW** (via `audio-separator` 0.49.1, PyTorch 2.8 + CUDA 12.6), adaptada do AutochartStemHQ 2.0 para ser um passo do engine do Autochart. Experimental, só no desktop. Contexto e plano: [docs/autochart_integracao_stems_hq.md](../../docs/autochart_integracao_stems_hq.md).

Não há presets nem config: modelo, parâmetros (os do antigo preset `quality`), pastas e formato são fixos. A mixagem e a codificação final (`song.ogg` etc.) ficam a cargo da exportação do Autochart.

## Preparação (uma vez)

Requer Python 3.11–3.13 de 64 bits, GPU NVIDIA com driver compatível com CUDA 12.6 e cerca de 15 GB livres.

```powershell
cd tools/autochart-stemhq
python main.py setup
```

O comando cria `.venv/`, instala as versões fixadas, baixa o modelo para `models/` e o carrega uma vez na GPU. Nada é instalado no Python global. Depois disso a separação funciona offline.

## Comandos

```powershell
python main.py check                                         # JSON: pronto ou não (não instala nada)
.venv\Scripts\python.exe main.py separate --input musica.ogg --output-dir saida [--ffmpeg C:\caminho\ffmpeg.exe]
```

O engine chama `separate` com o Python do `.venv`, para que cancelar o job encerre a separação. Chamado de outro Python, o comando se reexecuta no `.venv`.

## Saída de `separate`

```
saida/
  drums.flac  bass.flac  vocals.flac  guitar.flac  other.flac  piano.flac
  stemhq.json
```

- FLAC estéreo, 44,1 kHz, 24 bits, alinhado amostra a amostra com a entrada (mesmo início e mesmo número de amostras). A entrada é separada como veio, com o lead-in que tiver.
- `gain`: ganho comum (≤ 1) aplicado a todos os stems só para nenhum estourar em 24 bits. Divida por ele para recuperar os níveis da separação.
- O `stemhq.json` é gravado por último e registra origem (sha256), hashes do checkpoint/YAML, parâmetros de inferência, GPU, tempos, pico de VRAM e `residualRms` (diferença entre a soma dos stems e a mistura). Uma pasta sem ele é uma separação inacabada.
- stdout traz somente eventos JSON, um por linha: `stage` (`decode`, `load_model`, `separate`, `write`...), `progress` (`fraction`, quando a biblioteca informar), `done` e `error` (`code`, `message`). Logs e tracebacks vão para stderr.
- Códigos de saída: `0` ok, `1` falha, `2` uso incorreto, `3` ambiente não preparado.

`AUTOCHART_STEMHQ_FAKE=1` troca a rede por uma divisão fixa da mistura. Serve para testes sem GPU, torch ou modelo (só exige `numpy` e `soundfile`).

## Licenças

O código do `audio-separator` é MIT. Os pesos do BS-RoFormer SW ([jarredou/BS-ROFO-SW-Fixed](https://huggingface.co/jarredou/BS-ROFO-SW-Fixed)) têm termos próprios: confira antes de redistribuir. `models/` e `.venv/` não vão para o git.
