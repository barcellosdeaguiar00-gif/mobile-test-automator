# mobile-test-automator

Automação de testes E2E para apps mobile nativos (Android/Jetpack Compose e iOS/SwiftUI), orientada a IA em dois pontos específicos, pensada para rodar inteiramente em runners **hospedados pelo GitHub Actions** (sem device farm, sem self-hosted).

## O problema

Testes E2E mobile tradicionalmente exigem: (1) escrever e manter scripts de automação por plataforma, (2) lidar com dependências de backend reais ou mocks frágeis, (3) repetir login em todo teste, e (4) hardware caro (device farms) para rodar em CI. O `mobile-test-automator` resolve isso com uma camada de orquestração única (mesmo YAML para as duas plataformas), execução 100% determinística, e IA só nos dois momentos em que ela agrega valor real — nunca no caminho crítico da execução.

## Arquitetura decidida

| Camada | Escolha | Por quê (resumo) |
|---|---|---|
| **Motor de execução** | [Maestro](https://maestro.dev) (YAML), com Appium como fallback avançado | Mesma sintaxe para Android+iOS, formato mais fácil de gerar/auto-curar por LLM, `runFlow` cobre pre-flight nativamente |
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

Detalhes em [`docs/architecture.md`](docs/architecture.md#modelo-de-distribuiçãointegração).

## Documentação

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

Núcleo do orquestrador e Camada de IA implementados em `src/` (CLI com `init login`, `run`, `generate`, `triage`, `device trust-cert|proxy-set|proxy-clear`; `preflight` `api`/`ui`; wrappers de Maestro/Hoverfly; providers multimodais Anthropic/OpenAI sem SDKs extras; relatórios sempre ativos de execução `e2e-report.md` + `e2e-report.json` + `$GITHUB_STEP_SUMMARY` com parsing de JUnit XML, triagem automática pós-falha e captura de logs nativos de crash via `adb logcat`/`simctl log`; GitHub Action e workflow reutilizável de Camada 3). Pendências conhecidas e próximos passos: [`docs/next-steps.md`](docs/next-steps.md).
