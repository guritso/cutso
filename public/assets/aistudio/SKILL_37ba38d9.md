---
name: "anti-slop-ui"
description: "Use ao criar, redesenhar ou revisar qualquer UI (site, landing, app, dashboard, componente) para evitar visual genérico de IA, mesmo sem o pedido citar \"slop\"."
---

# Anti-slop UI

Slop é decisão que ninguém tomou: o padrão que sai quando falta contexto. O teste para qualquer escolha visual é "consigo explicar por que ESTE produto faz isso?". Se sim, fica. Se não, sai. Gradiente de marca, emoji num produto brincalhão ou vidro num único painel flutuante podem ser escolhas legítimas.

## 1. Antes de desenhar

- Se o projeto já existe, leia tokens, componentes e outra tela, e siga o que há.
- Anote em 6 linhas: usuário e tarefa principal; 1 cor de destaque; 1 família de cinzas (quente OU frio); escala de raios (ex.: botão pill, card 16px, input 8px); 1 conjunto de ícones; fontes e escala de tipos.
- Se houver decisão de layout em aberto, olhe produtos reais do mesmo tipo em vez de inventar de memória.
- Salve as regras no repositório (DESIGN.md ou instruções do agente).

## 2. Ao construir

- Mostre o produto real (tela, dado, fluxo) em vez de ilustração abstrata ou cards de "features".
- Título curto que diz o que é; uma linha de apoio; uma ação principal.
- Conteúdo específico e plausível, sem lorem ipsum. Nunca invente métricas, depoimentos ou logos de clientes.
- Um rótulo por ação no produto inteiro, e o rótulo diz o que acontece no clique (se leva a pagamento, deixe claro).
- Faça os estados: carregando (no formato do layout final), vazio, erro com tentar de novo, offline, entrada inválida, sucesso.
- Nenhum botão sem função.

## 3. Contagem de slop (meta: 1 destaque, zero no resto)

| Sinal | Correção |
|---|---|
| Gradiente roxo/índigo sem motivo de marca | cor chapada da marca |
| Blur/vidro em todo card | só onde há sobreposição real |
| Várias cores de destaque | uma, para ações primárias |
| Cinzas quentes e frios misturados | uma família |
| Raios fora da escala | ajustar à escala |
| Emoji ou sparkle como ícone | conjunto de ícones único |
| "Começar", "Iniciar", "Vamos lá" para a mesma ação | um rótulo |
| Só o caminho feliz | construir os estados |

## 4. Revisão na tela renderizada

Ler código não é revisar. Abra a página em desktop e em largura de celular e marque cada item como passou, falhou ou não verificado:

1. O usuário acha a próxima ação sem abrir painéis irrelevantes?
2. Os estados são distinguíveis sem cor?
3. Dá para se recuperar de um erro sem perder o que foi preenchido?
4. Tudo funciona só com teclado, com foco visível e texto ampliado?
5. Parece o mesmo produto que as outras telas?

Execute a tarefa principal e um caminho de erro. Não dê nota estética: relate evidências.

## 5. Corrigir, nesta ordem

Tarefas quebradas, acessibilidade e estados enganosos primeiro; depois valores fora das regras; depois remover decoração sem função. Reverifique o que mudou.

## Entrega

Informe rota, largura, estados testados, contagem de slop, o que falhou e o que não foi verificado.