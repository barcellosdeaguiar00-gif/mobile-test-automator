# Guia de Adoção e Integração — `mobile-test-automator`

Guia prático, ponta a ponta e copiável para integrar o `mobile-test-automator` em um repositório adotante (Android/Jetpack Compose e/ou iOS/SwiftUI). Foi estruturado para ser seguido diretamente tanto por **pessoas engenheiras** quanto por **agentes de IA** integrando a ferramenta em outro projeto.

---

## 1. Visão geral e pré-requisitos do app

O `mobile-test-automator` orquestra testes E2E mobile com **execução 100% determinística** em runners hospedados do GitHub Actions (`ubuntu-latest` para Android + `macos-15` para iOS), sem device farms nem self-hosted runners.

### Invariantes arquiteturais obrigatórias

1. **Sessão real do backend (nunca fabricar tokens):** o `preflight` roda **antes** do Hoverfly iniciar e **antes** do proxy Android ser configurado, autenticando contra o backend real (`mode: "api"` ou `mode: "ui"`). Nunca escreva tokens sintéticos em `SharedPreferences`/Keychain — em passthrough, um `401` real derrubaria a sessão da suíte.
2. **Runtime 100% determinístico:** durante `mobile-test-automator run`, nenhuma IA toma decisões ou altera flows em tempo de execução. A camada de IA atua apenas em **dois momentos fora do loop crítico**:
   - **Geração offline (`generate`):** gera YAML Maestro para revisão humana via Pull Request.
   - **Triagem assíncrona pós-falha (`triage` ou `--triage-on-failure`):** analisa artefatos após a falha (sempre em modo **somente leitura** nos arquivos `.yaml` do flow) para classificar `broken_selector`, `real_regression`, `environment_flaky` ou `unknown`.
3. **Redação de segredos:** valores referenciados via `${ENV_VAR}`, tokens capturados no pre-flight e chaves de API de IA são substituídos por `[REDACTED]` em stdout/stderr, `device.log`, relatórios, `$GITHUB_STEP_SUMMARY`, JUnit XML e arquivos de texto do `--debug-output`. **Screenshots não são redigidos**, nem os logs que o Maestro grava em `~/.maestro` quando `--debug-output` não é usado.

### Checklist de prontidão do app adotante (5 itens)

Consulte todos os detalhes técnicos e snippets nativos em [`docs/app-requirements.md`](./app-requirements.md). Antes de configurar os testes, confirme os 5 requisitos no código do app:

1. **Seletores estáveis:** `Modifier.testTag("...")` no Jetpack Compose (ou `android:tag`/`contentDescription` em Views) e `.accessibilityIdentifier("...")` no SwiftUI — evite seletores baseados em texto visível/localizado.
2. **Confiança no certificado CA do Hoverfly (HTTPS):**
   - **Android:** `network_security_config.xml` com `<debug-overrides><trust-anchors><certificates src="user" /></trust-anchors></debug-overrides>` referenciado no `AndroidManifest.xml`, **ou** uso de `mobile-test-automator device trust-cert --platform android --cert ...` em emulador `google_apis` com `-writable-system` e `adb root`.
   - **iOS:** `mobile-test-automator device trust-cert --platform ios --cert ...` (executa `xcrun simctl keychain <target> add-root-cert`). Se o app usar *certificate pinning*, desabilite o pinning na variante de QA/debug.
3. **Canal de pre-flight reproduzível:**
   - **Modo `api`** (preferível): endpoint HTTP que retorna token/sessão em JSON + canal nativo no app (ex.: deep link `myapp://login?token=...` via `intent-filter` no Android e `.onOpenURL` no iOS, ou leitura via env/launch args).
   - **Modo `ui`**: tela de login previsível (sem CAPTCHA) para um flow Maestro de login único.
4. **Estado limpo entre execuções:** tolerar `clearState: true` no Maestro (`adb shell pm clear` / `xcrun simctl erase`), com onboarding contornável em builds de teste.
5. **Build de debug/QA disponível em CI:** `.apk` (Android) e `.app` para Simulator (iOS) gerados pelo CI ou acessíveis no runner.

---

## 2. Estrutura recomendada no repositório adotante

Repositórios nativos Android (Gradle/Kotlin) e iOS (Xcode/Swift) **não precisam de `package.json`** para usar o `mobile-test-automator`. Basta adicionar os arquivos de configuração, flows, simulações e workflow:

```text
meu-app/
├── mobile-test-automator.config.json   # Configuração de preflight, hoverfly e ai
├── e2e/
│   ├── flows/
│   │   ├── smoke-flow.yaml             # Flows Maestro compartilhados (Android + iOS)
│   │   └── login-ui.yaml               # (Opcional) Apenas se usar preflight.login.mode = "ui"
│   ├── mocks/
│   │   └── hoverfly-simulation.json    # (Opcional) Simulação Hoverfly schema v5
│   └── certs/
│       └── hoverfly-ca.pem             # (Opcional) Certificado CA raiz do Hoverfly para HTTPS
└── .github/
    └── workflows/
        └── mobile-e2e.yml              # Workflow de CI chamando o workflow reutilizável ou Action
```

> **Dica:** se você também mantiver `package.json` (por exemplo em projetos React Native, Flutter com tooling Node, ou para fixar a versão da CLI em `devDependencies`), veja o Cenário B na seção 3.

---

## 3. Como instalar/consumir a biblioteca

### Cenário A — Checkout local (desenvolvendo ou testando a ferramenta)

Para usar um checkout local em vez de uma tag publicada:

1. **Compilar e linkar localmente no clone de `mobile-test-automator`:**

   ```bash
   # No diretório do repositório mobile-test-automator:
   npm ci
   npm run build
   npm link
   ```

   Depois disso, dentro do repositório do app adotante, execute diretamente:

   ```bash
   mobile-test-automator --help
   mobile-test-automator doctor --platform android
   ```

2. **Alternativa sem `npm link` (execução direta via `node`):**

   ```bash
   node /caminho/para/mobile-test-automator/dist/cli.js doctor --platform android
   ```

3. **Alternativa via tarball local (`npm pack`):**

   ```bash
   # No diretório do mobile-test-automator:
   npm run build && npm pack
   # Gera mobile-test-automator-0.1.0.tgz

   # Em um repo adotante que possua package.json:
   npm install --save-dev /caminho/para/mobile-test-automator/mobile-test-automator-0.1.0.tgz
   ```

> **Distribuição:** a CLI está no npm. O workflow reutilizável e a Action vêm das tags deste repositório:
> - O workflow reutilizável instala a CLI do mesmo commit referenciado em `uses:`, sem passar pelo npm.
> - A Action fina ([`action.yml`](../action.yml)) exige `dist/action-entry.cjs`, que só existe em tags de release a partir da `v0.2.0`.

### Cenário B — Instalação pelo npm

- **Repositório com `package.json`:**

  ```bash
  npm install --save-dev mobile-test-automator
  npx mobile-test-automator doctor
  ```

- **Repositório nativo sem `package.json`:**

  ```bash
  npx --yes mobile-test-automator doctor --platform android
  # ou instalação global pontual em ambiente local/CI:
  npm install -g mobile-test-automator
  mobile-test-automator --help
  ```

  Em CI, fixe a versão (`mobile-test-automator@0.2.0`).

- **Direto do GitHub**, para usar um commit que ainda não está no npm: `npm install --save-dev --allow-git=root github:barcellosdeaguiar00-gif/mobile-test-automator#<sha>`. O npm 12 bloqueia dependências git por padrão, e `--allow-git=root` libera só a que você pediu. O aviso `install scripts blocked` pode ser ignorado: o npm já compila o pacote ao baixá-lo do Git.

  E no GitHub Actions, referencie diretamente o workflow reutilizável de Camada 3 ou a Action fina de Camada 2 (ver seção 5).

---

## 4. Passo a passo de setup no repositório adotante

Nos comandos abaixo, use `mobile-test-automator` (se instalado globalmente / via `npm link`) ou `npx mobile-test-automator` (se instalado no projeto).

### Passo 1: Validar o ambiente local (`doctor`)

O comando `doctor` verifica Node.js >= 20, `maestro`, `hoverfly`, configuração, variáveis `${ENV_VAR}` necessárias, `adb`/emulador, `xcrun simctl`/Simulator e disponibilidade de chave de IA — **sem imprimir valores de segredos**.

```bash
# Verificar ambiente Android (exige adb e avisa se não houver emulador conectado)
mobile-test-automator doctor --platform android

# Verificar ambiente iOS Simulator (macOS com Xcode) + validar config específico
mobile-test-automator doctor --platform ios --config mobile-test-automator.config.json

# Exigir chave de API de IA (falha em vez de avisar caso não esteja exportada)
mobile-test-automator doctor --platform android --ai

# Pular verificação do binário Hoverfly (quando for rodar sem mocks)
mobile-test-automator doctor --platform android --no-hoverfly

# Saída estruturada em JSON (útil para automação/agentes)
mobile-test-automator doctor --platform android --json
```

Flags reais do comando `doctor`:
- `-p, --platform <platform>`: `android` ou `ios`
- `-c, --config <path>`: caminho do arquivo de configuração
- `--ai`: exige chave de API do provedor de IA configurado (`fail` se ausente)
- `--no-hoverfly`: ignora verificação do binário `hoverfly`
- `--json`: imprime relatório `DoctorReport` em JSON

### Passo 2: Configurar `mobile-test-automator.config.json`

Você pode gerar a seção `preflight.login` interativamente com o wizard:

```bash
mobile-test-automator init login
# ou especificando outro caminho:
mobile-test-automator init login --config e2e/mobile-test-automator.config.json
```

Ou criar/copiar `mobile-test-automator.config.json` na raiz do repositório adotante a partir de [`examples/mobile-test-automator.config.json`](../examples/mobile-test-automator.config.json).

#### Exemplo completo com `preflight` (`mode: "api"`), `hoverfly` e `ai`

```json
{
  "preflight": {
    "login": {
      "mode": "api",
      "endpoint": "https://api.example.com/v1/auth/login",
      "method": "POST",
      "headers": {
        "X-Client-Platform": "e2e"
      },
      "body": {
        "email": "${QA_USER_EMAIL}",
        "password": "${QA_USER_PASSWORD}"
      },
      "tokenPath": "data.accessToken",
      "envVar": "PREFLIGHT_TOKEN",
      "inject": {
        "method": "deeplink",
        "urlTemplate": "myapp://login?token=${token}"
      }
    }
  },
  "hoverfly": {
    "enabled": true,
    "proxyPort": 8500,
    "adminPort": 8888,
    "simulationPath": "./e2e/mocks/hoverfly-simulation.json",
    "androidProxy": false
  },
  "ai": {
    "provider": "anthropic",
    "apiKeyEnv": "ANTHROPIC_API_KEY"
  }
}
```

> **Importante para CI cross-platform:** omita `preflight.login.inject.platform` no JSON (como acima) para manter o mesmo config compatível com `--platform android` e `--platform ios` em runtime. Na interpolação do `urlTemplate`, `${token}` é escapado com `encodeURIComponent` e `${rawToken}` injeta o token sem encoding.

#### Alternativa para `preflight.login` em `mode: "ui"`

Use quando não existir endpoint direto de autenticação ou o login depender de fluxo nativo:

```json
{
  "preflight": {
    "login": {
      "mode": "ui",
      "flowPath": "./e2e/flows/login-ui.yaml",
      "env": {
        "QA_USER_EMAIL": "${QA_USER_EMAIL}",
        "QA_USER_PASSWORD": "${QA_USER_PASSWORD}"
      }
    }
  }
}
```

#### Referência completa do schema (`src/config.ts`)

| Campo | Tipo / Valores | Obrigatório | Descrição |
|---|---|---|---|
| `preflight.login.mode` | `"api"` \| `"ui"` | Sim (se `preflight` existir) | Modo de captura de sessão real no backend |
| `preflight.login.endpoint` | `string` | Sim (`api`) | URL do endpoint de login; suporta `${ENV_VAR}` |
| `preflight.login.method` | `"GET"` \| `"POST"` \| `"PUT"` \| `"PATCH"` | Não (`"POST"` padrão) | Método HTTP do pre-flight `api` |
| `preflight.login.headers` | `Record<string, string>` | Não | Cabeçalhos HTTP; valores suportam `${ENV_VAR}` |
| `preflight.login.body` | `Record<string, unknown>` | Não | Corpo JSON (enviado quando `method !== "GET"`); suporta `${ENV_VAR}` |
| `preflight.login.tokenPath` | `string` | Sim (`api`) | Caminho separado por pontos no JSON de resposta (ex.: `data.accessToken` ou `items.0.token`) |
| `preflight.login.envVar` | `string` | Não (`"PREFLIGHT_TOKEN"` padrão) | Variável passada via `-e` ao Maestro |
| `preflight.login.inject` | `{ method: "env" }` \| `{ method: "deeplink", urlTemplate, platform? }` | Não | Injeção apenas por `-e` (`env`) ou também abrindo deep link (`deeplink`) |
| `preflight.login.inject.platform` | `"android"` \| `"ios"` | Não | Opcional; omita para decidir via `--platform` em runtime |
| `preflight.login.flowPath` | `string` | Sim (`ui`) | Caminho do flow Maestro de login único |
| `preflight.login.env` | `Record<string, string>` | Não | Variáveis passadas ao flow de login `ui`; suportam `${ENV_VAR}` |
| `hoverfly.enabled` | `boolean` | Não | Habilita/desabilita Hoverfly Spy (`--no-hoverfly` sobrescreve) |
| `hoverfly.proxyPort` | `number` (1–65535) | Não (`8500` padrão) | Porta proxy do Hoverfly |
| `hoverfly.adminPort` | `number` (1–65535) | Não (`8888` padrão) | Porta da API admin do Hoverfly |
| `hoverfly.simulationPath` | `string` | Não | Caminho padrão para o JSON de simulação Hoverfly |
| `hoverfly.androidProxy` | `boolean` | Não | Configura proxy global no Android após o pre-flight |
| `hoverfly.iosProxy` | `boolean` | Não | Configura o proxy do macOS, usado pelo iOS Simulator, após o pre-flight (só com `--platform ios`) |
| `hoverfly.iosNetworkService` | `string` | Não (`"Wi-Fi"` padrão) | Serviço de rede do macOS usado por `iosProxy` |
| `hoverfly.caCertPath` / `hoverfly.caKeyPath` | `string` | Não | CA própria usada pelo Hoverfly para interceptar HTTPS (informe os dois; ou `--hoverfly-cert`/`--hoverfly-key`) |
| `ai.provider` | `"anthropic"` \| `"openai"` | Não | Provedor LLM padrão para `generate`, `triage` e `--triage-on-failure` |
| `ai.model` | `string` | Não | Modelo LLM (padrão interno: `claude-sonnet-5-6` / `gpt-6-luna`). Omita para acompanhar o padrão da ferramenta: modelos fixados deixam de funcionar quando o provedor os aposenta |
| `ai.apiKeyEnv` | `string` | Não | Nome da env var da chave (padrão: `ANTHROPIC_API_KEY` ou `OPENAI_API_KEY`) |

> **A config é código confiável.** Ela decide para onde o pre-flight envia as variáveis `${ENV_VAR}`. Não rode a CLI com secrets sobre a config de um PR de terceiros (por exemplo, em `pull_request_target`). A URL base da IA não é aceita no arquivo: use `--base-url` ou `--ai-base-url`.

### Passo 3: Criar flows Maestro e simulações Hoverfly

#### Exemplo de flow Maestro (`e2e/flows/smoke-flow.yaml`)

Baseado em [`examples/smoke-flow.yaml`](../examples/smoke-flow.yaml), utilizando seletores por `id:` e o token capturado no pre-flight (`${PREFLIGHT_TOKEN}`):

```yaml
appId: com.example.app
---
- launchApp:
    clearState: true
- openLink: "myapp://login?token=${PREFLIGHT_TOKEN}"
- assertVisible:
    id: "home_screen"
- tapOn:
    id: "checkout_button"
- assertVisible:
    id: "order_confirmation"
```

> **Atenção — `launchApp: { clearState: true }` vs. `preflight.login.inject`:**
> Se o flow executar `launchApp: { clearState: true }`, o Maestro limpa os dados do app ao iniciá-lo — apagando qualquer sessão gravada por um deep link disparado **antes** do Maestro começar. Escolha uma das duas estratégias:
> - **Com `clearState: true` no flow (recomendado):** configure `preflight.login.inject` como `{ "method": "env" }` (ou omita `inject`, pois `-e ${envVar}=...` sempre é enviado ao Maestro) e abra o deep link **depois** de `launchApp: { clearState: true }` dentro do próprio flow (`- openLink: "myapp://login?token=${PREFLIGHT_TOKEN}"`).
> - **Com `preflight.login.inject.method = "deeplink"`:** o `mobile-test-automator` abre o deep link durante o pre-flight **antes** de iniciar o Maestro; nesse caso, **omita `clearState: true`** no `launchApp` do flow para não descartar a sessão recém-injetada.

#### Gerar novos flows offline com IA (`generate`)

Para gerar um novo flow a partir de uma história de usuário, screenshot e dump da árvore de acessibilidade — sempre para **revisão humana em PR**:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."

mobile-test-automator generate \
  --app-id com.example.app \
  --story "Usuário autenticado abre o carrinho e finaliza o pedido" \
  --screenshot ./artifacts/screen.png \
  --hierarchy ./artifacts/hierarchy.xml \
  --example ./e2e/flows/smoke-flow.yaml \
  --preflight-env PREFLIGHT_TOKEN \
  --config mobile-test-automator.config.json \
  --out e2e/flows/checkout.yaml
```

> **Dica:** `--story` aceita texto direto ou `@caminho/para/story.md` para ler de arquivo. Também é possível sobrescrever `--provider`, `--model`, `--api-key-env`, `--base-url` e `--max-attempts <n>`.

#### Exemplo de simulação Hoverfly (`e2e/mocks/hoverfly-simulation.json`)

Baseado em [`examples/hoverfly-simulation.json`](../examples/hoverfly-simulation.json) (schema `v5`). Em modo **Spy**, apenas as rotas definidas em `pairs` são respondidas localmente; todas as demais requisições seguem em **passthrough** para o backend real:

```json
{
  "data": {
    "pairs": [
      {
        "request": {
          "path": [
            {
              "matcher": "exact",
              "value": "/api/v1/feature-flags"
            }
          ],
          "method": [
            {
              "matcher": "exact",
              "value": "GET"
            }
          ]
        },
        "response": {
          "status": 200,
          "body": "{\"checkoutV2\":true,\"newOnboarding\":false,\"bannerMessage\":\"QA Spy Mode\"}",
          "encodedBody": false,
          "headers": {
            "Content-Type": [
              "application/json; charset=utf-8"
            ]
          }
        }
      }
    ],
    "globalActions": {
      "delays": []
    }
  },
  "meta": {
    "schemaVersion": "v5",
    "hoverflyVersion": "v1.12.18",
    "timeExported": "2026-11-28T00:00:00Z"
  }
}
```

### Passo 4: Certificado CA do Hoverfly (HTTPS)

Para interceptar HTTPS, gere uma CA **própria**. Não confie na CA padrão do Hoverfly: a chave privada dela é pública, e quem estiver na mesma rede poderia interceptar o tráfego de um dispositivo que confie nela.

1. **Gerar a CA (não commite a chave):**

   ```bash
   mkdir -p e2e/certs && echo "e2e/certs/" >> .gitignore
   openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
     -subj "/CN=mobile-test-automator local CA" \
     -config <(printf '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nsubjectKeyIdentifier=hash\n') \
     -keyout e2e/certs/hoverfly-ca.key -out e2e/certs/hoverfly-ca.pem
   ```

   Passe `--hoverfly-cert e2e/certs/hoverfly-ca.pem --hoverfly-key e2e/certs/hoverfly-ca.key` no `run`, ou defina `hoverfly.caCertPath` e `hoverfly.caKeyPath` na config. No workflow reutilizável, `trust-hoverfly-ca: true` faz tudo isso com uma CA descartável por job.

   Se você já confiou na CA padrão em um Simulator, remova-a com `xcrun simctl erase <UDID>`, que apaga todo o conteúdo do Simulator. O comando `simctl keychain <UDID> reset` **não** remove a confiança (verificado no iOS 26.5).

2. **Confiar no certificado no dispositivo/simulador:**

   - **Android (Opção A — recomendada para apps próprios):** configurar `network_security_config.xml` com `<debug-overrides><trust-anchors><certificates src="user" /></trust-anchors></debug-overrides>` no build debug/QA e instalar o CA de usuário, ou usar a Opção B abaixo em emulador de testes.
   - **Android (Opção B — via CLI em emulador `google_apis` com `-writable-system` e `adb root`):**

     ```bash
     mobile-test-automator device trust-cert \
       --platform android \
       --cert e2e/certs/hoverfly-ca.pem
     ```

     No Android 14+, rode de novo a cada boot do emulador: a CA é montada em memória. Imagens Google Play não servem, pois não permitem `adb root`.

   - **iOS Simulator (macOS, com simulador booted ou informando `--device <UDID>`):**

     ```bash
     mobile-test-automator device trust-cert \
       --platform ios \
       --cert e2e/certs/hoverfly-ca.pem
     ```

3. **Roteamento de proxy HTTP/HTTPS (Android vs. iOS Simulator):**

   - **Android (`--android-proxy`):** passar `--android-proxy` em `mobile-test-automator run` (ou definir `"androidProxy": true` em `hoverfly` no config) configura automaticamente o proxy global do emulador para `10.0.2.2:<proxyPort>` (padrão `8500`) após o pre-flight e o remove no `finally`. Caso precise inspecionar manualmente, existem os helpers `mobile-test-automator device proxy-set --host 10.0.2.2 --port 8500` e `mobile-test-automator device proxy-clear`.
   - **iOS Simulator (`--ios-proxy`):** o iOS Simulator compartilha a pilha de rede do host macOS (por isso o Hoverfly escuta em `127.0.0.1:8500` no host, não num endereço especial como o `10.0.2.2` do Android). Passar `--ios-proxy` em `mobile-test-automator run` (ou definir `"iosProxy": true` em `hoverfly` no config) configura automaticamente o proxy HTTP/HTTPS do serviço de rede ativo do macOS (padrão `"Wi-Fi"`, configurável via `--ios-network-service` ou `hoverfly.iosNetworkService`) via `networksetup`, depois do pre-flight, e o remove no `finally` — mesma garantia que o `--android-proxy` já oferece. Os helpers manuais equivalentes são `mobile-test-automator device proxy-set --platform ios` e `mobile-test-automator device proxy-clear --platform ios`.
     - **Alternativa — proxy explícito no build de QA do app iOS:** se preferir não tocar o proxy do macOS, configure o cliente HTTP / `URLSessionConfiguration.connectionProxyDictionary` do build de QA/testes para apontar para `127.0.0.1:8500`.
     - **Execução sem mocks (`--no-hoverfly`):** quando a suíte iOS não precisar de stubs do Hoverfly, passe `--no-hoverfly` (ou `skip-hoverfly: true` no CI) para o app falar direto com o backend sem proxy.

   > **O mock parece não ter efeito?** O app pode estar mostrando uma resposta em cache de uma execução anterior. Use `launchApp: { clearState: true }` no flow.

4. **Rodando inicialmente sem mocks (`--no-hoverfly`):**

   Se o time ainda não configurou mocks ou confiança de CA, passe `--no-hoverfly` (ou `skip-hoverfly: true` no CI). O pre-flight e o Maestro executarão normalmente falando direto com o backend real.

### Passo 5: Primeira execução local com relatórios e triagem

Exporte as variáveis referenciadas no `mobile-test-automator.config.json`:

```bash
export QA_USER_EMAIL="qa@example.com"
export QA_USER_PASSWORD="sua-senha-de-qa"
# Opcional, apenas se for usar --triage-on-failure ou triage:
export ANTHROPIC_API_KEY="sk-ant-..."
```

#### Executar no Android

```bash
mobile-test-automator run e2e/flows/smoke-flow.yaml \
  --config mobile-test-automator.config.json \
  --platform android \
  --android-proxy \
  --junit reports/android-junit.xml \
  --debug-output reports/android-debug \
  --report reports/e2e-report.md \
  --report-json reports/e2e-report.json \
  --capture-device-logs \
  --triage-on-failure
```

#### Executar no iOS Simulator (macOS)

```bash
mobile-test-automator run e2e/flows/smoke-flow.yaml \
  --config mobile-test-automator.config.json \
  --platform ios \
  --ios-proxy \
  --junit reports/ios-junit.xml \
  --debug-output reports/ios-debug \
  --report reports/e2e-report.md \
  --report-json reports/e2e-report.json \
  --capture-device-logs \
  --triage-on-failure
```

> **Sem IA na execução?** Basta remover `--triage-on-failure`. Os arquivos `reports/e2e-report.md`, `reports/e2e-report.json`, JUnit XML e `device.log` (em caso de falha com `--capture-device-logs`) continuam sendo gerados deterministicamente.

#### Triagem standalone posterior (`triage`)

Se você executou sem `--triage-on-failure` e quer investigar uma falha depois usando os artefatos salvos:

```bash
mobile-test-automator triage \
  --flow e2e/flows/smoke-flow.yaml \
  --config mobile-test-automator.config.json \
  --debug-dir reports/android-debug \
  --junit reports/android-junit.xml \
  --out reports/triage.md \
  --json-out reports/triage.json
```

---

## 5. Integração no GitHub Actions (CI do repositório adotante)

> **Pré-requisito de versão:** substitua `<org>` por `barcellosdeaguiar00-gif` e use a `v0.2.0` ou mais nova. O workflow e a Action da `v0.1.0` não funcionam. A tag `v1` acompanha a release mais recente a partir da `v0.2.0`.

> **Fixe por SHA:** `@v1` é uma tag móvel. Para que ninguém possa trocar o código que recebe seus secrets, prefira o SHA completo do commit da release (`@<sha> # v0.2.0`) e deixe o Dependabot atualizá-lo.

### Opção 1 (Recomendada) — Workflow reutilizável de Camada 3 (`workflow_call`)

O workflow reutilizável [`.github/workflows/mobile-e2e.yml`](../.github/workflows/mobile-e2e.yml) já orquestra dois jobs paralelos (**Android** em `ubuntu-latest` com KVM e **iOS** em `macos-15`) mais um job **report** que consolida os JUnit XMLs com `dorny/test-reporter`. Em PRs de forks essa consolidação é pulada, porque o GitHub dá a eles um token só de leitura; os relatórios continuam no resumo e nos artefatos.

> **iOS cancelado sem rodar nenhum step?** O GitHub nem sempre aloca um runner arm64 (`The job was not acquired by Runner of type hosted`). Use `ios-runner: macos-15-intel`, que tem o mesmo Xcode e simulador. É mais lento: nosso self-test leva de 12 a 18 minutos nele.

Crie `.github/workflows/mobile-e2e.yml` no repositório adotante:

```yaml
name: Mobile E2E

on:
  pull_request:
  workflow_dispatch:

jobs:
  build-android:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Exemplo Gradle; ajuste para o módulo/flavor do seu app:
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "17"
      - name: Build Android QA APK
        run: ./gradlew assembleDebug
      - uses: actions/upload-artifact@v4
        with:
          name: android-debug-apk
          path: app/build/outputs/apk/debug/app-debug.apk

  build-ios:
    runs-on: macos-15
    steps:
      - uses: actions/checkout@v4
      - uses: maxim-lobanov/setup-xcode@v1
        with:
          xcode-version: "16.4"
      - name: Build iOS Simulator .app
        run: |
          xcodebuild \
            -scheme MyApp \
            -destination 'generic/platform=iOS Simulator' \
            -configuration Debug \
            -derivedDataPath build/DerivedData \
            build
          mkdir -p ios-artifact
          cp -R build/DerivedData/Build/Products/Debug-iphonesimulator/MyApp.app ios-artifact/
      - uses: actions/upload-artifact@v4
        with:
          name: ios-simulator-app
          path: ios-artifact

  e2e:
    needs: [build-android, build-ios]
    permissions:
      checks: write
      contents: read
    uses: <org>/mobile-test-automator/.github/workflows/mobile-e2e.yml@v1
    secrets:
      # Um secret multilinha com uma variável KEY=VALUE por linha.
      e2e-env: ${{ secrets.E2E_ENV }}
    with:
      flow-path: e2e/flows/smoke-flow.yaml
      config-path: mobile-test-automator.config.json
      simulation-path: e2e/mocks/hoverfly-simulation.json
      android-apk-artifact: android-debug-apk
      android-apk-path: app-debug.apk
      android-api-level: "34"
      ios-app-artifact: ios-simulator-app
      ios-app-path: MyApp.app
      ios-simulator-device: "iPhone 16"
      xcode-version: "16.4"
      trust-hoverfly-ca: true
      run-android: true
      run-ios: true
      skip-hoverfly: false
      skip-preflight: false
      triage-on-failure: false
      capture-device-logs: true
      ai-provider: ""
      ai-model: ""
```

> **Como funcionam `android-apk-artifact` e `ios-app-artifact`:** quando informados, os jobs `android` e `ios` do workflow reutilizável baixam o respectivo artifact para a raiz do workspace (`path: .`) logo após o `checkout`. Por isso, `android-apk-path: app-debug.apk` e `ios-app-path: MyApp.app` apontam para o caminho relativo resultante dentro do artifact baixado (se o binário já estiver no repositório em vez de vir de um job de build, omita `android-apk-artifact`/`ios-app-artifact` e informe o caminho direto no workspace).
>
> **Proxy no iOS Simulator no CI:** o workflow passa `--android-proxy` (job `android`) ou `--ios-proxy` (job `ios`) automaticamente quando `skip-hoverfly` é `false`. No job `ios`, isso detecta o serviço de rede ativo e configura o proxy do macOS do runner para `127.0.0.1:8500` (onde o Hoverfly escuta) e o remove ao final; defina `skip-hoverfly: true` se a suíte iOS não usar mocks.

#### Tabela completa de inputs do `workflow_call` (`.github/workflows/mobile-e2e.yml`)

| Input | Tipo | Obrigatório | Padrão | Descrição |
|---|---|---|---|---|
| `flow-path` | `string` | Sim | — | Caminho do arquivo ou diretório de flows Maestro |
| `config-path` | `string` | Não | `""` | Caminho para `mobile-test-automator.config.json` |
| `simulation-path` | `string` | Não | `""` | Caminho opcional para JSON de simulação Hoverfly |
| `android-apk-artifact` | `string` | Não | `""` | Nome opcional do GitHub Actions artifact contendo o APK Android (baixado antes do passo do emulador) |
| `android-apk-path` | `string` | Não | `""` | Caminho do APK debug/QA para `adb install -r` |
| `android-api-level` | `string` | Não | `"34"` | API level do emulador Android |
| `ios-app-artifact` | `string` | Não | `""` | Nome opcional do GitHub Actions artifact contendo o bundle `.app` do iOS Simulator (baixado antes do passo do simulador) |
| `ios-app-path` | `string` | Não | `""` | Caminho do bundle `.app` para `xcrun simctl install` |
| `ios-runner` | `string` | Não | `"macos-15"` | Label do runner do job iOS. Use `macos-15-intel` se o GitHub não alocar runners arm64 |
| `ios-simulator-device` | `string` | Não | `"iPhone 16"` | Nome do dispositivo Simulator a inicializar |
| `xcode-version` | `string` | Não | `"16.4"` | Versão do Xcode no runner iOS |
| `trust-hoverfly-ca` | `boolean` | Não | `false` | Gera uma CA para o job, confia nela no device e a usa para interceptar HTTPS |
| `run-android` | `boolean` | Não | `true` | Habilita/desabilita o job Android |
| `run-ios` | `boolean` | Não | `true` | Habilita/desabilita o job iOS |
| `skip-hoverfly` | `boolean` | Não | `false` | Pula inicialização do Hoverfly (e não configura `--android-proxy` nem `--ios-proxy`) |
| `skip-preflight` | `boolean` | Não | `false` | Pula etapa de pre-flight login |
| `triage-on-failure` | `boolean` | Não | `false` | Executa triagem assíncrona por IA após falha determinística |
| `capture-device-logs` | `boolean` | Não | `true` | Captura logs nativos (`adb logcat` / `simctl log`) em falha |
| `ai-provider` | `string` | Não | `""` | Sobrescreve provedor de IA (`anthropic` ou `openai`) |
| `ai-model` | `string` | Não | `""` | Sobrescreve modelo LLM para `triage-on-failure` |

### Opção 2 — Action fina de Camada 2 (`action.yml`) em pipeline própria

Use a Action (`uses: <org>/mobile-test-automator@v1`) quando o seu workflow gerencia os passos do job e o simulador/emulador **permanece vivo entre steps** — por exemplo, no **iOS** após `xcrun simctl boot`, ou em um emulador Android iniciado em background. A Action exige que `maestro` e (quando `skip-hoverfly != "true"`) `hoverfly` estejam no `PATH`, além do dispositivo/simulador já inicializado com o app instalado.

> **Importante sobre `reactivecircus/android-emulator-runner@v2` (Android):**
> A action `reactivecircus/android-emulator-runner@v2` mantém o emulador Android vivo **apenas dentro do seu bloco shell `script:`**, e o GitHub Actions não permite aninhar `uses:` dentro de `script:`. Por isso, dentro de `android-emulator-runner@v2` você deve invocar a **CLI `mobile-test-automator` diretamente** no `script:` (veja o exemplo Android logo abaixo). Reserve `uses: <org>/mobile-test-automator@v1` para jobs em que o simulador/emulador segue ativo entre steps (como o job iOS completo abaixo).

#### Exemplo completo de job iOS usando `uses: <org>/mobile-test-automator@v1`

```yaml
  e2e-ios:
    needs: build-ios
    runs-on: macos-15
    steps:
      - uses: actions/checkout@v4

      - name: Download iOS .app artifact
        uses: actions/download-artifact@v4
        with:
          name: ios-simulator-app
          path: .

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - uses: maxim-lobanov/setup-xcode@v1
        with:
          xcode-version: "16.4"

      - name: Install Maestro and Hoverfly (pinned, checksum-verified)
        run: |
          set -euo pipefail
          cd "$RUNNER_TEMP"
          # Em macos-15-intel, use hoverfly_bundle_OSX_amd64.zip com o SHA-256 de scripts/install-tools.sh.
          curl -fsSL https://github.com/mobile-dev-inc/maestro/releases/download/cli-2.13.0/maestro.zip -o maestro.zip
          curl -fsSL https://github.com/SpectoLabs/hoverfly/releases/download/v1.12.18/hoverfly_bundle_OSX_arm64.zip -o hoverfly.zip
          shasum -a 256 -c - <<'SUMS'
          ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff  maestro.zip
          fcf28c1fb9693ccb4f2b68060a10d248144314ae82e3e0734e9661e3c66cee26  hoverfly.zip
          SUMS
          unzip -q maestro.zip && unzip -q hoverfly.zip -d hoverfly hoverfly
          echo "$RUNNER_TEMP/maestro/bin" >> "$GITHUB_PATH"
          echo "$RUNNER_TEMP/hoverfly" >> "$GITHUB_PATH"

      # Caminhos usados abaixo em hoverfly-cert/hoverfly-key.
      - name: Generate Hoverfly CA for this job
        run: |
          mkdir -p e2e/certs
          openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=mobile-test-automator CI CA" \
            -config <(printf '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nsubjectKeyIdentifier=hash\n') \
            -keyout e2e/certs/hoverfly-ca.key -out e2e/certs/hoverfly-ca.pem

      - name: Boot iOS Simulator, install app and trust Hoverfly CA
        run: |
          set -euo pipefail
          UDID=$(xcrun simctl list devices available -j | node -e '
            const data = JSON.parse(require("fs").readFileSync(0, "utf8"));
            for (const devices of Object.values(data.devices)) {
              const found = devices.find((d) => d.isAvailable && d.name === "iPhone 16");
              if (found) { console.log(found.udid); process.exit(0); }
            }
            process.exit(1);
          ')
          echo "SIMULATOR_UDID=${UDID}" >> "$GITHUB_ENV"
          xcrun simctl boot "$UDID"
          xcrun simctl bootstatus "$UDID" -b
          xcrun simctl install "$UDID" MyApp.app
          npx --yes mobile-test-automator@0.2.0 device trust-cert \
            --platform ios \
            --device "$UDID" \
            --cert e2e/certs/hoverfly-ca.pem

      - name: Run Mobile E2E via Action
        id: e2e
        uses: <org>/mobile-test-automator@v1
        env:
          QA_USER_EMAIL: ${{ secrets.QA_USER_EMAIL }}
          QA_USER_PASSWORD: ${{ secrets.QA_USER_PASSWORD }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          flow-path: e2e/flows/smoke-flow.yaml
          config-path: mobile-test-automator.config.json
          simulation-path: e2e/mocks/hoverfly-simulation.json
          platform: ios
          device: ${{ env.SIMULATOR_UDID }}
          junit-output: reports/ios-junit.xml
          debug-output: reports/ios-debug
          # include-tags: "" # opcional: tags Maestro separadas por vírgula
          # exclude-tags: "" # opcional: tags Maestro separadas por vírgula
          # O Simulator usa a rede do host macOS: sem ios-proxy os mocks não são aplicados.
          ios-proxy: "true"
          ios-network-service: Ethernet
          hoverfly-cert: e2e/certs/hoverfly-ca.pem
          hoverfly-key: e2e/certs/hoverfly-ca.key
          skip-hoverfly: "false"
          skip-preflight: "false"
          report-path: reports/e2e-report.md
          report-json-path: reports/e2e-report.json
          triage-on-failure: "true"
          capture-device-logs: "true"
          step-summary: "true"
          ai-provider: anthropic

      - name: Upload E2E Reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: e2e-reports-ios
          include-hidden-files: true # o Maestro grava em .maestro/
          path: |
            ${{ steps.e2e.outputs.report-path }}
            ${{ steps.e2e.outputs.report-json-path }}
            reports/ios-junit.xml
            reports/ios-debug
```

#### Exemplo Android dentro de `reactivecircus/android-emulator-runner@v2` (chamando a CLI em `script:`)

```yaml
      - name: Run Android E2E in Emulator
        uses: reactivecircus/android-emulator-runner@v2
        env:
          QA_USER_EMAIL: ${{ secrets.QA_USER_EMAIL }}
          QA_USER_PASSWORD: ${{ secrets.QA_USER_PASSWORD }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          api-level: "34"
          target: google_apis
          arch: x86_64
          emulator-options: -no-snapshot-save -no-window -gpu swiftshader_indirect -noaudio -no-boot-anim -writable-system
          disable-animations: true
          # Cada linha de `script:` roda em um `sh` separado; use um arquivo para comandos multilinha.
          script: bash e2e/run-android.sh
```

Conteúdo de `e2e/run-android.sh` (com Maestro e Hoverfly já instalados e a CA gerada, como no job iOS acima, usando `hoverfly_bundle_linux_amd64.zip`):

```bash
#!/usr/bin/env bash
set -euo pipefail
npm install -g mobile-test-automator@0.2.0
adb install -r app-debug.apk
mobile-test-automator device trust-cert \
  --platform android \
  --cert e2e/certs/hoverfly-ca.pem
mobile-test-automator run e2e/flows/smoke-flow.yaml \
  --config mobile-test-automator.config.json \
  --platform android \
  --android-proxy \
  --hoverfly-cert e2e/certs/hoverfly-ca.pem \
  --hoverfly-key e2e/certs/hoverfly-ca.key \
  --junit reports/android-junit.xml \
  --debug-output reports/android-debug \
  --report reports/e2e-report.md \
  --report-json reports/e2e-report.json \
  --capture-device-logs \
  --triage-on-failure \
  --step-summary
```

#### Referência completa de `inputs` e `outputs` da Action (`action.yml`)

**Inputs:**

| Input | Obrigatório | Valores / Descrição |
|---|---|---|
| `flow-path` | Sim | Caminho do arquivo ou diretório de flows Maestro |
| `config-path` | Não | Caminho do `mobile-test-automator.config.json` |
| `simulation-path` | Não | Sobrescreve `hoverfly.simulationPath` do config |
| `platform` | Não | `"android"` ou `"ios"` |
| `device` | Não | Serial Android ou UDID do iOS Simulator |
| `junit-output` | Não | Caminho para salvar JUnit XML |
| `debug-output` | Não | Diretório para logs de debug e screenshots do Maestro |
| `include-tags` | Não | Tags Maestro a incluir (separadas por vírgula) |
| `exclude-tags` | Não | Tags Maestro a excluir (separadas por vírgula) |
| `skip-hoverfly` | Não | `"true"` para não iniciar o Hoverfly |
| `skip-preflight` | Não | `"true"` para pular o pre-flight login |
| `android-proxy` | Não | `"true"` ou `"false"` para sobrescrever `hoverfly.androidProxy` |
| `ios-proxy` | Não | `"true"` ou `"false"` para sobrescrever `hoverfly.iosProxy` (proxy do host macOS, usado pelo iOS Simulator) |
| `ios-network-service` | Não | Serviço de rede do macOS para `ios-proxy` (sobrescreve `hoverfly.iosNetworkService`) |
| `hoverfly-cert` | Não | Certificado da CA (PEM) usado pelo Hoverfly para assinar HTTPS interceptado (sobrescreve `hoverfly.caCertPath`) |
| `hoverfly-key` | Não | Chave privada de `hoverfly-cert` (sobrescreve `hoverfly.caKeyPath`) |
| `report-path` | Não | Caminho para relatório Markdown (gerado em pass, fail e error) |
| `report-json-path` | Não | Caminho para relatório JSON consumível por IA (gerado em pass, fail e error) |
| `triage-on-failure` | Não | `"true"` para executar triagem pós-falha por IA |
| `capture-device-logs` | Não | `"true"` para capturar logs nativos (`adb logcat` / `simctl log`) em falha |
| `step-summary` | Não | `"true"` ou `"false"` para anexar ao `$GITHUB_STEP_SUMMARY` (quando omitido, escreve se `report-path` ou `report-json-path` estiverem definidos) |
| `ai-provider` | Não | `"anthropic"` ou `"openai"` para `triage-on-failure` |
| `ai-model` | Não | Modelo LLM para `triage-on-failure` |

**Outputs:**

| Output | Descrição |
|---|---|
| `passed` | `"true"` ou `"false"` indicando se o flow passou |
| `report-path` | Caminho do relatório Markdown gerado (quando gravado em disco) |
| `report-json-path` | Caminho do relatório JSON gerado (quando gravado em disco) |

---

## 6. Secrets e variáveis de ambiente no GitHub Actions

Configure em **Settings → Secrets and variables → Actions** do repositório adotante:

| Variável / Secret | Obrigatório? | Quando é necessária |
|---|---|---|
| Placeholders de `preflight` (ex.: `QA_USER_EMAIL`, `QA_USER_PASSWORD`) | Obrigatório se usar `${VAR}` no config | Sempre que `mobile-test-automator.config.json` referenciar `${NOME_DA_VAR}` (modo `api` ou `ui`) |
| `ANTHROPIC_API_KEY` | Opcional | Apenas se `triage-on-failure: true` (ou comandos `generate`/`triage`) com provedor `anthropic` |
| `OPENAI_API_KEY` | Opcional | Apenas se `triage-on-failure: true` (ou comandos `generate`/`triage`) com provedor `openai` |
| Env var customizada (`ai.apiKeyEnv`, `--ai-api-key-env` no `run`, ou `--api-key-env` em `generate`/`triage`) | Opcional | Se você configurar outro nome de variável para a chave de API do provedor LLM |

Na Camada 3, reúna essas variáveis em um único secret multilinha (por exemplo `E2E_ENV`) e passe-o como `e2e-env`:

```
QA_USER_EMAIL=qa@example.com
QA_USER_PASSWORD=...
ANTHROPIC_API_KEY=...
```

O workflow recebe só o que estiver nele. Evite `secrets: inherit`, que entregaria todos os secrets do repositório. Use contas de QA descartáveis: PRs de forks não recebem secrets, mas qualquer pessoa pode baixar os artefatos de um repositório público, incluindo o APK/`.app` e os screenshots.

### Proteção e redação automática de segredos

O `mobile-test-automator` coleta automaticamente valores das variáveis referenciadas no `preflight`, do token retornado pelo pre-flight (incluindo sua versão `encodeURIComponent`), além de `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `ai.apiKeyEnv` e de tudo que vier no secret `e2e-env` com 4 caracteres ou mais, substituindo qualquer ocorrência por `[REDACTED]` antes de gravar ou imprimir:
- `stdout` e `stderr` do Maestro / erros de orquestração
- `device.log` (`adb logcat` / `simctl log`)
- `e2e-report.md` e `$GITHUB_STEP_SUMMARY`
- `e2e-report.json` e relatórios do comando `triage`
- JUnit XML e arquivos de texto do `--debug-output`

> **Atenção às variáveis `MAESTRO_*`:** o Maestro copia todas elas para `commands.json`, dentro do `--debug-output`. O workflow reutilizável já redige as que vêm do `e2e-env`. Na Action ou na CLI, liste os nomes das que são secretas em `MTA_SECRET_ENV_NAMES`, separados por espaço (ex.: `MTA_SECRET_ENV_NAMES="MAESTRO_PASSWORD MAESTRO_PIN"`).

---

## 7. Artefatos gerados em cada execução (para times e agentes de IA)

Ao executar com `--report`, `--report-json`, `--junit`, `--debug-output`, `--capture-device-logs` e `--step-summary` (já habilitados no workflow de Camada 3), cada execução produz:

| Artefato | Conteúdo e finalidade |
|---|---|
| `e2e-report.md` e `$GITHUB_STEP_SUMMARY` | Resumo legível para humanos direto na aba Summary do GitHub Actions: status geral, duração, status do preflight/Hoverfly, tabela de casos JUnit, caminhos de logs/screenshots e bloco de triagem por IA (quando habilitado). |
| `e2e-report.json` (`schemaVersion: "1.0"`) | Contrato JSON estruturado e validado via Zod (`executionReportSchema`), sempre gerado mesmo em erro ou falha. |
| JUnit XML (`--junit`) | Padrão `junit` emitido pelo Maestro e consolidado no GitHub Checks via `dorny/test-reporter`. |
| `device.log` (`--capture-device-logs`) | Captura em caso de falha do Maestro (até 400 linhas / 128 KiB finais): `adb logcat -d -t 400` no Android ou `xcrun simctl spawn <device> log show --last 2m --style compact` (só processos de apps instalados, sem os do sistema) no iOS, gravado dentro de `--debug-output` (ou ao lado do relatório). |
| Pasta `--debug-output` | Screenshots de falha, dumps de hierarquia e logs internos do Maestro. |

### Códigos de saída da CLI (`run`)

- `0`: o flow passou.
- `1`: o flow falhou ou houve erro de execução.
- `129`, `130` ou `143`: execução interrompida por SIGHUP, SIGINT (Ctrl+C) ou SIGTERM. O relatório sai com `status: "error"`, sem triagem de IA, e o proxy é desfeito.

### Como um desenvolvedor ou agente de IA consome `e2e-report.json`

Em `e2e-report.json`, inspecione os campos de topo (`schemaVersion: "1.0"`, `status: "passed" | "failed" | "error"`):

1. Verifique `preflight.status` (`"passed"` | `"failed"` | `"skipped"`) e `preflight.error` para distinguir erro de autenticação antes do teste.
2. Verifique `hoverfly.enabled` e `hoverfly.simulationPath` para saber se mocks estavam ativos.
3. Leia `junit.cases[]` (status, `failureMessage`, `stacktrace`) e `maestro.exitCode` / `maestro.stderrExcerpt`.
4. Localize os arquivos em `artifacts.deviceLogPath`, `artifacts.screenshots[]` e `artifacts.textLogs[]`.
5. Se `aiTriage.status === "completed"`, leia `aiTriage.report`:
   - `classification`: `"broken_selector"` | `"real_regression"` | `"environment_flaky"` | `"unknown"`
   - `confidence`: `"high"` | `"medium"` | `"low"`
   - `summary`, `rootCause`, `failedStep`, `recommendedActions`
   - `selectorFix`: sugestão de `oldSelector` → `suggestedSelector` e `patchedFlowYaml` (apenas sugestão para revisão humana — o arquivo original do flow nunca é modificado automaticamente).

---

## 8. Checklist de validação de integração (para humanos e agentes de IA)

Antes de considerar a integração concluída no repositório adotante, valide todos os itens abaixo em ordem:

- [ ] **1. Diagnóstico limpo (`doctor`):**
  `mobile-test-automator doctor --platform <android|ios> --config mobile-test-automator.config.json` retorna código de saída `0` (`Summary: ... 0 failed`).
- [ ] **2. Pre-flight sem tokens fabricados:**
  `mobile-test-automator.config.json` usa `mode: "api"` ou `mode: "ui"` com placeholders `${ENV_VAR}` (nunca credenciais hardcoded no JSON).
- [ ] **3. Execução determinística com relatórios:**
  `mobile-test-automator run <flow.yaml> -c mobile-test-automator.config.json --platform <android|ios> --junit reports/junit.xml --debug-output reports/debug --report reports/e2e-report.md --report-json reports/e2e-report.json --capture-device-logs` gera `reports/e2e-report.md` e `reports/e2e-report.json` com `"schemaVersion": "1.0"`.
- [ ] **4. Triagem sem mutação de flows:**
  Ao testar `--triage-on-failure` ou `mobile-test-automator triage ...`, confirmar que o diagnóstico é gerado no relatório/Markdown/JSON e que **nenhum arquivo `.yaml` de flow no repositório foi modificado automaticamente** (`git status`).
- [ ] **5. Auditoria de zero segredos nos artefatos:**
  Conferir `reports/e2e-report.md`, `reports/e2e-report.json`, `reports/debug/device.log` e logs do terminal para garantir que tokens de sessão, senhas (`QA_USER_PASSWORD`, etc.) e chaves de IA não aparecem em texto claro (devem aparecer apenas como `[REDACTED]` caso mencionados em algum log).
- [ ] **6. Workflow de CI configurado:**
  `.github/workflows/mobile-e2e.yml` configurado com o secret `e2e-env` (na Opção 1) ou `env:` explícito (na Opção 2) e artefatos de relatório publicados mesmo com `if: always()`.
