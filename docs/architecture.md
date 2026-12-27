# Arquitetura — mobile-test-automator

Diagrama de camadas com as tecnologias decididas em `docs/research/*.md`.

> **O que existe hoje:** tudo, exceto o Appium, o helper Kotlin e o driver XCUITest do Appium, que são caminhos previstos e ainda não implementados. No iOS, o Maestro usa o próprio driver XCTest.

```mermaid
flowchart TB
    subgraph CI["Camada CI — GitHub Actions (runners hospedados pelo GitHub)"]
        direction LR
        RunnerAndroid["ubuntu-latest<br/>(job Android)"]
        RunnerIOS["macos-15 / macos-latest<br/>(job iOS)"]
    end

    subgraph ORCH["Orquestrador — CLI TypeScript/Node.js + GitHub Action (@actions/toolkit, sem Docker)"]
        direction TB
        AIGen["IA — geração offline de teste<br/>(screenshot + a11y tree → Maestro YAML)<br/>revisado via PR"]
        Preflight["Fixture de pre-flight/login<br/>(estilo storageState do Playwright)<br/>deep link / launch args / keychain"]
        ExecCore["Execução — 100% determinística<br/>(sem IA no loop)"]
        AITriage["IA — triagem pós-falha<br/>(seletor quebrado vs. regressão real)"]
    end

    subgraph ENGINE["Motor de teste"]
        Maestro["Maestro (YAML)<br/>primário — Android + iOS"]
        Appium["Appium<br/>fallback avançado"]
    end

    subgraph MOCK["Virtualização de serviço"]
        Hoverfly["Hoverfly (modo Spy)<br/>binário único em Go<br/>controlado via API HTTP<br/>passthrough para endpoints não mapeados"]
    end

    subgraph GLUE["Cola nativa (pequena, não é o núcleo)"]
        KotlinHelper["Helper Kotlin<br/>(Android, se preciso ir além do adb/UIAutomator2)"]
        XCUITestDriver["Driver XCUITest do Appium<br/>(iOS, reaproveitado — sem WebDriverAgent próprio)"]
    end

    subgraph APPS["Apps sob teste"]
        AndroidApp["App Android<br/>(Jetpack Compose)"]
        IOSApp["App iOS<br/>(SwiftUI)"]
    end

    RunnerAndroid --> ORCH
    RunnerIOS --> ORCH

    AIGen --> ExecCore
    Preflight --> ExecCore
    ExecCore --> AITriage

    ExecCore --> Maestro
    ExecCore -.fallback.-> Appium

    Maestro --> KotlinHelper
    Maestro --> XCUITestDriver
    Appium --> KotlinHelper
    Appium --> XCUITestDriver

    ExecCore --> Hoverfly
    Hoverfly -. passthrough .-> AndroidApp
    Hoverfly -. passthrough .-> IOSApp

    KotlinHelper --> AndroidApp
    XCUITestDriver --> IOSApp
```

## Explicação das camadas

1. **CI (GitHub Actions):** dois jobs separados em runners *hospedados pelo GitHub* — nunca Android e iOS no mesmo job macOS (custo ~10x maior que Linux). Dispara o orquestrador.
2. **Orquestrador (TypeScript/Node.js):** o núcleo do produto, empacotado como CLI + Action nativa em JS/TS (sem Docker). Contém:
   - **IA de geração**, só offline, gerando YAML do Maestro a partir de screenshot + árvore de acessibilidade — revisado em PR, não em runtime.
   - **Fixture de pre-flight**, para reaproveitar login/sessão entre specs.
   - **Núcleo de execução**, 100% determinístico — nenhuma IA decide nada durante a rodada de testes.
   - **IA de triagem**, só depois de uma falha, pra classificar seletor quebrado vs. regressão real.
3. **Motor de teste:** Maestro é o caminho principal (YAML único para Android/iOS); Appium é o fallback previsto para quando o Maestro não cobrir o caso (não implementado).
4. **Virtualização de serviço:** Hoverfly roda como binário único em Go (sem dependência de JVM), controlado via API HTTP pelo orquestrador, em modo Spy — serve o que está simulado e repassa (passthrough) para o serviço real quando a rota não está mapeada.
5. **Cola nativa (prevista, não implementada):** pequenos componentes que vivem fora do TS — um helper Kotlin para Android (só se o `adb`/UIAutomator2 não bastar) e o driver XCUITest já existente do Appium para iOS (evitando escrever um WebDriverAgent do zero).
6. **Apps sob teste:** o app Android (Compose) e o app iOS (SwiftUI) do time, inalterados pelo produto — só instrumentados externamente.

## Modelo de distribuição/integração

O produto **não é clonado** pelos times adotantes. Cada time integra o `mobile-test-automator` ao próprio repositório do app, da mesma forma que qualquer dependência de CI:

1. **Instala o CLI** como dependência do projeto (ex. `npm install`/`npx mobile-test-automator`), incluindo o wizard de setup (`npx mobile-test-automator init login`).
2. **Referencia a GitHub Action publicada** (`uses: ...`) no workflow do próprio repo, seguindo o exemplo de workflow reusável fornecido pelo produto (jobs paralelos `ubuntu-latest`/`macos-15` descritos acima).
3. **Mantém os artefatos de teste no próprio repo**: specs Maestro (gerados pela camada de IA e revisados via PR), config de `preflight: login`, e qualquer simulação Hoverfly específica do app.

Ou seja, o produto se distribui como **pacote + Action**, não como código-fonte a ser copiado — o repo `mobile-test-automator` é o único lugar onde o motor/orquestrador evolui; os times consomem versões publicadas dele.
