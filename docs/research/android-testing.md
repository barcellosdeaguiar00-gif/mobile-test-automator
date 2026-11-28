# Pesquisa: Ecossistema de Testes Nativos Android

> **Nota de revisão (2026-11-20):** o bloqueio de ambiente da tentativa anterior foi mitigado. Este documento foi revisado com busca ao vivo (WebSearch/WebFetch) cobrindo Maestro/mobile.dev, `reactivecircus/android-emulator-runner`, suporte a KVM em runners GitHub Actions e as APIs de teste do Jetpack Compose mais recentes (releases de Compose até agosto/2026). Os pontos corrigidos estão marcados inline abaixo; os links reais usados na verificação estão na seção Fontes.

## 1. Jetpack Compose Testing APIs

Fonte oficial: [developer.android.com/develop/ui/compose/testing](https://developer.android.com/develop/ui/compose/testing)

- API oficial do Google para testar UIs escritas em Compose, via `ComposeTestRule` / `AndroidComposeTestRule` (JUnit4 rule).
- Baseada em **semantics**: cada nó da árvore de Compose expõe propriedades semânticas (texto, role, estado) que os testes usam para localizar elementos — é conceitualmente parecido com a *accessibility tree*, o que é uma boa notícia para qualquer camada de IA que precise "ver" a tela via dados estruturados em vez de pixels.
- Sincronização automática: a API espera a UI ficar "idle" antes de interagir/afirmar, reduzindo flakiness por race condition — um problema recorrente em testes mobile.
- **Atualização (verificado em 2026-11-20):** a API de testing do Compose evoluiu bastante nos últimos releases. No Compose 1.11 (abril/2026) as APIs de teste "v2" (baseadas em `StandardTestDispatcher`) passaram a ser o padrão, com a v1 (`UnconfinedTestDispatcher`) depreciada. No Compose 1.12 (agosto/2026), `ComposeUiTest`/`ComposeTestRule` e as variantes de `waitUntil*` foram promovidas de experimental para estável, com sincronização no main thread e novas APIs (`hasPendingWork()`, `runWithoutImplicitWait()`) para reduzir flakiness em testes de animação/estado. Isso reforça o ponto já feito abaixo: a API é ativamente mantida pelo Google e fica cada vez mais madura, mas continua sendo uma ferramenta "de dentro" do app, não um motor de automação plugável externamente.
- Setup típico:
  ```kotlin
  @get:Rule val composeTestRule = createComposeRule()
  composeTestRule.setContent { MainScreen(...) }
  composeTestRule.onNodeWithText("Continue").performClick()
  ```
- **Limitação para o nosso produto:** essa API só funciona *dentro* do processo de instrumentação do próprio app (precisa ser compilada junto ao código-fonte do app, roda via Gradle/`androidTestImplementation`). Não é uma ferramenta de automação "de fora" que qualquer time possa plugar sem acesso ao código-fonte — é mais um padrão de teste de unidade/tela que os próprios times Android já devem seguir. Não serve como motor de execução do produto, mas é relevante porque informa que elementos Compose bem instrumentados com semantics (`testTag`, `contentDescription`) facilitam MUITO qualquer ferramenta externa (Espresso, UIAutomator, Maestro, Appium) de localizar elementos de forma estável — deve entrar como **recomendação de boas práticas para os apps consumidores do produto**, não como parte do motor.

## 2. Espresso vs UIAutomator

Fontes oficiais: [training/testing/espresso](https://developer.android.com/training/testing/espresso) e [training/testing/other-components/ui-automator](https://developer.android.com/training/testing/other-components/ui-automator)

- **Espresso**: caixa branca, roda no mesmo processo do app, não atravessa fronteiras de app (não testa notificações, outros apps, system UI). Rápido e determinístico, mas exige acesso ao código-fonte/módulo de teste do app.
- **UIAutomator**: caixa preta, roda fora do processo do app via Accessibility Service do Android, consegue interagir com qualquer app instalado e com UI de sistema (permissões, notificações, deep links entre apps). Desde a versão 2.4, o Google lançou uma **DSL moderna em Kotlin** (`uiAutomator { onElement { textAsString() == "X" }.click() }`) com matching por predicado, watchers para diálogos inesperados (`watchFor(PermissionDialog)`) e captura de screenshot por elemento — isso é **extremamente relevante** para o nosso produto: é uma API oficial do Google, caixa-preta (não exige instrumentar o app-alvo), com uma sintaxe baseada em predicados que uma IA consegue gerar com boa taxa de acerto a partir de linguagem natural.
- UIAutomator também é a base recomendada pelo Google para Macrobenchmark e geração de Baseline Profiles — ou seja, é a ferramenta "oficial" para automação de jornadas de usuário fora do escopo de um único app.
- **Achado relevante para o produto:** o Google já disponibiliza um **Android CLI** (`developer.android.com/tools/agents`) com comandos como `android run` e `screen capture`, pensado para uso agentic/CLI fora do Android Studio — e existe um conceito de **"Android skills"** (`android skills add testing-setup`) para configurar infraestrutura de teste via agente de IA. Isso sinaliza que o próprio Google já está investindo em tooling agent-friendly para testes Android — vale estudar esse CLI mais a fundo numa rodada futura, pode se tornar peça de integração direta.

## 3. Maestro

- **Atualização (verificado em 2026-11-20):** confirmado — Maestro continua open-source sob Apache 2.0, mantido pela mesma empresa fundada por ex-engenheiros do Uber (hoje operando sob a marca/domínio **maestro.dev**, originalmente lançada em 2021 como "mobile.dev"; não houve aquisição por terceiros). O repositório (`github.com/mobile-dev-inc/maestro`) está ativo (milhares de estrelas, commits recentes, issues/PRs abertos). Uma mudança real identificada: o antigo **"Maestro Cloud"** (device farm pago mais barato) foi oficialmente **sunset** e substituído por um novo produto de device farm pago (chamado "Robin" em parte da documentação, mas a página oficial de pricing em 2026 volta a usar o nome "Maestro Cloud" para o novo plano, cobrando por dispositivo concorrente, ~US$250/dispositivo/mês). O CLI, o Maestro Studio e o MCP server continuam gratuitos e open-source — ou seja, a conclusão do documento original (camada paga é opcional e irrelevante para quem só usa runners do GitHub) **permanece válida**, só o nome/estrutura exata do produto pago mudou.
- CLI open-source (licença Apache 2.0) mantido pela mobile.dev, com sintaxe declarativa em **YAML** ("flows"). Exemplo:
  ```yaml
  appId: com.example.app
  ---
  - launchApp
  - tapOn: "Entrar"
  - inputText: "usuario@teste.com"
  ```
- Por baixo dos panos, usa UIAutomator2 no Android e um runner XCUITest próprio + `simctl`/`devicectl` no iOS (o `idb` foi removido no Maestro v1.18.0; ver `ios-testing.md`), abstraindo as duas plataformas na **mesma sintaxe de flow** — esse é o maior diferencial competitivo do Maestro frente a Espresso/XCUITest nativos.
- Suporta `runFlow` (sub-flows reutilizáveis) e tags — mecanismo nativo que mapeia quase diretamente para o requisito de **pre-flight reutilizável** (ex.: um flow `login.yaml` chamado via `runFlow` no início de qualquer outro flow).
- Camada paga opcional é o "Maestro Cloud" (device farm gerenciado) — irrelevante para nós já que a decisão foi usar só runners hospedados pelo GitHub; o CLI em si roda sem custo de licença. (Ver nota de atualização acima sobre o sunset/relançamento desse produto pago — não afeta esta conclusão.)
- Maturidade: mais recente que Espresso/Appium (crescimento forte desde ~2022-2023), adoção crescente em empresas mobile-first, mas histórico mais curto que os concorrentes. Confirmado em 2026-11-20: projeto segue com atividade forte de desenvolvimento e comunidade (16k+ estrelas no GitHub), sem sinais de abandono.
- **Por que isso importa para a camada de IA do produto:** YAML declarativo é o formato mais fácil de **gerar e validar** com um LLM entre todas as opções pesquisadas — baixo boilerplate, schema simples, diffável, fácil de versionar e de "auto-curar" (uma IA pode reescrever só a linha do seletor quebrado sem tocar no resto do flow).

## 4. Appium (driver UiAutomator2)

- Appium é um servidor que implementa o protocolo WebDriver; o driver `UiAutomator2` traduz comandos WebDriver para a API UiAutomator2 do Android (a mesma base usada pelo Maestro, mas exposta via protocolo HTTP/WebDriver em vez de YAML).
- Maturidade altíssima — é o framework de automação mobile mais estabelecido do mercado (mais de uma década), com bindings oficiais para Java, Python, JS/TypeScript, Ruby, C#.
- Mesmo mecanismo (`UiAutomator2` + `XCUITest` driver) cobre Android e iOS, assim como o Maestro — mas com muito mais flexibilidade/plugins (ex.: plugins de execução de shell/adb, plugins de self-healing de terceiros já existentes no ecossistema Appium).
- Desvantagem para o nosso caso: é mais verboso (requer escrever/gerar código em alguma linguagem de programação, não um YAML simples), e precisa de um servidor Appium rodando como peça adicional de infraestrutura — mais partes móveis para orquestrar em CI do que o binário único do Maestro.

## 5. ADB — capacidades relevantes

Fonte oficial: [developer.android.com/studio/command-line/adb](https://developer.android.com/studio/command-line/adb)

Capacidades diretamente úteis para o produto:
- `adb shell am start -a android.intent.action.VIEW -d "myapp://login?token=XYZ"` — deep link direto, caminho mais natural para **bypassar a tela de login no pre-flight** quando o app suporta deep links autenticados.
- `adb shell am instrument` — dispara instrumentação (base de Espresso/UIAutomator em CI).
- `adb shell screenrecord` / `adb exec-out screencap` — captura de vídeo/screenshot, essencial para a camada de triagem de falhas por IA (dar ao modelo uma imagem do estado da tela no momento da falha).
- `adb logcat` — captura de logs, outra fonte de contexto rica para triagem de falhas por IA.
- `adb install` / `adb uninstall` / `adb shell pm clear` — ciclo de vida do app, útil para garantir estado limpo entre execuções (parte do mecanismo de pre-flight).

## 6. Emulador Android em runners hospedados pelo GitHub Actions

- **Atualização (verificado em 2026-11-20):** confirmado — `reactivecircus/android-emulator-runner` continua sendo a action de referência da comunidade para esse caso de uso, com atividade recente no repositório. Existem alguns forks/derivados (ex.: variantes mantidas por outras organizações para necessidades específicas), mas nenhum se estabeleceu como substituto de fato; não há uma action "oficial" do GitHub para isso. A recomendação original se mantém.
- A action da comunidade `reactivecircus/android-emulator-runner` é hoje o padrão de fato para rodar o emulador Android em CI no GitHub Actions. Ela gerencia criação do AVD, boot do emulador e disponibiliza o emulador pronto para o step seguinte rodar `./gradlew connectedCheck` (ou qualquer comando que fale com o `adb`).
- **Sobre KVM — confirmado com ressalva importante:** o suporte a `/dev/kvm` nos runners Linux padrão (`ubuntu-latest`, x86_64) hospedados pelo GitHub passou a existir por padrão **a partir de janeiro de 2024** (antes disso, só os "larger runners" tinham aceleração de hardware, desde fevereiro/2023). Isso bate com a verificação feita em outra parte desta rodada de pesquisa. **Ressalva que o texto original não mencionava:** esse suporte a KVM é **específico de runners Linux x86_64** — runners Linux **ARM64** (`ubuntu-24.04-arm` etc.) hospedados pelo GitHub **não têm KVM/aceleração de hardware equivalente** disponível hoje. Para este produto isso não é um bloqueio (a escolha é usar runners Linux x64 padrão), mas é relevante registrar caso a arquitetura do runner mude no futuro (ex.: migração para ARM por custo).
- Runners macOS também suportam o emulador (usado quando o mesmo job/matriz já precisa de macOS por conta do iOS), mas o minuto de runner macOS tem multiplicador de custo mais alto no billing do GitHub Actions — não vale usar macOS só para rodar o emulador Android se um job Linux resolve.
- Cache de snapshot do AVD (via `actions/cache` na pasta do AVD) reduz bastante o tempo de boot em execuções subsequentes — importante para manter o pipeline rápido o suficiente para rodar em todo PR.
- Escolha de API level/imagem: recomenda-se fixar uma imagem `google_apis` (ou `google_apis_playstore` se o teste depender de Play Services) numa API level LTS recente, para equilibrar fidelidade e velocidade de boot.

## 7. Firebase Test Lab (referência, não é o alvo de execução)

- Serviço do Google Cloud para rodar testes em grade de dispositivos físicos/virtuais reais, incluindo o "Robo test" (crawler automático que explora o app sem script).
- Não é o alvo de execução escolhido para este produto (decisão: só runners hospedados pelo GitHub), mas serve como referência de boas práticas do próprio Google: eles investem em exploração automática (próximo do conceito de "agente autônomo" que ficou como opção descartada nesta fase) como *complemento*, não substituto, de testes deterministas escritos — reforça que a abordagem em camadas (geração + execução determinística + auto-cura) escolhida para o produto está alinhada com a direção do mercado.

## 8. Matriz comparativa

| Ferramenta | Geração/execução por IA | Encaixe em GH Actions (hosted) | Maturidade/manutenção | Custo | Bypass de login (pre-flight) |
|---|---|---|---|---|---|
| Compose Testing (ComposeTestRule) | Baixa (exige código-fonte do app, não é motor plugável) | Alta (JVM/instrumented local) | Alta (oficial Google) | Baixo | N/A — não é E2E |
| Espresso | Média (API Kotlin/Java, precisa de IDs estáveis) | Alta | Alta (oficial Google) | Baixo | Via `espresso-intents`, limitado |
| UIAutomator (DSL moderna 2.4) | Média-alta (predicados legíveis, caixa-preta) | Alta | Média (API nova, ainda alpha) | Baixo | Boa — `startIntent`/deep link nativo |
| **Maestro** | **Alta** (YAML declarativo, fácil de gerar/auto-curar por LLM) | Alta (binário único) | Média-alta (mercado crescente) | Baixo (CLI grátis) | **Boa** — `runFlow` reutilizável mapeia direto para pre-flight |
| Appium + UiAutomator2 | Média (código, mais boilerplate) | Média-alta (precisa servidor Appium) | Altíssima (mais madura do mercado) | Baixo (infra maior) | Boa, via hooks/plugins |

## 9. Recomendação

**Usar Maestro como motor de execução primário** para a camada Android (e, pela mesma lógica, para iOS — ver doc `ios-testing.md`), por três motivos:

1. É o formato mais amigável para a camada de IA do produto: YAML declarativo é o que um LLM gera com maior taxa de acerto e que é mais fácil de auto-curar (reescrever só o seletor quebrado) sem reescrever lógica de programação.
2. Resolve Android e iOS com a **mesma sintaxe de flow**, o que simplifica demais a camada de orquestração e geração por IA — não precisamos de dois geradores diferentes por plataforma.
3. `runFlow` cobre nativamente o requisito de **pre-flight reutilizável** (login compartilhado entre testes) sem precisar construir esse mecanismo do zero.

**Manter Appium como "escape hatch"** para cenários que o Maestro não cobrir bem (plugins corporativos específicos, interações muito granulares, necessidade de bindings de linguagem) — não como motor principal, mas como opção de extensão.

**UIAutomator moderno e Espresso ficam fora do motor do produto**, mas devem entrar como *guia de boas práticas* recomendado aos times consumidores (testTag/contentDescription bem definidos em Compose e View, facilita MUITO a estabilidade de qualquer seletor usado pelo Maestro por cima).

## Fontes

- [Jetpack Compose Testing](https://developer.android.com/develop/ui/compose/testing) — verificado em sessão anterior
- [Espresso](https://developer.android.com/training/testing/espresso) — verificado em sessão anterior
- [UI Automator (DSL moderna)](https://developer.android.com/training/testing/other-components/ui-automator) — verificado em sessão anterior
- [Continuous Integration (Android testing)](https://developer.android.com/training/testing/continuous-integration) — verificado em sessão anterior
- [ADB](https://developer.android.com/studio/command-line/adb) — verificado em sessão anterior
- [Compose UI releases (Jetpack)](https://developer.android.com/jetpack/androidx/releases/compose-ui) — verificado em 2026-11-20
- [What's new in Jetpack Compose — August '26 release](https://android-developers.googleblog.com/2026/08/jetpack-compose-august-2026-release.html) — verificado em 2026-11-20 (promoção de `ComposeUiTest`/`ComposeTestRule` para estável, novas APIs `hasPendingWork`/`runWithoutImplicitWait`)
- [Maestro — repositório oficial (mobile-dev-inc/maestro)](https://github.com/mobile-dev-inc/maestro) — verificado em 2026-11-20 (Apache 2.0, mantido ativamente)
- [Maestro — "Announcing mobile.dev"](https://maestro.dev/blog/announcing-mobile-dev) — verificado em 2026-11-20 (origem da marca, 2021)
- [GitHub Discussion — status do Maestro Studio e sunset do Maestro Cloud](https://github.com/mobile-dev-inc/Maestro/discussions/2314) — verificado em 2026-11-20
- [Maestro vs Appium: 10x Faster, With Caveats](https://devicelab.dev/blog/maestro-vs-appium-2025) — verificado em 2026-11-20
- [android-emulator-runner (ReactiveCircus) — ecosyste.ms](https://awesome.ecosyste.ms/projects/github.com/ReactiveCircus/android-emulator-runner) — verificado em 2026-11-20 (atividade recente confirmada)
- [GitHub Community Discussion #8305 — KVM support on hosted runners](https://github.com/orgs/community/discussions/8305) — verificado em 2026-11-20 (KVM padrão em runners Linux x86_64 desde jan/2024; sem suporte equivalente em ARM64)
- [GitHub Docs — Larger runners reference](https://docs.github.com/en/actions/reference/runners/larger-runners) — verificado em 2026-11-20
- Appium (driver UiAutomator2) e Firebase Test Lab — conteúdo já estável/bem documentado; não foi encontrada nenhuma mudança relevante que invalide o texto original nesta revisão.
