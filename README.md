# Consulta de preços do Varejo Fácil

Aplicação local, somente leitura, para consultar produto e preço pelo EAN. Ela usa a API do Varejo Fácil:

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
