# Service Virtualization e Mock com Passthrough

> **Nota de revisão (2026-11-20):** este documento foi revisado com busca na web ao vivo (WebSearch/WebFetch) nesta data. Os pontos críticos — padrão oficial de proxy/catch-all do WireMock, status de manutenção do Hoverfly, e os comandos de confiança de certificado em Android/iOS — foram confirmados contra fontes atuais (ver seção de Fontes no final). Pequenos ajustes de precisão foram aplicados onde o texto original (escrito sem busca real) estava impreciso ou incompleto; nenhum erro grave foi encontrado nas recomendações centrais.

## 1. Requisito

Mock seletivo por endpoint: o que estiver mapeado é mockado; qualquer chamada **sem mapeamento** deve seguir (passthrough) para o backend real, de forma transparente ao app. Isso é diferente de um mock server "fechado" (tipo json-server simples), que normalmente só serve o que está configurado e falha/404 no resto.

## 2. Ferramentas avaliadas

### WireMock
- Servidor HTTP standalone (JAR Java ou imagem Docker oficial `wiremock/wiremock`), também existe como lib embarcada em testes JVM.
- Suporta **modo proxy**: pode atuar como proxy reverso para um `proxyBaseUrl`, repassando requisições.
- **Padrão de passthrough seletivo**: define-se stubs explícitos com prioridade alta (número menor = mais prioritário, ex. `atPriority(1)`) para os endpoints que você quer mockar, e um stub "catch-all" de prioridade baixa (ex. `atPriority(10)`, `urlPattern: ".*"`) cuja resposta usa `proxyBaseUrl`/`proxiedFrom(...)` apontando para o serviço real. Tudo que não casar com um stub específico cai nesse catch-all e é repassado ao backend original. **Confirmado via documentação oficial (wiremock.org/docs/proxying/) em 2026-11-20**: esse é literalmente o padrão "proxy/intercept" descrito pelo próprio WireMock — "a low priority proxy mapping with a broad URL match and any number of higher priority stub mappings" — não é um hack.
- **Record & Playback**: WireMock consegue gravar tráfego real (modo proxy + `/__admin/recordings/start` apontando para o `targetBaseUrl`) e converter em stub mappings automaticamente — interessante para popular a biblioteca de mocks inicial a partir de uma sessão real do app, inclusive via IA depois (gerar stubs a partir das gravações).
- Deploy típico: container/sidecar rodando ao lado da execução de testes (ex.: como *service container* num job do GitHub Actions).
- Apontar o tráfego do app: Android emulador acessa o host via `10.0.2.2`; app configurado com proxy nesse endereço, ou proxy global via `adb shell settings put global http_proxy <ip>:<porta>`. iOS Simulator compartilha a pilha de rede do Mac host — normalmente se resolve configurando o proxy do próprio macOS (`networksetup -setwebproxy/-setsecurewebproxy`) ou apontando a app para `localhost:<porta>` diretamente (simulador não precisa do alias especial que o emulador Android exige).

### mitmproxy / mitmdump
- Proxy HTTP(S) escrito em Python, com `mitmdump` para execução headless (bom para CI).
- **Passthrough é o comportamento padrão**: o proxy só modifica/mocka o que um *addon* (script Python) intercepta explicitamente; tudo o mais passa direto. Isso inverte a lógica do WireMock — aqui você escreve a exceção (o que mockar), não a regra geral (o catch-all).
- Altamente scriptável (Python), o que facilita geração dinâmica de mocks, mas isso também significa que "mocks gerados por IA" seriam código Python arbitrário em vez de um formato declarativo simples — mais poder, mais risco/superfície se a geração não for bem controlada.
- Certificado: mitmproxy gera sua própria CA na primeira execução (`~/.mitmproxy/mitmproxy-ca-cert.pem`/`.cer`), processo de instalação em Android/iOS é extremamente bem documentado na comunidade (é a ferramenta mais usada para isso em contextos de pentest/QA mobile).

### Mockoon
- Mock server com GUI própria + CLI (`mockoon-cli`) para uso em CI.
- Tem um **modo proxy nativo por ambiente**: permite configurar uma URL de proxy e a opção de só repassar requisições que não casarem com nenhuma rota configurada — atende o requisito quase "de fábrica", via config declarativa (JSON), o que é amigável para geração por IA.
- Ecossistema e comunidade menores que WireMock; menos presença em pipelines mobile nativos (mais comum em front-end web).

### Prism (Stoplight)
- Mock server orientado a contrato, gera respostas a partir de uma spec OpenAPI; tem um modo `prism proxy` que valida contra a spec e repassa ao upstream.
- Ótimo se a organização já mantém OpenAPI como fonte de verdade; menos flexível como "proxy seletivo genérico" se não houver spec completa e atualizada.

### Hoverfly (SpectoLabs)
- Binário único em Go, bem leve, pensado para *service virtualization* em testes.
- Tem modos explícitos **Simulate / Capture / Spy / Modify** — o modo *Spy* é literalmente "sirva o que eu tenho simulado, repasse (e opcionalmente grave) o que não tenho", nativamente, sem precisar montar um catch-all manual.
- API HTTP para adicionar/remover simulações em runtime — bom encaixe para um orquestrador de testes que injeta mocks específicos por teste.
- Footprint bem menor que WireMock (sem JVM), inicialização rápida — vantagem relevante em runners de CI.
- **Confirmado em 2026-11-20**: o projeto (`SpectoLabs/hoverfly` no GitHub) está ativo e não arquivado, com atividade recente de commits/releases em novembro de 2026. Não é um projeto abandonado.

### json-server (e similares)
- Não foi desenhado para passthrough; é mock puro servido de um arquivo estático. Precisaria de uma camada de proxy na frente para atender o requisito — não é um bom encaixe direto, descartado como opção central.

## 3. Interceptação HTTPS/TLS e confiança de certificado em CI

Qualquer uma dessas ferramentas (exceto se o app só usar HTTP puro) exige que o app confie num certificado raiz da ferramenta de mock para poder interceptar tráfego HTTPS.

- **Android emulador**: o caminho mais confiável em CI é usar uma imagem de emulador não-Google-Play (`google_apis`, não `google_apis_playstore`), que permite `adb root`. Fluxo típico: converter o certificado para o formato esperado pelo Android (`openssl x509 -inform PEM -subject_hash_old -in ca.pem | head -1` → renomear para `<hash>.0`), `adb root`, remount de `/system` como writable, `adb push` do certificado para `/system/etc/security/cacerts/`, `chmod 644`, reboot do emulador. Alternativa mais simples (mas com mais limitações dependendo da `targetSdkVersion` do app) é usar `network_security_config.xml` — **confirmado via documentação oficial do Android (developer.android.com/privacy-and-security/security-config, verificado em 2026-11-20)**: o mecanismo correto é declarar um `<base-config>` ou `<domain-config>` com `<trust-anchors><certificates src="user"/></trust-anchors>` (ou `src="@raw/my_ca"` apontando para o certificado embutido como recurso), referenciado no manifest via `android:networkSecurityConfig`. Para builds de debug sem alterar o código de produção, a forma recomendada pela própria documentação é usar `<debug-overrides>`, que só é aplicado quando `android:debuggable="true"` — essa é a opção mais indicada para um ambiente de testes, por ser isolada do build de release. Isso só funciona se você controla o app sendo testado (precisa poder adicionar o XML e a referência no manifest).
- **iOS Simulator**: Apple oferece um caminho oficial e simples via `simctl`. **Confirmado em 2026-11-20**: o comando correto é `xcrun simctl keychain <device_id|booted> add-root-cert <cert.pem>` (ex. `xcrun simctl keychain booted add-root-cert mycertificate.cer`), exigindo que exista pelo menos um simulador em execução (`booted`) no momento da instalação; o certificado fornecido precisa ser o CA raiz, não apenas o certificado-folha do servidor. Para múltiplos simuladores booted simultaneamente, usa-se o UDID específico em vez de `booted`. Esse comando continua sendo o caminho oficialmente documentado e funciona apenas em simuladores, não em dispositivos físicos. Para rotear o tráfego, como o simulador usa a pilha de rede do Mac host diretamente, costuma bastar configurar o proxy do sistema no runner macOS ou apontar a app para `localhost:<porta>`.

## 4. Execução como serviço em GitHub Actions (runners hospedados)

- WireMock e Hoverfly têm imagens Docker oficiais, dá para subir como *service container* do job (`services:` no YAML do workflow) antes de instalar o app e correr os testes.
- mitmproxy também tem imagem Docker oficial (`mitmproxy/mitmproxy`), mas como o app mobile corre dentro de um emulador/simulador no mesmo runner (não em outro container de rede isolada), normalmente é mais simples rodar o proxy como processo no mesmo runner (não como container de rede separada), para evitar complicação de rede entre containers e o emulador.
- Hoverfly, por ser um binário único, tem o menor custo de boot — relevante porque cada segundo conta em runners hospedados pelo GitHub (billing por minuto).

## 5. Matriz comparativa

| Critério | WireMock | mitmproxy | Mockoon | Prism | Hoverfly |
|---|---|---|---|---|---|
| Passthrough nativo p/ não-mapeado | Via stub catch-all (padrão documentado) | Nativo (comportamento padrão) | Nativo (config de proxy por ambiente) | Via modo proxy, acoplado a spec OpenAPI | Nativo (modo Spy) |
| Interceptação HTTPS | Sim (CA própria) | Sim (CA própria, melhor documentado p/ mobile) | Sim | Sim | Sim |
| Formato de mock amigável p/ geração por IA | Alto (JSON declarativo) | Médio (código Python) | Alto (JSON declarativo) | Médio (depende de spec OpenAPI) | Alto (JSON declarativo) |
| Maturidade/ecossistema | Muito alta | Alta (outro nicho: debugging/security) | Média | Média | Média-alta |
| Footprint/boot em CI | Médio (JVM) | Médio (Python) | Leve | Leve | Muito leve (binário Go) |
| Record-and-playback automático | Sim, nativo e maduro | Possível via script | Limitado | Não é o foco | Sim (modo Capture) |
| Imagem Docker oficial | Sim | Sim | Sim (CLI) | Sim | Sim |

## 6. Recomendação

**Decisão (2026-11-20): Hoverfly como motor central** do mecanismo de mock com passthrough, pelos seguintes motivos:
1. Binário único em Go, sem dependência de JVM — mais leve para subir como subprocesso ao lado de um orquestrador em TypeScript/Node.js (decisão já tomada em `language-architecture.md`), sem precisar gerenciar um processo Java separado.
2. Modo **Spy** nativo implementa exatamente o requisito ("simula o que está mapeado, repassa o resto") sem precisar montar manualmente um stub catch-all por prioridade, como é necessário no WireMock.
3. Footprint e tempo de boot menores — relevante em runners hospedados do GitHub Actions, onde cada minuto é billado (mais ainda em runner macOS, confirmado ~10,3x o custo do Linux).
4. API HTTP para adicionar/remover simulações em runtime se encaixa bem com um orquestrador que injeta mocks específicos por teste/fixture.
5. Projeto confirmado ativo e mantido (não abandonado) em 2026-11-20.

Trade-off aceito: Hoverfly tem ecossistema menor que WireMock e menos precedente de uso combinado com geração de mocks por IA — mitigável porque o formato de simulação do Hoverfly também é JSON declarativo (bom para um LLM gerar/editar), então a perda real é só em maturidade/comunidade, não em capacidade técnica.

**WireMock** fica registrado como alternativa validada, caso o produto precise do ecossistema JVM mais maduro ou do recurso de record-and-playback mais polido (grava sessão real → gera biblioteca de stubs automaticamente) — útil se a adoção em times que já usam stack Java/JVM pesar mais do que o footprint em CI.

**mitmproxy** deve ser considerado como complemento (não substituto) para casos de mock condicional muito dinâmico (ex.: resposta depende de lógica complexa, não só do request) ou para depuração manual de tráfego durante desenvolvimento dos testes — não como motor principal do produto, pela fricção de ter "mock como código Python" em vez de formato declarativo.

## 7. Fontes (verificadas com busca ao vivo em 2026-11-20)

- [Proxying — WireMock](https://wiremock.org/docs/proxying/) — confirma o padrão oficial "proxy/intercept" com stub catch-all de baixa prioridade + `proxyBaseUrl`/`proxiedFrom`.
- [Proxying and proxy stub mappings — WireMock (2.x)](https://wiremock.org/2.x/docs/proxying/)
- [Record and Playback an API to Create a Mock — WireMock](https://wiremock.org/2.x/docs/record-playback/)
- [SpectoLabs/hoverfly — GitHub](https://github.com/spectolabs/hoverfly) — confirma que o projeto está ativo (releases e commits recentes em nov/2026), não arquivado.
- [Network Security Configuration — Android Developers](https://developer.android.com/privacy-and-security/security-config) — confirma sintaxe de `<trust-anchors>`, `<certificates src="user"/>` e `<debug-overrides>` para confiar em CA de teste sem alterar código de produção.
- [Add iOS Simulator root cert with simctl — Mikołaj Wilczek](https://mikolajwilczek.dev/blog/add-root-cert-ios-simulator/) — confirma a sintaxe atual de `xcrun simctl keychain <device_id|booted> add-root-cert <cert>`.
- [How to install self signed CA root certificate on iOS 13 simulators — Apple Developer Forums](https://developer.apple.com/forums/thread/124056)
- https://docs.mitmproxy.org/stable/concepts-certificates/ (referência original, não revalidada nesta rodada)
- https://mockoon.com/docs/latest/proxy-mode/ (referência original, não revalidada nesta rodada)
- https://docs.stoplight.io/docs/prism (referência original, não revalidada nesta rodada)
- https://docs.hoverfly.io/ (referência original, não revalidada nesta rodada)

**Nota**: as três verificações centrais pedidas nesta revisão (WireMock catch-all/proxyBaseUrl, status do Hoverfly, comandos de certificado Android/iOS) foram confirmadas ao vivo. As demais ferramentas (mitmproxy, Mockoon, Prism) mantêm as referências originais, que não foram re-checadas nesta rodada de revisão.
