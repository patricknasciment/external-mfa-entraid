# external-mfa-entraid

<img src="docs/images/logo.png" alt="Logo do projeto" width="144" height="144">

Laboratório de **MFA externo para Microsoft Entra ID** com prova de vida e verificação facial pela webcam. O provedor cadastra uma referência facial cifrada, compara o rosto nos acessos seguintes e devolve uma resposta OIDC assinada. Os quadros da câmera são descartados após a análise.

## Rodar localmente

Você precisa de **Node.js 24+**, **OpenSSL 3** e uma webcam.

```sh
npm ci
npm run setup
npm run setup:liveness
npm run dev
```

Abra [https://localhost:3443](https://localhost:3443) e inicie a simulação. No primeiro teste, selecione **Cadastrar meu rosto**. No teste seguinte, selecione **Verificar rosto**. A simulação dispensa uma conta do Entra.

Use `npm test` para rodar os testes. Para testar só a prova de vida, rode `npm run liveness` e abra [http://127.0.0.1:3444](http://127.0.0.1:3444).

## Desenvolvimento

- `npm run typecheck` verifica o servidor, a câmera, os scripts e os testes.
- `npm test` verifica os tipos e executa os testes com o runner do Node.js.
- `npm run build` compila o servidor e a câmera para `dist/`. Use `npm start` para iniciar a partir desse build.
- `npm run dev` recompila a câmera ao iniciar e reinicia o servidor quando o backend muda. Para recompilar o TypeScript da câmera ao salvar, deixe `npm run build:camera -- --watch` ativo em outro terminal.

## Arquitetura

- `src/app.ts` configura as rotas e os controles HTTP. `src/http/` gera as páginas e expõe os arquivos da câmera.
- `src/application/face-challenges.ts` controla o ciclo do desafio facial. Ele recebe o analisador e o armazenamento como dependências.
- `src/domain/` contém as regras de coleta da tentativa e normalização da referência facial.
- `src/infrastructure/` integra os modelos ONNX e a base SQLite com referências faciais cifradas.
- `src/oidc.ts` concentra a validação e a assinatura de tokens. `src/camera/` reúne o cliente da webcam e o contrato dos quadros e respostas que ele compartilha com o servidor.

## Telas do projeto

![Tela inicial da simulação local](docs/images/simulacao.png)

![Tela de cadastro facial antes de ligar a câmera](docs/images/cadastro-facial.png)

## Integrar com o Entra

Siga o [tutorial de integração com o Microsoft Entra ID](docs/integracao-entraid.md) para conferir a licença necessária, publicar o provedor por HTTPS e configurar o MFA no tenant de teste.
