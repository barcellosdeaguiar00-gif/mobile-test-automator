# Camada de IA e Pre-flight — Pesquisa

> **Nota de revisão**: este documento foi revisado com busca ao vivo (WebSearch/WebFetch) em 2026-11-20. Foram confirmadas: (1) identidade e propósito de AppAgent, Mobile-Agent/Mobile-Agent-v2 e UI-TARS como agentes de automação de GUI mobile via visão computacional; (2) ausência de plugin oficial de self-healing no Appium, com Healenium como solução de terceiros open-source mais citada (originada no ecossistema Selenium, com suporte a Appium); (3) existência e funcionamento do `storageState` do Playwright como descrito. Links reais na seção Fontes.

## 1. Panorama de ferramentas comerciais de teste com IA

| Ferramenta | Abordagem de IA | Observação |
|---|---|---|
| Testim (Tricentis) | "Smart Locators" — múltiplos atributos do elemento combinados via ML, com pesos que se ajustam para resistir a mudanças de UI | Self-healing automático ao quebrar um seletor |
| Mabl | Plataforma low-code com auto-healing e insights de IA sobre regressões funcionais/visuais | Integração nativa com CI/CD |
| Functionize | Criação de teste via NLP + visão computacional para localizar elementos | Promete resiliência a mudanças de UI via ML |
| ACCELQ | Testing "codeless" com auto-healing e aprendizado contínuo de padrões do app | Agnóstico de plataforma |
| Katalon (StudioAssist) | IA generativa para gerar/explicar scripts, self-healing de "test objects" | Foco em produtividade do autor do teste |
| Applitools Eyes | **Visual AI** — compara screenshots ignorando ruído (antialiasing, fontes) mas detectando mudanças reais de layout/conteúdo | Não depende de locators DOM/accessibility; complementar, não substituto, a Appium/Espresso/XCUITest |

## 2. Self-healing de locators — padrão técnico

Appium não tem self-healing nativo/oficial; vem de camadas acima — comerciais (seção 1) ou de terceiros. Exemplo real confirmado: **Healenium**, biblioteca open-source de self-healing com IA originada no ecossistema Selenium e hoje com suporte a Appium, que detecta locators quebrados em runtime e substitui pelo mais similar. O padrão recorrente é:

- Capturar um **"fingerprint" multi-atributo** do elemento no momento da gravação (resource-id/accessibility-id, texto visível, content-desc, posição relativa na hierarquia, tipo de componente).
- Quando a localização original falha, buscar na nova árvore de acessibilidade o elemento com maior similaridade de fingerprint (não um seletor único e frágil).
- Visual AI (Applitools) opera em outra camada: compara regiões de imagem, útil para detectar regressões visuais que um seletor funcional não capturaria (cor, espaçamento, sobreposição).

## 3. Agentes de IA para GUI mobile (pesquisa acadêmica/open-source)

- **AppAgent** ("AppAgent: Multimodal Agents as Smartphone Users", arXiv 2312.13771, aceito no CHI 2025) — framework multimodal que opera apps Android por meio de um espaço de ações simplificado (tap/swipe), aprendendo por exploração autônoma ou demonstração humana; constrói uma base de conhecimento reutilizável entre tarefas.
- **Mobile-Agent / Mobile-Agent-v2** (Alibaba, Tongyi Lab; "Mobile-Agent: Autonomous Multi-Modal Mobile Device Agent with Visual Perception", ICLR 2024 Workshop; v2 aceito no NeurIPS 2024) — agente multimodal que opera via percepção visual pura (screenshot + OCR/detecção de ícones), sem depender de accessibility tree ou metadados de backend — útil quando o app não expõe bem a hierarquia de acessibilidade.
- **UI-TARS** (ByteDance) — modelo nativo de ação em GUI treinado ponta-a-ponta (percepção visual → raciocínio, inclusive via RL → ação), com "grounding" por coordenadas de imagem, sem depender de accessibility tree; versão UI-TARS-1.5 (2025) suporta desktop, mobile e browser.
- **DroidBot** — ferramenta open-source (não baseada em LLM originalmente) para exploração automática de apps Android via grafos de transição de estado de UI; hoje serve de base para exploração combinada com IA generativa para priorizar caminhos relevantes.
- **Correção**: o item "GPT-Driver" citado na pesquisa original é na verdade um projeto de **direção autônoma veicular** (planejamento de movimento de carros com LLM), não de automação de GUI mobile — não é aplicável aqui. O equivalente correto no domínio mobile é a família AppAgent/Mobile-Agent/UI-TARS acima.

## 4. IA nas IDEs nativas

- **Android Studio + Gemini** — assistente que ajuda a gerar/completar testes Espresso/Compose e explicar falhas; é assistente de desenvolvimento, não motor de execução/cura de testes.
- **Xcode + Apple Intelligence / Predictive Code Completion (Xcode 16+)** — sugestão preditiva de código on-device para escrever testes XCTest mais rápido; também não executa nem cura testes automaticamente.
- **Conclusão**: nenhuma IDE nativa oferece auto-healing de testes em produção hoje — é um gap de mercado que reforça a tese deste produto.

## 5. Padrões de geração de teste a partir de specs

Estrutura de prompt recorrente nas ferramentas do mercado:

```
contexto do app (accessibility tree e/ou screenshot anotado)
+ objetivo em linguagem natural (user story / critério de aceite)
+ few-shot do formato de saída esperado
→ modelo gera o artefato de teste
```

- O artefato de saída deve ser **determinístico e versionável**. YAML do Maestro é o formato mais "amigável a LLM" (compacto, poucos tokens, fácil de validar sintaticamente) comparado a código Appium (Java/Python/JS) ou XCTest em Swift (mais verboso, mas ganha uma camada extra de validação via compilação/tipagem).
- Arquitetura recomendada: gerador agnóstico de modelo via uma interface de mensagens (compatível com padrão OpenAI/Anthropic Messages API), usando **Claude (Anthropic)** como implementação de referência — aproveita visão multimodal para interpretar screenshot + accessibility tree, e se encaixa no ecossistema já usado pelo time (Claude Code/Agent SDK).

## 6. Pre-flight / fixtures reutilizáveis — padrões existentes

| Framework | Mecanismo | Como evita repetir login |
|---|---|---|
| Maestro | `runFlow` (inclui um flow dentro de outro) | Reuso direto do flow de login, mas ainda roda a UI toda vez — simples, porém lento |
| Appium (+ test runner) | Hooks `before`/`beforeEach` | Roda setup comum (login via UI ou via API) antes da suíte |
| Playwright *(referência cross-domain)* | `storageState` | Salva cookies/localStorage após 1 login, reutiliza em todos os testes seguintes — padrão mais maduro de "pular login" |
| Espresso | `@Before` / `@BeforeClass` (JUnit) | Setup por teste/classe; bypass real de login costuma injetar token via `Intent` customizado (`ActivityScenario.launch` com extras) ou gravar direto em `SharedPreferences`/`DataStore` via `adb shell run-as` |
| XCTest/XCUITest | `setUp()` / `setUpWithError()` | Bypass real costuma usar deep link (`xcrun simctl openurl` ou `launchArguments`) com token pré-gerado, ou popular o Keychain do simulador diretamente antes do teste |

**Padrão geral de mercado**: bypass de login é feito por **injeção de estado** (token/sessão) direto no armazenamento do app via ADB/simctl ou deep link — não repetindo o fluxo de UI — e esse estado é cacheado/compartilhado entre execuções quando possível (análogo ao `storageState` do Playwright, que ainda não tem equivalente padronizado no mundo mobile nativo).

## 7. Recomendação

**Onde a IA deve atuar: dois momentos, não três** (a geração e a triagem — ajustando a execução para ficar 100% determinística, sem IA no loop):

1. **Tempo de geração (offline/autoria)**: um modelo multimodal (ex.: Claude com visão) recebe screenshot + accessibility tree do app + user story, e gera o artefato de teste determinístico — preferencialmente YAML Maestro, pela facilidade de validação sintática antes de rodar. Um humano revisa via PR antes de entrar na suíte. Isso dá auditabilidade e evita que o CI dependa de chamada de IA em todo run (custo, latência e determinismo).
2. **Tempo de triagem pós-falha (CI, assíncrono)**: quando um teste falha, a IA recebe o diff de accessibility tree/screenshot antes/depois e classifica: (a) seletor quebrado por mudança legítima de UI → sugere/abre PR corrigindo o seletor; (b) regressão real → anota causa provável no relatório. Esse passo roda **depois** da execução determinística, nunca durante — preserva a reprodutibilidade do teste.
   - Auto-cura "em tempo real" durante a execução (alterar o teste no meio do run) é desencorajada: quebra a reprodutibilidade exigida por um pipeline de CI confiável. Prefira cura assíncrona e versionada (gera PR), nunca silenciosa em runtime.

**Mecanismo de pre-flight recomendado**: um "fixture de sessão" reutilizável, inspirado no `storageState` do Playwright — antes da suíte, roda **uma única vez** um flow de login, captura o token/estado de sessão resultante, e injeta esse estado em cada teste subsequente pelo mecanismo nativo da plataforma (deep link + extras no Android, launch arguments/seeding de Keychain no iOS). Deve ser uma primitiva de primeira classe do orquestrador (declarada uma vez na config, ex. `preflight: login`, referenciada pelos testes) — não lógica duplicada em cada arquivo de teste.

**Dois modos de obter a sessão — ambos devem produzir uma sessão real, emitida pelo backend de verdade, nunca um token fabricado:**

1. **`preflight.login.mode: api` (padrão, mais rápido)** — chamada direta à API de autenticação real (fora do proxy de mock, ou explicitamente numa rota de passthrough), captura o token/cookie de sessão genuíno devolvido pelo backend.
2. **`preflight.login.mode: ui` (nova opção)** — roda o fluxo de login real dentro do app (preenche usuário/senha na tela de login de verdade e navega até a sessão autenticada), uma única vez, e captura o estado de sessão resultante (cookie/token/storage) do mesmo jeito que o modo `api`. Necessário quando não existe endpoint de auth chamável diretamente, ou quando o login tem efeitos colaterais (MFA, device binding, rotação de refresh token) que só o fluxo real de UI dispara corretamente.

Em ambos os modos, o ponto crítico é **nunca fabricar o token manualmente** (ex. escrever um valor arbitrário em `SharedPreferences`/Keychain): o estado capturado precisa ser o que o servidor real de fato emitiu, senão qualquer chamada que o modo Spy do mock deixar passar (passthrough) para o backend real volta `401`. A chamada/fluxo de login em si deve ir direto ao backend real, nunca ser interceptada/mockada pelo Hoverfly — só o restante do tráfego da suíte passa pelo proxy.

**Por que isso é mais grave do que "uma chamada falha":** a maioria dos apps modernos trata `401` de um endpoint principal como sessão inválida e **desloga o usuário automaticamente** (limpa token local, redireciona pra tela de login). Ou seja, um token fabricado não só falha numa chamada isolada — ele derruba a sessão inteira e invalida o resto da suíde depois daquele ponto. Isso reforça por que o pre-flight precisa sempre de uma sessão real (modo `api` ou `ui`), nunca de um valor sintético.

**Refresh token: fora de escopo, por decisão.** A suíte roda em lotes (CI, vida curta); o access token obtido no pre-flight não deve expirar no meio da execução. Não vamos gravar/implementar lógica de refresh automático — se um access token tiver vida curta demais para cobrir um lote, isso é um ajuste de configuração do token de teste (TTL maior para o usuário de QA), não um problema do orquestrador.

**Setup facilitado para o usuário final — skill/comando de onboarding:** em vez do time escrever a config de pre-flight manualmente, o produto expõe um comando de setup interativo na instalação (ex. `npx mobile-test-automator init login`, ou uma skill equivalente no fluxo de IA do time) que pergunta o essencial — modo (`api`/`ui`), endpoint ou passos de UI, onde fica o token na resposta — e já escreve o `preflight: login` pronto no arquivo de config do projeto. Reduz a decisão `api` vs `ui` e o mapeamento de campos a um wizard de poucas perguntas, em vez de documentação que o time precisa ler e replicar à mão.

## Fontes

URLs validadas via busca/fetch ao vivo em 2026-11-20:

- https://www.mabl.com
- https://www.testim.io
- https://www.functionize.com
- https://www.accelq.com
- https://katalon.com
- https://applitools.com
- https://appium.io
- https://maestro.mobile.dev
- https://playwright.dev/docs/auth (conceito de `storageState`, confirmado: salva cookies/localStorage/IndexedDB/WebAuthn após login único e reutiliza via config `storageState`, referência cross-domain)
- https://developer.android.com/training/testing/espresso
- https://developer.apple.com/documentation/xctest
- https://developer.android.com/studio/preview/gemini (Gemini in Android Studio)
- https://arxiv.org/abs/2312.13771 (AppAgent)
- https://github.com/X-PLUG/MobileAgent (Mobile-Agent / Mobile-Agent-v2, Alibaba Tongyi Lab)
- https://github.com/bytedance/UI-TARS (UI-TARS, ByteDance)
- https://github.com/honeynet/droidbot
- https://github.com/qa-guru/healenium (Healenium — self-healing open-source para Selenium/Appium, confirma que não há plugin oficial do Appium, mas há solução de terceiros amplamente usada)
