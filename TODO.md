- corrigir os problemas de build incluindo SW no bundle (download na interface como os demais modelos e conversão para ONNX)
- analisar saída e separação das faixas com Demucs. Testar sobre possível mesma qualidade de saída do SW, mas com implementação e suporte ONNX. Demucs já foi usado antes com fretformer 2 pelo autor principal do projeto.
- incluir piano? 
- possibilidade de escolher outra faixa de áudio para gerar a chart (ex.: usar piano para gerar guitarra em músicas mais simples ou mesmo combinar espectros)
- permitir subir seus próprios stems separados
- ampliar a configuração de parametro das músicas (autor, dificuldades, etc.)
- aprimorar o karaokê com uma inspeção de palavras entre a chart vocal gerada e a letra informada
- geração automática de lista de músicas com 'algoritmo de escolha da melhor música'. a ideia é permitir gerar várias rodadas de cada música (pode incluir a troca de modelos) e escolher com métricas a melhor geração dentre elas. Atualmente, apenas a primeira geração é usada e necessita de revisão. pode ser uma boa estratégia gerar, por exemplo, 3 músicas e escolher com métricas a melhor. O tempo de geração aumenta em N*qtde, mas se a fila é executada em tempo ocioso e a chart esperada é 'ready to use' sem revisão, este cenário pode ajudar trazendo resultados mais otimistas (vale o estudo e testes para verificar. diferente do esperado, o resultado pode não valer a pena como descobrimos em usar SW na guitar e drums)

## Vocal: idioma, letra de referência e alinhamento

- O idioma explicitamente selecionado deve influenciar efetivamente o texto final, a divisão silábica e o encaixe das sílabas nas notas; não deve servir apenas como contexto para o modelo. O modo de idioma adivinhado pode manter o comportamento atual.
- A letra fornecida é a referência concreta e deve ter precedência sobre o texto produzido pelo modelo. Conferir e corrigir a saída contra essa referência, preservando grafia, acentos e palavras, em vez de apenas usá-la no prompt.
- Corrigir casos observados como `tristtes` → `triste`, `sonno` → `sonho`, `trabajo` → `trabalho` e `esto` → `isto`, quando a letra de referência trouxer essas palavras. Não permitir que o modelo substitua o português por palavras de outro idioma nesses trechos.
- Revisar a divisão silábica conforme o idioma escolhido: por exemplo, `ba-nho`, `tris-te`, `so-nho` e `tra-ba-lho`; evitar divisões como `ban-ho` e `trist-e`. Distinguir sílabas de continuações de uma sílaba cantada em várias notas.
- Aproveitar os tempos e encaixes disponíveis na letra fornecida, inclusive LRCLIB/LRC, para refinar a saída do modelo e ancorar o alinhamento. Preservar e usar essa informação temporal com a granularidade que a fonte realmente fornecer (linha, palavra ou sílaba).
- O alinhamento final deve considerar a letra corrigida e suas âncoras temporais, não somente reposicionar o texto que o próprio modelo escreveu. Tratar repetições, omissões e diferenças da gravação, sinalizando correspondências incertas para revisão.
- Contexto técnico observado: atualmente o idioma explícito `pt` chega ao modelo como `Portuguese`, mas não restringe o texto gerado; o match com a letra acompanha o avanço pelas linhas sem corrigir palavras; o alinhador usa as linhas produzidas pelo modelo; o separador silábico do editor não é aplicado como revisão automática da geração vocal.

### Andamento (23/12/2026)

- **Feito: 1. divisão silábica e 2. correção pela letra** (`shared/syllables.js`, `shared/lyricFix.js`, chamadas no fim de `vocalLm.mjs`). Tempos e alturas não mudam, só as letras. Palavra incerta fica como foi ouvida, com a marca de palpite do editor.
  - Em 15 takes salvos (SW), sobre cópias em memória: 115 palavras corrigidas, 141 recortadas, 20 marcadas para revisão; nenhuma correção errada na conferência manual.
  - Geração real com Melsplit (Não Pegue Esse Avião), código antigo x novo: 483 notas com tempo e altura idênticos.
  - Takes já existentes: botão **Corrigir palavras** na aba Editar dos vocais (`checkWords` em `src/lib/chart/lyrics.js`). Cria uma cópia "Edit N" e pode ser desfeito. Nos 31 takes salvos, só leitura: 197 palavras corrigidas, 255 recortadas, 33 marcadas; nenhuma nota movida.
- **Feito: 3. sincronia** (`missingSyllables` em `vocalAlign.mjs`): sílabas que o modelo escreveu nas linhas mas não pôs em nota alguma (`co-ra-+` → coração) voltam para as notas sustentadas, onde o alinhador as ouve. Só para takes novos.
  - 6 músicas com Melsplit, mesmos trechos, antes e depois: palavras iguais à letra subiram em 4 e não caíram em nenhuma (1484 → 1490 de 1532); duvidosas 9 → 5.
  - Medido e descartado: mover o início das notas para os tempos do alinhador (erro mediano de ~40 ms, contra ~17 ms do próprio modelo) e alinhar pelas linhas já corrigidas (sem ganho: 25 → 21, 38 → 39 e 34 → 34 sílabas fora do lugar em três músicas).
  - Resta: `so-zin` em Hoje à Noite, marcado como palpite.
- **Avaliada e não implementada: 4. LRC como âncora** (23/12/2026, só leitura, 13 músicas com letra temporizada e take gerado).
  - Em 3 das 13 o LRC é de outra gravação (só 19% a 72% dos versos a até 1 s do desvio mediano): ancorar neles pioraria.
  - Nas 10 coerentes, o take já concorda com o LRC (na maioria, 90% dos versos a até ~0,3 s do desvio da música). O tempo por linha do LRC é menos preciso que o início das notas do modelo.
  - 59 versos têm menos da metade das palavras no take, mas quase todos são fala de show, trecho sem voz ou letra diferente da gravação. Casos com voz e quase sem notas: final de Hoje à Noite (202 s e 206 s), "I love you" em Beijos (173 s) e falas em Não Sou de Ninguém (157 s e 159 s).
  - Se voltar ao assunto: listar no editor os versos da letra que o take não tem, com o tempo provável, sem criar notas sozinho.
- **Pendente: 5. exportação menor e melhor** (ver abaixo).

## Exportação: OGG na web e Demucs

- **5a feito** (`src/web/gameAudio.js`): a web grava Opus em Ogg a 160 kbps, ~9x menor que o WAV (de ~36 MB para ~4 MB por stem numa música de 3:25), com WAV de reserva onde o navegador não codifica. Alinhamento exato na reabertura e nas bibliotecas de áudio do Clone Hero e do YARG instalados. Teste: `npm run test:web-export-audio`. Falta tocar um export nos jogos.
- Medido no código: o desktop já exporta os stems em OGG Vorbis, com qualquer separação (`electron/stemExport.cjs`). Só a web gravava WAV (`src/web/cloneHeroExport.js`), porque lá não há FFmpeg.
- O tamanho vem do formato, não do Melsplit: Demucs em WAV ocuparia o mesmo. São dois itens independentes:
  - **5a. Web em formato comprimido**: feito (acima).
  - **5b. Demucs como fonte dos stems exportados**: medido e ouvido em 23/12/2026.
    - Teste cego (4 músicas, 16 comparações): SW preferido ou empatado em quase todas. Demucs x Melsplit: 10 a 1, com 5 empates. Só nas faixas "sem o instrumento", que é o que se ouve ao errar: 3 a 1, com 4 empates; o ganho aparece em voz e bateria, pouco na guitarra.
    - 14 músicas de Rock Band/Guitar Hero com as faixas originais separadas, 40 s de cada, mistura = soma das faixas. SDR médio em dB (maior = mais perto do original), Melsplit / Demucs 6s / SW: guitarra 2,8 / 3,4 / 5,3; baixo 3,1 / 5,8 / 7,5; bateria 4,8 / 6,8 / 8,9; voz 5,9 / 7,1 / 9,4; todas 4,2 / 5,8 / 7,8. Demucs vence o Melsplit em 48 de 54 stems.
    - Guitarra é o ponto fraco: ganho mediano de 0,7 dB, e vazamento dos outros instrumentos igual ao do Melsplit.
    - Custo: grafo de 110 MB (o do Fretformer 2, MIT, já em ONNX); 40 s de áudio em ~2 s na GPU e ~17 s na CPU.
    - Descartado: trocar a máscara do Melsplit (raiz da proporção de potência) por Wiener. SDR igual, só ~1 dB a menos de vazamento.
    - O branch `feat-demucs-split-audio-test` tem conflitos com a main e usa o Demucs também na geração; para a exportação basta uma parte dele.

## Editor vocal: excluir trecho sem deslocar a letra

- **Feito** (`deleteWithWords` em `src/lib/chart/lyrics.js`): Del, o botão e o clique direito removem as notas com suas palavras; nenhuma outra nota muda de tempo, altura ou sílaba. Palavra cortada ao meio perde o hífen solto; deslize que ficou sem sílaba fica vazio, para revisão. **Shift+Del** mantém o comportamento antigo (palavras passam adiante). Para recompor a sustentação, arrastar o fim da nota sobre o espaço livre não move palavras. O texto abaixo é o relato original.

- Caso relatado: o modelo intercala o coral/segunda voz em uma nota sustentada da voz principal. Exemplo: a voz principal canta “Se a lenda dessa paixão” sustentando o final, enquanto o coral canta “faz sorrir ou faz chorar”; o resultado corta a sustentação e coloca palavras do coral nesse intervalo.
- Ao selecionar e excluir esse coral, a expectativa é remover as notas selecionadas junto com suas palavras, preservando os tempos, as palavras e a sincronia de todas as notas restantes. As palavras excluídas não devem reaparecer nas notas seguintes nem se acumular/duplicar adiante.
- Comportamento confirmado no código: Delete/Backspace e o botão de excluir chamam `removeNotes` com `withWords: false`; `deleteNote` preserva o texto das notas removidas, transferindo-o para outras notas e podendo empurrar a letra até a próxima frase. O deslocamento é do texto entre notas, não uma movimentação temporal de todas as notas.
- A exclusão comum deve atender à remoção completa do trecho indesejado. Se a operação de remover notas preservando e redistribuindo palavras continuar disponível, precisa ser uma ação distinta e claramente identificada na interface.
- A restauração da sustentação da voz principal é uma necessidade separada: apagar o coral não reconstrói automaticamente a duração ou as notas que o modelo já cortou. Permitir recompor esse trecho sem redistribuir a letra posterior.
- Conferir seleção múltipla, exclusão no meio/final de frase e entre frases, preservação dos tempos e palavras das notas não selecionadas e desfazer/refazer. Hoje o recorte com Ctrl+X já usa `withWords: true`, removendo notas e palavras juntas.

## Duetos: dividir os vocais por cantor (H1–H3)

- Objetivo: pular o passo manual (gerar a voz > duplicar > apagar um cantor > apagar o outro > atribuir cada Hx). Duetos com vozes que se alternam são mais comuns que harmonias de coro.
- **Primeira tentativa (descartada, 23/12/2026)**: separar voz principal × backing (BS-RoFormer Karaoke) e gerar H2/H3 do backing com o modelo vocal + Basic Pitch. Num dueto que se alterna (Hoje à Noite, Calcinha Preta) os dois cantores são "voz principal": H1 saiu igual ao V (331 notas) e o take de backing era vazamento da voz principal (114 de 137 notas em cima do V). Revertida (commits 6a979ce e aab1c8c ficam no histórico; o resto nunca foi commitado).
- **Como funciona agora**: identificação de cantor (diarização), a ideia original.
  - O comando `split-singers` do engine (`engine/lib/onnx/singerSplit.mjs`) ouve cada frase do take no vocal da música (stem vocal do SW, ou a máscara vocal do Melsplit) com o WeSpeaker ResNet34-LM (componente `speaker-embed-1`, pacote `singer-split`, 26,5 MB, CC BY 4.0, do repositório Wespeaker no Hugging Face, revisão fixada) e agrupa as frases em 2 ou 3 cantores por agrupamento espectral. Frase entre os cantores (cantada junto, vinheta falada) vai para todos.
  - A divisão cria um take por cantor (`shared/duet.js`), "<take> · Cantor N", cada um só com as linhas daquele cantor (as cantadas juntas vão em todos), agrupados no deck à parte do take de origem. Cantor 1 vai para H1, Cantor 2 para H2, Cantor 3 para H3; o V mantém o take inteiro. (A primeira versão punha tudo num take "Dueto" com linhas harm1–harm3: não dava para ver cada cantor isolado. Trocada em 23/12/2026.)
  - Interface: campo **Cantores** (Solo / Dueto / 3 cantores) no console de Vocals e nas configurações de Vocals da fila da Library (mesma escolha, `src/data/duet.js`); com Dueto, o take é dividido logo depois da geração (alguns segundos). Na aba Edit dos vocais, o cartão **Cantores** divide qualquer take e, no take de um cantor, passa a linha para outro cantor ou para todos (sai dos takes não escolhidos e entra nos escolhidos). Settings > Modelos > Vocals: linha "Divisão de cantores" (baixar/remover).
  - Fila: run de um projeto substitui H1–H3 (como na página); run do painel só preenche se H1–H3 estiverem vazias; música revisada só ganha o take.
- **Resultado em Hoje à Noite**: as 37 frases saíram com o cantor certo (verso masculino, refrão feminino, ponte masculina mesmo na nota 73, "Como deixá-lo sozinho?" feminino na nota 60); só as vinhetas faladas ficam incertas e vão para os dois. Igual com SW e com Melsplit (este marca 1 frase a mais para os dois). ~3 s com a separação em cache.
- Pendente:
  - Testar timbres parecidos (dois cantores do mesmo gênero) e trios.
  - Testar numa música de Rock Band importada com HARM1–3 reais (gabarito).
  - Takes de cantor feitos de um take com lead-in: conferir no app.

## Separador para gerar a voz: comparação (2026-12-23)

15 músicas com chart vocal oficial (9 em inglês, 5 em espanhol, 1 em português), Vocals Large, letra oficial, mesma grade de tempo, uma geração por música. Pontuação F1 média de 0 a 100 contra a chart oficial; entre colchetes, a diferença para o Melsplit com intervalo de 95%.

| Separador | Notas (±50 ms) | Altura certa | Palavras (±100 ms) | SDR da voz (dB) |
|---|---|---|---|---|
| Melsplit | 85,9 | 64,6 | 86,8 | não medido aqui |
| Demucs 6s | 85,9 [-0,9; +0,9] | 64,3 [-1,3; +0,8] | 87,4 [-0,5; +1,8] | 7,0 |
| Mel-Band RoFormer (Kimberley Jensen, MIT) | 86,7 [+0,2; +1,5] | 65,1 [-0,4; +1,4] | 88,3 [-0,9; +4,4] | 8,4 |
| SW | 86,8 [+0,4; +1,5] | 65,8 [+0,2; +2,4] | 89,3 [+0,8; +4,8] | 8,4 |
| Voz original (teto) | 86,6 [-0,2; +1,7] | 64,9 [-0,8; +1,5] | 88,9 [-0,5; +5,6] | - |

- Nem a voz original passa muito do Melsplit: a separação não é o gargalo da chart vocal.
- Demucs não ajuda a gerar voz. Mel-Band empata com o SW na qualidade do áudio; na chart, ganho pequeno.
- Mel-Band: checkpoint de 913 MB, 2,3 GB de VRAM. Teste com a voz dele e o resto do Melsplit.
- Limites: o modelo vocal pode ter sido treinado com parte dessas músicas; só uma em português; charts oficiais são interpretações.
- SW fora de PRs: pesos sem licença e de autoria desconhecida (jarredou só republicou o arquivo).

## Altura das notas da voz: análise dos erros (2026-12-23)

Mesmas 15 músicas, takes do Melsplit; só notas pareadas com a chart oficial (±50 ms), oitava ignorada.

- 75% das notas pareadas têm a altura certa: 86% nas longas (>350 ms), 81% nas médias, 68% nas curtas (<150 ms). Outros separadores dão o mesmo (SW 76%, voz original 75%).
- Erros mais comuns: 1 ou 2 semitons para cima ou para baixo (cerca de 15% das notas), sem tendência de lado. Oitava trocada em 8%.
- Nas notas erradas com voz mensurável, a frequência cantada fica do lado da chart oficial em 81% e do lado do modelo em 9%.
- Protótipo (fora do projeto): medir a frequência (pYIN) e trocar a altura só quando a voz é firme e está em outro semitom.
  - Voz original e tempos oficiais (condição ideal): 75% -> 82%.
  - Voz do Melsplit e tempos do modelo (condição real, ajuste escolhido sem ver a música testada): 75,3% -> 77,8%; 308 notas corrigidas, 174 estragadas; 9 músicas sobem, 3 descem.
  - Pior caso: "Oye Mi Amor" (93% -> 89%). Hipótese não verificada: coro/harmonia na mesma faixa.
- Falta: medir com a voz do SW, juntar evidência do modelo (probabilidade de cada altura) e o tom da música antes de trocar.

### Combinar dúvida do modelo, voz medida e tom (2026-12-23)

Mesmas 15 músicas, alturas certas entre as notas pareadas, ajustes escolhidos sem ver a música testada. Tudo fora do projeto.

| Correção | Melsplit (75,3% antes) | SW (75,7% antes) |
|---|---|---|
| dúvida + voz | 77,8% (252 corrigidas, 115 estragadas) | 77,7% (225 / 118) |
| dúvida + tom, sem medir a voz | 75,8% (54 / 26) | 75,8% (66 / 64) |
| **as três** | **79,3% (326 / 108, 3,0:1)** | **79,3% (343 / 150, 2,3:1)** |

- Critério combinado antes do teste: 3 corrigidas por estragada e nenhuma queda relevante. Melsplit fica no limite (pior: "Oye Mi Amor" -1,5 ponto); SW não passa (2,3:1; "Oye Mi Amor" -4,2).
- Certeza do modelo prevê o acerto: acima de 90% de certeza, 85% certas; abaixo disso (21% das notas), cerca de metade. Esse grupo concentra quase metade dos erros.
- A altura certa está entre as 3 mais prováveis do modelo (ou é a escrita) em 93% das notas.
- A suspeita de harmonia não se confirmou em "Oye Mi Amor": das 11 a 13 notas estragadas, no máximo 1 estava na altura de outra voz. Em "Centuries", sim (7 de 10 a 8 de 13).
- Para levar ao app: guardar as probabilidades de altura no take (só takes novos) e portar o medidor de frequência (pYIN) para JavaScript.


## Alturas para revisar no editor vocal (feito, falta uso real)

- [x] Takes novos marcam as notas cuja altura o modelo escreveu com menos de 90% de certeza (contorno tracejado e cartão "Alturas para revisar"). As notas geradas não mudam.
- Conferido contra a chart oficial (notas pareadas): Tempo Perdido 45 de 268 marcadas (certas: 28/36 marcadas, 183/191 sem marca); Before He Cheats 150 de 422 (46/103 e 140/211).
- [ ] Parte 2, só se as marcas forem úteis: sugerir a altura pela voz e pelo tom da música (exige um medidor de frequência em JS).

## Queda abrupta de altura num deslize (corrigido no motor)

- [x] Nota falada sem sílaba virava deslize com altura 0 (defeito do projeto original, `vocalLm.mjs`, `settleTextless`). Agora ela sai. Conferido em "ALVEJANTE", Melsplit: 546 -> 545 notas, o resto idêntico. Bom candidato a uma PR pequena, separada.
- Takes já salvos com notas assim: "Hoje Á Noite" 0:30, "Lábios Divididos" 1:54, "Porque Não Vê" 2:59. Selecionar a nota e apertar Del.

## Correção de trechos na oitava errada (botão "Corrigir oitavas" no editor vocal)

- Regra: 4+ notas seguidas com a voz medida (pYIN, voz do Melsplit) uma oitava fora -> mover o trecho. 15 músicas com chart oficial, takes Melsplit e SW já gerados.
- Sem trava, fora Tempo Perdido: +121 / -31. Todos os estragos são notas abaixadas (Centuries, Gotas de Agua Dulce). Em Tempo Perdido a chart oficial está uma oitava acima da voz gravada, então ela não serve de gabarito de oitava.
- Só com trava de salto (corrigir apenas se diminui o salto com as vizinhas): +47 / 0, mas não pega o caso de "ALVEJANTE".
- **Subir livremente, abaixar só com a trava, mínimo 4 notas:** Melsplit +36 / 0, SW +36 / 0; "ALVEJANTE" SW #2 vai de 61% para 77% de notas na altura da voz. A regra foi escolhida olhando estas mesmas músicas, falta confirmar em músicas novas. Script: `octup.py` (pasta temporária).
- **Confirmação em 10 músicas novas, sorteadas (Melsplit, regra sem alterações):** 0 estragadas em 3.104 notas, mas também 0 corrigidas. As 122 em oitava diferente da chart são trechos curtos, ficaram sem medida da voz ou pediam para abaixar (Nickelback, Justin Moore, The Clash).
- [x] Botão: comando `voice-pitch` do motor, 6 s por música com a separação em cache. Só desktop.
- [ ] Automático na geração: não, até haver mais uso real.
