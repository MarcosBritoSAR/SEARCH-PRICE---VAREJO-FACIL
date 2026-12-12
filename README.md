# Busca Preço (Varejo Fácil)

Aplicação local, somente leitura no Varejo Fácil, para consultar produto e preços pelo EAN, imprimir a etiqueta de preço na Elgin L42 Pro e controlar a impressão em lote das etiquetas dos produtos que tiveram o preço alterado. Ela usa a API do Varejo Fácil:

1. `GET /api/v1/produto/codigos-auxiliares` para localizar o produto pelo EAN.
2. `GET /api/v1/produto/produtos/{id}` para obter a descrição.
3. `GET /api/v1/produto/produtos/{id}/precos` para consultar o preço da loja configurada.
4. `GET /api/v1/produto/precos` (filtrado pela data do último reajuste) para o módulo de preços alterados.
5. `GET /api/v1/produto/secoes` (e grupos/subgrupos), `GET /api/v1/produto/produtos?q=secaoId==…` e `GET /api/v1/estoque/saldos` para a impressão em lote por seção, só com estoque positivo.

## Requisitos

- Node.js 22.13 ou superior (o banco SQLite do módulo de etiquetas vem embutido no Node a partir dessa versão; não precisa instalar nada). Com Node mais antigo, a consulta funciona, mas o módulo de etiquetas fica desligado.
- Uma conta do Varejo Fácil que possa autenticar na API e tenha permissão de leitura de produtos e preços. Prefira uma conta de serviço somente leitura.
- Acesso à internet e ao domínio do seu sistema Varejo Fácil.

## Executar

No Terminal, dentro desta pasta:

```sh
npm start
```

Abra `http://127.0.0.1:4173`. Faça login com a conta de API na própria página e consulte o EAN. O usuário e a senha não são gravados em arquivo nem enviados ao navegador depois do login; os tokens/sessão ficam apenas na memória do processo e são descartados ao fechar ou reiniciar o servidor.

Por padrão, a aplicação usa o sistema `https://supermercadocarnaubais.varejofacil.com/api` e a loja `1` (CDB SUPERMERCADO). Se precisar alterar isso, defina `VAREJO_API_BASE_URL` e `VAREJO_STORE_ID` no ambiente antes de iniciar.

Por padrão, o servidor escuta somente em `127.0.0.1` (só este computador). Com `HOST=0.0.0.0`, ele abre também uma porta https (`HTTPS_PORT`, padrão 4443) para a câmera do celular, criando um certificado próprio na pasta `dados/certificado` (no Mac/Linux com o `openssl`; no Windows pelo PowerShell, sem instalar nada). No Windows, na primeira vez que o servidor abrir para a rede, o Firewall pergunta se o Node.js pode se comunicar: marque **Redes privadas** e clique em **Permitir**. **Defina `ACESSO_PIN`**: sem ele, qualquer aparelho no Wi-Fi da loja (inclusive de clientes) consegue imprimir e limpar filas. O computador do servidor nunca pede PIN. Para abrir o Busca Preço e o módulo de etiquetas a partir de outros computadores da loja, defina `HOST=0.0.0.0` no `.env` e acesse `http://<ip-deste-computador>:4173`. Todos usam o mesmo banco, que fica neste computador. Esta versão não publica dados nem credenciais em outro serviço.

## Preços exibidos

Todos vêm do cadastro de preços da loja (`GET /v1/produto/produtos/{id}/precos`), sem arredondar nem calcular nada:

| Na tela | Campo no Varejo Fácil | Quando aparece |
| --- | --- | --- |
| Varejo | `precoVenda1` | sempre |
| Atacado + "a partir de N" | `precoVenda2` e `quantidadeMinimaPreco2` | quando os dois estão cadastrados e o preço 2 é menor que o de varejo |
| Oferta | `precoOferta1` | quando é maior que zero (promoção ativa) |

Se houver oferta no preço de atacado (`precoOferta2`), ela aparece como observação no cartão do atacado.

## Tela de consulta

- Título **BUSCA PREÇO** em destaque, campo do código, produto e preços sempre na tela, sem rolagem.
- Dois padrões de tela, trocados pelo botão discreto **14″ / 19″** no canto superior direito:
  - **Compacto (14″)**: pensado para 1366 x 768 e 1280 x 720.
  - **Ampliado (19″)**: pensado para 1440 x 900, 1600 x 900 e 1280 x 1024.
  Na primeira vez, o sistema sugere o padrão pela resolução do monitor. A escolha fica salva em cada computador. Os tamanhos também se ajustam à largura e à altura reais da janela, e em telas mais quadradas (5:4, 4:3) a oferta vai para cima, ocupando a largura toda.
- Botão pequeno **Imprimir** ao lado do código do produto: imprime direto, sem prévia, uma etiqueta no modelo certo.
- Botões **Preços alterados ↗** e **Impressão em lote ↗**: abrem o módulo de etiquetas em outra aba.

## Módulo de etiquetas (`/etiquetas`)

Quatro abas. As três primeiras separam os produtos nas mesmas duas filas (Fila 1 · Varejo, Fila 2 · Varejo + atacado), com caixas de seleção para imprimir tudo ou só parte, e bloqueiam preço zerado:

| Aba | Para quê | De onde vêm os produtos |
| --- | --- | --- |
| Preços alterados | Dia a dia: etiquetas do que mudou de preço | Último reajuste do preço 1 ou 2 no período |
| Impressão em lote por seção | Mutirão para trocar etiquetas antigas, uma seção por vez | Produtos da seção (e, se escolher, do grupo e subgrupo) **com estoque positivo** na loja |
| Escaneamento (celular) | Conferência na gôndola: o repositor escaneia o que está errado | Códigos lidos pela câmera do celular, ao vivo |
| Fila de controle | Ver o que já foi impresso e, se precisar, limpar | — |

### Impressão em lote por seção

1. Escolha a seção; grupo e subgrupo são opcionais. Clique em **Buscar produtos**.
2. O sistema lista os produtos da seção no Varejo Fácil, consulta o saldo de estoque da loja (somando todos os locais de estoque) e só mantém quem tem saldo **maior que zero**. Quem está sem estoque aparece só na contagem "sem estoque (fora)".
3. Os produtos vão para as filas de varejo e de atacado. Etiquetas já impressas com o preço atual ficam de fora; marque **Reimprimir também os já impressos** para incluí-las (útil no mutirão, quando a etiqueta da gôndola está velha mesmo).
4. Use as caixas de seleção para imprimir em partes (por exemplo, um rolo por vez).

### Escaneamento pelo celular

1. Deixe o sistema aberto para a rede (`HOST=0.0.0.0` no `.env`) e defina um PIN (`ACESSO_PIN=1234`).
2. No celular, no Wi-Fi da loja, abra o endereço que aparece na aba **Escaneamento**, como `https://192.168.0.10:4443/coletor`. Na primeira vez o navegador avisa que a conexão "não é particular" (o certificado é do próprio Busca Preço): toque em **Avançado → Continuar** e digite o PIN.
3. Informe seu nome e aponte a câmera para os códigos de barras. Cada leitura bipa, vibra e mostra o produto e os preços; produto com preço zerado ou código não cadastrado aparece em vermelho. Também dá para digitar o código ou fotografar.
4. Toque em **Enviar para impressão**. Vários celulares podem coletar ao mesmo tempo; no computador, a aba Escaneamento mostra quem está coletando e o que entrou, atualizando sozinha.
5. No computador, imprima a fila de varejo e a de atacado. Produto lido por duas pessoas vira uma etiqueta só. Produtos escaneados são impressos mesmo que já tenham saído antes (quem escaneou viu que a etiqueta da gôndola está errada). **Descartar escaneados** limpa a fila do escaneamento sem mexer na fila de controle.

Câmera: no Android (Chrome) o leitor é o do próprio navegador; no iPhone (Safari), o Busca Preço usa um leitor próprio de EAN-13/EAN-8. O código só é aceito com dígito verificador válido.

## Preços alterados

Para os repositores imprimirem em lote as etiquetas dos produtos que mudaram de preço.

1. Escolha o período (data inicial e final; atalhos Hoje, Ontem e Últimos 7 dias) e clique em **Atualizar consulta**.
2. O sistema busca no Varejo Fácil os preços da loja cujo **último reajuste do preço 1 (varejo) ou do preço 2 (atacado)** caiu no período e separa em duas filas:
   - **Fila 1 · Varejo**: só preço de varejo → etiqueta de varejo.
   - **Fila 2 · Varejo + atacado**: com preço de atacado → etiqueta de atacado (mostra a quantidade mínima).
3. Cada fila tem seu botão **Imprimir N etiquetas**, que imprime só os pendentes daquela fila. Na hora de imprimir, os preços são consultados de novo; a etiqueta sai com o preço vigente.
4. O que foi impresso vai para a **fila de controle** e não é impresso de novo. Se o produto mudar de preço outra vez, ele volta como pendente.

### Regras de segurança da impressão

- **Preço zerado, negativo ou ausente nunca é impresso.** Esses produtos aparecem à parte como bloqueados, e a própria rotina de impressão (lote e individual) recusa o produto, mesmo que ele seja enviado.
- Um produto só é registrado como impresso **depois** que a impressora (ou a fila do sistema) aceitou os dados. Se a impressora falhar, nada é marcado.
- Clique duplo, dois computadores ao mesmo tempo ou pedido repetido não imprimem em dobro: só uma impressão roda por vez e cada pedido tem um identificador único.
- A impressão individual da tela de consulta também entra na fila de controle.

### O que fica no banco (`dados/busca-preco.sqlite`)

| Tabela | Conteúdo |
| --- | --- |
| `historico_precos` | Cada versão de preço vista de cada produto (varejo, oferta, atacado, quantidade mínima, datas de reajuste) e quando foi vista. Nunca é apagada. Mostra quando e quantas vezes o preço mudou (botão "N×" na lista). |
| `etiquetas_impressas` | Fila de controle: qual versão de qual produto já foi impressa, quando e em qual lote. |
| `lotes_impressao` | Cada envio para a impressora, com status (enviando, concluído, falhou, interrompido) e origem (consulta, preços alterados, seção, escaneamento). |
| `coletas` e `coleta_itens` | Cada coleta feita pelo celular (quem, quando) e os códigos lidos, com a situação de cada um (na fila, impresso, descartado, não encontrado). |

"Pendentes" não é guardado: é calculado na hora (produtos do período cuja versão de preço ainda não está na fila de controle).

**Limpar fila de impressão** (aba Fila de controle) pede confirmação e só marca os registros como limpos. O histórico de preços e os lotes continuam guardados.

Para mudar o local do banco, use `BANCO_ARQUIVO` no `.env`. Mantenha o banco num disco local: se esta pasta estiver no Google Drive, rode o servidor em **um** computador só (os outros acessam pelo navegador, com `HOST=0.0.0.0`), para o Drive não sincronizar o banco aberto em duas máquinas.

**Limite do Varejo Fácil:** a API guarda só a **data do último reajuste** de cada preço, não a lista de todos os reajustes. Se um produto mudou duas vezes no mesmo período, o Varejo Fácil mostra só o preço atual, e é ele que vai na etiqueta. O histórico de versões é montado por este sistema a cada consulta e impressão, a partir de agora.

## Etiquetas de preço (Elgin L42 Pro)

Na tela de consulta, o botão **Imprimir** imprime direto; no módulo de preços alterados, a impressão é em lote por fila. O modelo é escolhido sozinho:

- **Etiqueta de varejo**, para produto sem atacado: nome, preço de varejo grande, código, EAN e data. Com oferta ativa, mostra a faixa "OFERTA", o preço promocional em destaque e o "de R$" do preço normal.
- **Etiqueta de atacado**, para produto com atacado: nome, preço de varejo (ou a oferta), faixa "ATACADO - A PARTIR DE N UN" e o preço de atacado em destaque.

Ao clicar em imprimir, o servidor consulta o produto de novo no Varejo Fácil e monta a etiqueta com o preço daquele momento.

### Como o sistema fala com a impressora

A L42 Pro reconhece sozinha as linguagens EPL, ZPL, PPLA e PPLB. O sistema manda os comandos em **EPL** (aceito por todos os firmwares da L42 Pro) direto para a impressora, em modo "cru" (RAW), sem passar pelo desenho do driver. ZPL também está disponível (`ETIQUETA_LINGUAGEM=ZPL`), mas só funciona nos firmwares mais novos.

Configure no `.env` conforme a ligação da impressora:

- **Cabo de rede (L42 Pro Full):** `IMPRESSORA_IP=<ip da impressora>`. Não precisa instalar driver. A porta padrão é 9100.
- **USB no Mac:** ligue a impressora, vá em Ajustes do Sistema → Impressoras e Scanners → Adicionar, e escolha a Elgin L42 Pro (se pedir driver, use "Impressora PostScript Genérica"; o sistema não usa o driver). Rode `npm run impressoras`, copie o nome da fila e coloque em `IMPRESSORA_NOME`.
- **USB no Windows:** instale o driver da Elgin L42 Pro e coloque o nome da fila instalada em `IMPRESSORA_NOME` (veja com `npm run impressoras`). O sistema envia os comandos EPL em modo RAW diretamente à fila, sem exigir compartilhamento.

Depois, informe as medidas do rolo em uso (`ETIQUETA_LARGURA_MM`, `ETIQUETA_ALTURA_MM`, `ETIQUETA_ESPACO_MM`; padrão 60 x 40 mm com 3 mm de espaço). Para etiquetas de 11 x 3 cm, use largura `110` e altura `30`. Se a etiqueta sair deslocada ou pulando, calibre o sensor da impressora (utilitário da Elgin, opção "Calibrar sensor de etiquetas").

Para testar sem impressora: `IMPRESSORA_MODO=arquivo` e `IMPRESSORA_ARQUIVO=etiqueta-teste.prn`; os comandos são gravados no arquivo.

## Modo terminal de consulta (sem login na tela)

Para usar como "busca preço" fixo, em que o leitor de código de barras bipa e o preço aparece:

1. Copie `.env.example` para `.env` nesta pasta.
2. Preencha `VAREJO_USERNAME` e `VAREJO_PASSWORD`.
3. Rode `npm start`.

O servidor conecta sozinho ao iniciar. Quando a sessão expira, ele primeiro tenta renovar o token (`/auth/refresh`) e, se não conseguir, faz login de novo. A tela de login fica escondida, e o campo do código é limpo e recebe o foco depois de cada consulta, pronto para o próximo bipe.

Atenção: o `.env` guarda a senha em texto puro. Se esta pasta estiver sincronizada (Google Drive, por exemplo), a senha também vai para a nuvem. Prefira deixar o sistema numa pasta local da máquina do terminal e usar uma conta somente leitura.

## Busca do código de barras

O sistema procura o código como o Varejo Fácil costuma gravar (EAN-13 com zero à esquerda, 14 dígitos). Se não encontrar, tenta o código como foi digitado e sem zeros à esquerda. São aceitos códigos auxiliares do tipo EAN e LITERAL.

## Autenticação

A documentação mostra `POST /auth` com JSON `{ "username": "...", "password": "..." }`, e descreve tokens de acesso/renovação nos endpoints de autenticação. O Swagger não documenta o formato da resposta de sucesso do login; por isso, o aplicativo só aceita uma resposta que forneça token de acesso reconhecido ou cookie de sessão e exibe erro explícito se o formato da conta/API for diferente.

Não coloque senha ou token no código-fonte, em arquivos versionados ou no chat. Se a conta usada hoje no sistema não tiver acesso à API, solicite ao administrador uma conta de API com permissões somente de leitura.

## Testes

```sh
npm test
```
# SEARCH-PRICE---VAREJO-FACIL
