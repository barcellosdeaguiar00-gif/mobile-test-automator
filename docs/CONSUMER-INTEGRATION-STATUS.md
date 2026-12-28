# Status da integração nos repos consumidores (MyMovieList e MyMovieList-iOS)

Atualizado em 2026-12-28. Handoff para quem continuar (pessoa ou agente).

A `v0.2.0` está publicada no GitHub e no npm (`latest`), e a `v1` aponta para ela.

O `MyMovieList-iOS` já roda o workflow em cada PR. O `MyMovieList` ainda não tem workflow chamando o `mobile-test-automator`.

## `MyMovieList-iOS` (Swift nativo): integrado

- PR: [barcellosdeaguiar00-gif/MyMovieList-iOS#2](https://github.com/barcellosdeaguiar00-gif/MyMovieList-iOS/pull/2), mergeado em 2026-12-28. Branch principal: `master`.
- App `com.barcellosdeaguiar.MyMovieList`. Validado localmente em 2026-12-27 (iOS 26.5, build de novembro): Home e abas com a TMDB real e em passthrough, resposta mockada, erro 500 mockado e interrupção.
- O PR adicionou:
  - `e2e/mocks/hoverfly-simulation.json`, que responde `GET api.themoviedb.org/3/movie/popular` e os pôsteres de `image.tmdb.org`. O teste não chama a TMDB.
  - `.github/workflows/mobile-e2e.yml`: um job gera o `.app` para o Simulator e outro chama o workflow reutilizável, fixado no commit da `v0.2.0`, com `run-android: false`, `trust-hoverfly-ca: true` e `ios-runner: macos-15-intel`.
  - `clearState: true` nos dois flows: a TMDB manda `max-age=300` e o app reaproveita a resposta em cache.
- O build do CI usa uma chave falsa da TMDB. O E2E não usa o secret `TMDB_API_KEY` e roda também em PRs de forks. Se uma chamada escapar dos mocks, a TMDB responde 401 e o flow falha.
- O `actions/upload-artifact` grava todos os arquivos como 644, mas o `.app` abre mesmo assim: o `simctl install` devolve o bit de execução ao binário (verificado no Xcode 27.3, iOS 27.3).
- Execução no GitHub (`macos-15-intel`, 2026-12-28): os 2 flows passaram com os mocks. O job de E2E leva ~16 min e o de build ~9 min.
- Na primeira execução, `tab_navigation` falhou: no runner Intel o toque em "Search" levou 29 s e se perdeu com o app ainda carregando. O flow agora espera "Popular" antes de tocar, usa `retryTapIfNoChange: true` e espera até 60 s por tela.

Pendência: o `build_test.yml`, que já existia, pede runner arm64 e às vezes é cancelado após 15 min sem conseguir um. Rodar de novo resolve; se ficar frequente, trocar para `macos-15-intel`.

## `MyMovieList` (KMP, Android + iOS): abrir PR, não fazer merge

Esta conta só tem leitura; o dono faz o merge por outra conta. Os flows `.maestro/` existem apenas em commits locais da branch `app/kmp-migration`, ainda não enviados.

Bugs do app e dos flows (não da ferramenta):

1. **Android, `tab_navigation.yaml`:** toca na aba antes de o app terminar de abrir. Com um `extendedWaitUntil` por "Popular" logo após o `launchApp`, passou 4 de 4 vezes (2026-12-27), tanto em `y=93%` quanto em `y=97%`. Tocar por posição continua frágil: o melhor é adicionar `Modifier.testTag(...)` em `BottomNavigation.kt` e usar `id:`.
2. **Android, `home_loads_popular_movies.yaml`:** o `timeout: 15000` é curto para o cold start do `app-debug.apk` (~18 s). Usar 25000 ou mais.
3. **iOS (`iosApp`), crash real (SIGABRT) ao trocar de aba:** vem do `PlistSanityCheck` do Compose Multiplatform, que normalmente aponta uma chave ausente ou errada no `Info.plist`.

Próximos passos:

1. Corrigir os três bugs em uma branch nova.
2. Adicionar o workflow, como no repo iOS, com os dois jobs de build.
3. Rodar localmente antes de enviar e abrir o PR, **sem mergear**.

A tabela completa de inputs está em [`adoption-guide.md`](./adoption-guide.md).
