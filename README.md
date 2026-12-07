# Consulta de preços do Varejo Fácil

Aplicação local, somente leitura no Varejo Fácil, para consultar produto e preços pelo EAN e imprimir a etiqueta de preço na Elgin L42 Pro. Ela usa a API do Varejo Fácil:

1. `GET /api/v1/produto/codigos-auxiliares` para localizar o produto pelo EAN.
2. `GET /api/v1/produto/produtos/{id}` para obter a descrição.
3. `GET /api/v1/produto/produtos/{id}/precos` para consultar o preço da loja configurada.

## Requisitos

- Node.js 20 ou superior.
- Uma conta do Varejo Fácil que possa autenticar na API e tenha permissão de leitura de produtos e preços. Prefira uma conta de serviço somente leitura.
- Acesso à internet e ao domínio do seu sistema Varejo Fácil.

## Executar

No Terminal, dentro desta pasta:

```sh
npm start
```

Abra `http://127.0.0.1:4173`. Faça login com a conta de API na própria página e consulte o EAN. O usuário e a senha não são gravados em arquivo nem enviados ao navegador depois do login; os tokens/sessão ficam apenas na memória do processo e são descartados ao fechar ou reiniciar o servidor.

Por padrão, a aplicação usa o sistema `https://supermercadocarnaubais.varejofacil.com/api` e a loja `1` (CDB SUPERMERCADO). Se precisar alterar isso, defina `VAREJO_API_BASE_URL` e `VAREJO_STORE_ID` no ambiente antes de iniciar.

O servidor escuta somente em `127.0.0.1`, portanto não fica acessível pela rede local. Esta versão não publica dados nem credenciais em outro serviço.

## Preços exibidos

Todos vêm do cadastro de preços da loja (`GET /v1/produto/produtos/{id}/precos`), sem arredondar nem calcular nada:

| Na tela | Campo no Varejo Fácil | Quando aparece |
| --- | --- | --- |
| Varejo | `precoVenda1` | sempre |
| Atacado + "a partir de N" | `precoVenda2` e `quantidadeMinimaPreco2` | quando os dois estão cadastrados e o preço 2 é menor que o de varejo |
| Oferta | `precoOferta1` | quando é maior que zero (promoção ativa) |

Se houver oferta no preço de atacado (`precoOferta2`), ela aparece como observação no cartão do atacado.

## Etiquetas de preço (Elgin L42 Pro)

Depois de consultar um produto, a tela mostra a prévia da etiqueta e o botão **Imprimir Preço**. O modelo é escolhido sozinho:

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
