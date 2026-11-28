# Status da integração nos repos consumidores (MyMovieList e MyMovieList-iOS)

Escrito em 2026-11-28, sessão interrompida porque o computador do usuário ia entrar em repouso.
Isto é o handoff para quem continuar (outro agente ou a mesma sessão depois).

## O que já está prontо e validado

- `mobile-test-automator` está no estado final decidido nesta sessão: `main` em `5d0cdcb`
  (inclui `--ios-proxy`, `prepare` script, Actions access = `user`), tags `v0.1.0` e `v1`
  publicadas no GitHub.
- Smoke tests manuais (fora de CI) já rodaram com sucesso contra os 3 alvos, usando os
  `.maestro/` flows que **já existem** em cada repo consumidor (nenhum flow novo foi
  necessário para o teste básico de Home):
  - `MyMovieList` Android (`br.com.mymovieslist`) — PASS no flow de Home quando rodado
    "aquecido"; FAIL recorrente em cold-start/API 36 (ver bugs abaixo, não é bug da
    ferramenta).
  - `MyMovieList/iosApp` (KMP Compose Multiplatform, `br.com.mymovieslist.iosApp`) — Home
    PASS; navegação entre tabs **crasha o app** (ver bug abaixo).
  - `MyMovieList-iOS` (Swift nativo, `com.barcellosdeaguiar.MyMovieList`) — Home e tabs
    PASS, incluindo com `--ios-proxy` + mock Hoverfly interceptando a chamada real da TMDB.

## Bugs reais encontrados nos apps consumidores (não é bug do mobile-test-automator)

1. **`MyMovieList` Android — `.maestro/tab_navigation.yaml`**: usa `tapOn: point "50%,97%"` etc.
   Na API 36 (AVD `Medium_Phone_API_36.1`), `y=97%` cai na gesture bar do sistema em vez da
   bottom nav do app (que está em `~93%`). Corrigir o `y` no flow, ou — melhor — adicionar
   `Modifier.testTag(...)` nos itens da bottom nav (`BottomNavigation.kt`) e trocar os
   seletores de posição por `id:`/`text:`, que é mais robusto a mudanças de layout/API level.
2. **`MyMovieList` Android — cold start**: `home_loads_popular_movies.yaml` tem
   `timeout: 15000`, mas o cold-start do `app-debug.apk` (verificação ART) pode levar ~18s+
   no emulador local (ainda mais com o AVD com pouco espaço em disco — visto 96% cheio,
   242MB livres, durante esta sessão). Subir o timeout para ~25000 ou aquecer o processo
   antes do assert resolveria o flake.
3. **`MyMovieList/iosApp` (KMP iOS) — crash real (SIGABRT) ao navegar entre tabs.**
   Stack trace: `kfun:androidx.compose.ui.uikit.PlistSanityCheck.PlistSanityCheck$performIfNeeded$1.invoke`
   lança uma `ObjHeader` não tratada que vira `abort()`. Isso é uma checagem de sanidade do
   Compose Multiplatform-iOS sobre o `Info.plist` do target `iosApp` (normalmente indica uma
   chave obrigatória ausente/errada, ex. relacionada a `UIViewController`/status bar). Precisa
   de investigação própria dentro do repo `MyMovieList` — fora do escopo desta ferramenta.
   O crash report completo (`crash-report.txt`) foi capturado automaticamente pelos debug
   artifacts do `mobile-test-automator`/Maestro durante o teste.

## O que NÃO foi feito ainda (pendente)

Nenhum dos dois repos consumidores tem hoje:
- Um workflow de CI chamando o `mobile-test-automator` (nem reutilizável, nem standalone).
- Um `mobile-test-automator.config.json` próprio.
- As correções dos bugs acima.

### Próximos passos exatos para `MyMovieList` (KMP) — ABRIR PR, NÃO FAZER MERGE

> O usuário só tem permissão de merge numa outra máquina — deixar o PR aberto pra ele
> mergear na segunda-feira.

1. Criar uma branch nova (`feature/mobile-e2e-ci` ou similar) a partir de `main`.
2. Corrigir os 2 bugs de flow acima em `.maestro/tab_navigation.yaml` e
   `.maestro/home_loads_popular_movies.yaml` (ajuste de `y`/timeout — fix rápido, ou a
   alternativa mais robusta de `testTag`/`contentDescription`).
3. Adicionar um workflow `.github/workflows/mobile-e2e.yml` novo (ou job dentro do existente
   `android_build_test.yml`) chamando:
   ```yaml
   jobs:
     e2e:
       uses: barcellosdeaguiar00-gif/mobile-test-automator/.github/workflows/mobile-e2e.yml@v1
       with:
         flow-path: .maestro
         run-ios: true
         ios-simulator-device: "iPhone 17"
         # android-apk-path / ios-app-path: apontar pro output do build existente do CI,
         # ou deixar os jobs buildarem antes (ver android_build_test.yml pra referência de
         # como já builda o APK e o .app hoje)
   ```
   (Conferir `docs/adoption-guide.md` do `mobile-test-automator` pra o guia completo de
   inputs — já tem uma tabela completa lá.)
4. Rodar local antes de commitar: `node <checkout-do-mobile-test-automator>/dist/cli.js doctor`
   pra garantir ambiente, e um `run` manual contra os flows corrigidos.
5. `gh pr create` — **não mergear**.

### Próximos passos exatos para `MyMovieList-iOS` (Swift nativo) — PUSH DIRETO, SEM PR

1. Adicionar `.github/workflows/mobile-e2e.yml` chamando o mesmo workflow reutilizável
   (`@v1`), usando o `Makefile` existente (`make build`/`make run`) pra gerar o `.app` antes.
   Esse repo já está saudável (Home + tabs passam, inclusive com `--ios-proxy` + mock) — é
   só wiring de CI, sem bugs pra corrigir antes.
2. Commitar e dar `git push` direto na branch principal (autorizado pelo usuário).

## Estado do ambiente local (pode não sobreviver ao repouso da máquina)

- Emulador Android `Medium_Phone_API_36.1` (`emulator-5554`) estava rodando em background
  nesta sessão — se a máquina dormir, precisa rebootar com:
  `emulator -avd Medium_Phone_API_36.1 -no-snapshot-save -no-window -gpu swiftshader_indirect -noaudio -no-boot-anim &`
  (precisa `export PATH="$PATH:$HOME/Library/Android/sdk/platform-tools:$HOME/Library/Android/sdk/emulator"`)
- Simulador iOS `iPhone 17` (`357E0266-FD1E-43E8-8DAE-96E275E7F1B6`) estava booted com os
  dois apps instalados (`com.barcellosdeaguiar.MyMovieList` nativo e
  `br.com.mymovieslist.iosApp` do KMP).
- Maestro, Hoverfly e XcodeGen/SwiftLint/SwiftFormat já instalados globalmente nesta
  máquina (`brew`/curl) — não precisa reinstalar.
- O disco do AVD Android está quase cheio (96%, 242MB livres) — se continuar dando
  flake/timeout mesmo "aquecido", considerar criar um AVD novo com mais espaço.
