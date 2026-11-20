# Pipeline em GitHub Actions — runners hospedados (sem device farm, sem self-hosted)

> **Nota de revisão (2026-11-20)**: conteúdo revisado com busca ao vivo na documentação oficial do GitHub (`docs.github.com`) e no repositório `actions/runner-images`. Os pontos antes marcados com ⚠️ foram reconfirmados e corrigidos — ver detalhes nas seções abaixo e links em Fontes.

## 1. Specs dos runners hospedados

### macOS (`macos-15` é hoje a imagem GA recomendada; `macos-14` foi retirada)
- `macos-13` e `macos-14` já foram **retiradas** pelo GitHub Actions (macos-13 em 8 de junho de 2026; macos-14 em 2 de novembro de 2026, há cerca de duas semanas) — não devem mais ser referenciadas em workflows novos. Imagens disponíveis hoje: `macos-15` (arm64; variantes `macos-15-large`/`macos-15-intel` em x64) com **Xcode 16.4** pré-instalado por padrão; e `macos-26` (arm64; variante `macos-26-intel`/`macos-26-large` em x64) com **Xcode 26.6** pré-instalado por padrão. Desde junho de 2026 o label `macos-latest` passou a apontar para `macos-26` (antes apontava para a geração anterior). Cada major version de macOS suporta apenas uma major version de Xcode (com todas as suas minors) pré-instalada; a versão default muda com atualizações das imagens, então vale checar o README do `actions/runner-images` antes de fixar versão em produção.
- É a única opção de runner hospedado capaz de rodar o **Simulador iOS** (exigência de licenciamento da Apple: build/test de iOS só é oficialmente suportado em hardware Apple).
- Também conseguem rodar o **emulador Android** (a imagem inclui Android SDK/emulator), então tecnicamente um único job em `macos-15` pode rodar Android + iOS — mas isso compete pelos mesmos núcleos/memória do runner, então tende a ser mais lento do que separar em jobs paralelos.
- **Multiplicador de custo por minuto confirmado**: segundo a tabela oficial de "per-minute rates" do GitHub Actions, o runner Linux 2-core custa US$ 0,006/min enquanto o runner macOS padrão (3 ou 4 cores) custa US$ 0,062/min — um multiplicador de **~10,3x**, não algo que tenha caído com a migração para Apple Silicon. O macOS continua sendo, de forma consistente, o runner hospedado mais caro da matriz.

### Linux (`ubuntu-latest` / `ubuntu-24.04`)
- Runners padrão: ~4 vCPU / 16GB RAM / ~14GB de disco livre (valor pode variar por imagem).
- **Suporte a KVM confirmado**: desde janeiro de 2024 o GitHub expõe `/dev/kvm` por padrão nos runners Linux x86_64 padrão (`ubuntu-latest`, 2-core, sem precisar de larger runners), permitindo emulação Android acelerada por hardware sem configuração extra — é isso que a `reactivecircus/android-emulator-runner` detecta e aproveita. A documentação oficial confirma: "GitHub-hosted Linux runners support hardware acceleration for Android SDK tools". **Ressalva**: isso vale só para a arquitetura x86_64 — runners Linux ARM64 hospedados pelo GitHub ainda não expõem `/dev/kvm` (limitação do hypervisor; há issue aberta pedindo suporte). Como `ubuntu-latest` hoje é x86_64, isso não afeta a recomendação, mas vale não migrar o job Android para um runner ARM64 sem reconfirmar KVM.
- Não rodam Simulador iOS (sem suporte da Apple fora de hardware Apple).

### Implicação prática
Qualquer suíte que inclua testes iOS obrigatoriamente precisa de pelo menos um job em runner macOS — o mais caro da matriz, a ~10,3x o custo por minuto do Linux. Recomendação: segregar Android (`ubuntu-latest`) e iOS (`macos-15`) em jobs paralelos distintos, nunca forçar os dois no mesmo job macOS, para não pagar o preço do macOS rodando Android também.

## 2. Actions da comunidade já consolidadas

- **`reactivecircus/android-emulator-runner`**: action composta que sobe um AVD (Android Virtual Device), detecta se `/dev/kvm` está disponível e ajusta a estratégia de emulação de acordo. Suporta cache do snapshot do AVD via `actions/cache` para pular boot a frio em execuções subsequentes — reduz drasticamente o tempo de setup do emulador.
- **`maxim-lobanov/setup-xcode`**: fixa/seleciona a versão do Xcode no runner macOS (necessário porque a imagem vem com várias versões pré-instaladas e a versão "latest" muda ao longo do tempo).
- **Cache de dependências**: `actions/cache` chaveado em `Podfile.lock` (CocoaPods), `Package.resolved` (Swift Package Manager) e `*.gradle*`/`gradle-wrapper.properties` (Gradle) para evitar redownload de dependências nativas a cada execução.

## 3. Como produtos parecidos empacotam o setup de CI

- **Maestro**: para o modo gerenciado (Maestro Cloud) distribui uma Action própria (`mobile-dev-inc/action-maestro-cloud`) que faz upload do app + flows para a nuvem deles rodar os testes. No modo open-source/local, a documentação orienta o time a montar o próprio workflow combinando `android-emulator-runner` (Android) ou boot manual de simulador (iOS) com a CLI do Maestro.
- **Appium**: não distribui Action oficial — a prática comum é instalar via `npm`/`pip` dentro do workflow e usar as actions de emulador/simulador citadas acima.
- **Detox / Fastlane**: Fastlane é usado como camada de abstração no lado iOS (`fastlane scan`/`fastlane test`), permitindo que o mesmo comando rode local e em qualquer CI — um padrão de portabilidade que vale copiar: o produto não deveria depender de steps exclusivos do GitHub Actions, e sim expor uma CLI que o workflow apenas invoca.

## 4. Artefatos e relatórios

- `actions/upload-artifact@v4` para publicar screenshots, vídeos de falha e relatórios (JUnit XML).
- Para virar anotação visível direto no Check do PR (sem precisar abrir o artefato), usar uma action de parsing de JUnit (ex.: `dorny/test-reporter` ou `mikepenz/action-junit-report`) que lê o XML e cria annotations/Checks.
- Em pipelines com matrix (Android + iOS em jobs separados), usar `actions/upload-artifact` por job e um job final de agregação com `--merge-multiple` (v4) antes de publicar o relatório consolidado.

## 5. Rodar Android e iOS no mesmo workflow

- Usar `strategy.matrix` com `include` explícito por plataforma (ex.: `{os: ubuntu-latest, platform: android}` e `{os: macos-15, platform: ios}`) em vez de uma matrix genérica — plataformas diferentes têm runners, setup e tempos totalmente diferentes, então matrix "burra" (cross product) não se aplica bem aqui.
- Rodar os dois jobs em paralelo (não sequencial) para não multiplicar o tempo total de pipeline; um job de agregação (`needs: [android, ios]`) consolida o resultado final.
- Evitar rodar emulador Android dentro do mesmo job macOS que já está rodando o simulador iOS — mesmo sendo tecnicamente possível, disputa recursos e tende a tornar ambos mais lentos e mais flaky.

## 6. Recomendação de empacotamento

**Camada 1 — CLI própria do produto** (independente de CI): toda a lógica de orquestração (descobrir specs, rodar testes, aplicar mocks com passthrough, pre-flight) deve viver numa CLI instalável (`npx mobile-test-automator run ...` ou equivalente), não em steps de YAML. Isso segue o padrão Fastlane/Playwright: o mesmo comando funciona local e em qualquer CI, não só GitHub Actions.

**Camada 2 — GitHub Action fina (wrapper)**: publicar uma Action JavaScript/TypeScript (`action.yml` com `runs: using: 'node20'`) que só instala a CLI e a invoca — JS/TS Actions são as únicas que rodam nativamente em todos os runners hospedados (Linux, macOS, Windows) sem overhead de container, diferente de Docker container actions (que só rodam em runners Linux). Isso dá a "qualquer time" um `uses: sua-org/mobile-test-automator@v1` de uma linha.

**Camada 3 — Workflow reutilizável de exemplo** (`workflow_call`): fornecer um workflow pronto com os dois jobs paralelos (Android em `ubuntu-latest` + `android-emulator-runner`, iOS em `macos-15` + `setup-xcode`) chamando a Action da camada 2, mais o job de agregação de relatórios. Times que querem algo "pronto pra copiar" usam esse workflow; times com pipeline próprio usam só a Action da camada 2.

Essa combinação (CLI portátil + Action fina + workflow de exemplo) é o padrão que minimiza fricção de adoção e evita prender o produto só ao GitHub Actions, caso no futuro surja demanda de outro CI.

## Fontes

Verificadas ao vivo em 2026-11-20 contra documentação oficial do GitHub e repositórios oficiais:
- https://docs.github.com/en/actions/reference/runners/github-hosted-runners (specs de CPU/RAM/disco e suporte a hardware acceleration para Android SDK tools nos runners Linux)
- https://docs.github.com/en/billing/concepts/product-billing/github-actions (tabela de per-minute rates: Linux 2-core ≈ US$ 0,006/min vs macOS 3/4-core ≈ US$ 0,062/min → multiplicador ~10,3x)
- https://docs.github.com/en/billing/reference/actions-runner-pricing (referência de pricing dos runners hospedados)
- https://github.com/actions/runner-images (README com tabela de imagens disponíveis: macos-13 e macos-14 retiradas; macos-15 GA com Xcode 16.4 default; macos-26 GA com Xcode 26.6 default; `macos-latest` aponta para macos-26 desde jun/2026)
- https://github.com/ReactiveCircus/android-emulator-runner/issues/370 (anúncio do GitHub em jan/2024 habilitando `/dev/kvm` por padrão nos runners Linux x86_64 padrão)
- https://github.com/actions/runner-images/issues/14062 (confirma que runners Linux ARM64 hospedados ainda não expõem `/dev/kvm`)
- https://github.com/reactivecircus/android-emulator-runner
- https://github.com/maxim-lobanov/setup-xcode
- https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/caching-dependencies-to-speed-up-workflows
- https://docs.maestro.dev (seção de CI)
- https://github.com/actions/upload-artifact
