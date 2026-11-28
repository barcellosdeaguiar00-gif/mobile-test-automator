# Linguagem e Arquitetura do Orquestrador — mobile-test-automator

> **Nota de revisão (2026-11-20):** este documento foi revisado com busca real na web (WebSearch) após o bug de ambiente do aviso anterior ter sido corrigido. Os três pontos mais sensíveis foram verificados: (a) linguagem núcleo do Maestro, (b) maturidade relativa dos SDKs oficiais da Anthropic em TypeScript vs. Python, e (c) recomendação oficial do GitHub para construir Actions em JS/TS via `@actions/toolkit`. Um ajuste de fundo foi feito no item (b): os SDKs oficiais da Anthropic em TypeScript e Python são hoje **paridade first-class** (mesma API — `query()`, hooks, MCP, subagents —, não "TS mais maduro que Python"); o texto anterior overstateava essa diferença. Os demais pontos (Maestro em Kotlin/JVM; `@actions/toolkit` como caminho recomendado pelo GitHub para Actions em JS/TS) foram confirmados como corretos. Links reais na seção de Fontes.

## Contexto e requisitos do orquestrador

O orquestrador do `mobile-test-automator` precisa, simultaneamente:

1. Dirigir testes Android (via `adb` / UIAutomator / Appium) e iOS (via `simctl` / XCUITest / Appium).
2. Integrar chamadas de IA/LLM para geração de testes e auto-cura de seletores.
3. Orquestrar um proxy de mock com **passthrough** (endpoints não mapeados seguem para o serviço real).
4. Suportar um mecanismo de **pre-flight/fixture reutilizável** (ex.: login compartilhado entre testes).
5. Ser empacotável como algo fácil de adotar por qualquer time via **GitHub Actions**, usando apenas runners hospedados pelo GitHub.

## Como ferramentas comparáveis são construídas

| Ferramenta | Linguagem núcleo | Como fala com o device |
|---|---|---|
| **Maestro** | Kotlin/JVM (CLI distribuída como script + JAR) | Instala um APK auxiliar no Android (comunicação via protocolo próprio sobre gRPC/HTTP local) e usa um runner XCUITest próprio + `simctl`/`devicectl` no iOS (`idb` removido na v1.18.0) |
| **Appium** | Núcleo em Node.js, protocolo WebDriver (W3C) | Arquitetura de *drivers* plugáveis: UiAutomator2 (Android, Java/Kotlin por baixo), XCUITest (iOS, via binário WebDriverAgent em Objective-C/Swift que roda como alvo de teste XCTest), Espresso driver também disponível |
| **Detox** (Wix) | JavaScript/Node.js | Feito especificamente para **React Native**, sincroniza com a UI thread do RN (*gray-box testing*). Baixa relevância direta aqui, já que o produto é para apps nativos (Compose/SwiftUI), não RN — mas o padrão de sincronização automática (esperar app ficar "idle" antes de interagir) é uma referência de design valiosa |
| **Playwright** (Microsoft) | TypeScript/Node.js | Não é mobile nativo, mas é a referência de DX e empacotamento de CI: fixtures (`test.extend`), auto-wait, trace viewer, Actions oficiais no GitHub Marketplace, imagens Docker prontas |
| **Fastlane** | Ruby | Não é um framework de teste, é o padrão de fato para build/release/CI em times mobile (`scan`, `gym`, `match`). Mostra como uma linguagem de scripting dinâmica com DSL amigável (Ruby gems como plugins) se torna o "cola" universal adotado por times Android e iOS ao mesmo tempo |

## Trade-offs por critério

### (a) Invocar `adb` / `simctl` / `xcodebuild` via shell
Qualquer linguagem moderna resolve bem isso (Node `child_process`, Python `subprocess`, Go `os/exec`, Kotlin `ProcessBuilder`). **Não é um critério diferenciador.**

### (b) Proxy HTTP para a camada de mock (com passthrough)
- WireMock é JVM — pode ser subido como **subprocesso standalone** (JAR) e controlado via sua Admin API REST, independentemente da linguagem do orquestrador.
- Alternativas "embutíveis" na própria linguagem do orquestrador: `mitmproxy`/`mitmdump` (Python), `http-mitm-proxy` ou `http-proxy` (Node.js), ou um reverse proxy em Go (`net/http/httputil.ReverseProxy`, muito maduro e idiomático para fallback/passthrough).
- Go se destaca tecnicamente aqui pela simplicidade e performance de um reverse proxy com regra de "se não bateu em nenhum mapeamento, repassa para o destino real" — mas isso por si só não compensa abrir mão da maturidade de SDKs de IA (ver item c).

### (c) Maturidade de SDKs de IA/LLM
TypeScript e Python concentram os SDKs oficiais mais maduros (Anthropic, OpenAI, Google), e **entre eles são hoje paridade**: os SDKs oficiais da Anthropic (`anthropic-sdk-typescript` e o SDK Python) expõem a mesma API e o Claude Agent SDK é first-class nas duas linguagens (`query()`, hooks, MCP, subagents, tool use). Não há vantagem técnica de uma sobre a outra nesse critério isolado — a escolha por TS vem dos critérios (d) e do ecossistema de drivers/bindings, não de uma suposta maturidade superior do SDK de IA em si. Go e Kotlin seguem dependendo de bindings comunitários, mais limitados e com menos paridade de features (streaming, tool use, cache).

### (d) Empacotamento como GitHub Action
Actions em JS/TS usam o `@actions/toolkit` (`@actions/core`, `@actions/github`), rodam nativamente no runner (sem build de imagem Docker) e têm setup rápido via `actions/setup-node`. Actions baseadas em Docker aceitam qualquer linguagem, mas pagam o custo de build/pull de imagem e startup mais lento — relevante quando o objetivo é minutos de runner GitHub-hosted (decisão já tomada de não usar device farms).

## Recomendação

**Linguagem primária do orquestrador: TypeScript/Node.js.**

Justificativa:
1. Paridade de SDKs de IA oficiais (Anthropic/OpenAI) entre TS e Python — ambos muito superiores a Go/Kotlin, que dependem de bindings comunitários — combinada com os critérios abaixo, que favorecem TS especificamente.
2. Suporte de primeira classe a GitHub Actions nativas (sem overhead de Docker), o que importa dado que a decisão de execução é restrita a runners hospedados pelo GitHub.
3. Ecossistema maduro de bindings WebDriver (clientes Appium em JS) e de bibliotecas de proxy HTTP.
4. Precedente de sucesso: Playwright prova que uma ferramenta de teste feita em TS por um único vendor pode se tornar padrão de mercado com ótima DX e empacotamento de CI — modelo replicável aqui.

### Onde ainda é necessário código nativo de "cola"
- **Android:** se precisarmos de capacidades alem do que `adb`/UIAutomator2 já expõe, um pequeno APK/instrumentation helper em **Kotlin** (mesmo padrão do APK auxiliar do Maestro).
- **iOS:** um binário XCUITest-like (equivalente ao WebDriverAgent) em **Swift/Objective-C** — mas aqui vale **reutilizar o driver XCUITest do Appium** em vez de escrever um do zero, reduzindo superfície de manutenção nativa.

Esses componentes nativos permanecem pequenos, vivendo como *drivers* chamados pelo orquestrador TS via shell/HTTP — eles não são o núcleo do produto.

### Proxy de mock (passthrough)
> **Atualização (decisão final em `service-virtualization.md`):** o proxy escolhido acabou sendo o **Hoverfly** (binário único em Go, modo Spy nativo, sem JVM), mantido WireMock apenas como fallback documentado.

Recomendado inicialmente nesta etapa: subir **WireMock como subprocesso JVM standalone**, controlado pelo orquestrador TS via sua Admin API REST. Vantagem: reaproveita um proxy maduro, testado em produção por um ecossistema grande, em vez de reimplementar lógica de matching + passthrough HTTPS do zero. Como o runner GitHub-hosted já tem JVM disponível (necessária para builds Android com Gradle), essa dependência extra tem risco técnico baixo. Alternativa a considerar depois, se quisermos remover a dependência de JVM: um proxy leve 100% em TS (`http-mitm-proxy`), ao custo de reconstruir parte da lógica de matching/record que o WireMock já resolve.

### Pre-flight / fixture reutilizável
Estruturar como uma camada de *fixtures* no orquestrador TS, inspirada no modelo de fixtures do Playwright (`test.extend`) e no `runFlow` reutilizável do Maestro. A fixture de pre-flight deve poder, de forma declarativa (YAML/JSON, para não exigir que todo time programe):
1. Disparar deep link com estado pré-setado.
2. Injetar sessão/token diretamente (via `adb shell` manipulando SharedPreferences/Keystore simulado, ou via chamada de API antes do fluxo de UI começar).
3. Cachear o estado de login entre specs dentro da mesma execução de CI, evitando repetir login em cada teste.

## Fontes

> Verificadas por busca ao vivo (WebSearch) em 2026-11-20:

- [mobile-dev-inc/Maestro — GitHub](https://github.com/mobile-dev-inc/maestro) — confirma Kotlin como linguagem predominante do repositório (~69% do código), com TypeScript/Objective-C/Swift/JS/Shell como componentes auxiliares.
- [Maestro — mobile.dev docs](https://maestro.mobile.dev/)
- [anthropic-sdk-typescript — Releases (GitHub)](https://github.com/anthropics/anthropic-sdk-typescript/releases) — SDK oficial Anthropic em TS, v1.0.0 lançada 2026-10-21, releases ativos.
- [Claude Agent SDK — Anthropic docs](https://docs.anthropic.com/) — confirma paridade entre SDKs TS e Python (mesma API: `query()`, hooks, MCP, subagents).
- [actions/toolkit — GitHub](https://github.com/actions/toolkit) — confirma `@actions/core` e `@actions/github` como pacotes recomendados para Actions em Node.js/JS/TS.
- [Creating a JavaScript action — GitHub Docs](https://docs.github.com/actions/tutorials/creating-a-javascript-action) — confirma que esse é o caminho oficialmente documentado/recomendado pelo GitHub.
- [Appium — documentação oficial](https://appium.io/)
- [Appium XCUITest Driver (WebDriverAgent)](https://github.com/appium/appium-xcuitest-driver)
- [Detox — Wix](https://wix.github.io/Detox/)
- [Playwright — Microsoft](https://playwright.dev/)
- [Fastlane](https://fastlane.tools/)
- [WireMock](https://wiremock.org/)
- [OpenAI API / SDKs](https://platform.openai.com/docs)
