# external-mfa-entraid

Laboratório de **MFA externo para Microsoft Entra ID** com prova de vida e verificação facial pela webcam. O projeto demonstra como um provedor externo pode atuar como segundo fator e devolver um resultado assinado ao Entra por OpenID Connect (OIDC).

Você pode testar o fluxo completo localmente, sem uma conta do Entra, ou conectá-lo a um tenant de teste. A implementação foi feita para estudo e demonstração.

## Como funciona

1. O Entra autentica o usuário com o primeiro fator e encaminha o navegador ao provedor com uma solicitação OIDC assinada. Na simulação, um solicitante local faz esse papel.
2. O provedor valida a solicitação e abre um desafio de câmera vinculado à sessão.
3. O **YuNet** detecta o rosto e os dois modelos **MiniFASNet** avaliam a prova de vida. O **SFace** gera a referência usada na comparação facial.
4. No primeiro acesso, o laboratório grava uma referência cifrada depois de obter três quadros consecutivos aprovados e compatíveis entre si. Nos acessos seguintes, compara as novas capturas com a referência da conta.
5. Após a verificação, o navegador envia o resultado assinado de volta ao solicitante. O Entra toma a decisão de acesso à aplicação.

Os modelos rodam na CPU do provedor com ONNX Runtime. Os quadros enviados pelo navegador são descartados após o processamento. O SQLite guarda a referência facial cifrada com AES-256-GCM, e a chave fica em um arquivo local separado. Em integração, a conta de teste é vinculada pelos identificadores do tenant (`tid`) e do usuário (`oid`). [Protocolo do MFA externo no Microsoft Entra](https://learn.microsoft.com/pt-br/entra/identity/authentication/concept-authentication-external-method-provider)

## Executar localmente

Você precisa de **Node.js 24 ou superior**, **OpenSSL 3** e um navegador com acesso à webcam. No Windows, o setup também localiza o OpenSSL incluído na instalação padrão do Git para Windows. Nos exemplos, troque `npm` por `npm.cmd` se o PowerShell bloquear o script `npm.ps1`.

Na raiz do projeto, execute:

```sh
npm ci
npm run setup
npm run setup:liveness
npm run dev
```

- `npm run setup` cria `.env` a partir de [`.env.example`](.env.example) e prepara a chave de cifragem e os certificados de desenvolvimento em `.local/`. Uma configuração local existente é preservada. Se o OpenSSL estiver em outro diretório, aponte a variável `OPENSSL_EXE` para o executável.
- `npm run setup:liveness` baixa os pesos ONNX e confere o SHA-256 de cada arquivo.

Abra [https://localhost:3443](https://localhost:3443). Se o navegador pedir uma exceção de confiança, use-a apenas para o certificado de desenvolvimento gerado para `localhost`.

1. Inicie a simulação e selecione **Cadastrar meu rosto**. Permita a câmera e mantenha o rosto centralizado e iluminado.
2. Inicie outro fluxo e selecione **Confirme seu rosto** para testar a comparação.
3. Use **Cancelar** ou o cenário **Expirar o desafio em 10 segundos** para observar os retornos de interrupção.

### Teste rápido de câmera

Com os pesos já baixados, execute `npm run liveness` e abra [http://127.0.0.1:3444](http://127.0.0.1:3444). Essa página testa a detecção e a prova de vida sem criar um cadastro facial.

## Integrar com um tenant de teste do Entra

O modo integrado atende **uma conta de teste por instância**. O serviço local escuta em `127.0.0.1`, e um proxy HTTPS ou túnel de desenvolvimento deve manter o `Host` público e enviar `X-Forwarded-Proto: https`. Discovery, autorização e JWKS precisam estar disponíveis pela URL pública.

1. Registre uma aplicação Web no Microsoft Entra. Configure os escopos delegados `openid` e `profile` e use a URL pública do endpoint `/authorize` como URI de redirecionamento no registro da aplicação. O retorno do provedor ao Entra usa a URL oficial da nuvem, configurada pelo código. [Registro da aplicação do provedor](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-external-method-provider#configuring-a-new-external-mfa-provider-with-microsoft-entra-id)
2. Edite o seu `.env`. Preserve os caminhos dos arquivos de assinatura gerados pelo setup e substitua o domínio e os valores de exemplo. Para outras nuvens, consulte as opções no [arquivo de configuração](src/config.ts).

   ```dotenv
   MODE=integration
   PORT=3443
   ISSUER=https://mfa-lab.example.com
   AUTHORIZATION_ENDPOINT=https://mfa-lab.example.com/authorize
   JWKS_URI=https://mfa-lab.example.com/.well-known/jwks
   CLIENT_ID=<id-do-aplicativo>
   ENTRA_CLOUD=global
   ENTRA_TENANT_ID=<id-do-tenant-de-teste>
   ENTRA_USER_OBJECT_ID=<id-de-objeto-do-usuario-de-teste>
   ```

3. Execute `npm run dev`. Acesse `/.well-known/openid-configuration` pela URL pública e confirme que o discovery retorna JSON com `Content-Length`. Abra o `jwks_uri` publicado e confira a presença de uma chave pública RSA com `kid` e `x5c`.
4. Em **Entra ID → Métodos de autenticação → Adicionar MFA externo**, informe a URL pública do discovery. Para este laboratório, use o ID do aplicativo registrado tanto em **Client ID** quanto em **App ID**. Conceda o consentimento de administrador e habilite o método somente para um grupo que contenha a conta de teste. [Configuração do MFA externo no Entra](https://learn.microsoft.com/pt-br/entra/identity/authentication/how-to-authentication-external-method-manage)
5. Faça login em uma aplicação de teste, selecione o método externo e confira o resultado nos logs de entrada do Entra. Se usar Acesso Condicional, utilize **Exigir autenticação multifator**. O MFA externo não atende a controles baseados em força de autenticação. [Limites do Acesso Condicional](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-external-method-provider#adding-an-external-mfa-method-to-microsoft-entra-id)

Se a URL pública mudar, atualize o `.env`, a URI de redirecionamento da aplicação e a URL de discovery no Entra.

## Validação e limites do laboratório

- `npm test` compila o projeto e testa o contrato OIDC, a validação do token de entrada e as regras de cadastro e verificação com amostras simuladas. A integração real exige validar consentimento, políticas e logs no tenant de teste.
- O desafio e a proteção contra repetição ficam em memória. O laboratório usa uma chave de assinatura ativa, sem rotação coordenada, e cadastra automaticamente o primeiro rosto aprovado da conta de teste.
- Para uma implantação corporativa, seria necessário proteger o cadastro e a recuperação, avaliar a resistência a falsificações e injeção de vídeo, medir erros com as câmeras do ambiente e prever um meio alternativo de acesso.

## Pesos e arquivos locais

Os pesos, certificados, chaves, diagnósticos e a base facial são preparados ou gerados localmente. O repositório distribui os manifestos com URLs e hashes. Se o download automático falhar, baixe os arquivos indicados em [`liveness-models.json`](src/liveness-models.json) e [`face-model.json`](src/face-model.json), coloque-os em `.local/liveness-models/` e rode `npm run setup:liveness` para conferir os hashes.

Consulte as licenças dos modelos e dos pesos específicos antes de redistribuí-los ou usá-los comercialmente. [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) · [SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) · [MiniFASNet](https://github.com/serengil/deepface#license)
