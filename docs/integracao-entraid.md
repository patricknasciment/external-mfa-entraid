# Integrar o laboratório de MFA externo com o Microsoft Entra ID

Este tutorial usa um tenant de teste do Microsoft Entra ID, uma conta de teste e um Cloudflare Quick Tunnel. O Entra valida a senha, solicita o segundo fator e decide se libera o acesso ao aplicativo. O laboratório valida a prova de vida e devolve ao Entra uma resposta OIDC assinada.

## Licença e pré-requisitos

| Cenário | Licença |
| --- | --- |
| Simular o fluxo localmente | Dispensa conta e licença do Entra |
| Exigir MFA para a conta de teste com Acesso Condicional | **Microsoft Entra ID P1** ou superior, atribuída à conta de teste |
| Usar risco de entrada ou de usuário na política | **Microsoft Entra ID P2** ou plano que inclua o ID Protection |

Microsoft 365 Business Premium e Microsoft 365 E3 incluem P1. Microsoft 365 E5 inclui P2. Confira a licença efetivamente atribuída à conta no centro de administração do Microsoft 365. [Licenciamento do Acesso Condicional](https://learn.microsoft.com/en-us/entra/identity/conditional-access/overview#license-requirements) · [Planos com MFA](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-mfa-licensing) · [Atribuição de licenças](https://learn.microsoft.com/en-us/entra/fundamentals/license-users-groups)

- Um tenant organizacional do Entra ID, uma conta de teste com senha e uma aplicação de teste que já use esse tenant para login.
- Permissão para registrar o aplicativo do provedor. Para o método externo, use um **Administrador de Política de Autenticação**. Para conceder consentimento pelo fluxo do método, use pelo menos um **Administrador de Funções com Privilégios**. Para a política, use um **Administrador de Acesso Condicional**. [Papéis para configurar MFA externo](https://learn.microsoft.com/pt-br/entra/identity/authentication/how-to-authentication-external-method-manage#configure-external-mfa-in-the-admin-center) · [Configurar o provedor e exigir MFA](https://learn.microsoft.com/pt-br/entra/identity/authentication/concept-authentication-external-method-provider)
- **Node.js 24+**, **OpenSSL 3**, uma webcam e o executável **cloudflared**. [Instalar cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)

## 1. Preparar a conta e o laboratório

No [centro de administração do Microsoft Entra](https://entra.microsoft.com), crie um grupo de segurança, por exemplo **Piloto MFA facial**, e adicione apenas a conta de teste. Em **Entra ID → Visão geral**, copie a **ID do locatário**. Em **Usuários → Todos os usuários**, abra a conta de teste e copie a **ID do objeto**.

Na raiz do repositório, instale as dependências, gere os arquivos locais de assinatura e baixe os modelos.

```sh
npm ci
npm run setup
npm run setup:liveness
```

Se o PowerShell bloquear o script `npm.ps1`, use `npm.cmd` no lugar de `npm`.

## 2. Iniciar o túnel HTTPS

Em outro terminal, execute o comando e mantenha o processo aberto.

```sh
cloudflared tunnel --url http://127.0.0.1:3443
```

Copie a URL HTTPS `*.trycloudflare.com` exibida. Ela encaminha para o servidor HTTP local, que será iniciado no passo 4. Nos exemplos, substitua `https://mfa-lab.example.com` por essa URL. Ao reiniciar um Quick Tunnel, atualize a URL no `.env`, na URI de redirecionamento do aplicativo e no endpoint de descoberta do método. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

Se usar outro proxy ou túnel, preserve o `Host` público e encaminhe `X-Forwarded-Proto: https`. As rotas do provedor precisam estar acessíveis por HTTPS, incluindo discovery, JWKS, autorização e o desafio de câmera. [Cabeçalhos encaminhados pelo Cloudflare](https://developers.cloudflare.com/fundamentals/reference/http-headers/#x-forwarded-proto)

## 3. Registrar o aplicativo do provedor

1. Abra **Entra ID → Registros de aplicativo → Novo registro**. Use um nome como **Laboratório MFA facial**. Para usar o provedor no próprio tenant de teste, selecione **Contas somente neste diretório organizacional**.
2. Na plataforma **Web**, adicione a URI de redirecionamento `https://mfa-lab.example.com/authorize` com o host do túnel. Ela deve ser igual ao `authorization_endpoint` publicado pelo provedor.
3. Em **Permissões de API**, adicione as permissões **delegadas** `openid` e `profile` do **Microsoft Graph**.
4. Em **Visão geral**, copie a **ID do aplicativo (cliente)**. Use esse valor no `CLIENT_ID` e nos campos **Client ID** e **App ID** do método. O laboratório assina o retorno com a chave local gerada no passo 1.

A aplicação deste passo representa o **provedor de MFA**. A aplicação de teste é o recurso que a conta tentará acessar. [Registro de aplicativo para MFA externo](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-external-method-provider#configuring-a-new-external-mfa-provider-with-microsoft-entra-id)

## 4. Configurar o provedor e conferir os endpoints

Edite o `.env` criado pelo setup. Mantenha os caminhos dos arquivos de assinatura gerados localmente e ajuste os valores abaixo.

```dotenv
MODE=integration
PORT=3443
ISSUER=https://mfa-lab.example.com
AUTHORIZATION_ENDPOINT=https://mfa-lab.example.com/authorize
JWKS_URI=https://mfa-lab.example.com/.well-known/jwks
CLIENT_ID=<id-do-aplicativo-cliente>
SIGNING_KEY_FILE=.local/signing-key.pem
SIGNING_CERT_FILE=.local/signing-cert.pem
ENTRA_CLOUD=global
ENTRA_TENANT_ID=<id-do-locatario>
ENTRA_USER_OBJECT_ID=<id-do-objeto-da-conta-de-teste>
```

`ENTRA_CLOUD=global` corresponde à nuvem pública. A implementação atende uma conta por instância, vinculada aos IDs do locatário e do usuário. Guarde o `.env`, as chaves e a base biométrica localmente. O Git ignora esses arquivos.

Inicie o projeto com `npm run dev`. Em outro terminal, valide as duas URLs públicas. No Windows, use `curl.exe` se `curl` for um alias do PowerShell.

```sh
curl -fsSi https://mfa-lab.example.com/.well-known/openid-configuration
curl -fsS https://mfa-lab.example.com/.well-known/jwks
```

O discovery deve responder **HTTP 200**, com JSON e cabeçalho `Content-Length`. Confira se `issuer`, `authorization_endpoint` e `jwks_uri` têm o mesmo host público. O JWKS deve incluir uma chave pública RSA com `kid` e `x5c`. Abrir `/authorize` diretamente com GET retorna **405** por design. O Entra chama essa rota com POST. [Requisitos de discovery e JWKS](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-external-method-provider#discovery-of-provider-metadata)

## 5. Adicionar o método externo

1. Em **Entra ID → Métodos de autenticação**, selecione **Adicionar MFA externo**.
2. Use um nome único, por exemplo **MFA facial — Laboratório**. Em **Client ID** e **App ID**, informe a ID do aplicativo do passo 3. Em **Endpoint de descoberta**, informe `https://mfa-lab.example.com/.well-known/openid-configuration` com o host do túnel.
3. Conceda o consentimento de administrador pelo fluxo do método e aguarde a confirmação. Depois, habilite o método, inclua apenas o grupo **Piloto MFA facial** e salve. [Configurar, consentir e habilitar o método](https://learn.microsoft.com/pt-br/entra/identity/authentication/how-to-authentication-external-method-manage)

## 6. Exigir MFA e testar a entrada

1. Em **Entra ID → Acesso Condicional → Políticas**, crie uma política para o grupo **Piloto MFA facial** e selecione a aplicação de teste como recurso de destino. Em **Conceder**, escolha **Exigir autenticação multifator**. O MFA externo é incompatível com o controle de **força de autenticação**. [Controles para MFA externo](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-external-method-provider#adding-an-external-mfa-method-to-microsoft-entra-id)
2. Confira o escopo em **Somente relatório** e depois ative a política para o piloto. O modo de relatório só registra a avaliação. Se os padrões de segurança estiverem ativos, siga o procedimento de migração da Microsoft antes de ativar políticas. [Planejar Acesso Condicional](https://learn.microsoft.com/en-us/entra/identity/conditional-access/plan-conditional-access#configure-report-only-mode) · [Migrar dos padrões de segurança](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults#move-from-security-defaults-to-conditional-access)
3. Entre na aplicação de teste em uma janela privada, com a senha da conta de teste. Se o Entra sugerir outro fator, escolha a opção de usar um método diferente e selecione **MFA facial — Laboratório**. Se houver uma etapa de registro do método externo, conclua-a pelo assistente do Entra ou em **Informações de segurança**. [Seleção e registro do método externo](https://learn.microsoft.com/pt-br/entra/identity/authentication/how-to-authentication-external-method-manage)
4. Na primeira captura, selecione **Cadastrar meu rosto** e permita o acesso à câmera. Em uma nova entrada que exija MFA, selecione **Verificar rosto**. Nos **Logs de entrada** do Entra, abra o evento da conta e confira **Detalhes da autenticação** e **Acesso Condicional** para confirmar o resultado. [Consultar os detalhes da entrada](https://learn.microsoft.com/en-us/entra/identity/monitoring-health/concept-sign-in-log-activity-details)

## Diagnóstico rápido

| Sintoma | O que conferir |
| --- | --- |
| Método externo ausente na tela de MFA | Consentimento concedido, método habilitado, conta no grupo e política aplicável à aplicação de teste. Use uma sessão nova para que uma sessão anterior de MFA não satisfaça a política. |
| Resposta HTTP 421 com `MFA-TUNEL` | Confira se `ISSUER` usa o host público atual e se o proxy preserva `Host` e envia `X-Forwarded-Proto: https`. |
| `AADSTS900491` | Confira a **App ID** e o consentimento no tenant de teste. |
| `AADSTS50161` | Confira se a URI Web registrada é a mesma publicada no `authorization_endpoint`. |
| `MFA-CONTA-FORA-DO-ESCOPO` | Confira `ENTRA_TENANT_ID` e a **ID do objeto** da conta em `ENTRA_USER_OBJECT_ID`. |
| `MFA-ID-TOKEN-EMITIDO` no diagnóstico local, mas a entrada falhou | O provedor emitiu o token. Confira a validação e a decisão de acesso nos logs do Entra. |

Em modo integrado, o último retorno do provedor fica em `.local/entra-last-result.json`. Ao concluir o teste, desative a política piloto e o método externo se foram criados só para o laboratório, e encerre o túnel.
