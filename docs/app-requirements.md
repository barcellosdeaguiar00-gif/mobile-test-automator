# Requisitos para apps adotantes

Documento de pré-requisitos que qualquer app Android/iOS deve satisfazer para se tornar consumidor do `mobile-test-automator`. Distinto da arquitetura do próprio produto (descrita em `docs/architecture.md` e subsidiários), este checklist define o que o time responsável pelo app precisa garantir no código-fonte e pipeline de build para que a automação de testes funcione de forma confiável.

## 1. Seletores estáveis (testTag / accessibilityIdentifier)

**Android — Jetpack Compose:**
- Adicionar `Modifier.testTag("...")` em todos os elementos interativos e chaves da UI.
- Exemplo:
  ```kotlin
  Button(
      onClick = { /* ... */ },
      modifier = Modifier.testTag("login_button")
  ) {
      Text("Entrar")
  }
  ```
- O `testTag` não é exibido aos usuários (é uma propriedade de semantics) e continua funcional independentemente de mudanças de texto, ícone ou label visível.

**Android — Views tradicionais (se houver):**
- Usar `android:tag` ou `android:contentDescription` únicos e estáveis em elementos interativos.
- Preferir atributos específicos da app (ex: `app:testId`) sobre dependências de hierarquia ou texto visível.

**iOS — SwiftUI:**
- Adicionar `.accessibilityIdentifier("...")` em views interativas e estruturais.
- Exemplo:
  ```swift
  Button(action: { /* ... */ }) {
      Text("Entrar")
  }
  .accessibilityIdentifier("login_button")
  ```
- Evitar casar testes por `Text("label visível")` ou `label()`, que quebram com localização e mudanças de copy.

**Por quê:**
- Maestro e, como fallback, UIAutomator2/XCUITest dependem de seletores estáveis. Texto/label muda com localização, design e produto — sem um identificador único, testes quebram sem motivo real.
- Um seletor estável também eleva a taxa de acerto de geração de flows por IA — um modelo consegue apontar para um `testTag` com alta confiança, em vez de tentar adivinhar qual label visível usar.

## 2. Confiança no certificado do proxy de mock (Hoverfly)

Qualquer ferramenta que intercepte tráfego HTTPS (como o Hoverfly) precisa de um certificado raiz de confiança. Este requisito garante que o app aceita o certificado do proxy de mock (`Hoverfly`) sem rejeitá-lo por validação de cadeia.

**Android:**
- A variante de build usada em testes (ex: `debug`, `qa`) precisa ter um arquivo `network_security_config.xml`:
  ```xml
  <?xml version="1.0" encoding="utf-8"?>
  <network-security-config>
      <debug-overrides>
          <trust-anchors>
              <certificates src="user" />
          </trust-anchors>
      </debug-overrides>
  </network-security-config>
  ```
- Referenciar o arquivo no `AndroidManifest.xml`:
  ```xml
  <application
      android:networkSecurityConfig="@xml/network_security_config"
      ...>
  ```
- **Crítico:** o bloco `<debug-overrides>` só é aplicado quando `android:debuggable="true"`, tornando-o seguro de manter isolado do build de release.
- **Alternativa via CI (emulador `google_apis` sem alterar o app):** em emuladores não-Play-Store com `adb root` e `-writable-system`, o CLI também oferece `npx mobile-test-automator device trust-cert --platform android --cert <ca.pem>`, que instala a CA no repositório do sistema: `/system/etc/security/cacerts` até o Android 13 e, no Android 14+, uma cópia montada sobre `/apex/com.android.conscrypt/cacerts` (dura até o emulador reiniciar). Imagens Google Play não permitem `adb root`.

**iOS:**
- Para o Simulator, nenhuma alteração no app é costumeiramente necessária — o comando `xcrun simctl keychain booted add-root-cert <cert>` já basta (instala o certificado a nível de sistema do Simulator).
- **Exceção:** se o app implementa certificate pinning, é necessário um flag de build de teste que desative o pinning durante testes. Certificate pinning ignora a cadeia de confiança do sistema e rejeita qualquer certificado que não seja o esperado — desativar pinning em modo debug permite que o proxy intercepte o tráfego.

## 3. Mecanismo de pre-flight / sessão pré-autenticada

O app precisa de um caminho reproduzível para **autenticar uma única vez** e reutilizar a sessão em todos os testes subsequentes, evitando repetir o fluxo de login a cada execução.

Suporte a um destes dois modos (ou ambos):

**(a) Modo `api`:** endpoint de autenticação chamável fora da UI
- Um endpoint dedicado à autenticação (ex: `/auth/token` via POST com credenciais) que devolve um token ou cookie de sessão.
- Não precisa passar pela tela de login do app — é uma chamada de API direta.
- Mais rápido e determinístico.
- Exemplo: `POST /api/auth/login` com `{"email": "user@test.com", "password": "..."}` → resposta `{"token": "xyz", ...}`.

**(b) Modo `ui`:** fluxo de login real e estável na tela de login
- Um fluxo de login previsível (sem CAPTCHA, sem obstáculos não-determinísticos) que aceita credenciais de um usuário de teste e navega até a sessão autenticada.
- Necessário quando não há endpoint de autenticação independente, ou quando o login tem efeitos colaterais (MFA, device binding, rotação de refresh token) que só a UI dispara.
- Mais lento, mas suporta cenários com lógica de autenticação complexa.

**Mecanismo de injeção de sessão:**
O app precisa de um canal nativo para **receber e aplicar** a sessão capturada (nunca fabricada):

- **Android:**
  - Deep link autenticado via `intent-filter` que aceita o token/sessão e navega diretamente para a área logada.
    ```xml
    <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:scheme="myapp" android:host="login" />
    </intent-filter>
    ```
  - Ou suporte a launch arguments / extras que permitam injetar a sessão via `adb shell am start`.

- **iOS:**
  - Universal Link ou custom URL scheme equivalente que aceita o token/sessão.
    ```swift
    .onOpenURL { url in
        if url.scheme == "myapp" && url.host == "login" {
            // extrai token e navega para sessão autenticada
        }
    }
    ```
  - Ou seeding direto do Keychain via `xcrun simctl` antes do teste, seguido de launch arguments.

**Ponto crítico:** a sessão injetada deve ser **sempre uma sessão real, emitida pelo backend de verdade**. Nunca fabricar um token manualmente (escrevendo um valor arbitrário em `SharedPreferences`/Keychain) — um token fabricado não será reconhecido pelo servidor, causará `401`, e derrubará a sessão inteira dos testes seguintes. O token/cookie deve sair de uma autenticação real (modo `api` ou `ui`), capturado no pre-flight e apenas armazenado/injetado para reutilização.

## 4. Estado limpo e reset entre execuções

O app deve tolerar ser resetado entre execuções sem depender de estado residual ou lado-efeitos não-reproduzíveis.

**Requisitos:**
- Funcionar corretamente quando executado logo após `adb shell pm clear <package>` (Android) ou `xcrun simctl erase <device>` (iOS).
- Nenhuma configuração, permissão ou estado persiste que não possa ser restaurado de forma determinística em cada execução.

**Fluxos de "primeiro uso" / onboarding:**
- Se a app exibe um onboarding/setup na primeira execução, ele deve ser **contornável de forma determinística** em modo de teste:
  - Via flag de build (ex: `DEBUG_SKIP_ONBOARDING = true`).
  - Via deep link que pula onboarding e navega direto para o conteúdo.
  - Via estado semeado (ex: valores escritos em `SharedPreferences`/Keychain antes de lançar a app que sinalizam "primeiro uso já feito").
- Isso garante que o pre-flight não quebra quando o app é resetado entre suítes.

## 5. Build de teste disponível em CI

Precisa existir uma **variante de build (debug/QA)** que:

1. **Seja instalável em runners hospedados do GitHub Actions:**
   - Android: compatível com `adb install` em runners `ubuntu-latest` (emulador ou dispositivo).
   - iOS: compatível com `xcrun simctl install` em runners `macos-15` / `macos-latest` (Simulator).
   - Sem depender de device farms, runners self-hosted, ou qualquer infraestrutura fora do GitHub Actions hospedado.

2. **Tenha habilitados todos os requisitos acima:**
   - Seletores (testTag/accessibilityIdentifier) já marcados no código da app.
   - Certificado de debug confiável em Android (network_security_config.xml).
   - Suporte a certificate unpinning em iOS (se aplicável).
   - Canais de pre-flight implementados (deep link / API de login).
   - Tolerância a estado limpo (nenhuma dependência de residual entre resets).

3. **Estar versionado e acessível:**
   - Gerado por um step do CI (ex: GitHub Actions workflow com `./gradlew assembleDebug` ou `xcodebuild` equivalente).
   - Ou pré-construído e armazenado num repositório/artefato de fácil acesso para download.

## Fontes internas

As recomendações acima foram derivadas dos seguintes documentos do projeto:

- [`docs/architecture.md`](./architecture.md) — arquitetura geral do `mobile-test-automator`, incluindo decisões sobre Maestro e Hoverfly.
- [`docs/research/android-testing.md`](./research/android-testing.md) — pesquisa do ecossistema nativo Android (Jetpack Compose, UIAutomator, Maestro).
- [`docs/research/ios-testing.md`](./research/ios-testing.md) — pesquisa do ecossistema nativo iOS (SwiftUI, XCUITest, Maestro).
- [`docs/research/service-virtualization.md`](./research/service-virtualization.md) — avaliação de ferramentas de mock com passthrough (Hoverfly, WireMock, mitmproxy) e mecanismos de confiança de certificado.
- [`docs/research/ai-layer.md`](./research/ai-layer.md) — arquitetura da camada de IA, pre-flight e patterns de injeção de sessão.
