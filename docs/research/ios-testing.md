# Pesquisa: Stack de Testes Nativos iOS

> **Nota de revisão (2026-11-20)**: este documento foi revisado com busca na web ao vivo (WebSearch/WebFetch) nesta data. As afirmações sobre Xcode, Swift Testing vs. XCUITest, arquitetura do Maestro no iOS e specs/custo de runners macOS hospedados pelo GitHub Actions foram conferidas contra fontes oficiais (GitHub Docs, repositório `actions/runner-images`, blog/docs do Maestro) e corrigidas onde necessário. Links reais na seção **Fontes** ao final. Pontos relevantes que mudaram desde a versão anterior (baseada em conhecimento até jan/2026, não verificado ao vivo): a imagem `macos-14` foi descontinuada (deprecation em 2 de novembro de 2026), a imagem padrão hoje é `macos-26` (label `macos-latest`) com Xcode 26.6 como default, e o multiplicador de custo de runners macOS foi confirmado em ~10,3x o custo de um runner Linux 2-core.

## 1. XCTest / XCUITest vs. Swift Testing

- **XCTest** é o framework de testes original da Apple (Objective-C/Swift). Inclui `XCTestCase` para testes unitários/integração e, dentro dele, as APIs de **XCUITest** (`XCUIApplication`, `XCUIElement`, `XCUIElementQuery`) para testes de UI/end-to-end. XCUITest funciona como *black-box*: sintetiza toques e gestos reais via Accessibility, rodando o app sob teste em um processo separado do processo de teste.
- **Swift Testing** é o framework novo da Apple, anunciado na WWDC24 (Xcode 16), baseado em macros (`@Test`, `@Suite`, `#expect`, `#require`). É mais idiomático em Swift: suporta testes parametrizados nativamente, *traits*, melhor integração com `async/await`, e executa testes em paralelo por padrão.
- **Importante para a decisão de arquitetura (reconfirmado em 2026-11-20)**: Swift Testing substitui o XCTest para testes unitários/de integração, mas **não substitui o XCUITest** — não existem (ainda) primitivas de automação de UI (tap, swipe, query de elementos) em Swift Testing. A própria Apple confirmou na WWDC26 que as APIs de automação de UI e de performance continuam exclusivas do XCTest; não há sinal de um substituto para XCUITest no horizonte. Para qualquer teste de ponta a ponta que precise dirigir a interface, XCUITest (hoje na versão do Xcode 26.6, default dos runners atuais) continua sendo a base da Apple. Os dois frameworks coexistem no mesmo projeto/target sem conflito, e o Xcode unifica os relatórios de execução.
- Sessões de referência da Apple (WWDC24): "Meet Swift Testing", "Go further with Swift Testing", "Explore testing in Xcode".

## 2. Testes para SwiftUI

- **Boa prática oficial da Apple**: usar `.accessibilityIdentifier("...")` nas views SwiftUI para dar ao XCUITest um hook estável, em vez de casar por texto/label (que quebra com localização e mudanças de copy).
- **ViewInspector** (`nalexn/ViewInspector`, open-source): permite inspecionar a árvore de views SwiftUI diretamente em testes unitários, sem precisar subir todo o runner de UI test — feedback mais rápido. Contras: depende de introspecção não-oficial dos internals do SwiftUI, podendo quebrar entre versões de Xcode/SwiftUI; não é suportado oficialmente pela Apple.
- **swift-snapshot-testing** (Point-Free, open-source): testes de snapshot/golden-image para views SwiftUI e outros tipos. Útil para regressão visual, roda como teste unitário (não precisa dirigir a UI via simulador), mas os snapshots são sensíveis à versão de OS/renderização — exige imagem de CI estável para evitar flakiness.
- **Xcode Previews**: não é um framework de teste, mas cada vez mais combinado com testes de snapshot (capturar o output do `PreviewProvider`/macro `#Preview` como baseline visual).
- Padrão recomendado pela própria Apple: manter views "burras", testar lógica/view-model com XCTest ou Swift Testing, e reservar XCUITest para poucos fluxos críticos de ponta a ponta (testes de UI são lentos e mais frágeis que testes unitários).

## 3. Maestro no iOS

- **Confirmado (2026-11-20)**: Maestro (mobile.dev) usava inicialmente o **idb** (iOS Development Bridge, originado no Facebook) para controlar o simulador, mas o abandonou por limitações (ex.: `UITabBar` não era corretamente enumerado pelo idb, hierarquia de view mais pobre). Desde a **versão 1.18.0**, o driver oficial de iOS foi reconstruído sobre **XCUITest**: um runner XCTest customizado é instalado/assinado junto com o app sob teste e expõe um servidor HTTP (endpoints como `/runningApp` para extrair a hierarquia de views), coordenando com `simctl`/`devicectl` para gestão do dispositivo/simulador. Essa arquitetura é conceitualmente parecida com o WebDriverAgent do Appium, e também funciona em dispositivos físicos com o devido code signing.
- O diferencial central do Maestro é abstrair Android e iOS no **mesmo formato declarativo YAML** (`tapOn`, `assertVisible`, `inputText`, `runFlow`, etc.). Isso importa diretamente para a camada de IA do nosso produto: YAML declarativo é um alvo de geração muito mais seguro e restrito para um LLM do que código imperativo de cliente WebDriver.
- Requer Xcode command line tools e um Mac real (ou runner macOS) para rodar flows iOS, já que no fim das contas ele dirige o simulador da mesma forma que o XCUITest.
- Licenciamento: o CLI do Maestro é open-source (Apache 2.0); o que é pago é a camada de nuvem (Maestro Cloud, device farm, dashboards). Como a decisão já tomada é usar **somente runners hospedados pelo GitHub**, usaríamos o CLI OSS direto no runner macOS, sem depender do Maestro Cloud.

## 4. Appium + driver XCUITest

- O `appium-xcuitest-driver` funciona instalando o **WebDriverAgent** (servidor HTTP baseado em XCTest, originado no Facebook, hoje mantido sob o guarda-chuva do Appium) no simulador/dispositivo. O servidor Node.js do Appium traduz chamadas do protocolo WebDriver para o WebDriverAgent, que por sua vez dirige o app via `XCUIApplication`.
- Pontos fortes: ecossistema enorme, bibliotecas cliente em várias linguagens (Java, Python, JS, Ruby, C#), funciona para app nativo e WebView/híbrido, muito maduro e testado em escala.
- Pontos fracos frente ao Maestro, no nosso contexto: setup bem mais complexo (assinatura de código e provisioning profile do WebDriverAgent, boot da sessão costuma adicionar 30-60s+ por execução), e estilo de script imperativo (localizar elemento → agir) em vez de declarativo — pior alvo de geração para IA do que YAML.

## 5. `simctl` e o mecanismo de pre-flight / bypass de login

Comandos relevantes para a arquitetura de pre-flight reutilizável definida para o produto:

- `xcrun simctl boot <device>` / `install` / `launch` — ciclo de vida básico do app no simulador.
- `xcrun simctl openurl <device> <url>` — **mecanismo principal de bypass de login**: dispara um deep link diretamente numa rota autenticada, assumindo que o app aceite (em build de teste/dev) um deep link com um token de sessão pré-emitido.
- `xcrun simctl keychain <device> add-root-cert <cert>` — instala um certificado CA confiável no simulador. É a peça que conecta diretamente com o requisito de **mock com passthrough**: é assim que o simulador passa a confiar no certificado do proxy (Hoverfly, ou alternativas como WireMock/mitmproxy) para poder interceptar tráfego HTTPS sem o app rejeitar o certificado.
- `xcrun simctl erase <device>` — reseta o estado do simulador entre execuções, garantindo determinismo no pre-flight (sem resíduo de sessão/keychain de execução anterior).
- `xcrun simctl push` — simula push notifications, útil se algum fluxo de pre-flight depender disso.

## 6. Runners macOS hospedados pelo GitHub Actions

*(seção verificada ao vivo em 2026-11-20 — ver Fontes)*

- A imagem padrão hoje (`macos-latest`) é **macOS 26** (labels `macos-26` / `macos-26-xlarge` para Apple Silicon, `macos-latest-large` / `macos-26-intel` / `macos-26-large` para o variante Intel). A imagem `macos-15` ainda é suportada; **`macos-14` foi descontinuada em 2 de novembro de 2026**. Há também uma imagem preview `xcode-27` / `xcode-27-xlarge`. Como regra, o GitHub só mantém uma versão major de Xcode suportada por versão de macOS (com todas as minors dessa major incluídas).
- A imagem `macos-26` traz **sete versões de Xcode pré-instaladas** (26.0.1, 26.1.1, 26.2, 26.3, 26.4.1, 26.5 e 26.6), com **Xcode 26.6 como default**, cobrindo SDKs de iOS 26.0 a 26.5 com os simuladores correspondentes. Continua válido fixar uma versão específica via `xcode-select` ou a action `maxim-lobanov/setup-xcode` em vez de depender do default de `macos-latest`, para não quebrar silenciosamente quando o GitHub rotaciona a imagem/versão padrão.
- O repositório `actions/runner-images` continua sendo a fonte de verdade sobre exatamente quais versões de Xcode/SDK vêm em cada imagem (ver `images/macos/macos-26-Readme.md`).
- **Custo confirmado na documentação oficial de billing do GitHub**: runners macOS custam **US$ 0,062/minuto** (faixa 3‑core/4‑core) contra **US$ 0,006/minuto** para Linux 2‑core — um multiplicador de **~10,3x**. Esse número é consistente com o valor histórico; vale reconferir periodicamente, pois o GitHub já ajustou essas tabelas no passado.
- Boot do simulador + primeira indexação continuam adicionando overhead não-trivial por job; bom candidato a cache (snapshot de simulador, cache de DerivedData/SwiftPM) para reduzir minutos pagos, dado o multiplicador de custo acima.
- Limites de paralelismo para runners macOS tendem a ser mais baixos que para Linux, dependendo do plano da conta/organização — verificar no plano específico antes de desenhar a matriz de execução (não há um número único público que sirva para todos os planos).

## 7. Matriz comparativa

| Critério | Maestro (YAML) | Appium + XCUITest driver | XCTest/XCUITest puro (Swift) |
|---|---|---|---|
| Facilidade de geração por IA | Alta — YAML declarativo, curto, fácil de validar/gerar | Baixa/Média — código imperativo, mais verboso | Baixa — requer gerar código Swift compilável |
| Encaixe em runner GitHub hospedado | Alto — CLI simples, sem servidor adicional além do simulador | Médio — exige WebDriverAgent + assinatura, mais passos de setup | Alto — nativo do toolchain Xcode, mas preso ao projeto Xcode do app |
| Maturidade/manutenção | Média-alta, comunidade ativa, mobile.dev mantém | Alta, muito maduro, usado em escala há anos | Altíssima (é da Apple), porém sem abstração cross-platform |
| Custo operacional | Baixo (CLI OSS, sem cloud necessária com runners próprios) | Baixo (OSS), mas sessões mais lentas = mais minutos de CI | Baixo, mas exige escrever/manter testes dentro do próprio app |
| Suporte a pre-flight/deep link | Alto — `runFlow` reutilizável + chamadas de simctl por baixo | Médio — possível via comandos adb/simctl paralelos, mais boilerplate | Alto, mas manual (código Swift próprio) |
| Portabilidade do script para Android | Total — mesmo YAML roda nos dois | Parcial — clientes similares, mas scripts são por plataforma | Nenhuma — é exclusivo do ecossistema Apple |

## 8. Recomendação

Usar **Maestro como camada de execução primária no iOS**, pelos mesmos motivos que no Android: formato declarativo único entre as duas plataformas (um só alvo de geração para a camada de IA), setup mais simples em runner hospedado, e hooks de `simctl` acessíveis para o mecanismo de pre-flight (deep link) e para instalar o certificado do proxy de mock.

- Manter **Appium + XCUITest driver** documentado como *fallback* para casos que o YAML do Maestro não cobrir bem (gestos muito específicos, asserts profundos na árvore de acessibilidade) — não como caminho principal.
- Não tentar competir com XCTest/Swift Testing no nível de testes unitários/de view-model — isso é responsabilidade do próprio time de app, fora do escopo deste produto de automação E2E.
- O mecanismo de pre-flight reutilizável (login único, deep link) e a instalação do certificado do proxy de mock devem ser implementados como uma camada fina sobre `simctl`, acionada antes de cada suíte via Maestro (`runFlow` de setup) ou por um passo de workflow do GitHub Actions dedicado.

## Fontes

Revisão com busca ao vivo em **2026-11-20**. Fontes consultadas e confirmadas nesta revisão:

- [Apple Developer — Swift Testing](https://developer.apple.com/documentation/testing) — framework, macros e relação com XCTest.
- WWDC26 (via cobertura de terceiros) confirmando que automação de UI e APIs de performance permanecem exclusivas do XCTest/XCUITest — ver cobertura em [Quash — Best iOS Testing Tools Compared in 2026: Swift Testing](https://quashbugs.com/blog/best-ios-testing-tools) e [Drizz.dev — Swift Testing Framework: A Guide for iOS Teams](https://www.drizz.dev/post/swift-testing-framework).
- [GitHub — About GitHub-hosted runners](https://docs.github.com/en/actions/using-github-hosted-runners/using-github-hosted-runners/about-github-hosted-runners) — labels de imagem macOS disponíveis (`macos-latest`/`macos-26`, `macos-15`, deprecação de `macos-14` em 2/11/2026, preview `xcode-27`).
- [GitHub — About billing for GitHub Actions](https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions) — tabela de preço por minuto: macOS US$ 0,062/min vs. Linux 2-core US$ 0,006/min (multiplicador ~10,3x).
- [`actions/runner-images`](https://github.com/actions/runner-images) e especificamente [`images/macos/macos-26-Readme.md`](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-Readme.md) — inventário de Xcode (26.0.1 a 26.6, default 26.6) e SDKs iOS (26.0–26.5) na imagem atual.
- [Maestro — Re-Building the iOS Driver](https://maestro.dev/blog/maestro-re-building-the-ios-driver) e análise técnica em [DeepWiki — Maestro iOS Driver Architecture](https://deepwiki.com/mobile-dev-inc/Maestro/4.1-ios-driver-architecture) — confirma a migração de idb para um runner XCTest/XCUITest customizado com servidor HTTP a partir da v1.18.0, coordenando com `simctl`/`devicectl`.
- [Maestro Docs — Platform Support (iOS)](https://docs.maestro.dev/platform-support/ios) — descrição da camada de automação via accessibility/frames, agnóstica de framework do app (Swift/SwiftUI/Flutter/React Native).

Fontes ainda não re-verificadas ao vivo nesta rodada (baixo risco de terem mudado, mas recomenda-se checar antes de decisão final de arquitetura):

- `https://appium.github.io/appium-xcuitest-driver/latest/`
- `https://github.com/appium/WebDriverAgent`
- `https://developer.apple.com/documentation/xctest`
- `https://github.com/nalexn/ViewInspector`
- `https://github.com/pointfreeco/swift-snapshot-testing`
