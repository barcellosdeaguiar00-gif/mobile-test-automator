# mobile-test-automator

Automação de testes E2E para apps mobile nativos (Android/Jetpack Compose e iOS/SwiftUI), orientada a IA em dois pontos específicos, pensada para rodar inteiramente em runners **hospedados pelo GitHub Actions** (sem device farm, sem self-hosted).

## O problema

Testes E2E mobile tradicionalmente exigem: (1) escrever e manter scripts de automação por plataforma, (2) lidar com dependências de backend reais ou mocks frágeis, (3) repetir login em todo teste, e (4) hardware caro (device farms) para rodar em CI. O `mobile-test-automator` resolve isso com uma camada de orquestração única (mesmo YAML para as duas plataformas), execução 100% determinística, e IA só nos dois momentos em que ela agrega valor real — nunca no caminho crítico da execução.

## Arquitetura decidida

| Camada | Escolha | Por quê (resumo) |
|---|---|---|
| **Motor de execução** | [Maestro](https://maestro.dev) (YAML); Appium é o fallback previsto, ainda não implementado | Mesma sintaxe para Android+iOS, formato mais fácil de gerar/auto-curar por LLM, `runFlow` cobre pre-flight nativamente |
| **Mock/passthrough** | [Hoverfly](https://hoverfly.io) (modo Spy) | Binário único em Go, sem JVM, encaixa num orquestrador Node sem processo Java extra; WireMock documentado como alternativa |
| **Camada de IA** | 2 momentos: geração offline de teste (screenshot+a11y tree → YAML, via PR) e triagem pós-falha assíncrona (seletor quebrado vs. regressão real) | Execução em si fica 100% determinística — IA nunca decide nada durante a rodada |
| **Pre-flight/login** | Fixture de sessão única (`preflight: login`), modos `api` e `ui`, sempre sessão real do backend | Fabricar token derruba a suíte inteira via auto-logout em 401; ver `docs/research/ai-layer.md` |
| **CI** | Apenas runners GitHub-hosted — `ubuntu-latest` (Android) + `macos-15`/`macos-latest` (iOS) em jobs paralelos, nunca no mesmo job macOS | Device farms/self-hosted rejeitados; macOS custa ~10,3x o minuto do Linux |
| **Orquestrador** | TypeScript/Node.js | Suporte nativo a GitHub Actions sem Docker, paridade de SDKs de IA com Python, bindings WebDriver maduros |

Diagrama completo das camadas: [`docs/architecture.md`](docs/architecture.md).

## Como o produto é distribuído

Times **não clonam este repositório**. Integram como qualquer dependência de CI:

1. Instalam o CLI no próprio projeto (`npm install`/`npx mobile-test-automator`), incluindo o wizard `init login`.
2. Referenciam a GitHub Action publicada (`uses: ...`) no workflow do próprio repo — há um workflow reusável de exemplo com os jobs paralelos Android/iOS.
3. Mantêm specs Maestro, config de `preflight: login` e simulações Hoverfly no próprio repo do app.

Detalhes em [`docs/architecture.md`](docs/architecture.md#modelo-de-distribuiçãointegração). Para o passo a passo completo de integração em um repositório adotante (local e GitHub Actions), veja o **[Guia de Adoção e Integração](docs/adoption-guide.md)**.

## Rodando localmente (Quickstart)

### Pré-requisitos

- **Node.js 20+**
- **Maestro CLI** (`maestro`) instalado e no `PATH`
- **Hoverfly 1.12.17 ou mais novo** (`hoverfly`) no `PATH` — opcional se você rodar sem mocks usando `--no-hoverfly`
- **Emulador Android** (`adb` conectado) **ou iOS Simulator** (`xcrun simctl` booted no macOS)

Instale a ferramenta antes de usar os comandos `npx` abaixo:

```bash
npm install --save-dev mobile-test-automator
```

### 1. Verificar o ambiente local (`doctor`)

Valide binários, device/simulador ativo e (opcionalmente) configuração de IA antes da primeira rodada:

```bash
npx mobile-test-automator doctor --platform android
# ou para iOS Simulator + validação de chave de IA:
npx mobile-test-automator doctor --platform ios --ai
```

### 2. Configurar o pre-flight login

Use o wizard interativo para gerar `mobile-test-automator.config.json` (modo `api` ou `ui`, sempre com sessão real do backend):

```bash
npx mobile-test-automator init login
```

Ou comece copiando os arquivos de exemplo prontos em [`examples/`](examples/):

- [`examples/mobile-test-automator.config.json`](examples/mobile-test-automator.config.json) — config agnóstica de plataforma (sem `platform` fixo no `inject`, compatível com `--platform android|ios` em runtime)
- [`examples/hoverfly-simulation.json`](examples/hoverfly-simulation.json) — simulação Hoverfly v5 de exemplo (`GET /api/v1/feature-flags` mockado; demais rotas seguem em passthrough no modo Spy)
- [`examples/smoke-flow.yaml`](examples/smoke-flow.yaml) — flow Maestro determinístico com seletores `id:` e consumo de `${PREFLIGHT_TOKEN}` via `openLink`

Exporte as credenciais de QA referenciadas no config antes de executar:

```bash
export QA_USER_EMAIL="qa@example.com"
export QA_USER_PASSWORD="your-test-password"
```

### 3. Executar testes localmente com relatórios e logs nativos

```bash
npx mobile-test-automator run examples/smoke-flow.yaml \
  -c examples/mobile-test-automator.config.json \
  --platform android \
  --android-proxy \
  --junit reports/junit.xml \
  --debug-output reports/debug \
  --report reports/e2e-report.md \
  --report-json reports/e2e-report.json \
  --capture-device-logs
```

- `--report` e `--report-json` geram os relatórios Markdown e JSON em qualquer desfecho (pass, fail ou erro).
- Para mocks em rotas **HTTPS**, o dispositivo precisa confiar na CA do Hoverfly: veja o [Passo 4 do guia](docs/adoption-guide.md#passo-4-certificado-ca-do-hoverfly-https). No iOS Simulator, troque `--android-proxy` por `--ios-proxy`.
- `--capture-device-logs` coleta logs nativos de crash (`adb logcat` / `simctl log`) em caso de falha.
- Adicione `--triage-on-failure` (com `ANTHROPIC_API_KEY` ou `OPENAI_API_KEY` configurada) para anexar automaticamente a causa raiz provável ao relatório em caso de falha.
- Adicione `--no-hoverfly` para rodar diretamente contra o backend real sem iniciar o proxy Hoverfly.

### 4. Geração offline de flows e triagem pós-falha com IA

- **Gerar um novo flow Maestro para revisão em PR** (nunca em runtime):

  ```bash
  npx mobile-test-automator generate \
    --app-id com.example.app \
    --story "Usuário autenticado conclui o checkout" \
    --screenshot screen.png \
    --hierarchy hierarchy.xml \
    --example examples/smoke-flow.yaml \
    --preflight-env PREFLIGHT_TOKEN \
    -o flows/checkout.yaml
  ```

- **Triar uma falha de forma standalone** a partir dos artefatos de debug:

  ```bash
  npx mobile-test-automator triage \
    -f examples/smoke-flow.yaml \
    --debug-dir reports/debug \
    --junit reports/junit.xml \
    -o reports/triage.md \
    --json-out reports/triage.json
  ```

## Documentação

- [`docs/adoption-guide.md`](docs/adoption-guide.md) — **guia completo e copiável de adoção e integração** (instalação local/npm, setup de config/flows/mocks/CA, GitHub Actions Camada 2 & 3, secrets, artefatos e checklist de validação).
- [`examples/`](examples/) — exemplos prontos para uso local ([`mobile-test-automator.config.json`](examples/mobile-test-automator.config.json), [`hoverfly-simulation.json`](examples/hoverfly-simulation.json), [`smoke-flow.yaml`](examples/smoke-flow.yaml)).

- [`AGENTS.md`](AGENTS.md) — índice rápido do repositório, invariantes arquiteturais e comandos (ponto de entrada para agentes de IA e contribuidores).
- [`docs/architecture.md`](docs/architecture.md) — diagrama de camadas e modelo de distribuição.
- [`docs/app-requirements.md`](docs/app-requirements.md) — checklist do que o app adotante precisa prover (seletores estáveis, confiança no certificado do Hoverfly, canal de pre-flight, tolerância a reset de estado, build de teste em CI).
- [`.github/workflows/mobile-e2e.yml`](.github/workflows/mobile-e2e.yml) — workflow reutilizável (`workflow_call`) de Camada 3 com jobs paralelos Android (`ubuntu-latest`) e iOS (`macos-15`) + relatório JUnit consolidado.
- `docs/research/` — os 6 docs de pesquisa que fundamentam cada decisão acima, verificados com busca ao vivo em 2026-11-20:
  - [`android-testing.md`](docs/research/android-testing.md) — Compose Testing, Espresso, UIAutomator, Maestro, ADB, emulador em CI.
  - [`ios-testing.md`](docs/research/ios-testing.md) — XCTest/Swift Testing, SwiftUI, Maestro no iOS, `simctl`, runners macOS.
  - [`service-virtualization.md`](docs/research/service-virtualization.md) — Hoverfly vs. WireMock vs. mitmproxy/Mockoon/Prism, confiança de certificado.
  - [`ai-layer.md`](docs/research/ai-layer.md) — os dois momentos de IA, mecanismo de pre-flight (`api`/`ui`), por que nunca fabricar token.
  - [`github-actions-pipeline.md`](docs/research/github-actions-pipeline.md) — specs/custo de runners, empacotamento em 3 camadas (CLI + Action fina + workflow de exemplo).
  - [`language-architecture.md`](docs/research/language-architecture.md) — por que TypeScript/Node.js para o orquestrador.

## Status

O workflow reutilizável é testado nos runners do GitHub com uma rota HTTPS mockada e uma em passthrough: Android (API 34) em `ubuntu-latest` e iOS em `macos-15-intel`. O runner arm64 `macos-15`, padrão para consumidores, ainda não foi validado, porque o GitHub não o tem alocado para este repositório.

Núcleo do orquestrador, Camada de IA e DX local implementados em `src/` (CLI com `doctor`, `init login`, `run`, `generate`, `triage`, `device trust-cert|proxy-set|proxy-clear`; `preflight` `api`/`ui`; wrappers de Maestro/Hoverfly; providers multimodais Anthropic/OpenAI sem SDKs extras; relatórios sempre ativos de execução `e2e-report.md` + `e2e-report.json` + `$GITHUB_STEP_SUMMARY` com parsing de JUnit XML, triagem automática pós-falha e captura de logs nativos de crash via `adb logcat`/`simctl log`; exemplos locais em `examples/`; GitHub Action standalone e workflow reutilizável de Camada 3). Pendências conhecidas e próximos passos: [`docs/next-steps.md`](docs/next-steps.md).

## Licença

[MIT](LICENSE)
